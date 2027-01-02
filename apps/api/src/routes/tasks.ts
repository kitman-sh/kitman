import { rawQuery } from '../raw-query'
import * as Schema from 'effect/Schema'
import { Numeric, standard, standardResponse, isWholeNumber } from '@kitman/core/schema'
import { currentDate } from '@kitman/core/time'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import { TaskRef } from './task-ref'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  Task,
  TaskAssetCompleteResponse,
  TaskAssetCreate,
  TaskAssetDeleteResponse,
  TaskAssetDownloadUrlResponse,
  TaskAssetList,
  TaskAssetUploadResponse,
  TaskDependencyList,
  TaskDetailAggregate,
  TaskEvidence,
  TaskExecutionRecord,
  TaskExecutionRecordQuery,
  TaskLink,
  TaskLinkCreate,
  TaskLinkList,
  Question,
  type LoopSafeMetadata,
  type LoopStepOutputDataValue,
  StepAttemptList,
  QuestionList,
  QuestionAnswerCreate,
  TaskMember,
  TaskMemberCreate,
  TaskMemberDeleteResponse,
  TaskMemberList,
  TaskList,
  TaskThreadEntry,
  TaskThreadEntryCreate,
  TaskThreadEntryList,
  LiveEventTypes
} from '@kitman/core'
import {
  ApplicationError,
  ApplicationNotFoundError,
  evidenceFor,
  ProgramRunStore,
  RunFileStore
} from '@kitman/application'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { withRequestAccessMemo } from '../services/request-access-memo'
import { TeamService } from '../services/team-context.service'
import { AuditService } from '../services/audit.service'
import { TaskDependencyService } from '../services/task-dependency.service'
import { TaskParticipationService } from '../services/task-participation.service'
import { TaskLinkService } from '../services/task-link.service'
import { TaskAssetService } from '../services/task-asset.service'
import { TaskService } from '../services/task.service'
import { TaskExecutionRecordService } from '../services/task-execution-record.service'
import { TaskThreadService } from '../services/task-thread.service'
import { KitmanFeedbackService } from '../services/kitman-feedback.service'
import { FeedbackResolution, FeedbackResolve, TaskFeedbackRef } from '@kitman/core/kitman-feedback'
import type { RunnerService } from '../services/runner.service'
import { LiveEventService } from '../services/live-event.service'
import { taskLiveEvent } from '../services/live-event-builder'
import { ContextPackService } from '../services/context-pack.service'
import { ForgeContentAccess } from '../services/forge-content-access.service'
import { SessionService } from '../services/session.service'
import { RunService } from '../services/run.service'
import {
  canManageWorkspace,
  requireTeamContentAccessForActor,
  WorkspaceAccessService,
  teamContent
} from '../services/workspace-access.service'

type TaskRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<
    | AuditService
    | TaskService
    | TaskThreadService
    | TaskLinkService
    | TaskAssetService
    | TaskDependencyService
    | TaskParticipationService
    | TaskExecutionRecordService
    | RunnerService
    | ContextPackService
    | SessionService
    | RunService
    | ProgramRunStore
    | TeamService
    | WorkspaceAccessService
    | LiveEventService
    | KitmanFeedbackService
    | RunFileStore
    | ForgeContentAccess
  >
}

const parseTaskRouteContext = createAuthenticatedRouteContextParser<TaskRouteContext>()

const TaskDetailQuery = Schema.Struct({
  consistency: Schema.optionalKey(Schema.Literal('lower_bound')),
  taskCursor: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)))
})

const ThreadQuery = Schema.Struct({
  limit: Schema.optionalKey(
    Numeric.check(isWholeNumber).check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))
  ),
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

const LinkQuery = Schema.Struct({
  limit: Schema.optionalKey(Numeric.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)))
})

const AssetQuery = Schema.Struct({
  limit: Schema.optionalKey(Numeric.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)))
})

function hideForbiddenTaskAccess<R>(effect: Effect.Effect<void, Error, R>) {
  return Effect.catchIf(
    effect,
    error => error instanceof ForbiddenError,
    () => Effect.fail(new NotFoundError('Task not found'))
  )
}

