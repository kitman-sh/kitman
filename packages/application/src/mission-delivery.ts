import {
  ReleaseScopeProjectKind,
  canonicalSha256,
  createId,
  deliveryState,
  releaseDueEvent,
  resolveInputDefaults,
  type AppliedInputDefault,
  type BranchSyncState,
  type DeliveringChangeRequest,
  type Event,
  type MissionBranchSync,
  type MissionDelivery,
  type MissionReleasePlan,
  type MissionReleaseResult,
  type MissionReleaseRun,
  type MissionRepository,
  type PublishedRelease,
  type ReleaseWhenDefaults,
  type UnreleasedMissionTask
} from '@kitman/core'
import type { LoopRole } from '@kitman/core/kit-declarations'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import {
  branchSyncs,
  changeRequests,
  changeRequestTasks,
  milestones,
  missions,
  questions,
  releaseCommits,
  releases,
  repoBindings,
  runIntegrationBranches,
  runs,
  tasks
} from '@kitman/db'
import { readableMission, TeamReader } from '@kitman/db/team-reader'
import {
  and,
  desc,
  eq,
  exists,
  getTableColumns,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  sql,
  type SQL
} from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { Notifications } from '@kitman/tasks/application'
import { isUnsynced, shownOf, type BranchSyncRow } from './branch-sync-records'
import { linked } from './change-request-tasks'
import { taskSimilarIn } from './similar-task'
import { doneCategories } from './kept-branches'
import { KitmanDb } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { storeEventIn } from './event.service'
import { refuseNewRunIn } from './admission-hold'
import { defaultedInput, inputDefaultsFor } from './input-defaults'
import { recordLoopStartIn, roleWhenClausesMatching } from './program-events'
import type { Transaction } from './program-journal'
import { admitIn } from './program-run.store'
import { unsettledStatuses } from './program-run/shared'
import { shownReleases, type ReleaseReader } from './release-records'
import {
  continuedRunId,
  cutsMissionVersion,
  publicationsOf,
  releaseScopeKey,
  releaseScopeMissionId
} from './release-runs'
import {
  lockReleaseAdmission,
  missionMergesOn,
  missionTasksIn,
  releaseNowContinuing,
  releaseNowDue,
  releasedRevisionsIn,
  mergeRevisionsOf,
  type ReleaseNowDue
} from './release-trigger'

const releaseRole = 'release' satisfies LoopRole

const releaseLimit = 20

/** Release's Output statuses that are not a failure. */
const releasedOutcomes: readonly string[] = ['deployed', 'published', 'already_released', 'nothing_to_release']

const settledStatuses: readonly string[] = ['completed', 'failed', 'canceled', 'expired']

/** Carried into a continuation, so it deploys as the failed Release would have. */
const deployFields = ['deploy', 'deployTarget', 'deployPromote', 'deployEvent', 'deployTimeoutMinutes'] as const

const visibleTeam = (reader: ReleaseReader, teamId: string | null | undefined) =>
  teamId === null || teamId === undefined || !reader.hiddenTeamIds.has(teamId)

const readableBy = (
  reader: ReleaseReader,
  column: typeof changeRequests.teamId | typeof releases.teamId | typeof runs.teamId | typeof tasks.teamId
): SQL | undefined => {
  const hidden = [...reader.hiddenTeamIds]

  return hidden.length === 0 ? undefined : or(isNull(column), notInArray(column, hidden))
}

const readableMissionRow = (db: Transaction, workspaceId: string, projectId: string) =>
  Effect.gen(function* () {
    const reader = yield* TeamReader

    const [project] = yield* db
      .select({ id: missions.id, targetBranch: missions.targetBranch })
      .from(missions)
      .where(
        and(eq(missions.id, projectId), eq(missions.workspaceId, workspaceId), readableMission(missions.id, reader))
      )
      .limit(1)

    return project
  })

/**
 * Per repository and scope, newest first, with what it or the Release it continued published, when the reader may see
 * that. `every` also returns Runs of Teams the reader may not see, for a caller that keeps them hidden itself.
 */
