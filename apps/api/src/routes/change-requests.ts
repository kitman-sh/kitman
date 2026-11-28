import { rawQuery } from '../raw-query'
import * as Schema from 'effect/Schema'
import { Numeric, standard, standardResponse } from '@kitman/core/schema'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import {
  ChangeRequest,
  ChangeRequestFiles,
  ChangeRequestList,
  ChangeRequestProviderMetadata,
  ChangeRequestReadiness,
  ChangeRequestReview,
  ChangeRequestReviewList,
  ChangeRequestReviewOutcome,
  ChangeRequestReviewProviderActionRef,
  ChangeRequestStatus,
  ChangeRequestTaskLink,
  isIndependentApproval,
  RepoBindingProvider
} from '@kitman/core'
import { EventService, kitmanApprovalIngress, reportedPipelineIngress } from '@kitman/application'
import { currentDate } from '@kitman/core/time'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError, NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { ChangeRequestService } from '../services/change-request.service'
import { ForgeContentAccess } from '../services/forge-content-access.service'

type ChangeRequestRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<ChangeRequestService | ForgeContentAccess | EventService>
}

const parseChangeRequestRouteContext = createAuthenticatedRouteContextParser<ChangeRequestRouteContext>()

const ChangeRequestCreate = Schema.Struct({
  taskId: Schema.String.check(Schema.isMinLength(1)),
  stepAttemptId: Schema.String.check(Schema.isMinLength(1)),
  repoBindingId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  provider: RepoBindingProvider,
  host: Schema.String.check(Schema.isMinLength(1)),
  owner: Schema.String.check(Schema.isMinLength(1)),
  repositoryName: Schema.String.check(Schema.isMinLength(1)),
  providerRepositoryId: Schema.String.check(Schema.isMinLength(1)),
  url: Schema.String.check(Schema.isMinLength(1)),
  externalId: Schema.String.check(Schema.isMinLength(1)),
  title: Schema.String.check(Schema.isMinLength(1)),
  sourceBranch: Schema.String.check(Schema.isMinLength(1)),
  targetBranch: Schema.String.check(Schema.isMinLength(1)),
  status: ChangeRequestStatus,
  draft: Schema.optionalKey(Schema.Boolean),
  providerMetadata: Schema.optionalKey(ChangeRequestProviderMetadata),
  lastObservedAt: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

const ChangeRequestUpdate = Schema.Struct({
  url: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  externalId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  title: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  sourceBranch: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  targetBranch: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  status: Schema.optionalKey(ChangeRequestStatus),
  draft: Schema.optionalKey(Schema.Boolean),
  providerMetadata: Schema.optionalKey(ChangeRequestProviderMetadata),
  lastObservedAt: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

const ChangeRequestReviewCreate = Schema.Struct({
  sessionId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  stepAttemptId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  outcome: ChangeRequestReviewOutcome,
  /** The head reviewed, which an approval must name; the ChangeRequest's head as Kitman last saw it when left out. */
  headCommitSha: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-fA-F0-9]{40,64}$/))),
  summary: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
  providerActionRefs: Schema.optionalKey(
    Schema.Array(ChangeRequestReviewProviderActionRef).check(Schema.isMaxLength(50))
  )
})

const ChangeRequestQuery = Schema.Struct({
  taskId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  runId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  status: Schema.optionalKey(ChangeRequestStatus),
  limit: Schema.optionalKey(Numeric.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)))
})

const PipelineResult = Schema.Struct({
  /** The revision the pipeline ran on; a wait on the ChangeRequest's pipeline matches it against the head. */
  head: Schema.String.check(Schema.isPattern(/^[a-fA-F0-9]{7,64}$/)),
  status: Schema.Literals(['success', 'failed', 'canceled']),
  jobs: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
        status: Schema.Literals(['success', 'failed', 'skipped'])
      })
    ).check(Schema.isMaxLength(200))
  )
})

const ChangeRequestReviewQuery = Schema.Struct({
  limit: Schema.optionalKey(Numeric.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)))
})