function isNotFoundError<ErrorType>(error: ErrorType) {
  return (
    error instanceof NotFoundError ||
    (RuntimeType.isObject(error) &&
      error !== null &&
      'status' in error &&
      'code' in error &&
      error.status === 404 &&
      error.code === 'not_found')
  )
}

function requireContentAccess(
  actor: ActorContext,
  owner: { readonly workspaceId: string; readonly teamId: string | null | undefined }
) {
  return Effect.gen(function* () {
    const workspaceAccess = yield* WorkspaceAccessService
    yield* requireTeamContentAccessForActor(workspaceAccess, actor, owner)
  })
}

export const TaskRoutes = new Elysia({ tags: ['Tasks'] })
  .get(
    '/tasks/:taskId/feedback',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTaskRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const ref = yield* Effect.flatMap(KitmanFeedbackService, feedback =>
            feedback.taskFeedback(actor, params.taskId)
          )

          if (ref === undefined) return yield* new NotFoundError('Feedback not found')

          return ref
        })
      )
    },
    {
      params: standard(Schema.Struct({ taskId: Schema.String })),
      response: { 200: standardResponse(TaskFeedbackRef) }
    }
  )
  .post(
    '/tasks/:taskId/feedback/resolution',
    ({ body, params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTaskRouteContext(actorCandidate, runCandidate)

      return run(Effect.flatMap(KitmanFeedbackService, feedback => feedback.resolve(actor, params.taskId, body)))
    },
    {
      body: standard(FeedbackResolve),
      params: standard(Schema.Struct({ taskId: Schema.String })),
      response: { 200: standardResponse(FeedbackResolution) }
    }
  )
  .get(
    '/teams/:teamId/tasks',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTaskRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const team = yield* (yield* TeamService).get(params.teamId)

          yield* requireContentAccess(actor, teamContent(team))

          return yield* (yield* TaskService).list(team.id, {
            ...(query.cursor === undefined ? undefined : { cursor: query.cursor }),
            ...(query.limit === undefined ? undefined : { limit: query.limit })
          })
        })
      )
    },
    {
      params: standard(Schema.Struct({ teamId: Schema.String })),
      transform: rawQuery,
      query: standard(
        Schema.Struct({
          limit: Schema.optionalKey(
            Numeric.check(isWholeNumber).check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))
          ),
          cursor: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)))
        })
      ),
      response: { 200: standardResponse(TaskList) }
    }
  )
  .get(
    '/tasks/:taskId',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTaskRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const taskService = yield* TaskService
          const item = yield* taskService.get(params.taskId)

          yield* hideForbiddenTaskAccess(requireContentAccess(actor, item))

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return item as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ taskId: Schema.String })),
      response: { 200: standardResponse(Task) }
    }
  )
  .get(
    '/tasks/:taskId/evidence',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTaskRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const item = yield* (yield* TaskService).get(params.taskId)

          yield* hideForbiddenTaskAccess(requireContentAccess(actor, item))

          const access = yield* ForgeContentAccess
          const entries = yield* (yield* RunFileStore).taskEvidence({ workspaceId: item.workspaceId, taskId: item.id })

          return yield* evidenceFor(entries, source =>
            access.readable(actor, {
              workspaceId: item.workspaceId,
              ...(source.teamId === null ? undefined : { teamId: source.teamId })
            })
          )
        })
      )
    },
    {
      params: standard(Schema.Struct({ taskId: Schema.String })),
      response: { 200: standardResponse(TaskEvidence) }
    }
  )
  .get(
    '/tasks/:taskId/detail',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTaskRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const taskService = yield* TaskService
          const dependencyService = yield* TaskDependencyService
          const threadService = yield* TaskThreadService
          const linkService = yield* TaskLinkService
          const assetService = yield* TaskAssetService
          const runService = yield* RunService
          const sessionService = yield* SessionService
          const participationService = yield* TaskParticipationService
          const contextPackService = yield* ContextPackService
          const auditService = yield* AuditService
          const task = yield* taskService.get(params.taskId)

          yield* hideForbiddenTaskAccess(requireContentAccess(actor, task))

          const lowerBoundRequested = query.consistency === 'lower_bound'

          if (lowerBoundRequested && query.taskCursor === undefined) {
            return yield* new BadRequestError('An authorized Task detail lower-bound cursor is required.')
          }

          if (!lowerBoundRequested && query.taskCursor !== undefined) {
            return yield* new BadRequestError('A Task detail cursor requires lower_bound consistency.')
          }

          if (lowerBoundRequested) {
            const liveEventService = yield* LiveEventService

            if (liveEventService.validateWebCursor === undefined) {
              return yield* new BadRequestError('Task detail lower-bound snapshots are unavailable.')
            }

            yield* liveEventService.validateWebCursor(actor, {
              scope: {
                kind: 'task',
                workspaceId: task.workspaceId,
                ...(task.teamId === undefined ? undefined : { teamId: task.teamId }),
                taskId: task.id
              },
              ...(query.taskCursor === undefined ? undefined : { afterCursor: query.taskCursor })
            })
          }

          const contextPackEffect = Effect.catchIf(
            contextPackService.latest(actor, task.id, { mode: 'implementation' }),
            isNotFoundError,
            () => Effect.succeed(null)
          )

          const [
            dependencies,
            threadEntries,
            links,
            assets,
            stepAttempts,
            sessions,
            members,
            contextPack,
            auditEvents
          ] = yield* Effect.all(
            [
              dependencyService.list(actor, task.id),
              threadService.list(actor, task.id, { limit: 21 }),
              linkService.list(actor, task.id, { limit: 21 }),
              assetService.list(actor, task.id, { limit: 21 }),
              runService.listTaskStepAttempts(task.id, 21, { brief: false }),
              sessionService.list(actor, task.id),
              participationService.listMembers(actor, task.id),
              contextPackEffect,
              auditService.list({
                workspaceId: task.workspaceId,
                entityType: 'task',
                entityId: task.id,
                limit: 21
              })
            ],
            { concurrency: 'unbounded' }
          )

          const detailWindowLimit = 20
          const visibleThreadEntries = threadEntries.items.slice(0, detailWindowLimit)
          const visibleLinks = links.items.slice(0, detailWindowLimit)
          const visibleAssets = assets.items.slice(0, detailWindowLimit)
          const visibleAuditEvents = auditEvents.items.slice(0, detailWindowLimit)
          const visibleDependencies = dependencies.items.slice(0, detailWindowLimit)
          const visibleStepAttempts = stepAttempts.slice(0, detailWindowLimit)
          const visibleSessions = sessions.items.slice(0, detailWindowLimit)
          const visibleMembers = members.items.slice(0, detailWindowLimit)

          const windows = {
            threadEntries: {
              limit: detailWindowLimit,
              returned: visibleThreadEntries.length,
              isComplete: threadEntries.nextCursor === undefined && threadEntries.items.length <= detailWindowLimit
            },
            links: {
              limit: detailWindowLimit,
              returned: visibleLinks.length,
              isComplete: links.items.length <= detailWindowLimit
            },
            assets: {
              limit: detailWindowLimit,
              returned: visibleAssets.length,
              isComplete: assets.items.length <= detailWindowLimit
            },
            auditEvents: {
              limit: detailWindowLimit,
              returned: visibleAuditEvents.length,
              isComplete: auditEvents.items.length <= detailWindowLimit
            },
            dependencies: {
              limit: detailWindowLimit,
              returned: visibleDependencies.length,
              isComplete: dependencies.items.length <= detailWindowLimit
            },
            stepAttempts: {
              limit: detailWindowLimit,
              returned: visibleStepAttempts.length,
              isComplete: stepAttempts.length <= detailWindowLimit
            },
            sessions: {
              limit: detailWindowLimit,
              returned: visibleSessions.length,
              isComplete: sessions.items.length <= detailWindowLimit
            },
            members: {
              limit: detailWindowLimit,
              returned: visibleMembers.length,
              isComplete: members.items.length <= detailWindowLimit
            }
          }

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return {
            task,
            dependencies: visibleDependencies,
            threadEntries: visibleThreadEntries,
            links: visibleLinks,
            assets: visibleAssets,
            stepAttempts: visibleStepAttempts,
            sessions: visibleSessions,
            members: visibleMembers,
            contextPack,
            auditEvents: visibleAuditEvents,
            ...(lowerBoundRequested
              ? {
                  snapshot: {
                    source: 'http_snapshot' as const,
                    collection: 'task_detail' as const,
                    scope: {
                      kind: 'task' as const,
                      workspaceId: task.workspaceId,
                      ...(task.teamId === undefined ? undefined : { teamId: task.teamId }),
                      taskId: task.id
                    },
                    capturedAt: (yield* currentDate).toISOString(),
                    consistency: 'lower_bound' as const,
                    lowerBound: query.taskCursor,
                    isComplete: Object.values(windows).every(window => window.isComplete),
                    windows
                  }
                }
              : undefined)
          } as never
        }).pipe(withRequestAccessMemo(actor))
      )
    },
    {
      params: standard(Schema.Struct({ taskId: Schema.String })),
      transform: rawQuery,
      query: standard(TaskDetailQuery),
      response: { 200: standardResponse(TaskDetailAggregate) }
    }
  )
  .get(
    '/tasks/:taskId/execution-record',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTaskRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const taskService = yield* TaskService
          const executionRecordService = yield* TaskExecutionRecordService
          const task = yield* taskService.get(params.taskId)

          yield* hideForbiddenTaskAccess(requireContentAccess(actor, task))

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* executionRecordService.list({
            taskId: task.id,
            workspaceId: task.workspaceId,
            query
          })) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ taskId: Schema.String })),
      transform: rawQuery,
      query: standard(TaskExecutionRecordQuery),
      response: { 200: standardResponse(TaskExecutionRecord) }
    }
  )
  .get(
    '/tasks/:taskId/step-attempts',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTaskRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const taskService = yield* TaskService
          const runService = yield* RunService
          const task = yield* taskService.get(params.taskId)
          yield* hideForbiddenTaskAccess(requireContentAccess(actor, task))

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return { items: yield* runService.listTaskStepAttempts(task.id, 100) } as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ taskId: Schema.String })),
      response: { 200: standardResponse(StepAttemptList) }
    }
  )
  .get(
    '/tasks/:taskId/questions',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTaskRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const taskService = yield* TaskService
          const runService = yield* RunService
          const task = yield* taskService.get(params.taskId)
          yield* hideForbiddenTaskAccess(requireContentAccess(actor, task))

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return { items: yield* runService.listTaskQuestions(task.id, 100) } as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ taskId: Schema.String })),
      response: { 200: standardResponse(QuestionList) }
    }
  )
  .post(
    '/tasks/:taskId/questions/:questionId/answer',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTaskRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          if (actor.actorType === 'agent') return yield* new ForbiddenError('Autonomous agents cannot answer Questions')
          const answeredByUserId = actor.actorType === 'human' ? actor.userId : actor.delegatedByUserId
          const auditService = yield* AuditService
          const liveEventService = yield* LiveEventService
          const taskService = yield* TaskService
          const participationService = yield* TaskParticipationService
          const workspaceAccess = yield* WorkspaceAccessService
          const question = yield* (yield* RunService).getQuestion(params.questionId)

          if (question.taskId !== params.taskId) return yield* new NotFoundError('Question not found')
          const task = yield* taskService.get(question.taskId)
          yield* hideForbiddenTaskAccess(requireContentAccess(actor, task))

          const membership = yield* participationService.listMembers(actor, task.id)

          const memberCanAnswer = membership.items.some(
            member => member.userId === answeredByUserId && member.capabilities.includes('answer_question')
          )

          const workspaceSnapshot = yield* workspaceAccess.requireWorkspaceMember(actor, task.workspaceId)

          const policyAllows =
            question.responderPolicy.eligibleMemberIds.includes(answeredByUserId) ||
            (question.responderPolicy.allowWorkspaceAdmins && canManageWorkspace(workspaceSnapshot))

          if (!memberCanAnswer || !policyAllows)
            return yield* new ForbiddenError('Question responder permission required')

          const answered = yield* (yield* ProgramRunStore)
            .answerQuestion({
              questionId: question.id,
              answeredByUserId,
              ...(actor.actorType === 'human' ? undefined : { byAgent: true as const }),
              value: body.value,
              idempotencyKey: body.idempotencyKey,
              ...(body.undoable === true ? { undoable: true as const } : undefined)
            })
            .pipe(
              Effect.catch(error => {
                if (error instanceof ApplicationNotFoundError) return Effect.fail(new NotFoundError(error.message))

                if (!(error instanceof ApplicationError)) return Effect.fail(error)

                if (error.code === 'validation_failed') return Effect.fail(new BadRequestError(error.message))

                if (
                  error.code === 'question_not_open' ||
                  error.code === 'question_answer_pending' ||
                  error.code === 'AnswerSettled' ||
                  error.code === 'no_pending_answer' ||
                  error.code === 'resume_failed' ||
                  error.code === 'idempotency_conflict'
                )
                  return Effect.fail(new ConflictError(error.message))

                return Effect.fail(error)
              })
            )

          yield* auditService.record({
            actor,
            workspaceId: task.workspaceId,
            action: 'question_answered',
            entityType: 'question',
            entityId: question.id,
            metadata: { taskId: task.id, runId: question.runId, status: answered.status }
          })
          yield* liveEventService.append(
            taskLiveEvent({
              type: LiveEventTypes.TaskAnswerPosted,
              actor,
              workspaceId: task.workspaceId,
              ...(task.teamId === undefined ? undefined : { teamId: task.teamId }),
              taskId: task.id,
              subject: question.id,
              time: yield* currentDate,
              data: {}
            })
          )

          return answered
        })
      )
    },
    {
      params: standard(Schema.Struct({ taskId: Schema.String, questionId: Schema.String })),
      body: standard(QuestionAnswerCreate),
      response: { 200: standardResponse(Question) }
    }
  )
  .get(
    '/tasks/:taskId/thread-entries',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTaskRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* TaskThreadService

          return yield* service.list(actor, params.taskId, {
            ...(query.limit === undefined ? undefined : { limit: query.limit }),
            ...(query.cursor === undefined ? undefined : { cursor: query.cursor })
          })
        })
      )
    },
    {
      params: standard(Schema.Struct({ taskId: TaskRef })),
      transform: rawQuery,
      query: standard(ThreadQuery),
      response: { 200: standardResponse(TaskThreadEntryList) }
    }
  )
  .post(
    '/tasks/:taskId/thread-entries',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTaskRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* TaskThreadService

          return yield* service.create(actor, params.taskId, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ taskId: TaskRef })),
      body: standard(TaskThreadEntryCreate),
      response: { 200: standardResponse(TaskThreadEntry) }
    }
  )
  .get(
    '/tasks/:taskId/members',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTaskRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* TaskParticipationService

          return yield* service.listMembers(actor, params.taskId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ taskId: Schema.String })),
      response: { 200: standardResponse(TaskMemberList) }
    }
  )
  .post(
    '/tasks/:taskId/members',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTaskRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* TaskParticipationService

          return yield* service.addMember(actor, params.taskId, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ taskId: Schema.String })),
      body: standard(TaskMemberCreate),
      response: { 200: standardResponse(TaskMember) }
    }
  )
  .delete(
    '/tasks/:taskId/members/:memberId',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTaskRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* TaskParticipationService

          return yield* service.removeMember(actor, params.taskId, params.memberId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ taskId: Schema.String, memberId: Schema.String })),
      response: { 200: standardResponse(TaskMemberDeleteResponse) }
    }
  )
  .get(
    '/tasks/:taskId/dependencies',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTaskRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* TaskDependencyService

          return yield* service.list(actor, params.taskId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ taskId: Schema.String })),
      response: { 200: standardResponse(TaskDependencyList) }
    }
  )
  .get(
    '/tasks/:taskId/links',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTaskRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* TaskLinkService

          return yield* service.list(actor, params.taskId, query.limit === undefined ? {} : { limit: query.limit })
        })
      )
    },
    {
      params: standard(Schema.Struct({ taskId: Schema.String })),
      transform: rawQuery,
      query: standard(LinkQuery),
      response: { 200: standardResponse(TaskLinkList) }
    }
  )
  .post(
    '/tasks/:taskId/links',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTaskRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* TaskLinkService
          const result = yield* service.create(actor, params.taskId, body)

          return result.link
        })
      )
    },
    {
      params: standard(Schema.Struct({ taskId: Schema.String })),
      body: standard(TaskLinkCreate),
      response: { 200: standardResponse(TaskLink) }
    }
  )
  .delete(
    '/task-links/:linkId',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTaskRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* TaskLinkService

          return yield* service.delete(actor, params.linkId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ linkId: Schema.String })),
      response: { 200: standardResponse(Schema.Struct({ deleted: Schema.Literal(true) })) }
    }
  )
  .post(
    '/tasks/:taskId/assets',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTaskRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* TaskAssetService

          return yield* service.createUpload(actor, params.taskId, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ taskId: Schema.String })),
      body: standard(TaskAssetCreate),
      response: { 200: standardResponse(TaskAssetUploadResponse) }
    }
  )
  .get(
    '/tasks/:taskId/assets',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTaskRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* TaskAssetService

          return yield* service.list(actor, params.taskId, query.limit === undefined ? {} : { limit: query.limit })
        })
      )
    },
    {
      params: standard(Schema.Struct({ taskId: Schema.String })),
      transform: rawQuery,
      query: standard(AssetQuery),
      response: { 200: standardResponse(TaskAssetList) }
    }
  )
  .post(
    '/task-assets/:assetId/complete',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTaskRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* TaskAssetService

          return yield* service.complete(actor, params.assetId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ assetId: Schema.String })),
      response: { 200: standardResponse(TaskAssetCompleteResponse) }
    }
  )
  .post(
    '/task-assets/:assetId/download-url',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTaskRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* TaskAssetService

          return yield* service.getDownloadUrl(actor, params.assetId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ assetId: Schema.String })),
      response: { 200: standardResponse(TaskAssetDownloadUrlResponse) }
    }
  )
  .delete(
    '/task-assets/:assetId',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseTaskRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* TaskAssetService

          return yield* service.delete(actor, params.assetId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ assetId: Schema.String })),
      response: { 200: standardResponse(TaskAssetDeleteResponse) }
    }
  )

function loopStepBudget<ValueType>(value: ValueType): LoopSafeMetadata | undefined {
  if (!RuntimeType.isObject(value) || value === null || Array.isArray(value)) return undefined
  const budget: { [field: string]: LoopStepOutputDataValue } = {}

  for (const field of Object.keys(value)) {
    const fieldValue = loopStepMetadataValue(Object.getOwnPropertyDescriptor(value, field)?.value)

    if (fieldValue === undefined) return undefined
    budget[field] = fieldValue
  }

  return budget
}

function loopStepMetadataValue<ValueType>(value: ValueType): LoopStepOutputDataValue | undefined {
  if (value === null) return null

  if (RuntimeType.isString(value)) return String(value)

  if (RuntimeType.isNumber(value)) return Number(value)

  if (RuntimeType.isBoolean(value)) return Boolean(value)

  if (Array.isArray(value)) {
    const items: LoopStepOutputDataValue[] = []

    for (const item of value) {
      const parsed = loopStepMetadataValue(item)

      if (parsed === undefined) return undefined
      items.push(parsed)
    }

    return items
  }

  return loopStepBudget(value)
}