const latestReleaseRuns = (
  db: Transaction,
  reader: ReleaseReader,
  projectId: string,
  which: 'readable' | 'every' = 'readable'
) =>
  Effect.gen(function* () {
    const rows = yield* db
      .selectDistinctOn([runs.repoBindingId, releaseScopeKey], {
        id: runs.id,
        status: runs.status,
        teamId: runs.teamId,
        repoBindingId: runs.repoBindingId,
        input: runs.inputJson,
        inputSources: runs.inputSourcesJson,
        outcome: sql<string | null>`${runs.outputJson} ->> 'status'`,
        cutsVersion: sql<boolean>`${cutsMissionVersion}`,
        milestoneId: sql<string | null>`${runs.inputJson} -> 'releaseScope' ->> 'milestoneId'`,
        continuedRunId,
        createdAt: runs.createdAt
      })
      .from(runs)
      .where(
        and(
          eq(runs.workspaceId, reader.workspaceId),
          eq(runs.role, releaseRole),
          isNull(runs.parentRunId),
          isNotNull(runs.repoBindingId),
          eq(releaseScopeMissionId, projectId),
          which === 'every' ? undefined : readableBy(reader, runs.teamId)
        )
      )
      .orderBy(runs.repoBindingId, releaseScopeKey, desc(runs.createdAt), desc(runs.id))

    const publicationOf = yield* publicationsOf(db, reader.workspaceId, rows, readableBy(reader, releases.teamId))

    return rows
      .flatMap(row => {
        const { repoBindingId } = row

        if (repoBindingId === null) return []

        const { published: release, hidden: publicationHidden } = publicationOf(row)

        const publication: (PublishedRelease & { readonly previousTag?: string; readonly url?: string }) | undefined =
          release?.revision === undefined ? undefined : { ...release, revision: release.revision }

        const settled = settledStatuses.includes(row.status)

        const run: MissionReleaseRun = {
          runId: row.id,
          status: row.status,
          ...(row.outcome === null ? undefined : { outcome: row.outcome }),
          failed:
            settled && (row.status !== 'completed' || row.outcome === null || !releasedOutcomes.includes(row.outcome)),
          kind: row.cutsVersion ? ReleaseScopeProjectKind.literal : 'milestone',
          ...(row.milestoneId === null || row.cutsVersion ? undefined : { milestoneId: row.milestoneId }),
          ...(publication === undefined
            ? undefined
            : { published: { runId: publication.runId, tag: publication.tag, revision: publication.revision } }),
          createdAt: row.createdAt.toISOString()
        }

        return [
          {
            run,
            repoBindingId,
            teamId: row.teamId,
            settled,
            input: RuntimeType.isJsonObject(row.input) ? row.input : {},
            when: row.inputSources?.find(source => source.when !== undefined)?.when,
            publication,
            publicationHidden
          }
        ]
      })
      .toSorted((left, right) => right.run.createdAt.localeCompare(left.run.createdAt))
  })

type LatestReleaseRun = Effect.Success<ReturnType<typeof latestReleaseRuns>>[number]

/** The open ChangeRequest from `branch` into `base` in the repository itself, not from a fork, as the forge last said. */
const deliveringOf = (db: Transaction, reader: ReleaseReader, repoBindingId: string, branch: string, base: string) =>
  Effect.map(
    db
      .select()
      .from(changeRequests)
      .where(
        and(
          eq(changeRequests.workspaceId, reader.workspaceId),
          eq(changeRequests.repoBindingId, repoBindingId),
          eq(changeRequests.sourceBranch, branch),
          eq(changeRequests.targetBranch, base),
          inArray(changeRequests.status, ['open', 'draft']),
          sql`coalesce((${changeRequests.providerMetadataJson} ->> 'forked')::boolean, false) = false`,
          readableBy(reader, changeRequests.teamId)
        )
      )
      .orderBy(desc(changeRequests.updatedAt), desc(changeRequests.id))
      .limit(1),
    ([row]): DeliveringChangeRequest | undefined =>
      row === undefined
        ? undefined
        : {
            id: row.id,
            provider: row.provider,
            number: row.externalId,
            title: row.title,
            url: row.url,
            sourceBranch: row.sourceBranch,
            targetBranch: row.targetBranch,
            draft: row.draft || row.status === 'draft',
            state: deliveryState(row.providerMetadataJson)
          }
  )

/** The Project's Tasks the reader may see whose merges are on `branch` and in no full Release of the repository. */
const unreleasedOf = (
  db: Transaction,
  reader: ReleaseReader,
  projectId: string,
  repoBindingId: string,
  branch: string
) =>
  Effect.gen(function* () {
    const merged = (yield* missionMergesOn(db, {
      workspaceId: reader.workspaceId,
      projectId,
      repoBindingId,
      branch
    })).filter(row => visibleTeam(reader, row.task.teamId) && visibleTeam(reader, row.changeRequest.teamId))

    const inRelease = yield* releasedRevisionsIn(db, repoBindingId, merged.flatMap(mergeRevisionsOf))
    const byTask = new Map<string, UnreleasedMissionTask>()

    for (const { task, changeRequest, deliveredBy } of merged) {
      if (mergeRevisionsOf({ changeRequest, deliveredBy }).some(revision => inRelease.has(revision))) continue

      const known = byTask.get(task.id)

      byTask.set(task.id, {
        id: task.id,
        key: task.key,
        title: task.title,
        ...(task.milestoneId === null ? undefined : { milestoneId: task.milestoneId }),
        changeRequests: [
          ...(known?.changeRequests ?? []),
          {
            id: changeRequest.id,
            provider: changeRequest.provider,
            number: changeRequest.number,
            title: changeRequest.title,
            url: changeRequest.url
          }
        ]
      })
    }

    return [...byTask.values()]
  })