export function hideForbiddenChangeRequestAccess<A, R>(effect: Effect.Effect<A, Error, R>) {
  return Effect.catchIf(
    effect,
    error => error instanceof ForbiddenError,
    () => Effect.fail(new NotFoundError('ChangeRequest not found'))
  )
}

/** An independent approval is what a Loop waiting on `change_request.approval` for that head resumes on. */
export function announceApproval(actor: ActorContext, review: ChangeRequestReview, changeRequest: ChangeRequest) {
  return Effect.gen(function* () {
    if (review.headCommitSha === undefined || !isIndependentApproval(review, changeRequest, review.headCommitSha))
      return

    const scope = {
      workspaceId: changeRequest.workspaceId,
      ...(changeRequest.teamId === undefined ? undefined : { teamId: changeRequest.teamId }),
      actor: { actorType: actor.actorType, actorId: actor.actorId }
    }

    yield* (yield* EventService).ingest({
      ingress: kitmanApprovalIngress({
        ...scope,
        changeRequestId: changeRequest.id,
        reviewId: review.id,
        head: review.headCommitSha,
        now: yield* currentDate
      }),
      authorization: { ...scope, canWrite: true }
    })
  })
}

export const ChangeRequestRoutes = new Elysia({ tags: ['ChangeRequests'] })
  .post(
    '/change-requests/:changeRequestId/pipeline-results',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseChangeRequestRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const changeRequest = yield* hideForbiddenChangeRequestAccess(
            (yield* ChangeRequestService).get(actor, params.changeRequestId)
          )

          const admitted = yield* (yield* EventService).ingest({
            ingress: reportedPipelineIngress({
              workspaceId: changeRequest.workspaceId,
              ...(changeRequest.teamId === undefined ? undefined : { teamId: changeRequest.teamId }),
              changeRequestId: changeRequest.id,
              head: body.head.toLowerCase(),
              result: { status: body.status, jobs: body.jobs ?? [] },
              actor: { actorType: actor.actorType, actorId: actor.actorId },
              now: yield* currentDate
            }),
            authorization: {
              workspaceId: changeRequest.workspaceId,
              ...(changeRequest.teamId === undefined ? undefined : { teamId: changeRequest.teamId }),
              actor: { actorType: actor.actorType, actorId: actor.actorId },
              canWrite: true
            }
          })

          return { eventId: admitted.event.id }
        })
      )
    },
    {
      params: standard(Schema.Struct({ changeRequestId: Schema.String.check(Schema.isMinLength(1)) })),
      body: standard(PipelineResult),
      response: { 200: standardResponse(Schema.Struct({ eventId: Schema.String })) }
    }
  )
  .get(
    '/teams/:teamId/change-requests',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseChangeRequestRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* ChangeRequestService

          return yield* service.list(actor, params.teamId, {
            ...(query.taskId === undefined ? undefined : { taskId: query.taskId }),
            ...(query.runId === undefined ? undefined : { runId: query.runId }),
            ...(query.status === undefined ? undefined : { status: query.status }),
            ...(query.limit === undefined ? undefined : { limit: query.limit })
          })
        })
      )
    },
    {
      params: standard(Schema.Struct({ teamId: Schema.String })),
      transform: rawQuery,
      query: standard(ChangeRequestQuery),
      response: { 200: standardResponse(ChangeRequestList) }
    }
  )
  .post(
    '/teams/:teamId/change-requests',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseChangeRequestRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* ChangeRequestService

          return yield* service.create(actor, params.teamId, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ teamId: Schema.String })),
      body: standard(ChangeRequestCreate),
      response: { 200: standardResponse(ChangeRequest) }
    }
  )
  .get(
    '/change-requests/:changeRequestId',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseChangeRequestRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* ChangeRequestService

          return yield* hideForbiddenChangeRequestAccess(service.get(actor, params.changeRequestId))
        })
      )
    },
    {
      params: standard(Schema.Struct({ changeRequestId: Schema.String })),
      response: { 200: standardResponse(ChangeRequest) }
    }
  )
  .patch(
    '/change-requests/:changeRequestId',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseChangeRequestRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* ChangeRequestService

          return yield* hideForbiddenChangeRequestAccess(service.update(actor, params.changeRequestId, body))
        })
      )
    },
    {
      params: standard(Schema.Struct({ changeRequestId: Schema.String })),
      body: standard(ChangeRequestUpdate),
      response: { 200: standardResponse(ChangeRequest) }
    }
  )
  .get(
    '/change-requests/:changeRequestId/files',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseChangeRequestRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* ChangeRequestService
          const changeRequest = yield* hideForbiddenChangeRequestAccess(service.get(actor, params.changeRequestId))

          if (!(yield* (yield* ForgeContentAccess).readable(actor, changeRequest)))
            return yield* new ForbiddenError("Reading a ChangeRequest's files needs access to its repository's content")

          return yield* service.files(actor, changeRequest.id)
        })
      )
    },
    {
      params: standard(Schema.Struct({ changeRequestId: Schema.String.check(Schema.isMinLength(1)) })),
      response: { 200: standardResponse(ChangeRequestFiles) }
    }
  )
  .get(
    '/change-requests/:changeRequestId/readiness',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseChangeRequestRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* ChangeRequestService

          return yield* hideForbiddenChangeRequestAccess(service.getReadiness(actor, params.changeRequestId))
        })
      )
    },
    {
      params: standard(Schema.Struct({ changeRequestId: Schema.String.check(Schema.isMinLength(1)) })),
      response: { 200: standardResponse(ChangeRequestReadiness) }
    }
  )
  .post(
    '/change-requests/:changeRequestId/refresh',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseChangeRequestRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* ChangeRequestService

          return yield* hideForbiddenChangeRequestAccess(service.refresh(actor, params.changeRequestId))
        })
      )
    },
    {
      params: standard(Schema.Struct({ changeRequestId: Schema.String.check(Schema.isMinLength(1)) })),
      response: { 200: standardResponse(ChangeRequest) }
    }
  )
  .post(
    '/change-requests/:changeRequestId/tasks',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseChangeRequestRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* ChangeRequestService

          return yield* hideForbiddenChangeRequestAccess(service.linkTask(actor, params.changeRequestId, body.taskId))
        })
      )
    },
    {
      params: standard(Schema.Struct({ changeRequestId: Schema.String.check(Schema.isMinLength(1)) })),
      body: standard(ChangeRequestTaskLink),
      response: { 200: standardResponse(ChangeRequest) }
    }
  )
  .delete(
    '/change-requests/:changeRequestId/tasks/:taskId',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseChangeRequestRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* ChangeRequestService

          return yield* hideForbiddenChangeRequestAccess(
            service.unlinkTask(actor, params.changeRequestId, params.taskId)
          )
        })
      )
    },
    {
      params: standard(
        Schema.Struct({
          changeRequestId: Schema.String.check(Schema.isMinLength(1)),
          taskId: Schema.String.check(Schema.isMinLength(1))
        })
      ),
      response: { 200: standardResponse(ChangeRequest) }
    }
  )
  .get(
    '/change-requests/:changeRequestId/reviews',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseChangeRequestRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* ChangeRequestService

          return yield* hideForbiddenChangeRequestAccess(
            service.listReviews(actor, params.changeRequestId, query.limit === undefined ? {} : { limit: query.limit })
          )
        })
      )
    },
    {
      params: standard(Schema.Struct({ changeRequestId: Schema.String })),
      transform: rawQuery,
      query: standard(ChangeRequestReviewQuery),
      response: { 200: standardResponse(ChangeRequestReviewList) }
    }
  )
  .post(
    '/change-requests/:changeRequestId/reviews',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseChangeRequestRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* ChangeRequestService

          const review = yield* hideForbiddenChangeRequestAccess(
            service.recordReview(actor, params.changeRequestId, body)
          )

          yield* announceApproval(actor, review, yield* service.get(actor, review.changeRequestId))

          return review
        })
      )
    },
    {
      params: standard(Schema.Struct({ changeRequestId: Schema.String })),
      body: standard(ChangeRequestReviewCreate),
      response: { 200: standardResponse(ChangeRequestReview) }
    }
  )
