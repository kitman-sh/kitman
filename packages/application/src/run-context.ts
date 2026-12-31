import {
  type BaseBranchLayer,
  type Continuing,
  type Event,
  ReleaseTrigger,
  ResolvedReleaseTrigger,
  type RunContext,
  type RunStarter,
  TaskOutcome,
  withMissionFallback
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import { milestones, missions, type repoBindings, runs, taskTeams, taskTypes, tasks, visions } from '@kitman/db'
import { readableMission, readableTeam, readableVision } from '@kitman/db/team-reader'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { recordedReleaseDue, releaseScopeOf } from './input-defaults'
import { attended } from './program-run/questions'
import type { Transaction } from './program-journal'
import { allRead, readersOf, resolveReleaseTriggerIn } from './release-trigger'
import { teamDelivery } from './team-delivery'

type Reader = Pick<Transaction, 'select'>

const isTrigger = Schema.is(ReleaseTrigger)

const isResolved = Schema.is(ResolvedReleaseTrigger)

const isOutcome = Schema.is(TaskOutcome)

/** What run context reads of the `release.due` Event a Run started on, or its release-set parent did. */
type ReleaseDueEvent = Pick<Event, 'eventType' | 'sourceKind'> & { readonly payload: Pick<Event['payload'], 'data'> }

/** The trigger a `release.due` Event Kitman recorded was scheduled under, whichever Team its Release runs in. */
const scheduledBy = (event: ReleaseDueEvent | undefined) => {
  if (event === undefined || !recordedReleaseDue(event)) return undefined

  const data = event.payload.data

  return RuntimeType.isJsonObject(data) && isResolved(data.releaseWhen) ? data.releaseWhen : undefined
}

/** The Milestone or Project a Release's Input says it ships, for a Run with no Task, from a `release.due` Kitman recorded. */
const recordedReleaseScope = (input: JsonValue | undefined, event: ReleaseDueEvent | undefined) =>
  recordedReleaseDue(event) && RuntimeType.isJsonObject(input) ? releaseScopeOf(input) : undefined

export type RunContextRequest = {
  readonly runId?: string | undefined
  readonly workspaceId: string
  readonly teamId?: string | undefined
  readonly taskId?: string | undefined
  /** The Mission, else the Vision, a Run with no Task was started for. */
  readonly missionId?: string | undefined
  readonly visionId?: string | undefined
  /** The Input as requested, whose `releaseTrigger` is the Run's own choice. */
  readonly input: JsonValue | undefined
  readonly requestedByUserId: string
  readonly automatic?: { readonly event: Event; readonly when?: { readonly name: string } | undefined } | undefined
  readonly parentRunId?: string | undefined
  /** The Run whose program started this top-level Run. */
  readonly startedByRunId?: string | undefined
  /** For a Release a release-set Run calls, the `release.due` Kitman recorded that started that Run. */
  readonly releaseSetDue?: ReleaseDueEvent | undefined
  readonly repoBinding?: typeof repoBindings.$inferSelect | undefined
  readonly branch: string
  readonly base: { readonly baseBranch: string | undefined; readonly layer: BaseBranchLayer }
  readonly continuing?: Continuing | undefined
}

const rootRunIdOf = (tx: Reader, request: RunContextRequest): Effect.Effect<string | undefined, Error> =>
  Effect.gen(function* () {
    if (request.parentRunId === undefined) return request.runId

    let currentId = request.parentRunId

    for (;;) {
      const [parent] = yield* tx
        .select({ id: runs.id, parentRunId: runs.parentRunId })
        .from(runs)
        .where(eq(runs.id, currentId))
        .limit(1)

      if (parent === undefined || parent.parentRunId === null) return parent?.id ?? currentId
      currentId = parent.parentRunId
    }
  })

const startedByOf = (tx: Reader, request: RunContextRequest): Effect.Effect<RunStarter, Error> =>
  Effect.gen(function* () {
    const starterId = request.parentRunId ?? request.startedByRunId

    if (starterId !== undefined) {
      const [starter] = yield* tx.select().from(runs).where(eq(runs.id, starterId)).limit(1)

      return {
        kind: 'run',
        runId: starterId,
        attended: starter === undefined ? false : yield* attended(tx, starter)
      }
    }

    const event = request.automatic?.event

    if (event === undefined) return { kind: 'person', userId: request.requestedByUserId, attended: true }

    if (event.source.kind === 'schedule')
      return { kind: 'schedule', scheduleId: event.source.scheduleId, eventId: event.id, attended: false }

    const data = event.payload.data

    return {
      kind: 'event',
      eventId: event.id,
      type: event.eventType,
      payload: RuntimeType.isJsonObject(data) ? data : {},
      ...(request.automatic?.when === undefined ? undefined : { whenClause: request.automatic.when.name }),
      attended: false
    }
  })

/**
 * The release trigger a Run uses and the layer it came from: the Input's `releaseTrigger` when it sets one, else the
 * trigger the `release.due` Event that started it was scheduled under, else the Project's, the Team's, the Workspace's.
 * A Task in no Project releases on merge under a `milestone` or `project` trigger it does not set itself.
 */
const releaseTriggerOf = (
  tx: Reader,
  request: RunContextRequest,
  projectId: string | undefined,
  taskInNoMission: boolean
) => {
  const own = RuntimeType.isJsonObject(request.input) ? request.input.releaseTrigger : undefined
  const run = isTrigger(own) ? own : undefined
  const scheduled = run === undefined ? scheduledBy(request.automatic?.event ?? request.releaseSetDue) : undefined

  return scheduled === undefined
    ? Effect.map(
        resolveReleaseTriggerIn(tx, { workspaceId: request.workspaceId, teamId: request.teamId, projectId, run }),
        resolved => withMissionFallback(resolved, !taskInNoMission)
      )
    : Effect.succeed(scheduled)
}

/**
 * What is true of a Run as Kitman admits it. A Task's key and title, and a Project's or Milestone's name, are left
 * out when one of the Run's readers may not read them; their ids stay.
 */
export const runContextIn = (tx: Reader, request: RunContextRequest): Effect.Effect<RunContext, Error> =>
  Effect.gen(function* () {
    const readers = request.teamId === undefined ? [{ person: undefined }] : yield* readersOf(tx, request.teamId)

    const [task] =
      request.taskId === undefined
        ? []
        : yield* tx
            .select({
              id: tasks.id,
              projectId: tasks.missionId,
              milestoneId: tasks.milestoneId,
              typeId: taskTypes.id,
              typeName: taskTypes.name,
              outcome: taskTypes.outcome
            })
            .from(tasks)
            .innerJoin(taskTypes, eq(taskTypes.id, tasks.typeId))
            .where(and(eq(tasks.id, request.taskId), eq(tasks.workspaceId, request.workspaceId)))
            .limit(1)

    const [shownTask] =
      task === undefined
        ? []
        : yield* tx
            .select({ key: tasks.taskKey, title: tasks.title })
            .from(tasks)
            .where(
              and(
                eq(tasks.id, task.id),
                allRead(readers, reader => readableTeam(tasks.teamId, reader))
              )
            )
            .limit(1)

    const scope =
      task === undefined
        ? recordedReleaseScope(request.input, request.automatic?.event ?? request.releaseSetDue)
        : undefined

    const projectId = task === undefined ? (scope?.projectId ?? request.missionId) : (task.projectId ?? undefined)
    const milestoneId = task === undefined ? scope?.milestoneId : (task.milestoneId ?? undefined)

    const [mission] =
      projectId === undefined
        ? []
        : yield* tx
            .select({ visionId: missions.visionId })
            .from(missions)
            .where(and(eq(missions.id, projectId), eq(missions.workspaceId, request.workspaceId)))
            .limit(1)

    const visionId = projectId === undefined ? request.visionId : (mission?.visionId ?? undefined)

    const [shownVision] =
      visionId === undefined
        ? []
        : yield* tx
            .select({ name: visions.name })
            .from(visions)
            .where(
              and(
                eq(visions.id, visionId),
                eq(visions.workspaceId, request.workspaceId),
                allRead(readers, reader => readableVision(visions.id, reader))
              )
            )
            .limit(1)

    const [shownMission] =
      projectId === undefined
        ? []
        : yield* tx
            .select({ name: missions.name })
            .from(missions)
            .where(
              and(
                eq(missions.id, projectId),
                eq(missions.workspaceId, request.workspaceId),
                allRead(readers, reader => readableMission(missions.id, reader))
              )
            )
            .limit(1)

    const [shownMilestone] =
      milestoneId === undefined
        ? []
        : yield* tx
            .select({ name: milestones.name })
            .from(milestones)
            .where(
              and(
                eq(milestones.id, milestoneId),
                allRead(readers, reader => readableMission(milestones.missionId, reader))
              )
            )
            .limit(1)

    const [team] =
      request.teamId === undefined
        ? []
        : yield* tx.select({ key: taskTeams.key }).from(taskTeams).where(eq(taskTeams.teamId, request.teamId)).limit(1)

    const binding = request.repoBinding

    const rootRunId = yield* rootRunIdOf(tx, request)

    return {
      ...(request.runId === undefined ? undefined : { runId: request.runId }),
      ...(rootRunId === undefined ? undefined : { rootRunId }),
      ...(task === undefined
        ? undefined
        : {
            task: {
              id: task.id,
              ...shownTask,
              type: { id: task.typeId, name: task.typeName },
              ...(isOutcome(task.outcome) ? { outcome: task.outcome } : undefined)
            }
          }),
      ...(projectId === undefined ? undefined : { mission: { id: projectId, ...shownMission } }),
      ...(visionId === undefined ? undefined : { vision: { id: visionId, ...shownVision } }),
      ...(milestoneId === undefined ? undefined : { milestone: { id: milestoneId, ...shownMilestone } }),
      ...(request.teamId === undefined || team === undefined
        ? undefined
        : {
            team: {
              id: request.teamId,
              key: team.key,
              delivery: yield* teamDelivery(tx, { teamId: request.teamId, workspaceId: request.workspaceId })
            }
          }),
      ...(binding === undefined
        ? undefined
        : {
            repository: {
              repoBinding: {
                id: binding.id,
                provider: binding.provider,
                host: binding.host,
                owner: binding.owner,
                name: binding.name,
                ...(binding.pathPrefix === null ? undefined : { pathPrefix: binding.pathPrefix })
              },
              defaultBranch: binding.defaultTargetBranch
            },
            baseBranch: {
              branch: request.base.baseBranch ?? binding.defaultTargetBranch,
              layer: request.base.layer
            }
          }),
      branch: request.branch,
      startedBy: yield* startedByOf(tx, request),
      releaseTrigger: yield* releaseTriggerOf(tx, request, projectId, task !== undefined && projectId === undefined),
      ...(request.continuing === undefined ? undefined : { continuing: request.continuing })
    }
  })

/** The release trigger a Run's context holds, for a Run admitted with one. */
export const contextReleaseTrigger = (context: RunContext | null) =>
  context !== null && isResolved(context.releaseTrigger) ? context.releaseTrigger : undefined