/** Releases holding the Project's work, or cut by its Release Runs. */
const releasesOf = (
  db: Transaction,
  reader: ReleaseReader,
  projectId: string,
  binding: { readonly id: string; readonly owner: string; readonly name: string }
) =>
  Effect.gen(function* () {
    const containsMissionWork = exists(
      db
        .select({ id: changeRequests.id })
        .from(releaseCommits)
        .innerJoin(
          changeRequests,
          and(
            eq(changeRequests.mergeRevision, releaseCommits.revision),
            eq(changeRequests.repoBindingId, releases.repoBindingId),
            eq(changeRequests.status, 'merged')
          )
        )
        .innerJoin(changeRequestTasks, and(eq(changeRequestTasks.changeRequestId, changeRequests.id), linked))
        .innerJoin(tasks, eq(tasks.id, changeRequestTasks.taskId))
        .where(
          and(
            eq(releaseCommits.releaseId, releases.id),
            eq(tasks.missionId, projectId),
            readableBy(reader, changeRequests.teamId),
            readableBy(reader, tasks.teamId)
          )
        )
    )

    const cutByMissionRun = exists(
      db
        .select({ id: runs.id })
        .from(runs)
        .where(
          and(
            eq(runs.id, releases.runId),
            eq(runs.workspaceId, reader.workspaceId),
            eq(runs.role, releaseRole),
            eq(releaseScopeMissionId, projectId),
            readableBy(reader, runs.teamId)
          )
        )
    )

    const rows = yield* db
      .select()
      .from(releases)
      .where(
        and(
          eq(releases.workspaceId, reader.workspaceId),
          eq(releases.repoBindingId, binding.id),
          readableBy(reader, releases.teamId),
          or(containsMissionWork, cutByMissionRun)
        )
      )
      .orderBy(desc(releases.publishedAt), desc(releases.id))
      .limit(releaseLimit + 1)

    const listed = rows.slice(0, releaseLimit)

    return {
      releases: listed.map(yield* shownReleases(db, binding, listed)),
      truncated: rows.length > releaseLimit
    }
  })

/**
 * For each When Clause an Event would start of the Team's release-role Loop, the Input Defaults its Run takes beyond
 * what the clause binds; refused when the Event would start more than one such Loop.
 */
const releaseInputDefaults = (db: Transaction, event: Event, teamId: string, projectId: string) =>
  Effect.gen(function* () {
    const matching = yield* roleWhenClausesMatching(db, event, releaseRole)

    if (matching === undefined) return { defaults: [] }

    if ('refused' in matching) return { defaults: [], refused: matching.refused }

    const manifest = matching.manifest
    const schema = RuntimeType.isJsonObject(manifest) && RuntimeType.isJsonObject(manifest.input) ? manifest.input : {}
    const defaults = yield* inputDefaultsFor(db, { workspaceId: event.workspaceId, teamId, projectId }, matching.loop)

    const defaultsByClause = matching.clauses.map((clause): ReleaseWhenDefaults => {
      const own = RuntimeType.isJsonObject(clause.input) ? clause.input : {}

      const applied = resolveInputDefaults({
        schema,
        own,
        when: clause.when.name,
        defaults,
        kitValues: RuntimeType.isJsonObject(clause.when.values) ? clause.when.values : {}
      })

      return {
        when: clause.when.name,
        defaults: applied.sources.flatMap((source): AppliedInputDefault[] => {
          const value = applied.input[source.field]

          return value === undefined || source.layer === 'run' || source.layer === 'schema'
            ? []
            : [
                {
                  field: source.field,
                  value,
                  layer: source.layer,
                  ...(source.when === undefined ? undefined : { when: source.when })
                }
              ]
        })
      }
    })

    return { defaults: defaultsByClause }
  })

const releaseLoopOf = (release: { readonly defaults: readonly ReleaseWhenDefaults[]; readonly refused?: string }) => ({
  inputDefaults: release.defaults,
  ...(release.refused === undefined ? undefined : { releaseRefused: release.refused })
})

const bindingsOf = (db: Transaction, reader: ReleaseReader, repoBindingIds: readonly string[]) =>
  repoBindingIds.length === 0
    ? Effect.succeed([])
    : Effect.map(
        db
          .select({
            id: repoBindings.id,
            owner: repoBindings.owner,
            name: repoBindings.name,
            teamId: repoBindings.teamId,
            defaultBranch: repoBindings.defaultTargetBranch
          })
          .from(repoBindings)
          .where(and(eq(repoBindings.workspaceId, reader.workspaceId), inArray(repoBindings.id, [...repoBindingIds]))),
        rows =>
          rows
            .filter(row => visibleTeam(reader, row.teamId))
            .toSorted((left, right) => `${left.owner}/${left.name}`.localeCompare(`${right.owner}/${right.name}`))
      )

