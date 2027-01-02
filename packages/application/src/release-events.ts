import {
  defaultDeployTarget,
  isReleaseRun as isReleaseOrReleaseSetRun,
  releaseDueEvent,
  releaseLoop,
  releaseSetLoop,
  releaseSucceededStatuses,
  releaseTags,
  releaseUnreleasedStatuses,
  type Event
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import {
  changeRequests,
  changeRequestTasks,
  deploys,
  events,
  missions,
  releaseCommits,
  releases,
  runs,
  tasks
} from '@kitman/db'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { announceTaskDelivery } from '@kitman/tasks/infrastructure'
import * as Effect from 'effect/Effect'
import { linked } from './change-request-tasks'
import { storeEventIn } from './event.service'
import { closeCompletedMissionGrantIfDoneIn } from './mission-delivery-grant'
import { pmEventKeys } from './mission-event-names'
import { missionCorrelation, pmEvent } from './pm-event-envelope'
import { intakeIn } from './program-events'
import type { Transaction } from './program-journal'

export const releaseFinishedEvent = 'release.finished'

/** A Deploy a Release started settled, for one Mission; deploy records keep `deploy.finished` per Deploy. */
export const missionDeployFinishedEvent = 'mission.deploy_finished'

type RunRow = typeof runs.$inferSelect

const deployLoop = 'deploy'

const settled = ['completed', 'failed', 'canceled', 'expired']

/** A Release's ends that left its tag published, and a Release Set's. */
const publishedStatuses = new Set([
  'deployed',
  'published',
  'already_released',
  'rolled_back',
  'deploy_failed',
  'rollback_failed',
  'export_failed',
  'timed_out',
  'not_deployed',
  'released',
  'partly_released'
])

const succeededStatuses = new Set(releaseSucceededStatuses)

const unreleasedStatuses = new Set(releaseUnreleasedStatuses)

const objectOf = (value: JsonValue | null | undefined): JsonObject => (RuntimeType.isJsonObject(value) ? value : {})

const stringOf = (value: JsonValue | undefined) => (RuntimeType.isString(value) ? value : undefined)

const listOf = (value: JsonValue | undefined): readonly JsonValue[] => (Array.isArray(value) ? value : [])

const isReleaseRun = (run: Pick<RunRow, 'role' | 'loopId'>) => run.role === 'release' || run.loopId === releaseLoop

const isReleaseSetRun = (run: Pick<RunRow, 'loopId'>) => run.loopId === releaseSetLoop

/** What a ReleaseScope names: its Mission and the Tasks it ships. */
const fromScope = (scope: JsonObject, into: Attribution) => {
  const missionId = stringOf(scope.missionId)

  if (missionId !== undefined) into.missionIds.add(missionId)

  for (const task of listOf(scope.tasks)) {
    const id = stringOf(objectOf(task).id)

    if (id !== undefined) into.taskIds.add(id)
  }
}

type Attribution = {
  readonly missionIds: Set<string>
  readonly taskIds: Set<string>
  readonly changeRequestIds: Set<string>
}

/** The Runs a Run started, at any depth, with the Run itself. */
const lineageOf = (tx: Transaction, runId: string) =>
  Effect.map(
    tx.execute<{ id: string; loop_id: string; status: string; input_json: JsonValue; output_json: JsonValue }>(sql`
      WITH RECURSIVE lineage AS (
        SELECT ${runs.id} AS id FROM ${runs} WHERE ${runs.id} = ${runId}
        UNION ALL
        SELECT child.id FROM ${runs} child JOIN lineage ON child.parent_run_id = lineage.id
      )
      SELECT run.id, run.loop_id, run.status, run.input_json, run.output_json
      FROM ${runs} run JOIN lineage ON lineage.id = run.id`),
    result => result.rows
  )

/**
 * The Missions a Release or Release Set Run is attributed to, by every source that applies: its scope, each nested
 * repository's scope, the release.due that started it, the ChangeRequests whose merge or readiness started it, its
 * Task, and the Tasks whose changes the Releases it cut contained; and those Tasks.
 */
const attributionOf = (tx: Transaction, run: RunRow) =>
  Effect.gen(function* () {
    const into: Attribution = { missionIds: new Set(), taskIds: new Set(), changeRequestIds: new Set() }
    const input = objectOf(run.inputJson)
    const output = objectOf(run.outputJson)

    fromScope(objectOf(input.releaseScope), into)

    for (const repository of listOf(input.repositories)) fromScope(objectOf(objectOf(repository).releaseScope), into)

    for (const taskId of [stringOf(input.taskId), run.taskId ?? undefined])
      if (taskId !== undefined) into.taskIds.add(taskId)

    const [trigger] = yield* tx
      .select({ eventType: events.eventType, correlation: events.correlationJson, data: events.payloadJson })
      .from(events)
      .where(and(eq(events.id, run.triggerJson.eventId), eq(events.workspaceId, run.workspaceId)))
      .limit(1)

    if (trigger !== undefined) {
      const data = objectOf(trigger.data)

      if (trigger.eventType === releaseDueEvent) {
        const missionId = stringOf(data.missionId)

        if (missionId !== undefined) into.missionIds.add(missionId)

        fromScope(objectOf(data.releaseScope), into)
      }

      const changeRequestId = stringOf(objectOf(trigger.correlation).changeRequestId)

      if (changeRequestId !== undefined) into.changeRequestIds.add(changeRequestId)
    }

    const shipped = objectOf(output.shipped)

    fromScope({ missionId: shipped.missionId ?? null, tasks: listOf(shipped.taskIds).map(id => ({ id })) }, into)

    for (const change of listOf(output.changeRequests)) fromScope({ tasks: listOf(objectOf(change).tasks) }, into)

    // What the Releases its lineage cut contained, as Kitman read them.
    const lineage = yield* lineageOf(tx, run.id)

    const cut = yield* tx
      .select({ releaseId: releases.id, repoBindingId: releases.repoBindingId })
      .from(releases)
      .where(
        inArray(
          releases.runId,
          lineage.map(row => row.id)
        )
      )

    if (cut.length > 0) {
      const contained = yield* tx
        .select({ id: changeRequests.id })
        .from(changeRequests)
        .innerJoin(releaseCommits, eq(releaseCommits.revision, changeRequests.mergeRevision))
        .innerJoin(releases, eq(releases.id, releaseCommits.releaseId))
        .where(
          and(
            inArray(
              releaseCommits.releaseId,
              cut.map(release => release.releaseId)
            ),
            eq(changeRequests.repoBindingId, releases.repoBindingId),
            eq(changeRequests.status, 'merged')
          )
        )

      for (const change of contained) into.changeRequestIds.add(change.id)
    }

    if (into.changeRequestIds.size > 0)
      for (const link of yield* tx
        .select({ taskId: changeRequestTasks.taskId })
        .from(changeRequestTasks)
        .where(and(inArray(changeRequestTasks.changeRequestId, [...into.changeRequestIds]), linked)))
        into.taskIds.add(link.taskId)

    const placed =
      into.taskIds.size === 0
        ? []
        : yield* tx
            .select({ id: tasks.id, missionId: tasks.missionId })
            .from(tasks)
            .where(and(inArray(tasks.id, [...into.taskIds]), eq(tasks.workspaceId, run.workspaceId)))

    for (const task of placed) if (task.missionId !== null) into.missionIds.add(task.missionId)

    const visions =
      into.missionIds.size === 0
        ? []
        : yield* tx
            .select({ id: missions.id, visionId: missions.visionId })
            .from(missions)
            .where(and(inArray(missions.id, [...into.missionIds]), eq(missions.workspaceId, run.workspaceId)))

    return {
      missions: visions.map(mission => ({
        missionId: mission.id,
        visionId: mission.visionId,
        taskIds: placed.filter(task => task.missionId === mission.id).map(task => task.id)
      })),
      lineage
    }
  })

type DeployState = 'pending' | 'succeeded' | 'failed' | 'canceled'

type LineageRow = {
  readonly id: string
  readonly loop_id: string
  readonly status: string
  readonly input_json: JsonValue
  readonly output_json: JsonValue
}

/** Each Deploy a Release's lineage started, by its Deploy Run, with the Deploys it recorded, as it stands. */
const deploysOf = (tx: Transaction, lineage: readonly LineageRow[]) =>
  Effect.gen(function* () {
    const deployRuns = lineage.filter(row => row.loop_id === deployLoop)

    const recorded =
      deployRuns.length === 0
        ? []
        : yield* tx
            .select({ id: deploys.id, runId: deploys.runId, status: deploys.status })
            .from(deploys)
            .where(
              inArray(
                deploys.runId,
                deployRuns.map(row => row.id)
              )
            )
            .orderBy(desc(deploys.createdAt))

    return deployRuns.map(row => {
      const own = recorded.filter(deploy => deploy.runId === row.id)

      return {
        runId: row.id,
        deployIds: own.map(deploy => deploy.id),
        status: deployState(row.status, objectOf(row.output_json), own[0]?.status)
      }
    })
  })

/** The Deploy Targets a Release Run started Deploys to that did not succeed, each once. */
export const undeployedTargetsOf = (tx: Transaction, releaseRunId: string) =>
  Effect.gen(function* () {
    const lineage = yield* lineageOf(tx, releaseRunId)

    const targets = new Map(
      lineage.map(row => [row.id, stringOf(objectOf(row.input_json).target) ?? defaultDeployTarget])
    )

    const unsuccessful = (yield* deploysOf(tx, lineage)).filter(deploy => deploy.status !== 'succeeded')

    return [...new Set(unsuccessful.map(deploy => targets.get(deploy.runId) ?? defaultDeployTarget))]
  })

/**
 * How a Deploy Run ended: publishing a tag it does not deploy, as for a release candidate, succeeded, and holding a
 * deploy back that nobody chose to take changes away with is canceled.
 */
const deployState = (runStatus: string, output: JsonObject, recorded: string | undefined): DeployState => {
  if (!settled.includes(runStatus)) return 'pending'

  if (runStatus === 'canceled') return 'canceled'

  if (runStatus !== 'completed') return 'failed'

  const status = stringOf(output.status) ?? recorded

  if (status === 'deployed' || status === 'published') return 'succeeded'

  return status === 'not_deployed' ? 'canceled' : 'failed'
}

/**
 * How a Release or Release Set Run ended: published, not released when it ended with nothing to publish and no
 * failure, or failed; with its Output's status, its failure kind and its tag.
 */
const outcomeOf = (run: RunRow) => {
  const output = objectOf(run.outputJson)
  const status = run.status === 'completed' ? stringOf(output.status) : undefined

  const tags = releaseTags(output)

  const published = status !== undefined && publishedStatuses.has(status) && tags.length > 0
  const unreleased = !published && status !== undefined && unreleasedStatuses.has(status)

  return {
    outcome: published ? 'published' : unreleased ? 'not_released' : 'failed',
    ...(status === undefined ? undefined : { status }),
    ...(published && tags[0] !== undefined ? { tag: tags[0] } : undefined),
    ...(published && tags.length > 1 ? { tags } : undefined),
    ...(status === undefined || succeededStatuses.has(status) || unreleased ? undefined : { failure: status })
  }
}

const record = (tx: Transaction, occurrence: Event) =>
  Effect.flatMap(storeEventIn(tx, occurrence), event => intakeIn(tx, event))

/**
 * Records `release.finished` once per Mission a Release or Release Set Run that ended is attributed to, and once with
 * no Mission when it is attributed to none. A Release a Release Set started finishes as part of the set.
 */
export const releaseFinishedIn = (tx: Transaction, run: RunRow) =>
  Effect.gen(function* () {
    if (run.completedAt === null || !settled.includes(run.status)) return

    if (!isReleaseOrReleaseSetRun(run)) return

    if (run.repoBindingId !== null) yield* announceTaskDelivery(tx, run.workspaceId)

    if (run.parentRunId !== null) {
      const [parent] = yield* tx.select({ loopId: runs.loopId }).from(runs).where(eq(runs.id, run.parentRunId))

      if (parent !== undefined && isReleaseSetRun(parent)) return
    }

    const { missions: attributed, lineage } = yield* attributionOf(tx, run)
    const deployed = yield* deploysOf(tx, lineage)
    const ended = outcomeOf(run)
    const at = run.completedAt

    const finished = (mission: (typeof attributed)[number] | undefined) => {
      const occurrence = `${mission?.missionId ?? 'none'}:${at.getTime()}`

      const correlation = {
        ...(mission === undefined ? undefined : missionCorrelation(mission.missionId, mission.visionId)),
        runId: run.id
      }

      return pmEvent({
        eventType: releaseFinishedEvent,
        workspaceId: run.workspaceId,
        teamId: run.teamId ?? undefined,
        producer: 'release_records',
        subject: mission === undefined ? { kind: 'run', id: run.id } : { kind: 'mission', id: mission.missionId },
        version: at.getTime(),
        at,
        ...pmEventKeys(releaseFinishedEvent, run.id, occurrence),
        occurrence,
        correlation,
        data: { ...correlation, ...ended, taskIds: mission?.taskIds ?? [], deploys: deployed }
      })
    }

    if (attributed.length === 0) yield* record(tx, finished(undefined))
    else for (const mission of attributed) yield* record(tx, finished(mission))

    yield* closeCompletedMissionGrantIfDoneIn(tx, run, at)
  }).pipe(Effect.orDie)

/**
 * Records `mission.deploy_finished` once per Mission the Release that started a Deploy Run is attributed to, as that Deploy Run
 * settles.
 */
export const deployFinishedIn = (tx: Transaction, run: RunRow) =>
  Effect.gen(function* () {
    if (run.completedAt === null || !settled.includes(run.status) || run.loopId !== deployLoop) return

    if (run.parentRunId === null) return

    const [release] = yield* tx.select().from(runs).where(eq(runs.id, run.parentRunId))

    if (release === undefined || !isReleaseRun(release)) return

    const [set] =
      release.parentRunId === null ? [] : yield* tx.select().from(runs).where(eq(runs.id, release.parentRunId))

    const attributed = new Map<string, string | null>()

    for (const owner of [release, ...(set !== undefined && isReleaseSetRun(set) ? [set] : [])])
      for (const mission of (yield* attributionOf(tx, owner)).missions)
        attributed.set(mission.missionId, mission.visionId)

    const [deploy] = yield* deploysOf(tx, [
      { id: run.id, loop_id: run.loopId, status: run.status, input_json: run.inputJson, output_json: run.outputJson }
    ])

    if (deploy === undefined) return

    const at = run.completedAt
    const input = objectOf(run.inputJson)
    const tag = stringOf(input.tag)

    const data = {
      deployRunId: deploy.runId,
      deployIds: deploy.deployIds,
      environment: stringOf(input.target) ?? defaultDeployTarget,
      ...(tag === undefined ? undefined : { tag }),
      status: deploy.status
    }

    for (const [missionId, visionId] of attributed) {
      const correlation = { ...missionCorrelation(missionId, visionId), runId: release.id }
      const occurrence = `${missionId}:${at.getTime()}`

      yield* record(
        tx,
        pmEvent({
          eventType: missionDeployFinishedEvent,
          workspaceId: run.workspaceId,
          teamId: run.teamId ?? undefined,
          producer: 'release_records',
          subject: { kind: 'mission', id: missionId },
          version: at.getTime(),
          at,
          ...pmEventKeys(missionDeployFinishedEvent, run.id, occurrence),
          occurrence,
          correlation,
          data: { ...correlation, ...data }
        })
      )
    }
  }).pipe(Effect.orDie)
