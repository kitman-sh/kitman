import { rawQuery } from '../raw-query'
import * as Schema from 'effect/Schema'
import { isWholeNumber, Numeric, standard, standardResponse } from '@kitman/core/schema'
import { currentDate } from '@kitman/core/time'
import type { JsonValue } from '@kitman/core/runtime-type'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import {
  ProjectedRun,
  Run,
  RunActionList,
  RunActionTake,
  RunChildList,
  RunActionTaken,
  RunAnswer,
  QuestionRating,
  RunArtifactSearchResult,
  GraphlessRunList,
  RunList,
  RunShow,
  RunStart,
  RunStarted,
  RunStartPreview,
  TaskRuns,
  Timestamp,
  LatestLoopRuns,
  LatestTaskRuns,
  TaskLoopAssignment,
  ProgramLoopList,
  LoopDetail,
  ScheduleVersion,
  UnboundScheduleList,
  AutomaticStartList,
  ProgramAgentList,
  ResolvedProgramAgent,
  RunCloseInput,
  RunDrift,
  RunDriftDismiss,
  RunIntent,
  RunIntentAmend,
  RunDisplayStates,
  RunChangesRequest,
  RunChangesRequested,
  RunRecoverInput,
  RunRecovery,
  RunConversation,
  RunConversationClaimInput,
  RunConversationOutputInput,
  mintConverseCredential,
  RunConversationCompleteInput,
  RunConversationEndInput,
  RunConversationLease,
  RunConversationLeaseInput,
  RunConversationSettled,
  RunResumeInput,
  RunSteerInput,
  RunSteerSent,
  RunWaitResult,
  RunWaitUntils,
  type Question as QuestionModel,
  type Run as RunModel,
  Question,
  QuestionAnswerCreate,
  QuestionList,
  QuestionMessage,
  QuestionMessagePage,
  QuestionReplyCreate,
  StepAttemptList,
  StepAttemptSessionUpdateList,
  ControlCommand
} from '@kitman/core'
import {
  Drift,
  Intents,
  type Boundary,
  type DriftReport,
  type IntentRecord,
  type JudgementRecord
} from '@kitman/oversight'
import { TeamReader } from '@kitman/db/team-reader'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import { teamReaderOf, type ActorContext } from '../auth/actor-context'
import type { RunEffect } from '../plugins/effect'
import {
  ApplicationError,
  KitmanDb,
  ProgramEvents,
  programAgents,
  programLoopDetail,
  programLoops,
  ProgramRunStore,
  currentScheduleVersion,
  isOfferedOptIn,
  resolvedAgent,
  setOfferedSchedule,
  setScheduleEnabled,
  setTeamWhenClause,
  unboundSchedules,
  RunOperations,
  RunStore,
  type RunAuthorization
} from '@kitman/application'
import { RunService, type RunServiceValue } from '../services/run.service'
import { stepCredentialSecret } from '../services/runner.service'
import { TeamService } from '../services/team-context.service'
import {
  requireTeamContentAccessForActor,
  WorkspaceAccessService,
  teamContent
} from '../services/workspace-access.service'
import { BadRequestError, ConflictError, ForbiddenError, HttpError, NotFoundError } from '../http-error'
import { ChangeRequestService } from '../services/change-request.service'
import { actorRef, requireTeamAccess, requireWorkspaceAccess } from './lifecycle-support'
import { TaskCreateForLoop, TaskQueries, TaskView } from '@kitman/tasks/application'

/** The new Task, and the Run it started or why it could not start one. */
const TaskCreatedForLoop = Schema.Struct({
  task: TaskView,
  started: Schema.optionalKey(RunStarted),
  refused: Schema.optionalKey(Schema.Struct({ code: Schema.String, reason: Schema.String }))
})

type LoopRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<
    | RunService
    | RunStore
    | ProgramRunStore
    | KitmanDb
    | RunOperations
    | TeamService
    | WorkspaceAccessService
    | ProgramEvents
    | Intents
    | Drift
    | ChangeRequestService
    | TaskQueries
  >
}

const parseLoopRouteContext = createAuthenticatedRouteContextParser<LoopRouteContext>()

const displayState = `(${RunDisplayStates.join('|')})`

const displayStateList = new RegExp(`^${displayState}(,${displayState})*$`, 'u')

class LoopRouteConfigurationError extends Data.TaggedError('LoopRouteConfigurationError')<{
  readonly message: string
}> {}

/**
 * Starting or acting on a Run needs Workspace membership, and a private Team's membership for its Runs. A Run with no
 * Task also needs its private Mission's and Vision's, which only the Run's row tells.
 */
export function requireRunAccess(
  actor: ActorContext,
  run: { readonly id: string; readonly workspaceId: string; readonly teamId?: string; readonly taskId?: string }
) {
  return Effect.gen(function* () {
    yield* requireTeamContentAccessForActor(yield* WorkspaceAccessService, actor, {
      workspaceId: run.workspaceId,
      teamId: run.teamId
    })

    if (run.taskId === undefined)
      yield* RunService.use(runs => runs.get(run.id)).pipe(Effect.provideService(TeamReader, teamReaderOf(actor)))

    return {
      actor: actorRef(actor),
      workspaceId: run.workspaceId,
      ...(run.teamId === undefined ? undefined : { teamId: run.teamId }),
      canRead: true,
      canWrite: true
    } satisfies RunAuthorization
  })
}

function authorizedRun<A, Requirements>(
  actor: ActorContext,
  runId: string,
  action: (
    service: RunServiceValue,
    run: RunModel,
    authorization: RunAuthorization
  ) => Effect.Effect<A, Error, Requirements>
) {
  return Effect.gen(function* () {
    const service = yield* RunService
    const run = yield* service.get(runId)
    const authorization = yield* requireRunAccess(actor, run)

    return yield* action(service, run, authorization)
  })
}

/** Lets a Run start in a Team of the Workspace whose content the actor may read. */
export function teamAuthorizer(actor: ActorContext, workspaceId: string) {
  return Effect.gen(function* () {
    const teams = yield* TeamService
    const workspaceAccess = yield* WorkspaceAccessService

    return (teamId: string) =>
      Effect.gen(function* () {
        const team = yield* teams.get(teamId)

        if (team.workspaceId !== workspaceId) return yield* new ForbiddenError('The Team is not in this Workspace')
        yield* requireTeamContentAccessForActor(workspaceAccess, actor, teamContent(team))
      })
  })
}

/** A second Run of a Loop on its Task conflicts with the one that has not settled; programs keep its 423 or 500. */
const unsettledConflict = <Failure>(failure: Failure) =>
  failure instanceof ApplicationError && failure.code === 'task_run_unsettled'
    ? new HttpError(409, failure.code, failure.message)
    : failure