/** The integration branches of the Mission's Runs in a repository whose work has not merged into their base. */
const integrationBranchesOf = (db: Transaction, reader: ReleaseReader, projectId: string, repoBindingId: string) =>
  Effect.map(
    db
      .select({
        branch: runIntegrationBranches.branch,
        baseBranch: runIntegrationBranches.baseBranch,
        baseRevision: runIntegrationBranches.baseRevision,
        runId: runIntegrationBranches.runId,
        taskKey: tasks.taskKey
      })
      .from(runIntegrationBranches)
      .innerJoin(runs, eq(runs.id, runIntegrationBranches.runId))
      .leftJoin(tasks, eq(tasks.id, runs.taskId))
      .where(
        and(
          eq(runIntegrationBranches.workspaceId, reader.workspaceId),
          eq(runIntegrationBranches.repoBindingId, repoBindingId),
          or(eq(tasks.missionId, projectId), sql`${runs.contextJson} -> 'mission' ->> 'id' = ${projectId}`),
          readableBy(reader, runs.teamId),
          sql`not exists (select 1 from ${changeRequests} where ${changeRequests.repoBindingId} = ${runIntegrationBranches.repoBindingId} and ${changeRequests.sourceBranch} = ${runIntegrationBranches.branch} and ${changeRequests.targetBranch} = ${runIntegrationBranches.baseBranch} and ${changeRequests.status} = 'merged')`
        )
      )
      .orderBy(runIntegrationBranches.createdAt, runIntegrationBranches.id),
    rows =>
      rows.map(({ baseRevision, taskKey, ...integration }) => ({
        ...integration,
        ...(baseRevision === null ? undefined : { baseRevision }),
        ...(taskKey === null || taskKey === '' ? undefined : { taskKey })
      }))
  )

const branchSyncState = (row: BranchSyncRow, running: boolean, asks: boolean): BranchSyncState => {
  if (!isUnsynced(row)) return row.syncedAt === null ? 'due' : 'level'

  if (running) return asks ? 'asks' : 'syncing'

  return row.leftAt === null ? 'failed' : 'left'
}

/** How up to date Kitman keeps the Mission's branch, its Milestones' and its open epics' in a repository. */
const branchSyncsOf = (db: Transaction, reader: ReleaseReader, projectId: string, repoBindingId: string) =>
  Effect.gen(function* () {
    const rows = yield* db
      .select({
        sync: getTableColumns(branchSyncs),
        readsRun: sql<boolean>`coalesce(${and(isNotNull(runs.id), readableBy(reader, runs.teamId))}, false)`,
        running: sql<boolean>`coalesce(${inArray(runs.status, [...unsettledStatuses])}, false)`,
        asks: exists(
          db
            .select({ id: questions.id })
            .from(questions)
            .where(and(eq(questions.runId, runs.id), eq(questions.status, 'open')))
        ).mapWith(Boolean)
      })
      .from(branchSyncs)
      .innerJoin(missions, eq(missions.id, projectId))
      .leftJoin(tasks, eq(tasks.id, branchSyncs.epicTaskId))
      .leftJoin(runs, eq(runs.id, branchSyncs.runId))
      .where(
        and(
          eq(branchSyncs.workspaceId, reader.workspaceId),
          eq(branchSyncs.repoBindingId, repoBindingId),
          or(
            and(
              eq(tasks.missionId, projectId),
              notInArray(tasks.stateCategory, doneCategories),
              readableBy(reader, tasks.teamId)
            ),
            eq(missions.targetBranch, branchSyncs.branch),
            exists(
              db
                .select({ id: milestones.id })
                .from(milestones)
                .where(and(eq(milestones.missionId, projectId), eq(milestones.targetBranch, branchSyncs.branch)))
            )
          )
        )
      )
      .orderBy(branchSyncs.branch)

    return rows.map(({ sync, readsRun, running, asks }): MissionBranchSync => {
      const state = branchSyncState(sync, running, asks)
      const { runId, refusal } = shownOf(sync, readsRun)

      return {
        branch: sync.branch,
        baseBranch: sync.baseBranch,
        state,
        ...(sync.syncedAt === null ? undefined : { syncedAt: sync.syncedAt.toISOString() }),
        ...(runId === null ? undefined : { runId }),
        ...(refusal === null || state === 'level' || state === 'due' ? undefined : { reason: refusal })
      }
    })
  })

