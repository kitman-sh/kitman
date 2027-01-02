import {
  ReleaseDueClosesProject,
  ReleaseDueEventProjectKind,
  ReleaseDueProjectId,
  ReleaseScopeProjectIdKey,
  ReleaseScopeProjectKind,
  SettingLayerProjectValue,
  deliversInto,
  canonicalSha256,
  closesScope,
  defaultDrainMaxWaitMinutes,
  type Event,
  type ReleaseTrigger,
  type ReleaseScope,
  type ReleaseTriggerLayer,
  type ReleaseTriggerSetting,
  type ReleaseTriggerUpdate,
  type TargetBranchSetting,
  releaseDueEvent,
  releaseVersion,
  resolveReleaseTrigger,
  type ResolvedReleaseTrigger,
  releaseSetLoop,
  withMissionFallback
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import {
  changeRequests,
  changeRequestTasks,
  events,
  loopInputDefaults,
  milestones,
  missions,
  releaseCommits,
  releases,
  repoBindings,
  runs,
  teamDeliverySettings,
  teamMembers,
  teams,
  taskLabelNames,
  tasks,
  taskTypeOfTask,
  workspaceReleaseSettings
} from '@kitman/db'
import { readableMission, readableTeam, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, asc, desc, eq, inArray, isNotNull, isNull, or, type SQL, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { currentDate } from '@kitman/core/time'
import { linked } from './change-request-tasks'
import { KitmanDb } from './db'
import { ApplicationNotFoundError } from './errors'
import { usualRepoBinding } from './program-run/admission'
import { awaitingEpic, landedWithEpic } from './delivery-target'
import type { Transaction } from './program-journal'
import { teamDelivery } from './team-delivery'
import { whenClausesOff } from './when-clause-switches'

type Reader = Pick<Transaction, 'select'>

const missionLayer = SettingLayerProjectValue.literal

const releaseDueMissionId = (missionId: string) => Schema.encodeEffect(ReleaseDueProjectId)({ missionId })

const releaseDueClosesMission = (closesMission: boolean) =>
  Schema.encodeEffect(ReleaseDueClosesProject)({ closesMission })

const closesMissionOf = (data: JsonValue) =>
  Option.getOrUndefined(Schema.decodeUnknownOption(ReleaseDueClosesProject)(data))?.closesMission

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

const missionTrigger = (tx: Reader, workspaceId: string, projectId: string | undefined) =>
  projectId === undefined
    ? Effect.succeed(null)
    : Effect.map(
        tx
          .select({ trigger: missions.releaseTrigger })
          .from(missions)
          .where(and(eq(missions.id, projectId), eq(missions.workspaceId, workspaceId)))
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
      [missionLayer]: yield* missionTrigger(tx, scope.workspaceId, scope.projectId),
      team: yield* teamTrigger(tx, scope.workspaceId, scope.teamId),
      workspace: yield* workspaceTrigger(tx, scope.workspaceId)
    })
  })

/** The release trigger of a Task's work: its Mission's, else its Team's, else the Workspace's, or `merge` in no Mission. */
export const releaseTriggerOfTaskIn = (
  tx: Reader,
  scope: {
    readonly workspaceId: string
    readonly teamId?: string | undefined
    readonly projectId?: string | undefined
  }
) =>
  Effect.map(resolveReleaseTriggerIn(tx, scope), resolved =>
    withMissionFallback(resolved, scope.projectId !== undefined)
  )