const settledRunStatuses: readonly RunModel['status'][] = ['completed', 'failed', 'canceled', 'expired']

/**
 * A member reads and writes a Workspace's Loops and Agents; a Team's only with access to its content. Returns the scope
 * with the Team's id, which `teamId` names by id or key.
 */
function requireLoopScope(
  actor: ActorContext,
  scope: { readonly workspaceId: string; readonly teamId?: string | undefined }
) {
  return Effect.gen(function* () {
    const access = yield* WorkspaceAccessService
    yield* access.requireWorkspaceMember(actor, scope.workspaceId)

    if (scope.teamId === undefined) return { workspaceId: scope.workspaceId }
    // Team content is open to the Workspace's members (ADR-0053), whose membership is checked above.
    const team = yield* (yield* TeamService).get(scope.teamId, scope.workspaceId)

    return { workspaceId: scope.workspaceId, teamId: team.id }
  })
}

/** A person, or the person an agent acts for; autonomous agents neither start Runs nor answer Questions. */
export function requesterOf(actor: ActorContext, refusal: string) {
  if (actor.actorType === 'agent') return Effect.fail(new ForbiddenError(refusal))

  return Effect.succeed(actor.actorType === 'human' ? actor.userId : actor.delegatedByUserId)
}

const scheduleSwitchedByPerson =
  'A person or their delegated agent switches a Schedule, and its Runs act for that person'

/** A Run's Intent: the latest version and every version, oldest first. */
function runIntentOf(runId: string, history: readonly IntentRecord[]) {
  const versions = history.map(record => ({
    ...record.intent,
    change: record.change,
    author: record.author,
    createdAt: record.at.toISOString()
  }))

  const current = versions.at(-1)

  return { runId, ...(current === undefined ? undefined : { current }), versions }
}

const driftReportOf = (report: DriftReport) => ({
  ...report,
  history: report.history.map(entry => ({ ...entry, at: entry.at.toISOString() }))
})

/** A Run's Drift Reports, boundaries and Judgements; a boundary shows its evidence's shape, not its content. */
function runDriftOf(
  runId: string,
  drift: {
    readonly reports: readonly DriftReport[]
    readonly boundaries: readonly Boundary[]
    readonly judgements: readonly JudgementRecord[]
  }
) {
  return {
    runId,
    reports: drift.reports.map(driftReportOf),
    boundaries: drift.boundaries.map(boundary => ({
      stepAttemptId: boundary.stepAttemptId,
      stepKey: boundary.stepKey,
      ...(boundary.intentVersion === undefined ? undefined : { intentVersion: boundary.intentVersion }),
      ...(boundary.evidence === undefined
        ? undefined
        : {
            evidence: {
              kind: boundary.evidence.kind,
              ...(boundary.evidence.kind === 'change' ? { changedPaths: boundary.evidence.changedPaths } : undefined),
              truncated: boundary.evidence.truncated
            }
          }),
      ...(boundary.uncheckedReason === undefined ? undefined : { uncheckedReason: boundary.uncheckedReason }),
      createdAt: boundary.at.toISOString()
    })),
    judgements: drift.judgements.map(judgement => ({
      id: judgement.id,
      final: judgement.final,
      status: judgement.status,
      ...(judgement.stepAttemptId === undefined ? undefined : { stepAttemptId: judgement.stepAttemptId }),
      ...(judgement.intentVersion === undefined ? undefined : { intentVersion: judgement.intentVersion }),
      ...judgement.reading,
      ...(judgement.skipReason === undefined ? undefined : { skipReason: judgement.skipReason }),
      createdAt: judgement.createdAt.toISOString(),
      ...(judgement.settledAt === undefined ? undefined : { settledAt: judgement.settledAt.toISOString() })
    }))
  }
}

function requireResponder(
  actor: ActorContext,
  run: RunModel,
  question: QuestionModel,
  answer: { readonly userId: string; readonly value: string }
) {
  return Effect.gen(function* () {
    if (question.runId !== run.id) return yield* new ForbiddenError('Question does not belong to this Run')

    // A split from before Questions were marked human-only is a person's to answer too.
    if ((question.humanOnly === true || question.split !== undefined) && actor.actorType !== 'human')
      return yield* new ApplicationError('HumanOnly', 'Only a person may answer this Question')
    const membership = yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, run.workspaceId)

    const allowed =
      question.responderPolicy.eligibleMemberIds.includes(answer.userId) ||
      (question.responderPolicy.allowWorkspaceAdmins &&
        (membership.workspaceRole === 'owner' || membership.workspaceRole === 'admin'))

    if (!allowed) return yield* new ForbiddenError('Question responder permission required')
  })
}

// SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
export const LoopRoutes = new Elysia({ tags: ['Loop runs'] })
  .get(
    '/runs/:runId',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const runService = yield* RunService
          const run = yield* runService.get(params.runId)
          yield* requireRunAccess(actor, run)

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* (yield* RunOperations).projected(run)) as never
        })
      )
    },
    { params: standard(Schema.Struct({ runId: Schema.String })), response: { 200: standardResponse(ProjectedRun) } }
  )
  .post(
    '/teams/:teamId/program-runs',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          if (actor.actorType === 'agent')
            return yield* new ForbiddenError('A program Run is started by a person or their delegated agent')
          const team = yield* (yield* TeamService).get(params.teamId)
          yield* requireTeamContentAccessForActor(yield* WorkspaceAccessService, actor, teamContent(team))
          const programs = yield* ProgramRunStore

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* programs.admit({
            workspaceId: team.workspaceId,
            teamId: team.id,
            loop: body.loop,
            // SAFETY: Elysia parsed the body from JSON.
            input: body.input as JsonValue,
            actor: actorRef(actor),
            requestedByUserId: actor.actorType === 'human' ? actor.userId : actor.delegatedByUserId
          })) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ teamId: Schema.String })),
      body: standard(
        Schema.Struct({
          loop: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
          input: Schema.Unknown
        })
      ),
      response: { 200: standardResponse(Run) }
    }
  )
  .get(
    '/teams/:teamId/artifacts/search',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const team = yield* (yield* TeamService).get(params.teamId)
          yield* requireTeamContentAccessForActor(yield* WorkspaceAccessService, actor, teamContent(team))

          const items = yield* (yield* ProgramRunStore).searchArtifacts({
            workspaceId: team.workspaceId,
            teamIds: [team.id],
            query: query.query,
            ...(query.limit === undefined ? undefined : { limit: query.limit })
          })

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return { items } as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ teamId: Schema.String })),
      transform: rawQuery,
      query: standard(
        Schema.Struct({
          query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_000)),
          limit: Schema.optionalKey(Numeric.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(50)))
        })
      ),
      response: { 200: standardResponse(RunArtifactSearchResult) }
    }
  )
  .post(
    '/runs/start',
    ({ body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const requestedByUserId = yield* requesterOf(actor, 'A Run is started by a person or their delegated agent')
          yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, body.workspaceId)
          const teams = yield* TeamService
          const workspaceAccess = yield* WorkspaceAccessService

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* (yield* RunOperations)
            .start({
              ...body,
              actor: actorRef(actor),
              requestedByUserId,
              authorize: teamId =>
                Effect.gen(function* () {
                  const team = yield* teams.get(teamId)

                  if (team.workspaceId !== body.workspaceId)
                    return yield* new ForbiddenError('The Team is not in this Workspace')
                  yield* requireTeamContentAccessForActor(workspaceAccess, actor, teamContent(team))
                })
            })
            .pipe(Effect.mapError(unsettledConflict))) as never
        })
      )
    },
    { body: standard(RunStart), response: { 200: standardResponse(RunStarted) } }
  )
  .post(
    '/workspaces/:workspaceId/tasks/:taskId/agent',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const requestedByUserId = yield* requesterOf(
            actor,
            'A Task is handed to a Loop by a person or their delegated agent'
          )

          yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, params.workspaceId)

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* (yield* RunOperations).assign({
            workspaceId: params.workspaceId,
            task: params.taskId,
            loop: body.loop,
            ...(body.overrideBlockers === undefined ? undefined : { overrideBlockers: body.overrideBlockers }),
            actor: actorRef(actor),
            requestedByUserId,
            authorize: yield* teamAuthorizer(actor, params.workspaceId)
          })) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String, taskId: Schema.String })),
      body: standard(TaskLoopAssignment),
      response: { 200: standardResponse(RunStarted) }
    }
  )
  .post(
    '/workspaces/:workspaceId/tasks/for-loop',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const requestedByUserId = yield* requesterOf(
            actor,
            'A Task is handed to a Loop by a person or their delegated agent'
          )

          yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, params.workspaceId)
          const teams = yield* TeamService
          const workspaceAccess = yield* WorkspaceAccessService
          const { loop, overrideBlockers, ...task } = body

          const created = yield* (yield* RunOperations).createTask({
            workspaceId: params.workspaceId,
            task,
            loop,
            ...(overrideBlockers === undefined ? undefined : { overrideBlockers }),
            actor: actorRef(actor),
            requestedByUserId,
            authorize: teamId =>
              Effect.gen(function* () {
                const team = yield* teams.get(teamId)

                if (team.workspaceId !== params.workspaceId)
                  return yield* new ForbiddenError('The Team is not in this Workspace')
                yield* requireTeamContentAccessForActor(workspaceAccess, actor, teamContent(team))
              })
          })

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return {
            task: yield* (yield* TaskQueries).present(created.task),
            ...(created.started === undefined ? undefined : { started: created.started }),
            ...(created.refused === undefined ? undefined : { refused: created.refused })
          } as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      body: standard(TaskCreateForLoop),
      response: { 200: standardResponse(TaskCreatedForLoop) }
    }
  )
  .post(
    '/runs/preview',
    ({ body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, body.workspaceId)
          const teams = yield* TeamService
          const workspaceAccess = yield* WorkspaceAccessService

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* (yield* RunOperations).preview({
            ...body,
            ...(body.devVersionId === undefined && actor.actorType === 'agent'
              ? undefined
              : {
                  requestedByUserId: yield* requesterOf(actor, 'A dev version is previewed by its author')
                }),
            authorize: teamId =>
              Effect.gen(function* () {
                const team = yield* teams.get(teamId)

                if (team.workspaceId !== body.workspaceId)
                  return yield* new ForbiddenError('The Team is not in this Workspace')
                yield* requireTeamContentAccessForActor(workspaceAccess, actor, teamContent(team))
              })
          })) as never
        })
      )
    },
    { body: standard(RunStart), response: { 200: standardResponse(RunStartPreview) } }
  )
  .get(
    '/workspaces/:workspaceId/tasks/:taskId/runs',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, params.workspaceId)

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* (yield* RunOperations).forTask({
            workspaceId: params.workspaceId,
            task: params.taskId
          })) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String, taskId: Schema.String })),
      response: { 200: standardResponse(TaskRuns) }
    }
  )
  .get(
    '/workspaces/:workspaceId/task-runs',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, params.workspaceId)

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* (yield* RunOperations).latestForTasks({
            workspaceId: params.workspaceId,
            taskIds: query.taskIds.split(',').filter(taskId => taskId !== '')
          })) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      /** Comma-separated Task ids. */
      transform: rawQuery,
      query: standard(Schema.Struct({ taskIds: Schema.String.check(Schema.isMaxLength(20_000)) })),
      response: { 200: standardResponse(LatestTaskRuns) }
    }
  )
  .get(
    '/workspaces/:workspaceId/loop-runs',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, params.workspaceId)

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* (yield* RunOperations).latestForLoops({
            workspaceId: params.workspaceId,
            loops: query.loops.split(',').filter(loop => loop !== ''),
            ...(query.teamId === undefined ? undefined : { teamId: query.teamId })
          })) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      transform: rawQuery,
      query: standard(
        Schema.Struct({
          /** Comma-separated Loop ids. */
          loops: Schema.String.check(Schema.isMaxLength(20_000)),
          teamId: Schema.optionalKey(Schema.String)
        })
      ),
      response: { 200: standardResponse(LatestLoopRuns) }
    }
  )
  .get(
    '/workspaces/:workspaceId/program-loops',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const scope = yield* requireLoopScope(actor, { workspaceId: params.workspaceId, teamId: query.teamId })

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return { items: yield* KitmanDb.use(db => programLoops(db, scope)) } as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      transform: rawQuery,
      query: standard(Schema.Struct({ teamId: Schema.optionalKey(Schema.String) })),
      response: { 200: standardResponse(ProgramLoopList) }
    }
  )
  .get(
    '/workspaces/:workspaceId/program-loops/:loop',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const scope = yield* requireLoopScope(actor, { workspaceId: params.workspaceId, teamId: query.teamId })

          const resolved = yield* KitmanDb.use(db => programLoopDetail(db, { ...scope, loop: params.loop }))

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return { id: params.loop, ...(resolved === undefined ? undefined : { resolved }) } as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String, loop: Schema.String })),
      transform: rawQuery,
      query: standard(Schema.Struct({ teamId: Schema.optionalKey(Schema.String) })),
      response: { 200: standardResponse(LoopDetail) }
    }
  )
  .put(
    '/workspaces/:workspaceId/program-loops/:loop/schedule',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, scheduleSwitchedByPerson)
          yield* requireLoopScope(actor, { workspaceId: params.workspaceId })

          const team =
            body.teamId === undefined ? undefined : yield* (yield* TeamService).get(body.teamId, params.workspaceId)

          if (team !== undefined)
            yield* requireTeamContentAccessForActor(yield* WorkspaceAccessService, actor, teamContent(team))

          const scope = { workspaceId: params.workspaceId, teamId: team?.id, loop: params.loop }
          const detail = (db: KitmanDb['Service']) => programLoopDetail(db, scope)
          const offer = (yield* KitmanDb.use(detail))?.schedule

          yield* KitmanDb.use(db =>
            db.transaction(tx =>
              setOfferedSchedule(tx, {
                workspaceId: params.workspaceId,
                loopId: params.loop,
                offer,
                on: body.on,
                ...(team === undefined ? undefined : { teamId: team.id }),
                ...(body.repoBindingId === undefined ? undefined : { repoBindingId: body.repoBindingId }),
                userId
              })
            )
          )

          const resolved = yield* KitmanDb.use(detail)

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return { id: params.loop, ...(resolved === undefined ? undefined : { resolved }) } as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String, loop: Schema.String })),
      body: standard(
        Schema.Struct({
          on: Schema.Boolean,
          teamId: Schema.optionalKey(Schema.String),
          repoBindingId: Schema.optionalKey(Schema.String)
        })
      ),
      response: { 200: standardResponse(LoopDetail) },
      detail: {
        description:
          "Turns the Loop's offered Schedule on or off: for the Workspace, or for a Loop whose Schedule is team-repository for one Team (`teamId`, by id or key) and one of its RepoBindings (`repoBindingId`), whose scheduled Runs start in that Team on that repository. The offer is the one the named Team's Loop makes, whose detail it returns. Each opt-in turns off alone, also where the Loop no longer offers its Schedule; its scheduled Runs act for whoever turned it on."
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/unbound-schedules',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* requireWorkspaceAccess(actor, params.workspaceId)

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return { items: yield* KitmanDb.use(db => unboundSchedules(db, params.workspaceId)) } as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      response: { 200: standardResponse(UnboundScheduleList) },
      detail: {
        description:
          "The Schedules with no Loop to start, of the Teams and Visions the caller may read: a Team's from before Schedules named a Loop, one whose Loop (`loopId`) its Team or the Workspace no longer has, and those catalog measures record on. The first two start nothing until published with a Loop the Team has."
      }
    }
  )
  .put(
    '/schedules/:scheduleId/enabled',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, scheduleSwitchedByPerson)
          const current = yield* KitmanDb.use(db => currentScheduleVersion(db, params.scheduleId))

          if (current === undefined) return yield* new NotFoundError('Schedule not found')
          yield* requireWorkspaceAccess(actor, current.workspaceId)
          const { teamId } = current

          if (teamId !== null) yield* requireTeamAccess(actor, teamId)

          if (teamId === null || isOfferedOptIn(current))
            return yield* new BadRequestError(
              "This Schedule is no Team's own: a Loop's offered Schedule turns on and off with loops.setSchedule, and a measure's in its Vision's settings"
            )

          const switched = yield* KitmanDb.use(db =>
            db.transaction(tx =>
              setScheduleEnabled(tx, { scheduleId: params.scheduleId, teamId, enabled: body.enabled, userId })
            )
          )

          if (switched === undefined) return yield* new NotFoundError('Schedule not found')

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return switched as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ scheduleId: Schema.String })),
      body: standard(Schema.Struct({ enabled: Schema.Boolean })),
      response: { 200: standardResponse(ScheduleVersion) },
      detail: {
        description:
          "Turns a Team's Schedule on or off by publishing a version that differs only in its status, for a person, or their agent, who may publish a version for that Team. Its scheduled Runs act for the person who turned it on. One already so is returned unchanged. A Loop's offered Schedule switches with loops.setSchedule instead."
      }
    }
  )
  .put(
    '/teams/:teamId/program-loops/:loop/when',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'A person turns an automatic start on or off')
          const team = yield* (yield* TeamService).get(params.teamId)
          yield* requireTeamContentAccessForActor(yield* WorkspaceAccessService, actor, teamContent(team))
          const scope = { workspaceId: team.workspaceId, teamId: team.id, loop: params.loop }
          const detail = (db: KitmanDb['Service']) => programLoopDetail(db, scope)

          if ((yield* KitmanDb.use(detail))?.when.some(clause => clause.event === body.event) !== true)
            return yield* new BadRequestError(`Loop "${params.loop}" has no When Clause on ${body.event} in this Team`)

          yield* KitmanDb.use(db =>
            db.transaction(tx =>
              setTeamWhenClause(tx, {
                workspaceId: team.workspaceId,
                teamId: team.id,
                loop: params.loop,
                event: body.event,
                on: body.on,
                userId
              })
            )
          )

          const resolved = yield* KitmanDb.use(detail)

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return { id: params.loop, ...(resolved === undefined ? undefined : { resolved }) } as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ teamId: Schema.String, loop: Schema.String })),
      body: standard(Schema.Struct({ event: Schema.String, on: Schema.Boolean })),
      response: { 200: standardResponse(LoopDetail) },
      detail: {
        description:
          "Turns the Loop's When Clause on an Event type on or off for the Team. An opt-in clause starts no Run until a Team turns it on."
      }
    }
  )
  .get(
    '/teams/:teamId/automatic-starts',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const team = yield* (yield* TeamService).get(params.teamId)
          yield* requireTeamContentAccessForActor(yield* WorkspaceAccessService, actor, teamContent(team))

          const items = yield* (yield* ProgramEvents).starts({
            workspaceId: team.workspaceId,
            teamId: team.id,
            ...(query.limit === undefined ? undefined : { limit: query.limit })
          })

          return { items: [...items] }
        })
      )
    },
    {
      params: standard(Schema.Struct({ teamId: Schema.String })),
      transform: rawQuery,
      query: standard(
        Schema.Struct({
          limit: Schema.optionalKey(Numeric.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(200)))
        })
      ),
      response: { 200: standardResponse(AutomaticStartList) },
      detail: {
        description:
          'What recent Events did to program Loops in the Team: the Run each started, or why it started none.'
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/program-agents',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const scope = yield* requireLoopScope(actor, { workspaceId: params.workspaceId, teamId: query.teamId })

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return {
            items: yield* KitmanDb.use(db =>
              programAgents(db, {
                ...scope,
                ...(query.loop === undefined ? undefined : { loop: query.loop })
              })
            )
          } as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      transform: rawQuery,
      query: standard(
        Schema.Struct({
          teamId: Schema.optionalKey(Schema.String),
          loop: Schema.optionalKey(Schema.String)
        })
      ),
      response: { 200: standardResponse(ProgramAgentList) }
    }
  )
  .get(
    '/workspaces/:workspaceId/agents/resolved',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const scope = yield* requireLoopScope(actor, { workspaceId: params.workspaceId, teamId: query.teamId })

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* KitmanDb.use(db =>
            resolvedAgent(db, {
              ...scope,
              agent: query.agent,
              ...(query.loop === undefined ? undefined : { loop: query.loop })
            })
          )) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String.check(Schema.isMinLength(1)) })),
      transform: rawQuery,
      query: standard(
        Schema.Struct({
          teamId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
          agent: Schema.String.check(Schema.isMinLength(1)),
          loop: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
        })
      ),
      response: { 200: standardResponse(ResolvedProgramAgent) },
      detail: {
        description:
          'One Agent as it resolves for the Workspace or Team (optionally within a Loop), with per-field sources naming the layer, Agent Rule, or Model Profile that set each field.'
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/runs',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, params.workspaceId)
          const { state, graph, ...filters } = query

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* (yield* RunOperations).list({
            workspaceId: params.workspaceId,
            ...filters,
            ...(graph === undefined ? undefined : { graph: graph === 'true' }),
            ...(state === undefined
              ? undefined
              : { states: state.split(',').flatMap(named => RunDisplayStates.filter(known => known === named)) })
          })) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      transform: rawQuery,
      query: standard(
        Schema.Struct({
          loop: Schema.optionalKey(Schema.String),
          /** Comma-separated display states. */
          state: Schema.optionalKey(Schema.String.check(Schema.isPattern(displayStateList))),
          teamId: Schema.optionalKey(Schema.String),
          /** The Task's id or any key it has had. */
          task: Schema.optionalKey(Schema.String),
          createdAfter: Schema.optionalKey(Timestamp),
          /** The id of the person the Runs act for. */
          requestedBy: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
          /** Words in the Task's key or title, or the Loop, ignoring case. */
          search: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
          limit: Schema.optionalKey(Numeric.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))),
          cursor: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
          /** `false` leaves out each Run's mini graph and Step states and reads no Run journal for them. */
          graph: Schema.optionalKey(Schema.Literals(['true', 'false']))
        })
      ),
      response: { 200: standardResponse(Schema.Union([RunList, GraphlessRunList])) }
    }
  )
  .get(
    '/runs/:runId/overview',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        authorizedRun(actor, params.runId, () =>
          Effect.gen(function* () {
            // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
            return (yield* (yield* RunOperations).show(params.runId)) as never
          })
        )
      )
    },
    { params: standard(Schema.Struct({ runId: Schema.String })), response: { 200: standardResponse(RunShow) } }
  )
  .get(
    '/runs/:runId/wait',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        authorizedRun(actor, params.runId, () =>
          Effect.gen(function* () {
            // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
            return (yield* (yield* RunOperations).wait({
              runId: params.runId,
              until: query.until ?? 'attention',
              // Bun drops a request idle for 10 seconds.
              timeoutMillis: (query.timeoutSeconds ?? 8) * 1_000
            })) as never
          })
        )
      )
    },
    {
      params: standard(Schema.Struct({ runId: Schema.String })),
      transform: rawQuery,
      query: standard(
        Schema.Struct({
          until: Schema.optionalKey(Schema.Literals(RunWaitUntils)),
          timeoutSeconds: Schema.optionalKey(
            Numeric.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(8))
          )
        })
      ),
      response: { 200: standardResponse(RunWaitResult) }
    }
  )
  .post(
    '/runs/:runId/answer',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const answeredByUserId = yield* requesterOf(actor, 'Autonomous agents cannot answer Questions')
          const services = yield* Effect.context<WorkspaceAccessService>()

          return yield* authorizedRun(actor, params.runId, (_service, currentRun) =>
            Effect.gen(function* () {
              // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
              return (yield* (yield* RunOperations).answer({
                runId: currentRun.id,
                value: body.value,
                ...(body.question === undefined ? undefined : { question: body.question }),
                answeredByUserId,
                ...(actor.actorType === 'human' ? undefined : { byAgent: true as const }),
                idempotencyKey: body.idempotencyKey,
                authorize: question =>
                  requireResponder(actor, currentRun, question, { userId: answeredByUserId, value: body.value }).pipe(
                    Effect.provideContext(services)
                  )
              })) as never
            })
          )
        })
      )
    },
    {
      params: standard(Schema.Struct({ runId: Schema.String })),
      body: standard(RunAnswer),
      response: { 200: standardResponse(Question) }
    }
  )
  .post(
    '/runs/:runId/steer',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* requesterOf(actor, 'Autonomous agents cannot steer Runs')

          return yield* authorizedRun(actor, params.runId, (_service, currentRun) =>
            Effect.gen(function* () {
              // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
              return (yield* (yield* RunOperations).steer({
                runId: currentRun.id,
                ...(body.stepAttemptId === undefined ? undefined : { stepAttemptId: body.stepAttemptId }),
                text: body.text,
                sender: actorRef(actor),
                idempotencyKey: body.idempotencyKey
              })) as never
            })
          )
        })
      )
    },
    {
      params: standard(Schema.Struct({ runId: Schema.String })),
      body: standard(RunSteerInput),
      response: { 200: standardResponse(RunSteerSent) }
    }
  )
  .post(
    '/runs/:runId/request-changes',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const requestedByUserId = yield* requesterOf(
            actor,
            'Changes are requested by a person or their delegated agent'
          )

          return yield* authorizedRun(actor, params.runId, (_service, currentRun) =>
            Effect.gen(function* () {
              if (!settledRunStatuses.includes(currentRun.status))
                return yield* new ConflictError('The Run is still working; ask the agent instead')

              if (currentRun.taskId === undefined)
                return yield* new ConflictError('The Run has no Task to start the next Run on')
              const operations = yield* RunOperations
              const { changeRequest } = (yield* operations.show(currentRun.id)).header

              if (changeRequest === undefined) return yield* new ConflictError('The Run opened no ChangeRequest')

              yield* operations.checkHold({
                workspaceId: currentRun.workspaceId,
                taskId: currentRun.taskId,
                requestedByUserId,
                overrideBlockers: body.overrideBlockers
              })

              const review = yield* (yield* ChangeRequestService).recordReview(actor, changeRequest.id, {
                outcome: 'changes_requested',
                summary: body.text
              })

              const next = yield* operations.assign({
                workspaceId: currentRun.workspaceId,
                task: currentRun.taskId,
                loop: currentRun.loopId,
                ...(body.overrideBlockers === undefined ? undefined : { overrideBlockers: body.overrideBlockers }),
                actor: actorRef(actor),
                requestedByUserId,
                authorize: yield* teamAuthorizer(actor, currentRun.workspaceId),
                review: review.id
              })

              // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
              return { review, next } as never
            })
          )
        })
      )
    },
    {
      params: standard(Schema.Struct({ runId: Schema.String })),
      body: standard(RunChangesRequest),
      response: { 200: standardResponse(RunChangesRequested) }
    }
  )
  .get(
    '/runs/:runId/actions',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        authorizedRun(actor, params.runId, () =>
          Effect.gen(function* () {
            // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
            return { items: yield* (yield* RunOperations).actions(params.runId) } as never
          })
        )
      )
    },
    { params: standard(Schema.Struct({ runId: Schema.String })), response: { 200: standardResponse(RunActionList) } }
  )
  .get(
    '/runs/:runId/children',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        authorizedRun(actor, params.runId, () =>
          Effect.gen(function* () {
            // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
            return { items: yield* (yield* RunOperations).children(params.runId) } as never
          })
        )
      )
    },
    { params: standard(Schema.Struct({ runId: Schema.String })), response: { 200: standardResponse(RunChildList) } }
  )
  .post(
    '/runs/:runId/actions/:actionId',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const requestedByUserId = yield* requesterOf(actor, 'A Run is acted on by a person or their delegated agent')

          return yield* authorizedRun(actor, params.runId, () =>
            Effect.gen(function* () {
              // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
              return (yield* (yield* RunOperations)
                .action({
                  runId: params.runId,
                  actionId: params.actionId,
                  overrideBlockers: body?.overrideBlockers,
                  fresh: body?.fresh,
                  actor: actorRef(actor),
                  requestedByUserId
                })
                .pipe(Effect.mapError(unsettledConflict))) as never
            })
          )
        })
      )
    },
    {
      params: standard(Schema.Struct({ runId: Schema.String, actionId: Schema.String })),
      body: standard(Schema.UndefinedOr(RunActionTake)),
      response: { 200: standardResponse(RunActionTaken) }
    }
  )
  .get(
    '/runs/:runId/step-attempts',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const runService = yield* RunService
          const run = yield* runService.get(params.runId)
          yield* requireRunAccess(actor, run)

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return { items: yield* runService.listStepAttempts(run.id) } as never
        })
      )
    },
    { params: standard(Schema.Struct({ runId: Schema.String })), response: { 200: standardResponse(StepAttemptList) } }
  )
  .get(
    '/runs/:runId/step-attempts/:stepAttemptId/session-updates',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        authorizedRun(actor, params.runId, service =>
          service.listStepSessionUpdates({ runId: params.runId, stepAttemptId: params.stepAttemptId, ...query })
        )
      )
    },
    {
      params: standard(Schema.Struct({ runId: Schema.String, stepAttemptId: Schema.String })),
      query: standard(
        Schema.Struct({
          limit: Schema.optionalKey(Numeric.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))),
          cursor: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512)))
        })
      ),
      response: { 200: standardResponse(StepAttemptSessionUpdateList) }
    }
  )
  .get(
    '/runs/:runId/questions',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        authorizedRun(actor, params.runId, service => {
          if (service.listRunQuestions === undefined)
            return Effect.fail(new LoopRouteConfigurationError({ message: 'Run Questions are not configured' }))

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return service.listRunQuestions(params.runId).pipe(Effect.map(items => ({ items }) as never))
        })
      )
    },
    { params: standard(Schema.Struct({ runId: Schema.String })), response: { 200: standardResponse(QuestionList) } }
  )
  .post(
    '/runs/:runId/questions/:questionId/answer',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const answeredByUserId = yield* requesterOf(actor, 'Autonomous agents cannot answer Questions')

          return yield* authorizedRun(actor, params.runId, (service, currentRun) =>
            Effect.gen(function* () {
              const question = yield* service.getQuestion(params.questionId)
              yield* requireResponder(actor, currentRun, question, { userId: answeredByUserId, value: body.value })

              // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
              return (yield* (yield* ProgramRunStore).answerQuestion({
                questionId: question.id,
                answeredByUserId,
                ...(actor.actorType === 'human' ? undefined : { byAgent: true as const }),
                value: body.value,
                idempotencyKey: body.idempotencyKey,
                ...(body.undoable === true ? { undoable: true as const } : undefined)
              })) as never
            })
          )
        })
      )
    },
    {
      params: standard(Schema.Struct({ runId: Schema.String, questionId: Schema.String })),
      body: standard(QuestionAnswerCreate),
      response: { 200: standardResponse(Question) }
    }
  )
  .get(
    '/runs/:runId/questions/:questionId/messages',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        authorizedRun(actor, params.runId, (service, currentRun) =>
          Effect.gen(function* () {
            const question = yield* service.getQuestion(params.questionId)

            if (question.runId !== currentRun.id) return yield* new NotFoundError('Question not found')

            return yield* (yield* ProgramRunStore).questionMessages(question.id, query)
          })
        )
      )
    },
    {
      params: standard(Schema.Struct({ runId: Schema.String, questionId: Schema.String })),
      query: standard(
        Schema.Struct({
          limit: Schema.optionalKey(
            Numeric.check(isWholeNumber, Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))
          ),
          cursor: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512)))
        })
      ),
      response: { 200: standardResponse(QuestionMessagePage) }
    }
  )
  .post(
    '/runs/:runId/questions/:questionId/replies',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          if (actor.actorType !== 'human')
            return yield* new ForbiddenError("Only a person may reply in a Question's conversation")

          const userId = actor.userId

          return yield* authorizedRun(actor, params.runId, (service, currentRun) =>
            Effect.gen(function* () {
              const question = yield* service.getQuestion(params.questionId)
              yield* requireResponder(actor, currentRun, question, { userId, value: body.words })

              return yield* (yield* ProgramRunStore).replyToQuestion({ questionId: question.id, userId, ...body })
            })
          )
        })
      )
    },
    {
      params: standard(Schema.Struct({ runId: Schema.String, questionId: Schema.String })),
      body: standard(QuestionReplyCreate),
      response: { 200: standardResponse(QuestionMessage) }
    }
  )
  .post(
    '/questions/:questionId/undo',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'Autonomous agents cannot undo answers')
          const question = yield* (yield* RunService).getQuestion(params.questionId)

          return yield* authorizedRun(actor, question.runId, () =>
            // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
            Effect.map(
              Effect.flatMap(ProgramRunStore, store => store.undoAnswer({ questionId: question.id, userId })),
              undone => undone as never
            )
          )
        })
      )
    },
    {
      params: standard(Schema.Struct({ questionId: Schema.String })),
      response: { 200: standardResponse(Question) }
    }
  )
  .post(
    '/questions/:questionId/rating',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'Autonomous agents cannot rate Questions')
          const question = yield* (yield* RunService).getQuestion(params.questionId)

          return yield* authorizedRun(actor, question.runId, () =>
            // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
            Effect.map(
              Effect.flatMap(ProgramRunStore, store =>
                store.rateQuestion({ questionId: question.id, userId, mine: body.mine })
              ),
              rated => rated as never
            )
          )
        })
      )
    },
    {
      params: standard(Schema.Struct({ questionId: Schema.String })),
      body: standard(QuestionRating),
      response: { 200: standardResponse(Question) }
    }
  )
  .post(
    '/runs/:runId/resume',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const runService = yield* RunService
          const run = yield* runService.get(params.runId)
          yield* requireRunAccess(actor, run)

          const steer = body?.steer

          if (steer !== undefined) yield* requesterOf(actor, 'Autonomous agents cannot steer Runs')

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* (yield* RunOperations)
            .resume(run.id, steer === undefined ? undefined : { ...steer, sender: actorRef(actor) }, actorRef(actor))
            .pipe(Effect.mapError(unsettledConflict))) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ runId: Schema.String })),
      body: standard(Schema.optional(RunResumeInput)),
      response: { 200: standardResponse(Run) },
      detail: {
        description:
          'Continues a paused Run where it was held, or a stopped or failed Run, retrying its unfinished Steps from their checkpoints.'
      }
    }
  )
  .get(
    '/runs/:runId/conversation',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run } = routeContextCandidates(context)
      const parsed = parseLoopRouteContext(actorCandidate, run)

      return parsed.run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(parsed.actor, 'Only the person who started the Run attaches to it')
          yield* requireRunAccess(parsed.actor, yield* (yield* RunService).get(params.runId))

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* (yield* RunOperations).converse.open({ runId: params.runId, userId })) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ runId: Schema.String })),
      response: { 200: standardResponse(RunConversation) },
      detail: {
        description:
          "The Run's open converse Step, for the person who started the Run: its prompt, Agent with its skills, Output schema, and whether a session holds a live lease. `no_open_conversation` when the Run waits on none."
      }
    }
  )
  .post(
    '/runs/:runId/conversation/claim',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run } = routeContextCandidates(context)
      const parsed = parseLoopRouteContext(actorCandidate, run)

      return parsed.run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(parsed.actor, 'Only the person who started the Run attaches to it')
          yield* requireRunAccess(parsed.actor, yield* (yield* RunService).get(params.runId))

          const claimed = yield* (yield* RunOperations).converse.claim({
            runId: params.runId,
            step: body.step,
            userId,
            ...(body.takeOver === undefined ? undefined : { takeOver: body.takeOver })
          })

          const credential = mintConverseCredential(yield* stepCredentialSecret, {
            runId: params.runId,
            step: body.step,
            lease: claimed.lease,
            epoch: claimed.epoch
          })

          return { ...claimed, expiresAt: claimed.expiresAt.toISOString(), credential }
        })
      )
    },
    {
      params: standard(Schema.Struct({ runId: Schema.String })),
      body: standard(RunConversationClaimInput),
      response: { 200: standardResponse(RunConversationLease) },
      detail: {
        description:
          "Claims the converse Step for a session, by the person who started the Run, with a lease as long as a Runner's, and the session's converse credential, which lives and dies with the lease. Refused with `conversation_attached` while a lease is live, unless `takeOver`, which fences out the old lease and its credential."
      }
    }
  )
  .post(
    '/runs/conversation/renew',
    ({ body, ...context }) => {
      const { actor: actorCandidate, run } = routeContextCandidates(context)
      const parsed = parseLoopRouteContext(actorCandidate, run)

      return parsed.run(
        Effect.gen(function* () {
          const scope = parsed.actor.actorType === 'human' ? parsed.actor.converse : undefined

          if (scope !== undefined && scope.lease !== body.lease)
            return yield* new ForbiddenError('A converse credential renews only its own lease')

          const renewed = yield* (yield* RunOperations).converse.renew(body.lease)

          return { ...renewed, expiresAt: renewed.expiresAt.toISOString() }
        })
      )
    },
    {
      body: standard(RunConversationLeaseInput),
      response: { 200: standardResponse(RunConversationLease) },
      detail: { description: 'Extends a live conversation lease; a taken-over or expired one is refused.' }
    }
  )
  .post(
    '/runs/conversation/complete',
    ({ body, ...context }) => {
      const { actor: actorCandidate, run } = routeContextCandidates(context)
      const parsed = parseLoopRouteContext(actorCandidate, run)

      return parsed.run(
        Effect.gen(function* () {
          const { lease, ...end } = body

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* (yield* RunOperations).converse.complete(lease, end)) as never
        })
      )
    },
    {
      body: standard(RunConversationCompleteInput),
      response: { 200: standardResponse(RunConversationSettled) },
      detail: {
        description:
          "Settles the converse Step under the live lease: an `output` its Step's schema refuses leaves the lease for another try; `ended` settles it as Ended."
      }
    }
  )
  .post(
    '/runs/conversation/output',
    ({ body, ...context }) => {
      const { actor: actorCandidate, run } = routeContextCandidates(context)
      const parsed = parseLoopRouteContext(actorCandidate, run)

      return parsed.run(
        Effect.gen(function* () {
          const scope = parsed.actor.actorType === 'human' ? parsed.actor.converse : undefined

          if (scope === undefined)
            return yield* new ForbiddenError('Only a converse credential submits a conversation’s Output')

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* (yield* RunOperations).converse.complete(scope.lease, { output: body.output })) as never
        })
      )
    },
    {
      body: standard(RunConversationOutputInput),
      response: { 200: standardResponse(RunConversationSettled) },
      detail: {
        description:
          "Completes the converse Step the request's converse credential holds the live lease on with its Output, which the Step's schema must match; a refused Output keeps the lease for another try."
      }
    }
  )
  .post(
    '/runs/:runId/conversation/end',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run } = routeContextCandidates(context)
      const parsed = parseLoopRouteContext(actorCandidate, run)

      return parsed.run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(parsed.actor, 'Only the person who started the Run ends its conversation')
          yield* requireRunAccess(parsed.actor, yield* (yield* RunService).get(params.runId))

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* (yield* RunOperations).converse.end({ runId: params.runId, step: body.step, userId })) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ runId: Schema.String })),
      body: standard(RunConversationEndInput),
      response: { 200: standardResponse(RunConversationSettled) },
      detail: {
        description:
          'Settles an open converse Step as Ended, by the person who started the Run, when no session holds a live lease.'
      }
    }
  )
  .post(
    '/runs/:runId/recover',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const runService = yield* RunService
          const run = yield* runService.get(params.runId)

          const access = Effect.asVoid(requireRunAccess(actor, run)).pipe(
            Effect.provideService(WorkspaceAccessService, yield* WorkspaceAccessService),
            Effect.provideService(RunService, runService)
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* (yield* RunOperations).recover({
            runId: run.id,
            reason: body.reason,
            actor: actorRef(actor),
            authorize: () => access
          })) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ runId: Schema.String })),
      body: standard(RunRecoverInput),
      response: { 200: standardResponse(RunRecovery) },
      detail: {
        description:
          'Drives a Run Kitman reported idle again from its last checkpoint, recording why. A Run something occupied since the report is `not_idle` and left as it is; a paused, failed or finished Run is refused: resume it instead.'
      }
    }
  )
  .post(
    '/runs/:runId/pause',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const runService = yield* RunService
          const run = yield* runService.get(params.runId)
          yield* requireRunAccess(actor, run)

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* (yield* RunOperations).pause(run.id, actorRef(actor))) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ runId: Schema.String })),
      response: { 200: standardResponse(Run) },
      detail: {
        description:
          'Holds an unsettled Run and its Child Runs: Runners are offered none of their work until it resumes. Nothing is canceled, so a live agent finishes its Step and the Run keeps its context.'
      }
    }
  )
  .post(
    '/runs/:runId/stop',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        authorizedRun(actor, params.runId, (service, currentRun, authorization) =>
          Effect.gen(function* () {
            const store = yield* RunStore

            const cancel = (target: RunModel, idempotencyKey: string) =>
              store.createControlCommand({
                command: {
                  contractVersion: 'run.v1',
                  workspaceId: target.workspaceId,
                  ...(target.teamId === undefined ? undefined : { teamId: target.teamId }),
                  target: { kind: 'run', id: target.id },
                  kind: 'cancel',
                  payload: { kind: 'cancel', data: {} },
                  requestedBy: actorRef(actor),
                  idempotencyKey,
                  status: 'accepted'
                },
                authorization
              })

            const command = yield* cancel(currentRun, body.idempotencyKey)

            if (command.status !== 'accepted') {
              // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
              return command as never
            }

            // A Run stops with its Steps and Child Runs; its Runners see the settled Work Units.
            yield* (yield* ProgramRunStore).stop(currentRun.id)
            yield* store.completeControlCommand({
              commandId: command.id,
              workspaceId: currentRun.workspaceId,
              status: 'applied'
            })

            // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
            return { ...command, status: 'applied' as const, appliedAt: (yield* currentDate).toISOString() } as never
          })
        )
      )
    },
    {
      params: standard(Schema.Struct({ runId: Schema.String })),
      body: standard(
        Schema.Struct({ idempotencyKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)) })
      ),
      response: { 200: standardResponse(ControlCommand) }
    }
  )
  .get(
    '/runs/:runId/intent',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        authorizedRun(actor, params.runId, (_service, currentRun) =>
          Effect.map(
            Effect.flatMap(Intents, intents => intents.history(currentRun.id)),
            history =>
              // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
              runIntentOf(currentRun.id, history) as never
          )
        )
      )
    },
    {
      params: standard(Schema.Struct({ runId: Schema.String })),
      response: { 200: standardResponse(RunIntent) },
      detail: { description: "What the Run is held to: its Intent's current version and every version." }
    }
  )
  .get(
    '/runs/:runId/drift',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        authorizedRun(actor, params.runId, (_service, currentRun) =>
          Effect.map(
            Effect.flatMap(Drift, drift => drift.drift(currentRun.id)),
            // SAFETY: Elysia validates this body against the route's declared response schema.
            found => runDriftOf(currentRun.id, found) as never
          )
        )
      )
    },
    {
      params: standard(Schema.Struct({ runId: Schema.String })),
      response: { 200: standardResponse(RunDrift) },
      detail: {
        description: "The Run's Drift Reports with their resolutions, and each Step boundary it was checked at."
      }
    }
  )
  .post(
    '/runs/:runId/drift/:constraintId/dismiss',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'Autonomous agents cannot dismiss a Drift Report')

          return yield* authorizedRun(actor, params.runId, (_service, currentRun) =>
            Effect.gen(function* () {
              const drift = yield* Drift

              yield* drift.dismiss({
                runId: currentRun.id,
                constraintId: params.constraintId,
                reason: body.reason,
                author: actorRef(actor),
                userId
              })

              // SAFETY: as above.
              return runDriftOf(currentRun.id, yield* drift.drift(currentRun.id)) as never
            })
          )
        })
      )
    },
    {
      params: standard(Schema.Struct({ runId: Schema.String, constraintId: Schema.String })),
      body: standard(RunDriftDismiss),
      response: { 200: standardResponse(RunDrift) },
      detail: {
        description: "Dismiss a Drift Report you judge wrong, as the Run's Delivery Owner, with your reason."
      }
    }
  )
  .post(
    '/runs/:runId/intent',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'Autonomous agents cannot amend an Intent')

          return yield* authorizedRun(actor, params.runId, (_service, currentRun) =>
            Effect.gen(function* () {
              const intents = yield* Intents
              yield* intents.amend({ runId: currentRun.id, amendment: body, author: actorRef(actor), userId })

              // SAFETY: as above.
              return runIntentOf(currentRun.id, yield* intents.history(currentRun.id)) as never
            })
          )
        })
      )
    },
    {
      params: standard(Schema.Struct({ runId: Schema.String })),
      body: standard(RunIntentAmend),
      response: { 200: standardResponse(RunIntent) },
      detail: {
        description:
          "Amend a going Run's Intent as its Delivery Owner: set the goal, add, reword or remove a constraint, or switch corrections. Each amendment is a new version."
      }
    }
  )
  .post(
    '/runs/:runId/close',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseLoopRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const closedByUserId = yield* requesterOf(actor, 'Autonomous agents cannot close Runs')

          return yield* authorizedRun(actor, params.runId, (_service, currentRun) =>
            Effect.gen(function* () {
              // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
              return (yield* (yield* ProgramRunStore).close({
                runId: currentRun.id,
                kind: body.kind,
                ...(body.reason === undefined ? undefined : { reason: body.reason }),
                closedByUserId
              })) as never
            })
          )
        })
      )
    },
    {
      params: standard(Schema.Struct({ runId: Schema.String })),
      body: standard(RunCloseInput),
      response: { 200: standardResponse(Run) }
    }
  )