/** Reads Kitman's records only, never the forge; undefined when the reader may not read the Project. */
export const missionDelivery = (db: Transaction, reader: ReleaseReader, projectId: string) =>
  Effect.gen(function* () {
    const project = yield* readableMissionRow(db, reader.workspaceId, projectId)

    if (project === undefined) return undefined

    const inMission = (yield* missionTasksIn(db, reader.workspaceId, projectId)).filter(entry =>
      visibleTeam(reader, entry.teamId)
    )

    const releaseRuns = yield* latestReleaseRuns(db, reader, projectId)

    const delivered = yield* db
      .selectDistinct({ repoBindingId: changeRequests.repoBindingId })
      .from(changeRequestTasks)
      .innerJoin(changeRequests, eq(changeRequests.id, changeRequestTasks.changeRequestId))
      .innerJoin(tasks, eq(tasks.id, changeRequestTasks.taskId))
      .where(
        and(
          linked,
          eq(tasks.missionId, projectId),
          eq(tasks.workspaceId, reader.workspaceId),
          readableBy(reader, changeRequests.teamId),
          readableBy(reader, tasks.teamId)
        )
      )

    const bindings = yield* bindingsOf(db, reader, [
      ...new Set([
        ...inMission.flatMap(entry => (entry.repoBindingId === null ? [] : [entry.repoBindingId])),
        ...delivered.map(row => row.repoBindingId),
        ...releaseRuns.map(entry => entry.repoBindingId)
      ])
    ])

    const closes = yield* releaseNowDue(db, {
      workspaceId: reader.workspaceId,
      projectId,
      repoBindingIds: bindings.map(binding => binding.id),
      at: yield* currentDate,
      key: createId()
    })

    const repositories = yield* Effect.forEach(bindings, binding =>
      Effect.gen(function* () {
        const targetBranch = project.targetBranch
        const branch = targetBranch ?? binding.defaultBranch
        const latest = releaseRuns.find(entry => entry.repoBindingId === binding.id)

        const delivering =
          targetBranch === null || targetBranch === binding.defaultBranch
            ? undefined
            : yield* deliveringOf(db, reader, binding.id, targetBranch, binding.defaultBranch)

        const { releases: listed, truncated } = yield* releasesOf(db, reader, projectId, binding)
        const integrationBranches = yield* integrationBranchesOf(db, reader, projectId, binding.id)
        const kept = yield* branchSyncsOf(db, reader, projectId, binding.id)
        // The Team and Input the Project's close would release in here, as Release now would.
        const close = closes.find(entry => entry.repoBindingId === binding.id)
        const teamId = close?.teamId !== undefined && visibleTeam(reader, close.teamId) ? close.teamId : undefined

        return {
          repoBindingId: binding.id,
          repository: `${binding.owner}/${binding.name}`,
          defaultBranch: binding.defaultBranch,
          targetBranch,
          branch,
          ...(delivering === undefined ? undefined : { delivering }),
          ...(integrationBranches.length === 0 ? undefined : { integrationBranches }),
          ...(kept.length === 0 ? undefined : { branchSyncs: kept }),
          unreleased: yield* unreleasedOf(db, reader, projectId, binding.id, branch),
          releases: listed,
          releasesTruncated: truncated,
          ...(latest === undefined ? undefined : { latestRun: latest.run }),
          ...(teamId === undefined ? undefined : { teamId }),
          ...releaseLoopOf(
            teamId === undefined || close?.event === undefined
              ? { defaults: [] }
              : yield* releaseInputDefaults(db, close.event, teamId, projectId)
          )
        } satisfies MissionRepository
      })
    )

    return { repositories } satisfies MissionDelivery
  })

/** Why Kitman refused to admit the Run, as what Release now says instead of failing. */
const refusedAs = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.map(value => ({ value })),
    Effect.catchIf(
      error => error instanceof ApplicationError,
      error => Effect.succeed({ refused: error.message })
    )
  )

type ReleaseMatching = Exclude<
  NonNullable<Effect.Success<ReturnType<typeof roleWhenClausesMatching>>>,
  { readonly refused: string }
>

/** The When Clause of the Event Release now acts as: the one asked for, else the only one that applies. */
const pickWhenClause = (matching: ReleaseMatching, asked: string | undefined) => {
  const names = matching.clauses.map(clause => clause.when.name)

  if (asked !== undefined) {
    const clause = matching.clauses.find(candidate => candidate.when.name === asked)

    return clause === undefined
      ? {
          refused: `Release has no When Clause named ${asked} that this close starts here; it has ${names.join(', ') || 'none'}`
        }
      : { clause }
  }

  const [only, ...others] = matching.clauses

  if (only === undefined)
    return { refused: `No When Clause of Release on ${releaseDueEvent} that its Team has on applies` }

  return others.length === 0
    ? { clause: only }
    : { refused: `More than one When Clause of Release applies: name one with when, as ${names.join(' or ')}` }
}