/** How long a merge waits at most under the `drain` that `layer` sets; a Run's own takes the default. */
export const drainMaxWaitMinutesIn = (
  tx: Reader,
  scope: {
    readonly workspaceId: string
    readonly teamId?: string | undefined
    readonly projectId?: string | undefined
  },
  layer: ReleaseTriggerLayer
) =>
  Effect.gen(function* () {
    const rows =
      layer === 'workspace'
        ? yield* tx
            .select({ minutes: workspaceReleaseSettings.drainMaxWaitMinutes })
            .from(workspaceReleaseSettings)
            .where(eq(workspaceReleaseSettings.workspaceId, scope.workspaceId))
        : layer === 'team'
          ? yield* tx
              .select({ minutes: teamDeliverySettings.drainMaxWaitMinutes })
              .from(teamDeliverySettings)
              .where(
                and(
                  eq(teamDeliverySettings.teamId, scope.teamId ?? ''),
                  eq(teamDeliverySettings.workspaceId, scope.workspaceId)
                )
              )
          : layer === missionLayer
            ? yield* tx
                .select({ minutes: missions.drainMaxWaitMinutes })
                .from(missions)
                .where(and(eq(missions.id, scope.projectId ?? ''), eq(missions.workspaceId, scope.workspaceId)))
            : []

    return rows[0]?.minutes ?? defaultDrainMaxWaitMinutes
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
type MissionTask = {
  readonly id: string
  readonly category: string
  readonly milestoneId: string | null
  readonly teamId: string
  readonly repoBindingId: string | null
  readonly targetBranch: string | null
  readonly milestoneTargetBranch: string | null
}

/** Taken only before commit, after every Task write, so no Task row is waited on while it is held. */
const releaseLockKey = (workspaceId: string) => `release_due:${workspaceId}`

const releaseScopeKey = (projectId: string, repoBindingId: string | null) =>
  `release_due:${projectId}:${repoBindingId ?? 'none'}`

/** Release now's own scope, so a Release started by hand never stands for the one its Milestone or Project closing starts. */
const releaseNowScopeKey = (projectId: string, repoBindingId: string) => `release_now:${projectId}:${repoBindingId}`

/** One `release.due` for all of a Project's repositories, which starts release-set. */
const releaseSetScopeKey = (projectId: string) => `release_due:${projectId}:set`

export { releaseSetLoop }

const releaseSetWhen = 'release-due'

/**
 * Whether the Project's, else the Workspace's, Input Default for release-set sets `together`, for the Loop or its
 * release.due When Clause; a Project spans Teams, so a Team's does not count. Off when that clause is turned off.
 */
const releasesTogether = (tx: Reader, workspaceId: string, projectId: string) =>
  Effect.map(
    tx
      .select({
        projectId: loopInputDefaults.missionId,
        whenClause: loopInputDefaults.whenClause,
        values: loopInputDefaults.valuesJson,
        off: loopInputDefaults.off
      })
      .from(loopInputDefaults)
      .where(
        and(
          eq(loopInputDefaults.workspaceId, workspaceId),
          eq(loopInputDefaults.loopSlug, releaseSetLoop),
          isNull(loopInputDefaults.teamId),
          or(isNull(loopInputDefaults.missionId), eq(loopInputDefaults.missionId, projectId)),
          or(isNull(loopInputDefaults.whenClause), eq(loopInputDefaults.whenClause, releaseSetWhen))
        )
      ),
    rows => {
      if (rows.some(row => row.off && row.whenClause === releaseSetWhen)) return false

      const rank = (row: (typeof rows)[number]) => (row.projectId === null ? 2 : 0) + (row.whenClause === null ? 1 : 0)

      const set = rows
        .toSorted((left, right) => rank(left) - rank(right))
        .find(row => row.values.together === true || row.values.together === false)

      return set?.values.together === true
    }
  )

/** A repository's name, such as acme/app, which release-set's `order` can name it by. */
const repositoryNameOf = (tx: Reader, repoBindingId: string) =>
  Effect.map(
    tx
      .select({ owner: repoBindings.owner, name: repoBindings.name })
      .from(repoBindings)
      .where(eq(repoBindings.id, repoBindingId))
      .limit(1),
    ([row]) => (row === undefined ? undefined : { repository: `${row.owner}/${row.name}` })
  )

const dueEvent = (
  task: { readonly workspaceId: string; readonly id?: string | undefined },
  release: { readonly projectId: string; readonly teamId: string; readonly scopeKey: string },
  at: Date,
  key: string,
  data: { readonly [field: string]: JsonValue }
): Event => {
  const { scopeKey } = release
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
      aggregate: { kind: ReleaseDueEventProjectKind.literal, id: release.projectId },
      aggregateVersion: 1
    },
    auth: { mode: 'transactional_outbox', producer, transactionId: id },
    subject: { kind: ReleaseDueEventProjectKind.literal, id: release.projectId },
    correlation: task.id === undefined ? {} : { taskId: task.id },
    occurredAt: time,
    receivedAt: time,
    ordering: {
      key: `${ReleaseDueEventProjectKind.literal}:${release.projectId}`,
      guarantee: 'transaction',
      gapPolicy: 'process_arrival'
    },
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
export const readersOf = (tx: Reader, teamId: string) =>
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
export const allRead = (readers: readonly TeamReaderValue[], readable: (reader: TeamReaderValue) => SQL | undefined) =>
  and(...readers.map(readable))

/** The Teams a repository's Release can run in: the closing Task's first when it shipped some of it, then the others'. */
const teamsOf = (closing: ClosedTask, shipped: readonly MissionTask[]) => {
  const teamIds = [...new Set(shipped.map(entry => entry.teamId))]

  return closing.teamId !== undefined && teamIds.includes(closing.teamId)
    ? [closing.teamId, ...teamIds.filter(id => id !== closing.teamId)]
    : teamIds
}

const byRepository = (shipped: readonly MissionTask[]) => {
  const groups = new Map<string | null, MissionTask[]>()

  for (const entry of shipped) groups.set(entry.repoBindingId, [...(groups.get(entry.repoBindingId) ?? []), entry])

  return groups
}

/**
 * Tasks with no repository of their own or their Team's delivery setting ship in the one a Release Run's admission
 * picks for their Team, else in the only one their Team's other Tasks ship in, so no Release ships it twice.
 */
const withTeamRepository = (tx: Transaction, workspaceId: string, listed: readonly MissionTask[]) =>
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

/**
 * A Project's Tasks, each with the repository it ships in (see `withTeamRepository`); a sub-task whose work waits on its
 * epic's branch under epic delivery counts as started, since it is not yet on the branch a Release ships.
 */
export const missionTasksIn = (tx: Transaction, workspaceId: string, projectId: string) =>
  Effect.gen(function* () {
    const listed = yield* tx
      .select({
        id: tasks.id,
        key: tasks.taskKey,
        parentId: tasks.parentId,
        category: tasks.stateCategory,
        milestoneId: tasks.milestoneId,
        teamId: tasks.teamId,
        targetBranch: tasks.targetBranch,
        milestoneTargetBranch: milestones.targetBranch,
        repoBindingId: sql<
          string | null
        >`coalesce(${tasks.repoBindingId}, ${teamDeliverySettings.defaultRepoBindingId})`
      })
      .from(tasks)
      .leftJoin(teamDeliverySettings, eq(teamDeliverySettings.teamId, tasks.teamId))
      .leftJoin(milestones, eq(milestones.id, tasks.milestoneId))
      .where(and(eq(tasks.missionId, projectId), eq(tasks.workspaceId, workspaceId)))
      .orderBy(asc(tasks.taskKey))

    const held = yield* awaitingEpic(tx, workspaceId, projectId, listed)

    return (yield* withTeamRepository(tx, workspaceId, listed)).map((entry): MissionTask =>
      held.has(entry.id) ? { ...entry, category: 'started' } : entry
    )
  })

/** A Task moved to a done state, and when. */
export type Closing = { readonly task: ClosedTask; readonly at: Date }

/** A Milestone or Project a transaction's Tasks closed, with the last of them to close it. */
type Closed = {
  readonly key: string
  readonly closing: Closing
  readonly milestoneId: string | undefined
  /** The Milestone whose close this is, even when the Tasks it ships are the Project's. */
  readonly closedMilestoneId: string | undefined
  readonly closesMission: boolean
}

const missionReleaseKey = ReleaseScopeProjectKind.literal

/**
 * When a revert last took out a merged change of these Tasks, which reopened them: the Milestone or Project they are
 * in releases again once they close again.
 */
const lastRevertOf = (tx: Reader, taskIds: readonly string[]) =>
  taskIds.length === 0
    ? Effect.undefined
    : Effect.map(
        tx
          .select({ revertedAt: changeRequests.revertedAt })
          .from(changeRequestTasks)
          .innerJoin(changeRequests, eq(changeRequests.id, changeRequestTasks.changeRequestId))
          .where(and(inArray(changeRequestTasks.taskId, [...taskIds]), linked, isNotNull(changeRequests.revertedAt)))
          .orderBy(desc(changeRequests.revertedAt))
          .limit(1),
        ([row]) => row?.revertedAt ?? undefined
      )

/** When each revert took out a merged change of these Tasks. */
const revertsOf = (tx: Reader, taskIds: readonly string[]) =>
  taskIds.length === 0
    ? Effect.succeed<readonly Date[]>([])
    : Effect.map(
        tx
          .select({ revertedAt: changeRequests.revertedAt })
          .from(changeRequestTasks)
          .innerJoin(changeRequests, eq(changeRequests.id, changeRequestTasks.changeRequestId))
          .where(and(inArray(changeRequestTasks.taskId, [...taskIds]), linked, isNotNull(changeRequests.revertedAt))),
        (rows): readonly Date[] => rows.flatMap(row => (row.revertedAt === null ? [] : [row.revertedAt]))
      )

/** The next patch of a full semver `version`, keeping its `v`; undefined for any other. */
const nextPatch = (version: string) => {
  const parts = /^(v?)(\d+)\.(\d+)\.(\d+)$/u.exec(version)

  return parts === null ? undefined : `${parts[1]}${parts[2]}.${parts[3]}.${Number(parts[4]) + 1}`
}

/** The first patch from `version` on that the repository has no full Release of, past `version` itself. */
const patchAfterReleased = (tx: Reader, version: string, repoBindingId: string | null) =>
  Effect.gen(function* () {
    const released =
      repoBindingId === null
        ? []
        : yield* tx
            .select({ version: releases.version })
            .from(releases)
            .where(and(eq(releases.repoBindingId, repoBindingId), eq(releases.prerelease, false)))

    const taken = new Set([version, ...released.map(row => row.version)].map(taken => taken.replace(/^v/u, '')))
    let free: string | undefined = version

    while (free !== undefined && taken.has(free.replace(/^v/u, ''))) free = nextPatch(free)

    return free ?? version
  })

/**
 * A `release.due` as a Release built before it said what closed binds it, read off what it carries now: `candidate`
 * for a Milestone that does not close its Project, and `version` from the Project's planned version, the next free
 * patch once a revert reopened a released close. Refused when it binds `version` and the Project is hidden from the
 * Run's readers, since it would then stop for a Project with no version.
 */
export const legacyReleaseDue = (tx: Reader, bound: readonly string[], data: JsonValue) =>
  Effect.gen(function* () {
    const closesMission = closesMissionOf(data)

    if (!RuntimeType.isJsonObject(data) || closesMission === undefined) return { data }

    const withCandidate =
      bound.includes('candidate') && data.candidate === undefined ? { ...data, candidate: !closesMission } : data

    if (!bound.includes('version') || data.version !== undefined) return { data: withCandidate }

    const scope = data.releaseScope

    const readable = RuntimeType.isJsonObject(scope) && RuntimeType.isString(scope.missionName)

    if (!readable)
      return {
        refusal:
          'This Release takes its version from release.due, which no longer carries one, and no Team that shipped the work may read its Project’s name; update its Kit to release it'
      }

    const version = RuntimeType.isString(scope.plannedVersion) ? scope.plannedVersion : undefined

    if (version === undefined) return { data: withCandidate }

    return {
      data: {
        ...withCandidate,
        version:
          data.reopened === true
            ? yield* patchAfterReleased(
                tx,
                version,
                RuntimeType.isString(data.repoBindingId) ? data.repoBindingId : null
              )
            : version
      }
    }
  })

/** A release's dedupe key, of its round since the last revert that reopened its scope. */
const afterRevert = (key: string, revertedAt: Date | undefined) =>
  revertedAt === undefined ? key : `${key}:after-revert:${revertedAt.toISOString()}`

const milestoneTargetOf = (tx: Reader, milestoneId: string) =>
  Effect.map(
    tx
      .select({ targetBranch: milestones.targetBranch })
      .from(milestones)
      .where(eq(milestones.id, milestoneId))
      .limit(1),
    ([row]) => row?.targetBranch ?? null
  )

/** A Milestone of the Project, in the Workspace. */
const inWorkspaceMission = (tx: Reader, workspaceId: string, projectId: string) =>
  inArray(
    milestones.missionId,
    tx
      .select({ id: missions.id })
      .from(missions)
      .where(and(eq(missions.id, projectId), eq(missions.workspaceId, workspaceId)))
  )

/**
 * Where a Release's work is, a Milestone's target branch or else its Project's, and the branch that delivers into: a
 * Milestone's into its Project's, a Project's into the repository's default branch. `released` is the branch tagged.
 */
const releaseBranches = (
  tx: Reader,
  layers: { readonly milestone: string | null } & { readonly [missionLayer]: string | null },
  repoBindingId: string | null
) =>
  Effect.gen(function* () {
    const layer = layers.milestone === null ? missionLayer : 'milestone'
    const branch = layers[layer]

    const [binding] =
      repoBindingId === null
        ? []
        : yield* tx
            .select({ defaultBranch: repoBindings.defaultTargetBranch })
            .from(repoBindings)
            .where(eq(repoBindings.id, repoBindingId))
            .limit(1)

    if (branch === null) return { released: binding?.defaultBranch, named: undefined }

    const base = binding === undefined ? undefined : deliversInto(layers, binding.defaultBranch, layer)

    return { released: branch, named: { branch, ...(base === undefined ? undefined : { base }) } }
  })

/** The Project's name and planned version, when every one of `readers` may read it. */
const missionReadBy = (tx: Reader, projectId: string, readers: readonly TeamReaderValue[]) =>
  Effect.map(
    tx
      .select({ name: missions.name, plannedVersion: missions.plannedVersion })
      .from(missions)
      .where(
        and(
          eq(missions.id, projectId),
          allRead(readers, reader => readableMission(missions.id, reader))
        )
      )
      .limit(1),
    ([row]) =>
      row === undefined
        ? undefined
        : { name: row.name, ...(row.plannedVersion === null ? undefined : { plannedVersion: row.plannedVersion }) }
  )

/** A Project as a Release's scope names it to its readers. */
type ReadMission = { readonly name: string; readonly plannedVersion?: string }

const scopedMission = (mission: ReadMission | undefined) =>
  mission === undefined
    ? undefined
    : {
        missionName: mission.name,
        ...(mission.plannedVersion === undefined ? undefined : { plannedVersion: mission.plannedVersion })
      }

const milestoneNameReadBy = (tx: Reader, readers: readonly TeamReaderValue[], milestoneId: string) =>
  Effect.map(
    tx
      .select({ name: milestones.name })
      .from(milestones)
      .where(
        and(
          eq(milestones.id, milestoneId),
          allRead(readers, reader => readableMission(milestones.missionId, reader))
        )
      )
      .limit(1),
    ([row]) => row?.name
  )

/** The shipped Tasks every one of `readers` may read, with their Outcome and labels, by key. */
const shippedTasksReadBy = (
  tx: Reader,
  readers: readonly TeamReaderValue[],
  shipped: readonly { readonly id: string }[]
) =>
  Effect.map(
    tx
      .select({
        id: tasks.id,
        key: tasks.taskKey,
        title: tasks.title,
        type: taskTypeOfTask,
        labels: taskLabelNames
      })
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
      .orderBy(asc(tasks.taskKey)),
    rows =>
      rows.map(({ type, labels, ...task }) => ({
        ...task,
        ...(type?.outcome == null ? undefined : { outcome: type.outcome }),
        labels
      }))
  )

const releasesOfMission = (tx: Transaction, projectId: string, closings: readonly Closing[]) =>
  Effect.gen(function* () {
    const none: readonly Event[] = []
    const workspaceId = closings[0]?.task.workspaceId

    if (workspaceId === undefined) return none

    const [project] = yield* tx
      .select({
        version: missions.plannedVersion,
        trigger: missions.releaseTrigger,
        targetBranch: missions.targetBranch,
        gateTaskId: missions.gateTaskId
      })
      .from(missions)
      .where(and(eq(missions.id, projectId), eq(missions.workspaceId, workspaceId)))

    if (project === undefined) return none

    const missionVersion = project.version === null ? undefined : releaseVersion(project.version)

    const workspace = yield* workspaceTrigger(tx, workspaceId)
    const releasing: { readonly closing: Closing; readonly trigger: ResolvedReleaseTrigger }[] = []
    const triggerOf = new Map<Closing, ResolvedReleaseTrigger>()

    for (const closing of closings) {
      const trigger = resolveReleaseTrigger({
        [missionLayer]: project.trigger,
        team: yield* teamTrigger(tx, workspaceId, closing.task.teamId),
        workspace
      })

      // The others start a Release off its merges, or none.
      if (trigger.trigger !== 'milestone' && trigger.trigger !== ReleaseScopeProjectKind.literal) continue

      releasing.push({ closing, trigger })
      triggerOf.set(closing, trigger)
    }

    const last = releasing.at(-1)

    if (last === undefined) return none

    yield* lockReleaseAdmission(tx, workspaceId)

    const inMission = yield* missionTasksIn(tx, workspaceId, projectId)

    const inMilestone = (milestoneId: string | undefined) =>
      inMission.filter(entry => milestoneId !== undefined && entry.milestoneId === milestoneId)

    const completed = (entries: readonly MissionTask[]) => entries.filter(entry => entry.category === 'completed')

    // The gate Task proves the released work, so the Release that ships it does not wait for it.
    const closesMission = closesScope(
      inMission.filter(entry => entry.id !== project.gateTaskId).map(entry => entry.category)
    )

    // Each Milestone once, where its last Task closed it, so the last to close releases with the Project's close.
    const closedMilestones = new Map<string, Closing>()

    for (const { closing, trigger } of releasing) {
      const milestoneId = closing.task.milestoneId

      if (trigger.trigger !== 'milestone' || milestoneId === undefined) continue

      if (!closesScope(inMilestone(milestoneId).map(entry => entry.category))) continue

      closedMilestones.delete(milestoneId)
      closedMilestones.set(milestoneId, closing)
    }

    const ordered = [...closedMilestones]
    const finalMilestone = closesMission ? ordered.at(-1) : undefined

    const closed: readonly Closed[] = [
      ...ordered.flatMap(([milestoneId, closing]) =>
        closing === finalMilestone?.[1]
          ? []
          : [
              {
                key: `milestone:${milestoneId}`,
                closing,
                milestoneId,
                closedMilestoneId: milestoneId,
                closesMission: false
              }
            ]
      ),
      ...(closesMission
        ? [
            {
              key: missionReleaseKey,
              closing: finalMilestone?.[1] ?? last.closing,
              milestoneId: finalMilestone?.[0],
              closedMilestoneId: finalMilestone?.[0] ?? last.closing.task.milestoneId,
              closesMission: true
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

    const due: Event[] = []

    const firedIn = (scopeKey: string, ...keys: readonly string[]) =>
      Effect.map(
        tx
          .select({ id: events.id })
          .from(events)
          .where(
            and(
              eq(events.workspaceId, workspaceId),
              eq(events.dedupeScope, scopeKey),
              inArray(
                events.dedupeKeyDigest,
                keys.map(key => canonicalSha256(key))
              )
            )
          )
          .limit(1),
        rows => rows.length > 0
      )

    const together = yield* releasesTogether(tx, workspaceId, projectId)

    // Each round of the Project's close: the first, and one after each revert that reopened it.
    const missionRounds = [
      missionReleaseKey,
      ...(yield* revertsOf(
        tx,
        inMission.map(entry => entry.id)
      )).map(at => afterRevert(missionReleaseKey, at))
    ]

    const missionKey = afterRevert(
      missionReleaseKey,
      yield* lastRevertOf(
        tx,
        inMission.map(entry => entry.id)
      )
    )

    for (const { key: scopeRelease, closing, milestoneId, closedMilestoneId, closesMission: atClose } of closed) {
      const closesAtClose = yield* releaseDueClosesMission(atClose)
      const ofScope = completed(atClose ? inMission : inMilestone(milestoneId))

      const milestoneReverted = atClose
        ? undefined
        : yield* lastRevertOf(
            tx,
            inMilestone(milestoneId).map(entry => entry.id)
          )

      const key = atClose ? missionKey : afterRevert(scopeRelease, milestoneReverted)

      // A Milestone a revert reopened reopened its Project too; one reopened otherwise releases nothing once any round of
      // the Project's close was released.
      const versionKeys = atClose
        ? [missionKey]
        : milestoneReverted === undefined
          ? missionRounds
          : [afterRevert(missionReleaseKey, milestoneReverted)]

      const releasing: {
        readonly repoBindingId: string | null
        readonly shipped: readonly MissionTask[]
        readonly asMilestone: boolean
        readonly named: Effect.Success<ReturnType<typeof releaseBranches>>['named']
        readonly reopened: boolean
      }[] = []

      for (const [repoBindingId, ofRepository] of byRepository(ofScope)) {
        const ofMilestone = completed(inMilestone(milestoneId)).filter(entry => entry.repoBindingId === repoBindingId)
        const milestoneInRepository = milestoneId !== undefined && ofMilestone.length > 0
        const scopeKey = releaseScopeKey(projectId, repoBindingId)

        const fired = (...dedupeKeys: readonly string[]) =>
          Effect.map(
            Effect.all([firedIn(scopeKey, ...dedupeKeys), firedIn(releaseSetScopeKey(projectId), ...dedupeKeys)]),
            ([alone, together]) => alone || together
          )

        // Once the Project's close is released, a Milestone reopened and closed again releases nothing more.
        if (yield* fired(key, ...versionKeys)) continue

        // A revert reopened what closes again after a round of the Project's close was released here, or Release now
        // already cut the Project's version.
        const reopened = (yield* fired(...missionRounds)) || (yield* versionMovedOn(tx, missionVersion, repoBindingId))

        // The Project's close tags the Project's branch, even when its last Milestone closes it.
        const branches = yield* releaseBranches(
          tx,
          {
            milestone: milestoneInRepository && !atClose ? yield* milestoneTargetOf(tx, milestoneId) : null,
            [missionLayer]: project.targetBranch
          },
          repoBindingId
        )

        const released = yield* releasedTasksOn(tx, {
          workspaceId,
          projectId,
          repoBindingId,
          branch: branches.released,
          version: missionVersion
        })

        // A Task with its own target branch ships there, unless it is this branch or its Milestone's, which delivers here.
        const ships = (entry: MissionTask) =>
          !released.has(entry.id) &&
          (entry.targetBranch === null ||
            entry.targetBranch === branches.released ||
            entry.targetBranch === entry.milestoneTargetBranch)

        const shippedOfMilestone = ofMilestone.filter(ships)

        // The Project's close ships the whole Project here when its last Milestone ships nothing here.
        const asMilestone = milestoneInRepository && (shippedOfMilestone.length > 0 || !atClose)
        // The Milestone that closes the Project ships the Project's Tasks in no Milestone with its own.
        const inNoMilestone = atClose ? ofRepository.filter(entry => entry.milestoneId === null && ships(entry)) : []
        const shipped = asMilestone ? [...shippedOfMilestone, ...inNoMilestone] : ofRepository.filter(ships)

        if (shipped.length === 0) continue

        releasing.push({ repoBindingId, shipped, asMilestone, named: branches.named, reopened })
      }

      // The first Team whose readers may all see the Project, else the first, which names it to no one.
      const teamFor = (shipped: readonly MissionTask[], options?: { readonly gatedFirst: boolean }) =>
        Effect.gen(function* () {
          const teams = teamsOf(closing.task, shipped)

          // One set asks once for every repository: a gated Team's repository waits for a person, as it would alone.
          const gated =
            options?.gatedFirst === true
              ? yield* Effect.filter(teams, teamId =>
                  Effect.map(teamDelivery(tx, { teamId, workspaceId }), delivery => delivery !== 'auto')
                )
              : []

          const candidates = gated.length > 0 ? gated : teams

          for (const candidate of candidates) {
            const project = yield* missionReadBy(tx, projectId, yield* readersOfTeam(candidate))

            if (project !== undefined) return { teamId: candidate, project }
          }

          return candidates[0] === undefined ? undefined : { teamId: candidates[0], project: undefined }
        })

      const scopeFor = (
        readers: readonly TeamReaderValue[],
        project: ReadMission | undefined,
        asMilestone: boolean,
        shipped: readonly MissionTask[]
      ) =>
        Effect.gen(function* () {
          const milestone = asMilestone ? milestoneId : undefined
          const milestoneName = milestone === undefined ? undefined : yield* milestoneNameReadBy(tx, readers, milestone)

          const scope: ReleaseScope = {
            kind: asMilestone ? 'milestone' : ReleaseScopeProjectKind.literal,
            missionId: projectId,
            ...scopedMission(project),
            ...(milestone === undefined ? undefined : { milestoneId: milestone }),
            ...(milestoneName === undefined ? undefined : { milestoneName }),
            tasks: yield* shippedTasksReadBy(tx, readers, shipped)
          }

          return scope
        })

      const releaseWhen = triggerOf.get(closing) ?? last.trigger

      const closedAs = (reopened: boolean) => ({
        ...(closedMilestoneId === undefined ? undefined : { milestoneId: closedMilestoneId }),
        ...closesAtClose,
        ...(reopened ? { reopened: true } : undefined)
      })

      const inRepository = releasing.flatMap(entry =>
        entry.repoBindingId === null ? [] : [{ ...entry, repoBindingId: entry.repoBindingId }]
      )

      const everyShipped = inRepository.flatMap(entry => entry.shipped)

      const setTeam =
        together && inRepository.length > 0 ? yield* teamFor(everyShipped, { gatedFirst: true }) : undefined

      // Dispatch refuses release-set in a Team that turned its clause off: its repositories then release by themselves.
      const team =
        setTeam !== undefined &&
        (yield* whenClausesOff(tx, { workspaceId, teamId: setTeam.teamId }))(releaseSetLoop, releaseSetWhen) ===
          undefined
          ? setTeam
          : undefined

      if (team !== undefined) {
        const readers = yield* readersOfTeam(team.teamId)
        const repositories: JsonValue[] = []

        for (const entry of inRepository) {
          repositories.push({
            repoBindingId: entry.repoBindingId,
            ...(yield* repositoryNameOf(tx, entry.repoBindingId)),
            releaseScope: yield* scopeFor(readers, team.project, entry.asMilestone, entry.shipped),
            ...(entry.named === undefined ? undefined : { branch: entry.named.branch }),
            ...closesAtClose,
            ...(entry.reopened ? { reopened: true } : undefined)
          })
        }

        due.push(
          dueEvent(
            closing.task,
            { projectId, teamId: team.teamId, scopeKey: releaseSetScopeKey(projectId) },
            closing.at,
            key,
            {
              ...(yield* releaseDueMissionId(projectId)),
              ...closedAs(inRepository.some(entry => entry.reopened)),
              releaseSet: true,
              releaseWhen,
              releaseScope: yield* scopeFor(
                readers,
                team.project,
                inRepository.every(entry => entry.asMilestone),
                everyShipped
              ),
              repositories
            }
          )
        )
      }

      // Tasks in no repository release by themselves even in a set, which names repositories only.
      const alone = team === undefined ? releasing : releasing.filter(entry => entry.repoBindingId === null)

      for (const { repoBindingId, shipped, asMilestone, named, reopened } of alone) {
        const team = yield* teamFor(shipped)

        if (team === undefined) continue

        const readers = yield* readersOfTeam(team.teamId)

        due.push(
          dueEvent(
            closing.task,
            { projectId, teamId: team.teamId, scopeKey: releaseScopeKey(projectId, repoBindingId) },
            closing.at,
            key,
            {
              ...(yield* releaseDueMissionId(projectId)),
              ...closedAs(reopened),
              releaseScope: yield* scopeFor(readers, team.project, asMilestone, shipped),
              releaseWhen,
              ...(repoBindingId === null ? undefined : { repoBindingId }),
              ...named
            }
          )
        )
      }
    }

    return due
  })

/** The Team a Project's Release runs in: the first of `teamIds` whose readers may all see the Project, else the first. */
export const releaseTeamOf = (tx: Reader, projectId: string, teamIds: readonly string[]) =>
  Effect.gen(function* () {
    const candidates = [...new Set(teamIds)]

    for (const candidate of candidates) {
      const project = yield* missionReadBy(tx, projectId, yield* readersOf(tx, candidate))

      if (project !== undefined) return { teamId: candidate, project }
    }

    return { teamId: candidates[0], project: undefined }
  })

/** Serialises the admission of a Workspace's Releases, the closings' and Release now's, until the transaction ends. */
export const lockReleaseAdmission = (tx: Transaction, workspaceId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${releaseLockKey(workspaceId)}, 0))`)

/** How many delivering branches deep a merge is followed to the branch a Release tags. */
const deliveryDepth = 4

type Delivery = Pick<typeof changeRequests.$inferSelect, 'id' | 'mergedAt' | 'mergeRevision'>

/**
 * For a merge into `target`: undefined when its work has not reached `branch`, else the ChangeRequests into `branch`
 * that delivered it there, none when it merged there itself. A fork's ChangeRequest delivers nothing.
 */
export const deliveriesOnto = (
  tx: Reader,
  repository: { readonly workspaceId: string; readonly repoBindingId: string; readonly branch: string },
  targets: readonly string[]
) =>
  Effect.gen(function* () {
    const edges: (Delivery & { readonly source: string; readonly target: string })[] = []

    const seen = new Set([repository.branch])
    let frontier = [...new Set(targets)].filter(target => !seen.has(target))

    for (let depth = 0; depth < deliveryDepth && frontier.length > 0; depth++) {
      for (const source of frontier) seen.add(source)

      const found = yield* tx
        .select({
          id: changeRequests.id,
          source: changeRequests.sourceBranch,
          target: changeRequests.targetBranch,
          mergedAt: changeRequests.mergedAt,
          mergeRevision: changeRequests.mergeRevision
        })
        .from(changeRequests)
        .where(
          and(
            eq(changeRequests.workspaceId, repository.workspaceId),
            eq(changeRequests.repoBindingId, repository.repoBindingId),
            eq(changeRequests.status, 'merged'),
            isNull(changeRequests.revertedAt),
            inArray(changeRequests.sourceBranch, frontier),
            sql`coalesce((${changeRequests.providerMetadataJson} ->> 'forked')::boolean, false) = false`
          )
        )

      edges.push(...found)
      frontier = [...new Set(found.map(edge => edge.target))].filter(target => !seen.has(target))
    }

    // A null time, which the forge never gave, counts as any.
    const until = (at: Date | null, limit: Date | null) => limit === null || at === null || at <= limit

    const deliveries = (
      target: string,
      mergedAt: Date | null,
      through: ReadonlySet<string>
    ): Delivery[] | undefined => {
      if (target === repository.branch) return []

      if (through.has(target)) return undefined

      const onward = new Set([...through, target])
      let found: Delivery[] | undefined

      for (const edge of edges) {
        if (edge.source !== target || !until(mergedAt, edge.mergedAt)) continue

        const reached = edge.target === repository.branch ? [edge] : deliveries(edge.target, edge.mergedAt, onward)

        if (reached !== undefined) found = [...(found ?? []), ...reached]
      }

      return found
    }

    return (target: string, mergedAt: Date | null) => deliveries(target, mergedAt, new Set())
  })

/**
 * The merges in a repository that deliver Tasks of `missionIds`, by Task key; with a `reader`, only those whose Task
 * and ChangeRequest it may see.
 */
const mergesOfMissions = (
  tx: Reader,
  repository: { readonly workspaceId: string; readonly repoBindingId: string },
  missionIds: readonly string[],
  reader?: TeamReaderValue
) =>
  tx
    .select({
      missionId: tasks.missionId,
      task: {
        id: tasks.id,
        key: tasks.taskKey,
        title: tasks.title,
        milestoneId: tasks.milestoneId,
        teamId: tasks.teamId,
        category: tasks.stateCategory
      },
      changeRequest: {
        id: changeRequests.id,
        teamId: changeRequests.teamId,
        provider: changeRequests.provider,
        number: changeRequests.externalId,
        title: changeRequests.title,
        url: changeRequests.url,
        targetBranch: changeRequests.targetBranch,
        mergeRevision: changeRequests.mergeRevision,
        mergedAt: changeRequests.mergedAt
      }
    })
    .from(changeRequestTasks)
    .innerJoin(changeRequests, eq(changeRequests.id, changeRequestTasks.changeRequestId))
    .innerJoin(tasks, eq(tasks.id, changeRequestTasks.taskId))
    .where(
      and(
        linked,
        inArray(tasks.missionId, [...missionIds]),
        eq(tasks.workspaceId, repository.workspaceId),
        eq(changeRequests.workspaceId, repository.workspaceId),
        eq(changeRequests.repoBindingId, repository.repoBindingId),
        eq(changeRequests.status, 'merged'),
        isNull(changeRequests.revertedAt),
        ...(reader === undefined
          ? []
          : [readableTeam(tasks.teamId, reader), readableTeam(changeRequests.teamId, reader)])
      )
    )
    .orderBy(asc(tasks.taskKey), asc(changeRequests.id))

type MissionMerge = Effect.Success<ReturnType<typeof mergesOfMissions>>[number]

/** Those of `rows` whose work reached `branch`, each with the merge revisions that delivered it there. */
const mergesOnto = (
  tx: Reader,
  repository: { readonly workspaceId: string; readonly repoBindingId: string; readonly branch: string },
  rows: readonly MissionMerge[]
) =>
  Effect.gen(function* () {
    const deliveries = yield* deliveriesOnto(
      tx,
      repository,
      rows.map(row => row.changeRequest.targetBranch)
    )

    return rows.flatMap(row => {
      const deliveredBy = deliveries(row.changeRequest.targetBranch, row.changeRequest.mergedAt)

      return deliveredBy === undefined
        ? []
        : [{ ...row, deliveredBy: deliveredBy.flatMap(({ mergeRevision }) => mergeRevision ?? []) }]
    })
  })

/**
 * Merges into `branch`, or into a branch delivered into it after them, by Task key; with a `reader`, only those whose
 * Task and ChangeRequest it may see.
 */
export const missionMergesOn = (
  tx: Reader,
  repository: {
    readonly workspaceId: string
    readonly projectId: string
    readonly repoBindingId: string
    readonly branch: string
  },
  reader?: TeamReaderValue
) =>
  Effect.flatMap(mergesOfMissions(tx, repository, [repository.projectId], reader), rows =>
    mergesOnto(tx, repository, rows)
  )

/**
 * The release trigger of a Mission's work merged into `branch`, and the scope it was resolved in: the Team is that of
 * the Task merged there last, as a Mission's close releases under. Undefined when none of its work reached the branch.
 */
export const missionBranchTriggerIn = (
  tx: Reader,
  repository: {
    readonly workspaceId: string
    readonly projectId: string
    readonly repoBindingId: string
    readonly branch: string
  },
  reader?: TeamReaderValue
) =>
  Effect.gen(function* () {
    const merges = yield* missionMergesOn(tx, repository, reader)
    const mergedAt = (merge: (typeof merges)[number]) => merge.changeRequest.mergedAt?.getTime() ?? 0
    const last = merges.toSorted((one, other) => mergedAt(one) - mergedAt(other)).at(-1)

    if (last === undefined) return undefined

    const scope = {
      workspaceId: repository.workspaceId,
      teamId: last.task.teamId ?? undefined,
      projectId: repository.projectId
    }

    return { ...scope, trigger: yield* resolveReleaseTriggerIn(tx, scope) }
  })

export const repositoriesMergedIn = (tx: Transaction, workspaceId: string, projectId: string) =>
  Effect.map(
    tx
      .selectDistinct({ repoBindingId: changeRequests.repoBindingId })
      .from(changeRequestTasks)
      .innerJoin(changeRequests, eq(changeRequests.id, changeRequestTasks.changeRequestId))
      .innerJoin(tasks, eq(tasks.id, changeRequestTasks.taskId))
      .where(
        and(
          linked,
          eq(tasks.missionId, projectId),
          eq(tasks.workspaceId, workspaceId),
          eq(changeRequests.workspaceId, workspaceId),
          eq(changeRequests.status, 'merged')
        )
      ),
    rows => rows.map(row => row.repoBindingId)
  )

/** The revisions a ChangeRequest's merge leaves in a Release: its own, else, squashed or rebased, its delivery's. */
export const mergeRevisionsOf = (row: {
  readonly changeRequest: { readonly mergeRevision: string | null }
  readonly deliveredBy: readonly string[]
}) => [...(row.changeRequest.mergeRevision === null ? [] : [row.changeRequest.mergeRevision]), ...row.deliveredBy]

/** Which of `revisions` a full Release of the repository holds, of those Releases only when `releaseIds` is given. */
export const releasedRevisionsIn = (
  tx: Transaction,
  repoBindingId: string,
  revisions: readonly string[],
  releaseIds?: readonly string[]
) =>
  Effect.gen(function* () {
    const wanted = [...new Set(revisions)]

    if (wanted.length === 0 || releaseIds?.length === 0) return new Set<string>()

    const rows = yield* tx
      .selectDistinct({ revision: releaseCommits.revision })
      .from(releaseCommits)
      .innerJoin(releases, eq(releases.id, releaseCommits.releaseId))
      .where(
        and(
          eq(releases.repoBindingId, repoBindingId),
          eq(releases.prerelease, false),
          inArray(releaseCommits.revision, wanted),
          ...(releaseIds === undefined ? [] : [inArray(releases.id, [...releaseIds])])
        )
      )

    return new Set(rows.map(row => row.revision))
  })

/** The full Releases of the repository in `version`'s line: the same major and minor, at or past its patch. */
const releasesOfLine = (tx: Reader, version: string, repoBindingId: string) =>
  Effect.gen(function* () {
    const parse = (value: string) => /^v?(\d+)\.(\d+)\.(\d+)$/u.exec(value)
    const line = parse(version)

    if (line === null) return []

    const rows = yield* tx
      .select({ id: releases.id, version: releases.version })
      .from(releases)
      .where(and(eq(releases.repoBindingId, repoBindingId), eq(releases.prerelease, false)))

    return rows
      .filter(row => {
        const parts = parse(row.version)

        return parts !== null && parts[1] === line[1] && parts[2] === line[2] && Number(parts[3]) >= Number(line[3])
      })
      .map(row => row.id)
  })

/** The full Releases of the repository a release-role Run of the Project cut, whatever their version. */
const releasesCutForMission = (tx: Reader, projectId: string, repoBindingId: string) =>
  Effect.map(
    tx
      .select({ id: releases.id })
      .from(releases)
      .innerJoin(runs, eq(runs.id, releases.runId))
      .where(
        and(
          eq(releases.repoBindingId, repoBindingId),
          eq(releases.prerelease, false),
          eq(runs.role, 'release'),
          sql`${runs.inputJson} -> 'releaseScope' ->> ${sql.raw(`'${ReleaseScopeProjectIdKey}'`)} = ${projectId}`
        )
      ),
    rows => rows.map(row => row.id)
  )

/** The Project's Tasks whose every merge on `branch` is in a full Release of its version line or its own Release Runs. */
const releasedTasksOn = (
  tx: Transaction,
  repository: {
    readonly workspaceId: string
    readonly projectId: string
    readonly repoBindingId: string | null
    readonly branch: string | undefined
    readonly version: string | undefined
  }
) =>
  Effect.gen(function* () {
    const { repoBindingId, branch, version } = repository

    if (repoBindingId === null || branch === undefined) return new Set<string>()

    const merged = yield* missionMergesOn(tx, { ...repository, repoBindingId, branch })
    // Another Project's Release may hold this Project's merges without releasing the Project.
    const ofLine = version === undefined ? [] : yield* releasesOfLine(tx, version, repoBindingId)
    const cut = yield* releasesCutForMission(tx, repository.projectId, repoBindingId)
    const ofMission = [...new Set([...ofLine, ...cut])]
    const inRelease = yield* releasedRevisionsIn(tx, repoBindingId, merged.flatMap(mergeRevisionsOf), ofMission)
    const isReleased = (row: (typeof merged)[number]) => mergeRevisionsOf(row).some(revision => inRelease.has(revision))
    const waiting = new Set(merged.filter(row => !isReleased(row)).map(row => row.task.id))

    return new Set(merged.filter(row => isReleased(row) && !waiting.has(row.task.id)).map(row => row.task.id))
  })

/** Whether a full Release of the Project's version is out in the repository, so its next Release cuts a later patch. */
const versionMovedOn = (tx: Reader, version: string | undefined, repoBindingId: string | null) =>
  version === undefined || repoBindingId === null
    ? Effect.succeed(false)
    : Effect.map(freeMissionVersion(tx, version, repoBindingId), free => free !== version)

/** The Project's version, else, once a full Release of it is out, the first patch after it with no full Release. */
export const freeMissionVersion = (tx: Reader, version: string, repoBindingId: string | null) =>
  Effect.gen(function* () {
    const released =
      repoBindingId === null
        ? []
        : yield* tx
            .select({ id: releases.id })
            .from(releases)
            .where(
              and(
                eq(releases.repoBindingId, repoBindingId),
                eq(releases.prerelease, false),
                inArray(releases.version, [version.replace(/^v/u, ''), `v${version.replace(/^v/u, '')}`])
              )
            )
            .limit(1)

    return released.length === 0 ? version : yield* patchAfterReleased(tx, version, repoBindingId)
  })

/** What Release now releases in one repository: the `release.due` Event it acts on, or none when no Team can run it. */
export type ReleaseNowDue = {
  readonly repoBindingId: string
  readonly teamId?: string | undefined
  readonly kind: 'milestone' | typeof ReleaseScopeProjectKind.Type
  readonly milestoneId?: string | undefined
  readonly milestoneName?: string | undefined
  /** The branch it tags, and the one that branch delivers into. */
  readonly branch?: string | undefined
  readonly base?: string | undefined
  readonly version?: string | undefined
  readonly candidate: boolean
  readonly tasks: ReleaseScope['tasks']
  /** The Team of each Task it ships, by id. */
  readonly taskTeams: ReadonlyMap<string, string>
  readonly event?: Event | undefined
}

/** The Tasks Release now ships of `merged`, given the merge revisions already `released`, by key. */
const shippedNow = (merged: Effect.Success<ReturnType<typeof mergesOnto>>, released: ReadonlySet<string>) => [
  ...new Map(
    merged
      .filter(
        row =>
          !['canceled', 'duplicate'].includes(row.task.category) &&
          !mergeRevisionsOf(row).some(revision => released.has(revision))
      )
      .map(row => [row.task.id, row.task])
  ).values()
]

/**
 * Per Mission of `missionIds` whose work Release now would ship from the repository, the Team `releaseNowDue` releases
 * it in, or undefined where only `releaseNowDue` can tell: no Team whose Tasks ship may all see the Mission.
 */
export const releaseNowTeams = (
  tx: Transaction,
  repository: { readonly workspaceId: string; readonly repoBindingId: string },
  missionIds: readonly string[]
) =>
  Effect.gen(function* () {
    const { workspaceId, repoBindingId } = repository
    const releaseTeams = new Map<string, string | undefined>()

    if (missionIds.length === 0) return releaseTeams

    const listed = yield* tx
      .select({ id: missions.id, targetBranch: missions.targetBranch })
      .from(missions)
      .where(and(inArray(missions.id, [...missionIds]), eq(missions.workspaceId, workspaceId)))

    const rows = yield* mergesOfMissions(tx, repository, missionIds)
    const merged: Effect.Success<ReturnType<typeof mergesOnto>>[number][] = []

    for (const targetBranch of new Set(listed.map(mission => mission.targetBranch))) {
      const { released: branch } = yield* releaseBranches(
        tx,
        { milestone: null, [missionLayer]: targetBranch },
        repoBindingId
      )

      if (branch === undefined) continue

      const releasing = new Set(listed.flatMap(row => (row.targetBranch === targetBranch ? [row.id] : [])))

      merged.push(
        ...(yield* mergesOnto(
          tx,
          { ...repository, branch },
          rows.filter(row => row.missionId !== null && releasing.has(row.missionId))
        ))
      )
    }

    const released = yield* releasedRevisionsIn(tx, repoBindingId, merged.flatMap(mergeRevisionsOf))
    const shippingTeams = new Map<string, readonly string[]>()

    for (const missionId of missionIds) {
      const shipped = shippedNow(
        merged.filter(row => row.missionId === missionId),
        released
      )

      if (shipped.length > 0) shippingTeams.set(missionId, [...new Set(shipped.map(entry => entry.teamId))])
    }

    const readIn = new Map<string, ReadonlySet<string>>()

    for (const teamId of new Set([...shippingTeams.values()].flat())) {
      const readers = yield* readersOf(tx, teamId)

      const readable = yield* tx
        .select({ id: missions.id })
        .from(missions)
        .where(
          and(
            inArray(missions.id, [...shippingTeams.keys()]),
            allRead(readers, reader => readableMission(missions.id, reader))
          )
        )

      readIn.set(teamId, new Set(readable.map(row => row.id)))
    }

    for (const [missionId, teamIds] of shippingTeams)
      releaseTeams.set(
        missionId,
        teamIds.find(teamId => readIn.get(teamId)?.has(missionId) === true)
      )

    return releaseTeams
  })

/** What Release now releases in each repository, under any release trigger, open or closed. */
export const releaseNowDue = (
  tx: Transaction,
  request: {
    readonly workspaceId: string
    readonly projectId: string
    readonly milestoneId?: string | undefined
    readonly repoBindingIds?: readonly string[] | undefined
    readonly at: Date
    readonly key: string
  }
) =>
  Effect.gen(function* () {
    const { workspaceId, projectId, milestoneId } = request

    // Not a viewer's read: the planned version decides the version only; missionReadBy shows it.
    const [project] = yield* tx
      .select({
        version: missions.plannedVersion,
        trigger: missions.releaseTrigger,
        targetBranch: missions.targetBranch
      })
      .from(missions)
      .where(and(eq(missions.id, projectId), eq(missions.workspaceId, workspaceId)))

    if (project === undefined) return yield* new ApplicationNotFoundError('Project not found')

    const [milestone] =
      milestoneId === undefined
        ? [undefined]
        : yield* tx
            .select({ targetBranch: milestones.targetBranch })
            .from(milestones)
            .where(and(eq(milestones.id, milestoneId), eq(milestones.missionId, projectId)))
            .limit(1)

    if (milestoneId !== undefined && milestone === undefined)
      return yield* new ApplicationNotFoundError('Milestone not found')

    const kind = milestoneId === undefined ? ReleaseScopeProjectKind.literal : 'milestone'

    const inScope = (entry: { readonly milestoneId: string | null }) =>
      milestoneId === undefined || entry.milestoneId === milestoneId

    const inMission = yield* missionTasksIn(tx, workspaceId, projectId)
    const workspace = yield* workspaceTrigger(tx, workspaceId)
    const missionVersion = project.version === null ? undefined : releaseVersion(project.version)
    const due: ReleaseNowDue[] = []

    const repositories = request.repoBindingIds ?? (yield* repositoriesMergedIn(tx, workspaceId, projectId))

    for (const repoBindingId of new Set(repositories)) {
      const branches = yield* releaseBranches(
        tx,
        { milestone: milestone?.targetBranch ?? null, [missionLayer]: project.targetBranch },
        repoBindingId
      )

      const merged =
        branches.released === undefined
          ? []
          : yield* missionMergesOn(tx, { workspaceId, projectId, repoBindingId, branch: branches.released })

      const released = yield* releasedRevisionsIn(tx, repoBindingId, merged.flatMap(mergeRevisionsOf))

      const shipped = shippedNow(
        merged.filter(row => inScope(row.task)),
        released
      )

      const { teamId, project: readMission } = yield* releaseTeamOf(tx, projectId, [
        ...shipped.map(entry => entry.teamId),
        ...inMission.flatMap(entry => (inScope(entry) && entry.repoBindingId === repoBindingId ? [entry.teamId] : []))
      ])

      const readers = teamId === undefined ? [] : yield* readersOf(tx, teamId)

      const milestoneName =
        milestoneId === undefined || teamId === undefined
          ? undefined
          : yield* milestoneNameReadBy(tx, readers, milestoneId)

      const version =
        missionVersion === undefined ? undefined : yield* freeMissionVersion(tx, missionVersion, repoBindingId)

      const shippedTasks =
        teamId === undefined || shipped.length === 0 ? [] : yield* shippedTasksReadBy(tx, readers, shipped)

      const planned = {
        repoBindingId,
        teamId,
        kind,
        milestoneId,
        milestoneName,
        branch: branches.released,
        base: branches.named?.base,
        version,
        candidate: kind === 'milestone',
        tasks: shippedTasks,
        taskTeams: new Map(shipped.map(entry => [entry.id, entry.teamId]))
      } satisfies ReleaseNowDue

      if (teamId === undefined) {
        due.push(planned)
        continue
      }

      const scope: ReleaseScope = {
        kind,
        missionId: projectId,
        ...scopedMission(readMission),
        ...(milestoneId === undefined ? undefined : { milestoneId }),
        ...(milestoneName === undefined ? undefined : { milestoneName }),
        tasks: shippedTasks
      }

      const releaseWhen = resolveReleaseTrigger({
        [missionLayer]: project.trigger,
        team: yield* teamTrigger(tx, workspaceId, teamId),
        workspace
      })

      due.push({
        ...planned,
        event: dueEvent(
          { workspaceId },
          { projectId, teamId, scopeKey: releaseNowScopeKey(projectId, repoBindingId) },
          request.at,
          request.key,
          {
            ...(yield* releaseDueMissionId(projectId)),
            ...(milestoneId === undefined ? undefined : { milestoneId }),
            ...(yield* releaseDueClosesMission(kind === ReleaseScopeProjectKind.literal)),
            releaseScope: scope,
            releaseWhen,
            repoBindingId,
            ...(version === undefined || version === missionVersion ? undefined : { reopened: true }),
            ...branches.named,
            ...(version === undefined ? undefined : { version, candidate: kind === 'milestone' })
          }
        )
      })
    }

    return due
  })

/** The `release.due` Event that continues a Release Run of the Project: the scope, branch and version it had. */
export const releaseNowContinuing = (
  tx: Transaction,
  request: {
    readonly workspaceId: string
    readonly projectId: string
    readonly teamId: string
    readonly repoBindingId: string
    readonly input: { readonly [field: string]: JsonValue }
    readonly at: Date
    readonly key: string
  }
) =>
  Effect.gen(function* () {
    const { workspaceId, projectId, teamId, repoBindingId, input } = request

    const releaseWhen = yield* resolveReleaseTriggerIn(tx, { workspaceId, teamId, projectId })

    const carried = Object.fromEntries(
      (['releaseScope', 'reopened', 'branch', 'base', 'version', 'candidate'] as const).flatMap(field =>
        input[field] === undefined ? [] : [[field, input[field]]]
      )
    )

    const scope = RuntimeType.isJsonObject(input.releaseScope) ? input.releaseScope : undefined
    const milestoneId = RuntimeType.isString(scope?.milestoneId) ? scope.milestoneId : undefined

    // The shipped Kit's When Clauses filter on closesProject, so it says what the continued Run released.
    const closesMission =
      closesMissionOf(input) ?? (scope?.kind === ReleaseScopeProjectKind.literal || input.candidate === false)

    return dueEvent(
      { workspaceId },
      { projectId, teamId, scopeKey: releaseNowScopeKey(projectId, repoBindingId) },
      request.at,
      request.key,
      {
        ...(yield* releaseDueMissionId(projectId)),
        ...(milestoneId === undefined ? undefined : { milestoneId }),
        ...(yield* releaseDueClosesMission(closesMission)),
        releaseWhen,
        repoBindingId,
        ...carried
      }
    )
  })

/**
 * The `release.due` Events a transaction's Tasks record as they close their Milestones or Projects under that trigger:
 * one per repository the scope's completed Tasks are in (the Task's own, else its Team's default, else the one a
 * Release Run's admission picks for its Team), once per Milestone and once per Project. Each says what closed: the
 * Project, the Milestone when one closed, `closesProject`, the repository and the Tasks it ships; the version is the
 * Release's Version Scheme's to pick. A Milestone's release with a target branch names it as `branch`, where its work
 * is, else the Project's; and, when the Event names the repository, the branch that delivers into as `base`: the
 * Project's for a Milestone's, else the default branch. A Task whose own target branch is neither that branch nor its
 * Milestone's is left out. Milestones closed together each release, and the last of them to close its Project releases
 * with `closesProject`, as does a Project with no Milestones, and its Tasks in no Milestone ship then.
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
        ...(yield* releasesOfMission(
          tx,
          projectId,
          done.filter(closing => closing.task.projectId === projectId)
        ))
      )

    return due
  })

const settingOf = (
  tx: Reader,
  scope: {
    readonly workspaceId: string
    readonly teamId?: string | undefined
    readonly projectId?: string | undefined
  },
  trigger: ReleaseTrigger | null,
  resolved?: ResolvedReleaseTrigger
): Effect.Effect<ReleaseTriggerSetting, Error> =>
  Effect.gen(function* () {
    return {
      trigger,
      ...(resolved === undefined ? undefined : { resolved }),
      ...(resolved?.trigger === 'drain'
        ? { maxWaitMinutes: yield* drainMaxWaitMinutesIn(tx, scope, resolved.layer) }
        : undefined)
    }
  })

/** Each layer's release trigger, read and set; a Project's own resolves with the Team's when a Team is named. */
export class ReleaseTriggers extends Context.Service<
  ReleaseTriggers,
  {
    readonly workspace: (workspaceId: string) => Effect.Effect<ReleaseTriggerSetting, Error>
    readonly setWorkspace: (
      workspaceId: string,
      update: ReleaseTriggerUpdate
    ) => Effect.Effect<ReleaseTriggerSetting, Error>
    readonly team: (workspaceId: string, teamId: string) => Effect.Effect<ReleaseTriggerSetting, Error>
    readonly setTeam: (
      workspaceId: string,
      teamId: string,
      update: ReleaseTriggerUpdate
    ) => Effect.Effect<ReleaseTriggerSetting, Error>
    readonly mission: (
      workspaceId: string,
      projectId: string,
      teamId?: string
    ) => Effect.Effect<ReleaseTriggerSetting, Error>
    readonly setMission: (
      workspaceId: string,
      projectId: string,
      update: ReleaseTriggerUpdate
    ) => Effect.Effect<ReleaseTriggerSetting, Error>
    /** The branch a Project's work merges into; null when it merges into each repository's default branch. */
    readonly targetBranch: (workspaceId: string, projectId: string) => Effect.Effect<TargetBranchSetting, Error>
    /** Moves no open ChangeRequest and no merged work: only Runs that start after it. */
    readonly setTargetBranch: (
      workspaceId: string,
      projectId: string,
      targetBranch: string | null
    ) => Effect.Effect<TargetBranchSetting, Error>
    /** The branch a Milestone's work merges into, made from its Project's; null takes the Project's. */
    readonly milestoneTargetBranch: (
      workspaceId: string,
      projectId: string,
      milestoneId: string
    ) => Effect.Effect<TargetBranchSetting, Error>
    /** Moves no open ChangeRequest and no merged work: only Runs that start after it. */
    readonly setMilestoneTargetBranch: (
      workspaceId: string,
      projectId: string,
      milestoneId: string,
      targetBranch: string | null
    ) => Effect.Effect<TargetBranchSetting, Error>
    /** The branch a Task's own work merges into, whatever its Milestone and Project say; null takes theirs. */
    readonly taskTargetBranch: (workspaceId: string, taskId: string) => Effect.Effect<TargetBranchSetting, Error>
    /** Moves no open ChangeRequest and no merged work: only Runs that start after it. */
    readonly setTaskTargetBranch: (
      workspaceId: string,
      taskId: string,
      targetBranch: string | null
    ) => Effect.Effect<TargetBranchSetting, Error>
  }
>()('ReleaseTriggers') {}

export const ReleaseTriggersLive = Layer.effect(
  ReleaseTriggers,
  Effect.gen(function* () {
    const db = yield* KitmanDb

    const workspace = (workspaceId: string) =>
      Effect.flatMap(workspaceTrigger(db, workspaceId), trigger =>
        settingOf(db, { workspaceId }, trigger ?? 'merge', resolveReleaseTrigger({ workspace: trigger }))
      )

    const team = (workspaceId: string, teamId: string) =>
      Effect.gen(function* () {
        const own = yield* teamTrigger(db, workspaceId, teamId)

        return yield* settingOf(
          db,
          { workspaceId, teamId },
          own,
          yield* resolveReleaseTriggerIn(db, { workspaceId, teamId })
        )
      })

    const mission = (workspaceId: string, projectId: string, teamId?: string) =>
      Effect.gen(function* () {
        const [row] = yield* db
          .select({ trigger: missions.releaseTrigger })
          .from(missions)
          .where(and(eq(missions.id, projectId), eq(missions.workspaceId, workspaceId)))
          .limit(1)

        if (row === undefined) return yield* new ApplicationNotFoundError('Project not found')

        return yield* settingOf(
          db,
          { workspaceId, projectId, teamId },
          row.trigger,
          teamId === undefined && row.trigger === null
            ? undefined
            : yield* resolveReleaseTriggerIn(db, { workspaceId, projectId, teamId })
        )
      })

    return ReleaseTriggers.of({
      workspace,
      setWorkspace: (workspaceId, { trigger, maxWaitMinutes }) =>
        Effect.gen(function* () {
          const now = yield* currentDate

          if (trigger === null)
            yield* db.delete(workspaceReleaseSettings).where(eq(workspaceReleaseSettings.workspaceId, workspaceId))
          else
            yield* db
              .insert(workspaceReleaseSettings)
              .values({ workspaceId, releaseTrigger: trigger, drainMaxWaitMinutes: maxWaitMinutes ?? null })
              .onConflictDoUpdate({
                target: workspaceReleaseSettings.workspaceId,
                set: { releaseTrigger: trigger, drainMaxWaitMinutes: maxWaitMinutes ?? null, updatedAt: now }
              })

          return yield* workspace(workspaceId)
        }),
      team,
      setTeam: (workspaceId, teamId, { trigger, maxWaitMinutes }) =>
        Effect.gen(function* () {
          const now = yield* currentDate

          yield* db
            .insert(teamDeliverySettings)
            .values({ teamId, workspaceId, releaseTrigger: trigger, drainMaxWaitMinutes: maxWaitMinutes ?? null })
            .onConflictDoUpdate({
              target: teamDeliverySettings.teamId,
              set: {
                releaseTrigger: trigger,
                drainMaxWaitMinutes: maxWaitMinutes ?? null,
                updatedAt: now
              }
            })

          return yield* team(workspaceId, teamId)
        }),
      mission,
      setMission: (workspaceId, projectId, { trigger, maxWaitMinutes }) =>
        Effect.gen(function* () {
          const now = yield* currentDate

          const updated = yield* db
            .update(missions)
            .set({ releaseTrigger: trigger, drainMaxWaitMinutes: maxWaitMinutes ?? null, updatedAt: now })
            .where(and(eq(missions.id, projectId), eq(missions.workspaceId, workspaceId)))
            .returning({ id: missions.id })

          if (updated.length === 0) return yield* new ApplicationNotFoundError('Project not found')

          return yield* mission(workspaceId, projectId)
        }),
      targetBranch: (workspaceId, projectId) =>
        Effect.gen(function* () {
          const [row] = yield* db
            .select({ targetBranch: missions.targetBranch })
            .from(missions)
            .where(and(eq(missions.id, projectId), eq(missions.workspaceId, workspaceId)))
            .limit(1)

          if (row === undefined) return yield* new ApplicationNotFoundError('Project not found')

          return { targetBranch: row.targetBranch }
        }),
      setTargetBranch: (workspaceId, projectId, targetBranch) =>
        Effect.gen(function* () {
          const now = yield* currentDate

          const [updated] = yield* db
            .update(missions)
            .set({ targetBranch, updatedAt: now })
            .where(and(eq(missions.id, projectId), eq(missions.workspaceId, workspaceId)))
            .returning({ targetBranch: missions.targetBranch })

          if (updated === undefined) return yield* new ApplicationNotFoundError('Project not found')

          return { targetBranch: updated.targetBranch }
        }),
      milestoneTargetBranch: (workspaceId, projectId, milestoneId) =>
        Effect.gen(function* () {
          const [row] = yield* db
            .select({ targetBranch: milestones.targetBranch })
            .from(milestones)
            .where(and(eq(milestones.id, milestoneId), inWorkspaceMission(db, workspaceId, projectId)))
            .limit(1)

          if (row === undefined) return yield* new ApplicationNotFoundError('Milestone not found')

          return { targetBranch: row.targetBranch }
        }),
      setMilestoneTargetBranch: (workspaceId, projectId, milestoneId, targetBranch) =>
        Effect.gen(function* () {
          const now = yield* currentDate

          const [updated] = yield* db
            .update(milestones)
            .set({ targetBranch, updatedAt: now })
            .where(and(eq(milestones.id, milestoneId), inWorkspaceMission(db, workspaceId, projectId)))
            .returning({ targetBranch: milestones.targetBranch })

          if (updated === undefined) return yield* new ApplicationNotFoundError('Milestone not found')

          return { targetBranch: updated.targetBranch }
        }),
      taskTargetBranch: (workspaceId, taskId) =>
        Effect.gen(function* () {
          const [row] = yield* db
            .select({ targetBranch: tasks.targetBranch })
            .from(tasks)
            .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, workspaceId)))
            .limit(1)

          if (row === undefined) return yield* new ApplicationNotFoundError('Task not found')

          return { targetBranch: row.targetBranch }
        }),
      setTaskTargetBranch: (workspaceId, taskId, targetBranch) =>
        Effect.gen(function* () {
          const now = yield* currentDate

          const [updated] = yield* db
            .update(tasks)
            .set({ targetBranch, updatedAt: now })
            .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, workspaceId)))
            .returning({ targetBranch: tasks.targetBranch })

          if (updated === undefined) return yield* new ApplicationNotFoundError('Task not found')

          return { targetBranch: updated.targetBranch }
        })
    })
  })
)
