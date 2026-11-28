import {
  canonicalSha256,
  closesScope,
  type Event,
  ReleaseTrigger,
  type ReleaseScope,
  type ReleaseTriggerSetting,
  releaseDueEvent,
  releaseVersion,
  resolveReleaseTrigger,
  ResolvedReleaseTrigger
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import {
  events,
  milestones,
  projects,
  teamDeliverySettings,
  teamMembers,
  teams,
  tasks,
  workspaceReleaseSettings
} from '@kitman/db'
import { readableProject, readableTeam, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, asc, eq, inArray, type SQL, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { currentDate } from '@kitman/core/time'
import { KitmanDb } from './db'
import { ApplicationNotFoundError } from './errors'
import { usualRepoBinding } from './program-run/admission'
import { awaitingEpic, landedWithEpic } from './delivery-target'
import type { Transaction } from './program-journal'

type Reader = Pick<Transaction, 'select'>

const isTrigger = Schema.is(ReleaseTrigger)

const workspaceTrigger = (tx: Reader, workspaceId: string) =>
  Effect.map(
    tx
      .select({ trigger: workspaceReleaseSettings.releaseTrigger })
      .from(workspaceReleaseSettings)
      .where(eq(workspaceReleaseSettings.workspaceId, workspaceId))
      .limit(1),
    ([row]) => row?.trigger ?? null
  )

const teamTrigger = (tx: Reader, workspaceId: string, teamId: string | undefined) =>
  teamId === undefined
    ? Effect.succeed(null)
    : Effect.map(
        tx
          .select({ trigger: teamDeliverySettings.releaseTrigger })
          .from(teamDeliverySettings)
          .where(and(eq(teamDeliverySettings.teamId, teamId), eq(teamDeliverySettings.workspaceId, workspaceId)))
          .limit(1),
        ([row]) => row?.trigger ?? null
      )

const projectTrigger = (tx: Reader, workspaceId: string, projectId: string | undefined) =>
  projectId === undefined
    ? Effect.succeed(null)
    : Effect.map(
        tx
          .select({ trigger: projects.releaseTrigger })
          .from(projects)
          .where(and(eq(projects.id, projectId), eq(projects.workspaceId, workspaceId)))
          .limit(1),
        ([row]) => row?.trigger ?? null
      )

/** The release trigger for work in a Team and Project, under a Run's own choice when it makes one. */
export const resolveReleaseTriggerIn = (
  tx: Reader,
  scope: {
    readonly workspaceId: string
    readonly teamId?: string | undefined
    readonly projectId?: string | undefined
    readonly run?: ReleaseTrigger | undefined
  }
) =>
  Effect.gen(function* () {
    return resolveReleaseTrigger({
      run: scope.run,
      project: yield* projectTrigger(tx, scope.workspaceId, scope.projectId),
      team: yield* teamTrigger(tx, scope.workspaceId, scope.teamId),
      workspace: yield* workspaceTrigger(tx, scope.workspaceId)
    })
  })

const declaresReleaseWhen = (manifest: JsonValue) => {
  const input = RuntimeType.isJsonObject(manifest) ? manifest.input : undefined
  const properties = RuntimeType.isJsonObject(input) ? input.properties : undefined

  return RuntimeType.isJsonObject(properties) && properties.releaseWhen !== undefined
}

const scopeProject = (input: JsonObject) => {
  const scope = input.releaseScope

  return RuntimeType.isJsonObject(scope) && RuntimeType.isString(scope.projectId) ? scope.projectId : undefined
}

const isResolved = Schema.is(ResolvedReleaseTrigger)

/** The trigger a `release.due` Event Kitman recorded was scheduled under, whichever Team its Release runs in. */
const scheduledBy = (event: Event | undefined) => {
  if (event?.eventType !== releaseDueEvent || event.sourceKind !== 'domain') return undefined

  const data = event.payload.data

  return RuntimeType.isJsonObject(data) && isResolved(data.releaseWhen) ? data.releaseWhen : undefined
}

/**
 * A Loop whose Input declares `releaseWhen`, such as Shepherd and Release, is given the release trigger its Run uses
 * and the layer it came from: the Input's `releaseTrigger` when it sets one, else the trigger the `release.due` Event
 * that started it was scheduled under, else the Task's Project, the Team, then the Workspace.
 */
export const withReleaseWhen = (
  tx: Reader,
  run: {
    readonly workspaceId: string
    readonly teamId?: string | undefined
    readonly taskId?: string | undefined
    readonly manifest: JsonValue
    /** The Event that started the Run, when one did. */
    readonly event?: Event | undefined
  },
  input: JsonValue | undefined
) =>
  Effect.gen(function* () {
    if (!declaresReleaseWhen(run.manifest) || !RuntimeType.isJsonObject(input)) return input

    const own = isTrigger(input.releaseTrigger) ? input.releaseTrigger : undefined
    const scheduled = own === undefined ? scheduledBy(run.event) : undefined

    if (scheduled !== undefined) return { ...input, releaseWhen: scheduled }

    const [task] =
      run.taskId === undefined
        ? []
        : yield* tx
            .select({ projectId: tasks.projectId })
            .from(tasks)
            .where(and(eq(tasks.id, run.taskId), eq(tasks.workspaceId, run.workspaceId)))
            .limit(1)

    const releaseWhen: ResolvedReleaseTrigger = yield* resolveReleaseTriggerIn(tx, {
      workspaceId: run.workspaceId,
      teamId: run.teamId,
      projectId: task?.projectId ?? scopeProject(input),
      run: own
    })

    return { ...input, releaseWhen }
  })

const doneCategories = ['completed', 'canceled', 'duplicate']

type ClosedTask = {
  readonly id: string
  readonly workspaceId: string
  readonly teamId?: string | undefined
  readonly stateCategory: string
  readonly projectId?: string | undefined
  readonly milestoneId?: string | undefined
}

/** Whether a Project's Task is done, and where it ships; its key and title are read only where they may be shown. */
type ProjectTask = {
  readonly id: string
  readonly category: string
  readonly milestoneId: string | null
  readonly teamId: string
  readonly repoBindingId: string | null
}

/** Taken only before commit, after every Task write, so no Task row is waited on while it is held. */
const releaseLockKey = (workspaceId: string) => `release_due:${workspaceId}`

const releaseScopeKey = (projectId: string, repoBindingId: string | null) =>
  `release_due:${projectId}:${repoBindingId ?? 'none'}`

const dueEvent = (
  task: ClosedTask,
  release: { readonly projectId: string; readonly teamId: string; readonly repoBindingId: string | null },
  at: Date,
  key: string,
  data: { readonly [field: string]: JsonValue }
): Event => {
  const scopeKey = releaseScopeKey(release.projectId, release.repoBindingId)
  const id = `${scopeKey}:${key}`.replaceAll('_', '-')
  const producer = { kind: 'task_management', id: task.workspaceId }
  const time = at.toISOString()

  return {
    contractVersion: 'run.v1',
    id,
    workspaceId: task.workspaceId,
    teamId: release.teamId,
    sourceKind: 'domain',
    eventType: releaseDueEvent,
    source: {
      kind: 'domain',
      producer,
      transactionId: id,
      eventId: id,
      aggregate: { kind: 'project', id: release.projectId },
      aggregateVersion: 1
    },
    auth: { mode: 'transactional_outbox', producer, transactionId: id },
    subject: { kind: 'project', id: release.projectId },
    correlation: { taskId: task.id },
    occurredAt: time,
    receivedAt: time,
    ordering: { key: `project:${release.projectId}`, guarantee: 'transaction', gapPolicy: 'process_arrival' },
    payload: {
      schema: {
        kind: 'typebox_ref',
        name: releaseDueEvent,
        version: '1',
        sha256: canonicalSha256({ eventType: releaseDueEvent, version: '1' })
      },
      data,
      digest: canonicalSha256(data)
    },
    deduplication: { scope: scopeKey, keyDigest: canonicalSha256(key), basis: 'transaction_event' },
    createdAt: time
  }
}

/**
 * Who can see a Run in a Team: its members when the Team is private, else anyone in the Workspace, whom a reader who
 * is a member of nothing private stands for.
 */
const readersOf = (tx: Reader, teamId: string) =>
  Effect.gen(function* () {
    const [team] = yield* tx.select({ visibility: teams.visibility }).from(teams).where(eq(teams.id, teamId)).limit(1)

    if (team?.visibility !== 'private') return [{ person: undefined }]

    const members = yield* tx
      .select({ userId: teamMembers.userId })
      .from(teamMembers)
      .where(eq(teamMembers.teamId, teamId))

    return members.map((member): TeamReaderValue => ({ person: member.userId }))
  })

/** Holds where every reader may read the row. */
const allRead = (readers: readonly TeamReaderValue[], readable: (reader: TeamReaderValue) => SQL | undefined) =>
  and(...readers.map(readable))

/** The Teams a repository's Release can run in: the closing Task's first when it shipped some of it, then the others'. */
const teamsOf = (closing: ClosedTask, shipped: readonly ProjectTask[]) => {
  const teamIds = [...new Set(shipped.map(entry => entry.teamId))]

  return closing.teamId !== undefined && teamIds.includes(closing.teamId)
    ? [closing.teamId, ...teamIds.filter(id => id !== closing.teamId)]
    : teamIds
}

const byRepository = (shipped: readonly ProjectTask[]) => {
  const groups = new Map<string | null, ProjectTask[]>()

  for (const entry of shipped) groups.set(entry.repoBindingId, [...(groups.get(entry.repoBindingId) ?? []), entry])

  return groups
}

/**
 * Tasks with no repository of their own or their Team's delivery setting ship in the one a Release Run's admission
 * picks for their Team, else in the only one their Team's other Tasks ship in, so no Release ships it twice.
 */
const withTeamRepository = (tx: Transaction, workspaceId: string, listed: readonly ProjectTask[]) =>
  Effect.gen(function* () {
    const ofTeam = new Map<string, string | null>()

    for (const teamId of new Set(listed.flatMap(entry => (entry.repoBindingId === null ? [entry.teamId] : [])))) {
      const usual = yield* usualRepoBinding(tx, { workspaceId, teamId })

      const [only, ...others] = new Set(
        listed.flatMap(entry => (entry.teamId === teamId && entry.repoBindingId !== null ? [entry.repoBindingId] : []))
      )

      ofTeam.set(teamId, usual?.id ?? (others.length === 0 ? (only ?? null) : null))
    }

    return listed.map(entry =>
      entry.repoBindingId === null ? { ...entry, repoBindingId: ofTeam.get(entry.teamId) ?? null } : entry
    )
  })

/** A Task moved to a done state, and when. */
export type Closing = { readonly task: ClosedTask; readonly at: Date }

/** A Milestone or Project a transaction's Tasks closed, with the last of them to close it. */
type Closed = {
  readonly key: string
  readonly closing: Closing
  readonly milestoneId: string | undefined
  readonly closesProject: boolean
}

const projectReleaseKey = 'project'

const releasesOfProject = (tx: Transaction, projectId: string, closings: readonly Closing[]) =>
  Effect.gen(function* () {
    const none: readonly Event[] = []
    const workspaceId = closings[0]?.task.workspaceId

    if (workspaceId === undefined) return none

    // Kitman's own read: the name only gives the version to cut, and is shown through readableProject below.
    const [project] = yield* tx
      .select({ version: projects.name, trigger: projects.releaseTrigger })
      .from(projects)
      .where(and(eq(projects.id, projectId), eq(projects.workspaceId, workspaceId)))

    if (project === undefined) return none

    const workspace = yield* workspaceTrigger(tx, workspaceId)
    const releasing: { readonly closing: Closing; readonly trigger: ResolvedReleaseTrigger }[] = []
    const triggerOf = new Map<Closing, ResolvedReleaseTrigger>()

    for (const closing of closings) {
      const trigger = resolveReleaseTrigger({
        project: project.trigger,
        team: yield* teamTrigger(tx, workspaceId, closing.task.teamId),
        workspace
      })

      if (trigger.trigger === 'merge') continue

      releasing.push({ closing, trigger })
      triggerOf.set(closing, trigger)
    }

    const last = releasing.at(-1)

    if (last === undefined) return none

    yield* tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${releaseLockKey(workspaceId)}, 0))`)

    const listed = yield* tx
      .select({
        id: tasks.id,
        key: tasks.taskKey,
        parentId: tasks.parentId,
        category: tasks.stateCategory,
        milestoneId: tasks.milestoneId,
        teamId: tasks.teamId,
        repoBindingId: sql<
          string | null
        >`coalesce(${tasks.repoBindingId}, ${teamDeliverySettings.defaultRepoBindingId})`
      })
      .from(tasks)
      .leftJoin(teamDeliverySettings, eq(teamDeliverySettings.teamId, tasks.teamId))
      .where(and(eq(tasks.projectId, projectId), eq(tasks.workspaceId, workspaceId)))
      .orderBy(asc(tasks.taskKey))

    // A sub-task's work under epic delivery is on its epic's branch, not yet on the default branch a Release ships.
    const held = yield* awaitingEpic(tx, workspaceId, projectId, listed)

    const inProject: readonly ProjectTask[] = (yield* withTeamRepository(tx, workspaceId, listed)).map(entry =>
      held.has(entry.id) ? { ...entry, category: 'started' } : entry
    )

    const inMilestone = (milestoneId: string | undefined) =>
      inProject.filter(entry => milestoneId !== undefined && entry.milestoneId === milestoneId)

    const completed = (entries: readonly ProjectTask[]) => entries.filter(entry => entry.category === 'completed')
    const closesProject = closesScope(inProject.map(entry => entry.category))

    // Each Milestone once, where its last Task closed it, so the last to close cuts the Project's version.
    const closedMilestones = new Map<string, Closing>()

    for (const { closing, trigger } of releasing) {
      const milestoneId = closing.task.milestoneId

      if (trigger.trigger !== 'milestone' || milestoneId === undefined) continue

      if (!closesScope(inMilestone(milestoneId).map(entry => entry.category))) continue

      closedMilestones.delete(milestoneId)
      closedMilestones.set(milestoneId, closing)
    }

    const ordered = [...closedMilestones]
    const finalMilestone = closesProject ? ordered.at(-1) : undefined

    const closed: readonly Closed[] = [
      ...ordered.flatMap(([milestoneId, closing]) =>
        closing === finalMilestone?.[1]
          ? []
          : [{ key: `milestone:${milestoneId}`, closing, milestoneId, closesProject: false }]
      ),
      ...(closesProject
        ? [
            {
              key: projectReleaseKey,
              closing: finalMilestone?.[1] ?? last.closing,
              milestoneId: finalMilestone?.[0],
              closesProject: true
            }
          ]
        : [])
    ]

    if (closed.length === 0) return none

    const readersIn = new Map<string, readonly TeamReaderValue[]>()

    const readersOfTeam = (teamId: string) =>
      Effect.gen(function* () {
        const known = readersIn.get(teamId)

        if (known !== undefined) return known

        const readers = yield* readersOf(tx, teamId)

        readersIn.set(teamId, readers)

        return readers
      })

    const projectNameFor = (readers: readonly TeamReaderValue[]) =>
      Effect.map(
        tx
          .select({ name: projects.name })
          .from(projects)
          .where(
            and(
              eq(projects.id, projectId),
              allRead(readers, reader => readableProject(projects.id, reader))
            )
          )
          .limit(1),
        ([row]) => row?.name
      )

    const milestoneNameFor = (readers: readonly TeamReaderValue[], milestoneId: string) =>
      Effect.map(
        tx
          .select({ name: milestones.name })
          .from(milestones)
          .where(
            and(
              eq(milestones.id, milestoneId),
              allRead(readers, reader => readableProject(milestones.projectId, reader))
            )
          )
          .limit(1),
        ([row]) => row?.name
      )

    const tasksFor = (readers: readonly TeamReaderValue[], shipped: readonly ProjectTask[]) =>
      tx
        .select({ id: tasks.id, key: tasks.taskKey, title: tasks.title })
        .from(tasks)
        .where(
          and(
            inArray(
              tasks.id,
              shipped.map(entry => entry.id)
            ),
            allRead(readers, reader => readableTeam(tasks.teamId, reader))
          )
        )
        .orderBy(asc(tasks.taskKey))

    const due: Event[] = []

    const firedIn = (scopeKey: string, key: string) =>
      Effect.map(
        tx
          .select({ id: events.id })
          .from(events)
          .where(
            and(
              eq(events.workspaceId, workspaceId),
              eq(events.dedupeScope, scopeKey),
              eq(events.dedupeKeyDigest, canonicalSha256(key))
            )
          )
          .limit(1),
        rows => rows.length > 0
      )

    for (const { key, closing, milestoneId, closesProject: cutsVersion } of closed) {
      const ofScope = completed(cutsVersion ? inProject : inMilestone(milestoneId))

      for (const [repoBindingId, ofRepository] of byRepository(ofScope)) {
        const ofMilestone = completed(inMilestone(milestoneId)).filter(entry => entry.repoBindingId === repoBindingId)
        const asMilestone = milestoneId !== undefined && ofMilestone.length > 0
        const shipped = asMilestone ? ofMilestone : ofRepository
        const scopeKey = releaseScopeKey(projectId, repoBindingId)

        // Once the Project's version is cut, a Milestone reopened and closed again releases nothing more.
        if ((yield* firedIn(scopeKey, key)) || (yield* firedIn(scopeKey, projectReleaseKey))) continue

        const candidates = teamsOf(closing.task, shipped)
        let teamId: string | undefined
        let projectName: string | undefined

        // The first Team whose readers may all see the Project, else the first, which names it to no one.
        for (const candidate of candidates) {
          projectName = yield* projectNameFor(yield* readersOfTeam(candidate))

          if (projectName !== undefined) {
            teamId = candidate
            break
          }
        }

        teamId ??= candidates[0]

        if (teamId === undefined) continue

        const readers = yield* readersOfTeam(teamId)

        const milestoneName = asMilestone ? yield* milestoneNameFor(readers, milestoneId) : undefined

        const scope: ReleaseScope = {
          kind: asMilestone ? 'milestone' : 'project',
          projectId,
          ...(projectName === undefined ? undefined : { projectName }),
          ...(asMilestone ? { milestoneId } : undefined),
          ...(milestoneName === undefined ? undefined : { milestoneName }),
          tasks: yield* tasksFor(readers, shipped)
        }

        // Given whether or not the Run's readers may see the Project, so Release never picks a version itself. A
        // candidate's number is Release's to pick from the repository's tags, under its deploy claim.
        const version = releaseVersion(project.version)

        due.push(
          dueEvent(closing.task, { projectId, teamId, repoBindingId }, closing.at, key, {
            projectId,
            releaseScope: scope,
            releaseWhen: triggerOf.get(closing) ?? last.trigger,
            ...(repoBindingId === null ? undefined : { repoBindingId }),
            ...(version === undefined ? undefined : { version, candidate: !cutsVersion })
          })
        )
      }
    }

    return due
  })

/**
 * The `release.due` Events a transaction's Tasks record as they close their Milestones or Projects under that trigger:
 * one per repository the scope's completed Tasks are in (the Task's own, else its Team's default, else the one a
 * Release Run's admission picks for its Team), once per Milestone and once per Project. Milestones closed together
 * each release a candidate of the Project's version, and the last of them to close its Project the version itself.
 * Canceled and duplicate Tasks count as done; a sub-task that lands on an epic branch counts once its epic is completed. Run before commit, after every Task write, it holds a lock the last of two transactions closing together waits on, and so sees the other.
 */
export const releaseDueIn = (tx: Transaction, closed: readonly Closing[]) =>
  Effect.gen(function* () {
    const closings = [...closed]

    // An epic that lands brings its sub-tasks to the default branch, so their Milestones may close with it.
    for (const closing of closed)
      if (closing.task.stateCategory === 'completed') closings.push(...(yield* landedWithEpic(tx, closing)))

    const done = closings.filter(
      closing => closing.task.projectId !== undefined && doneCategories.includes(closing.task.stateCategory)
    )

    const due: Event[] = []

    for (const projectId of new Set(done.map(closing => closing.task.projectId ?? '')))
      due.push(
        ...(yield* releasesOfProject(
          tx,
          projectId,
          done.filter(closing => closing.task.projectId === projectId)
        ))
      )

    return due
  })

const settingOf = (trigger: ReleaseTrigger | null, resolved?: ResolvedReleaseTrigger): ReleaseTriggerSetting => ({
  trigger,
  ...(resolved === undefined ? undefined : { resolved })
})

/** Each layer's release trigger, read and set; a Project's own resolves with the Team's when a Team is named. */
export class ReleaseTriggers extends Context.Service<
  ReleaseTriggers,
  {
    readonly workspace: (workspaceId: string) => Effect.Effect<ReleaseTriggerSetting, Error>
    readonly setWorkspace: (
      workspaceId: string,
      trigger: ReleaseTrigger | null
    ) => Effect.Effect<ReleaseTriggerSetting, Error>
    readonly team: (workspaceId: string, teamId: string) => Effect.Effect<ReleaseTriggerSetting, Error>
    readonly setTeam: (
      workspaceId: string,
      teamId: string,
      trigger: ReleaseTrigger | null
    ) => Effect.Effect<ReleaseTriggerSetting, Error>
    readonly project: (
      workspaceId: string,
      projectId: string,
      teamId?: string
    ) => Effect.Effect<ReleaseTriggerSetting, Error>
    readonly setProject: (
      workspaceId: string,
      projectId: string,
      trigger: ReleaseTrigger | null
    ) => Effect.Effect<ReleaseTriggerSetting, Error>
  }
>()('ReleaseTriggers') {}

export const ReleaseTriggersLive = Layer.effect(
  ReleaseTriggers,
  Effect.gen(function* () {
    const db = yield* KitmanDb

    const workspace = (workspaceId: string) =>
      Effect.map(workspaceTrigger(db, workspaceId), trigger =>
        settingOf(trigger ?? 'merge', resolveReleaseTrigger({ workspace: trigger }))
      )

    const team = (workspaceId: string, teamId: string) =>
      Effect.gen(function* () {
        const own = yield* teamTrigger(db, workspaceId, teamId)

        return settingOf(own, yield* resolveReleaseTriggerIn(db, { workspaceId, teamId }))
      })

    const project = (workspaceId: string, projectId: string, teamId?: string) =>
      Effect.gen(function* () {
        const [row] = yield* db
          .select({ trigger: projects.releaseTrigger })
          .from(projects)
          .where(and(eq(projects.id, projectId), eq(projects.workspaceId, workspaceId)))
          .limit(1)

        if (row === undefined) return yield* new ApplicationNotFoundError('Project not found')

        return settingOf(
          row.trigger,
          teamId === undefined && row.trigger === null
            ? undefined
            : yield* resolveReleaseTriggerIn(db, { workspaceId, projectId, teamId })
        )
      })

    return ReleaseTriggers.of({
      workspace,
      setWorkspace: (workspaceId, trigger) =>
        Effect.gen(function* () {
          const now = yield* currentDate

          if (trigger === null)
            yield* db.delete(workspaceReleaseSettings).where(eq(workspaceReleaseSettings.workspaceId, workspaceId))
          else
            yield* db
              .insert(workspaceReleaseSettings)
              .values({ workspaceId, releaseTrigger: trigger })
              .onConflictDoUpdate({
                target: workspaceReleaseSettings.workspaceId,
                set: { releaseTrigger: trigger, updatedAt: now }
              })

          return yield* workspace(workspaceId)
        }),
      team,
      setTeam: (workspaceId, teamId, trigger) =>
        Effect.gen(function* () {
          const now = yield* currentDate

          yield* db
            .insert(teamDeliverySettings)
            .values({ teamId, workspaceId, releaseTrigger: trigger })
            .onConflictDoUpdate({
              target: teamDeliverySettings.teamId,
              set: {
                releaseTrigger: trigger,
                updatedAt: now
              }
            })

          return yield* team(workspaceId, teamId)
        }),
      project,
      setProject: (workspaceId, projectId, trigger) =>
        Effect.gen(function* () {
          const now = yield* currentDate

          const updated = yield* db
            .update(projects)
            .set({ releaseTrigger: trigger, updatedAt: now })
            .where(and(eq(projects.id, projectId), eq(projects.workspaceId, workspaceId)))
            .returning({ id: projects.id })

          if (updated.length === 0) return yield* new ApplicationNotFoundError('Project not found')

          return yield* project(workspaceId, projectId)
        })
    })
  })
)