const continuesInput = (manifest: JsonValue) =>
  RuntimeType.isJsonObject(manifest) &&
  RuntimeType.isJsonObject(manifest.input) &&
  RuntimeType.isJsonObject(manifest.input.properties) &&
  manifest.input.properties.continues !== undefined

type Planned = {
  readonly shown: MissionReleasePlan
  readonly start?: {
    readonly event: Event
    readonly teamId: string
    readonly own: JsonObject
    readonly matching: ReleaseMatching
    readonly when: ReleaseMatching['clauses'][number]['when']
  }
}

/** What a confirmation must match: everything a plan starts, or why it starts nothing. */
const planIdentity = (planned: readonly Planned[]) =>
  canonicalSha256(
    planned.map(({ shown }) => ({
      repoBindingId: shown.repoBindingId,
      teamId: shown.teamId ?? null,
      when: shown.when ?? null,
      tasks: shown.tasks.map(task => task.id),
      continues: shown.continues ?? null,
      input: shown.input,
      blocked: shown.blocked ?? null
    }))
  )

/** A scope whose latest Release published its tag and then failed is continued: it deploys that tag, cutting nothing. */
export const releaseMission = (
  db: Transaction,
  reader: ReleaseReader,
  request: {
    readonly projectId: string
    readonly milestoneId?: string | undefined
    readonly repoBindingId?: string | undefined
    readonly when?: string | undefined
    readonly preview: boolean
    readonly confirm?: string | undefined
    readonly actor: { readonly actorType: 'human' | 'delegated_agent' | 'agent'; readonly actorId: string }
    readonly requestedByUserId: string
  }
) =>
  Effect.gen(function* () {
    const { workspaceId } = reader
    const project = yield* readableMissionRow(db, workspaceId, request.projectId)

    if (project === undefined) return yield* new ApplicationNotFoundError('Project not found')

    // A Release closing the Project, or another Release now, admits after this one commits, and so sees its Run.
    if (!request.preview) {
      yield* lockReleaseAdmission(db, workspaceId)
      // Before the latest Release Runs are read, so a queued release.due refuses this or has committed its Run.
      yield* refuseNewRunIn(db)
    }

    const at = yield* currentDate
    const key = createId()

    const due = yield* releaseNowDue(db, {
      workspaceId,
      projectId: request.projectId,
      milestoneId: request.milestoneId,
      at,
      key
    })

    const kind = request.milestoneId === undefined ? ReleaseScopeProjectKind.literal : 'milestone'
    const latestRuns = yield* latestReleaseRuns(db, reader, request.projectId, 'every')

    const ofScope = (entry: LatestReleaseRun) =>
      entry.run.kind === kind &&
      (kind === ReleaseScopeProjectKind.literal || entry.run.milestoneId === request.milestoneId)

    const bindings = yield* bindingsOf(
      db,
      reader,
      [
        ...new Set([
          ...due.map(entry => entry.repoBindingId),
          ...latestRuns.filter(ofScope).map(entry => entry.repoBindingId)
        ])
      ].filter(repoBindingId => request.repoBindingId === undefined || repoBindingId === request.repoBindingId)
    )

    if (request.repoBindingId !== undefined && bindings.length === 0)
      return yield* new ApplicationNotFoundError('The Project has no work in that repository')

    const planIn = (binding: Effect.Success<ReturnType<typeof bindingsOf>>[number]) =>
      Effect.gen(function* () {
        const entry: ReleaseNowDue | undefined = due.find(candidate => candidate.repoBindingId === binding.id)
        const latest = latestRuns.find(candidate => candidate.repoBindingId === binding.id && ofScope(candidate))

        const outline = {
          repoBindingId: binding.id,
          repository: `${binding.owner}/${binding.name}`,
          kind,
          ...(request.milestoneId === undefined ? undefined : { milestoneId: request.milestoneId }),
          ...(entry?.milestoneName === undefined ? undefined : { milestoneName: entry.milestoneName }),
          whenClauses: [],
          branch: entry?.branch ?? binding.defaultBranch,
          ...(entry?.base === undefined ? undefined : { base: entry.base }),
          candidate: kind === 'milestone',
          tasks: [],
          input: {},
          inputSources: []
        } satisfies MissionReleasePlan

        const blocked = (why: string, shown: Partial<MissionReleasePlan> = {}): Planned => ({
          shown: { ...outline, ...shown, blocked: why }
        })

        if (latest !== undefined && !latest.settled)
          return blocked(
            visibleTeam(reader, latest.teamId)
              ? `Release Run ${latest.run.runId} of it is still ${latest.run.status}`
              : `A Release Run of it, in a Team you may not see, is still ${latest.run.status}`
          )

        const continuing = latest?.run.failed === true ? latest : undefined
        const publication = continuing?.publication

        // Else it would be cut again as though nothing were published.
        if (continuing?.publicationHidden === true) return blocked('It releases in a Team you may not see')

        const start =
          continuing !== undefined && publication !== undefined && continuing.teamId !== null
            ? {
                teamId: continuing.teamId,
                scope: continuing.input.releaseScope,
                event: yield* releaseNowContinuing(db, {
                  workspaceId,
                  projectId: request.projectId,
                  teamId: continuing.teamId,
                  repoBindingId: binding.id,
                  input: continuing.input,
                  at,
                  key
                }),
                prefer: continuing.when,
                carried: {
                  ...Object.fromEntries(
                    deployFields.flatMap(field =>
                      continuing.input[field] === undefined ? [] : [[field, continuing.input[field]]]
                    )
                  ),
                  // A promotion skips a target that runs the tag, so it would skip the export left to do.
                  ...(continuing.run.outcome === 'export_failed' ? { deployPromote: false } : undefined),
                  continues: {
                    runId: publication.runId,
                    tag: publication.tag,
                    revision: publication.revision,
                    ...(publication.previousTag === undefined ? undefined : { previousTag: publication.previousTag }),
                    ...(publication.url === undefined ? undefined : { url: publication.url })
                  }
                } satisfies JsonObject
              }
            : entry?.event === undefined || entry.teamId === undefined
              ? undefined
              : {
                  teamId: entry.teamId,
                  scope: undefined,
                  event: entry.event,
                  prefer: undefined,
                  carried: {} satisfies JsonObject
                }

        if (start === undefined)
          return blocked('None of its Tasks has a merge recorded here yet, so there is nothing to release')

        if (!visibleTeam(reader, start.teamId)) return blocked('It releases in a Team you may not see')

        const scopeTasks =
          start.scope === undefined
            ? (entry?.tasks ?? [])
            : RuntimeType.isJsonObject(start.scope) && Array.isArray(start.scope.tasks)
              ? start.scope.tasks.flatMap(task =>
                  RuntimeType.isJsonObject(task) &&
                  RuntimeType.isString(task.id) &&
                  RuntimeType.isString(task.key) &&
                  RuntimeType.isString(task.title)
                    ? [{ id: task.id, key: task.key, title: task.title }]
                    : []
                )
              : []

        const teamOfTask =
          start.scope === undefined
            ? (entry?.taskTeams ?? new Map<string, string>())
            : new Map(
                scopeTasks.length === 0
                  ? []
                  : (yield* db
                      .select({ id: tasks.id, teamId: tasks.teamId })
                      .from(tasks)
                      .where(
                        and(
                          eq(tasks.workspaceId, workspaceId),
                          inArray(
                            tasks.id,
                            scopeTasks.map(task => task.id)
                          )
                        )
                      )).map(row => [row.id, row.teamId])
              )

        const shownTasks = scopeTasks.filter(task => visibleTeam(reader, teamOfTask.get(task.id)))

        if (shownTasks.length < scopeTasks.length)
          return blocked('It ships work of a Team you may not see', { teamId: start.teamId, tasks: shownTasks })

        if (publication === undefined && shownTasks.length === 0)
          return blocked(
            `None of its Tasks has a merge on ${outline.branch} that is not released yet, so there is nothing to release`,
            {
              teamId: start.teamId
            }
          )

        const matching = yield* roleWhenClausesMatching(db, start.event, releaseRole)

        if (matching === undefined)
          return blocked(`No Loop of the release role with a When Clause on ${releaseDueEvent} resolves in its Team`, {
            teamId: start.teamId,
            tasks: shownTasks
          })

        if ('refused' in matching) return blocked(matching.refused, { teamId: start.teamId, tasks: shownTasks })

        const whenClauses = matching.clauses.map(clause => clause.when.name)

        const picked = pickWhenClause(
          matching,
          request.when ?? (start.prefer !== undefined && whenClauses.includes(start.prefer) ? start.prefer : undefined)
        )

        if ('refused' in picked)
          return blocked(picked.refused, { teamId: start.teamId, tasks: shownTasks, whenClauses })

        if (publication !== undefined && !continuesInput(matching.manifest))
          return blocked(
            `The Release Loop deployed here cannot deploy ${publication.tag} without publishing it again; deploy its Kit's newer version`,
            { teamId: start.teamId, tasks: shownTasks, whenClauses }
          )

        // The repository is pinned, so neither a default nor the Team's usual repository moves the Run elsewhere.
        const bound = RuntimeType.isJsonObject(picked.clause.input) ? picked.clause.input : undefined
        const own: JsonObject = { ...bound, ...start.carried, repoBindingId: binding.id }

        const resolved = yield* refusedAs(
          defaultedInput(db, {
            workspaceId,
            teamId: start.teamId,
            loop: matching.loop,
            manifest: matching.manifest,
            input: own,
            requestedByUserId: request.requestedByUserId,
            when: picked.clause.when,
            event: start.event
          })
        )

        if ('refused' in resolved)
          return blocked(resolved.refused, { teamId: start.teamId, tasks: shownTasks, whenClauses })

        const input = RuntimeType.isJsonObject(resolved.value.input) ? resolved.value.input : own
        const branch = RuntimeType.isString(input.branch) ? input.branch : binding.defaultBranch

        const { base: _base, ...unbased } = outline

        const shown: MissionReleasePlan = {
          ...(branch === outline.branch ? outline : unbased),
          teamId: start.teamId,
          when: picked.clause.when.name,
          whenClauses,
          branch,
          ...(RuntimeType.isString(input.version) ? { version: input.version } : undefined),
          candidate: input.candidate === true,
          ...(RuntimeType.isString(input.tag) ? { tag: input.tag } : undefined),
          ...(RuntimeType.isString(input.scheme) ? { scheme: input.scheme } : undefined),
          ...(RuntimeType.isString(input.changeRequestId) ? { merges: input.changeRequestId } : undefined),
          ...(publication === undefined
            ? undefined
            : { continues: { runId: publication.runId, tag: publication.tag, revision: publication.revision } }),
          tasks: shownTasks,
          ...(input.deploy === false
            ? undefined
            : { deployTarget: RuntimeType.isString(input.deployTarget) ? input.deployTarget : 'production' }),
          input,
          inputSources: resolved.value.sources
        }

        if (input.repoBindingId !== binding.id) return blocked('Its Input names another repository', shown)

        return {
          shown,
          start: { event: start.event, teamId: start.teamId, own, matching, when: picked.clause.when }
        } satisfies Planned
      })

    const planned = yield* Effect.forEach(bindings, planIn)
    const plan = planIdentity(planned)

    if (request.preview)
      return { preview: true, plan, repositories: planned.map(entry => entry.shown) } satisfies MissionReleaseResult

    if (request.confirm === undefined)
      return yield* new ApplicationError(
        'release_plan_unconfirmed',
        'Preview Release now first, and confirm the plan it returns'
      )

    if (request.confirm !== plan)
      return yield* new ApplicationError(
        'release_plan_changed',
        'What Release now would do has changed since it was previewed; preview it again'
      )

    const repositories = yield* Effect.forEach(planned, ({ shown, start }) =>
      Effect.gen(function* () {
        if (start === undefined) return shown

        const stored = yield* storeEventIn(db, start.event)

        const started = yield* refusedAs(
          admitIn(
            db,
            {
              workspaceId,
              teamId: start.teamId,
              loop: start.matching.loop,
              input: start.own,
              actor: request.actor,
              requestedByUserId: request.requestedByUserId,
              releaseNowByHuman: request.actor.actorType === 'human',
              automatic: { event: stored, when: start.when },
              resolved: start.matching.resolved
            },
            { similar: taskSimilarIn(db) }
          )
        )

        if ('refused' in started) return { ...shown, blocked: started.refused }

        const [admitted] = yield* db
          .select({ repoBindingId: runs.repoBindingId })
          .from(runs)
          .where(eq(runs.id, started.value.id))
          .limit(1)

        if (admitted?.repoBindingId !== shown.repoBindingId)
          return yield* new ApplicationError(
            'release_repository_moved',
            `Release would have run in another repository than ${shown.repository}; nothing started`
          )

        yield* recordLoopStartIn(db, stored, start.matching.loop, started.value.id)

        return { ...shown, runId: started.value.id }
      })
    )

    return { preview: false, plan, repositories } satisfies MissionReleaseResult
  })

type ReleaseRequest = Omit<Parameters<typeof releaseMission>[2], 'preview'> & { readonly preview?: boolean | undefined }

/** A Project's delivery, and Release now in a transaction of its own, with the Notifications its Runs' admission writes. */
export class MissionReleases extends Context.Service<
  MissionReleases,
  {
    readonly delivery: (reader: ReleaseReader, projectId: string) => Effect.Effect<MissionDelivery | undefined, Error>
    readonly release: (reader: ReleaseReader, request: ReleaseRequest) => Effect.Effect<MissionReleaseResult, Error>
  }
>()('MissionReleases') {}

export const MissionReleasesLive = Layer.effect(
  MissionReleases,
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const notifications = yield* Notifications

    return MissionReleases.of({
      delivery: (reader, projectId) => db.transaction(tx => missionDelivery(tx, reader, projectId)),
      release: (reader, request) =>
        db
          .transaction(tx => releaseMission(tx, reader, { ...request, preview: request.preview === true }))
          .pipe(Effect.provideService(Notifications, notifications))
    })
  })
)
