import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import {
  ChangeRequestReviewComment,
  type ChangeRequestReviewComment as ReviewComment,
  ChangeRequestReviewCommentList,
  ChangeRequestReviewSubmission,
  ChangeRequestReviewSubmitted,
  createId,
  isSteerText,
  ReviewCommentResolve,
  ReviewDeliveryRetry,
  reviewNote,
  type ChangeRequest,
  type ChangeRequestReview,
  type ChangeRequestReviewSubmitted as Submitted,
  type RunSteerSent
} from '@kitman/core'
import { RunOperations, type EventService, type ReviewRecipient, type RunStore } from '@kitman/application'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { ChangeRequestService } from '../services/change-request.service'
import { RunService } from '../services/run.service'
import type { TeamService } from '../services/team-context.service'
import type { WorkspaceAccessService } from '../services/workspace-access.service'
import { announceApproval, hideForbiddenChangeRequestAccess } from './change-requests'
import { actorRef } from './lifecycle-support'
import { requesterOf, requireRunAccess, teamAuthorizer } from './loops'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type ReviewSubmissionRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<
    ChangeRequestService | RunService | RunStore | RunOperations | TeamService | WorkspaceAccessService | EventService
  >
}

const parseContext = createAuthenticatedRouteContextParser<ReviewSubmissionRouteContext>()

const params = standard(Schema.Struct({ changeRequestId: Schema.String }))

const counted = (count: number) => `${count} comment${count === 1 ? '' : 's'}`

const defaultSummary = (outcome: Submission['outcome'], count: number, head: string) => {
  if (outcome === 'approved')
    return count === 0
      ? `Approved ${head.slice(0, 7)} in Kitman.`
      : `Approved ${head.slice(0, 7)} in Kitman, with ${counted(count)}.`

  return outcome === 'changes_requested' ? `Requested changes in ${counted(count)}.` : `Commented in ${counted(count)}.`
}

type Submission = (typeof ChangeRequestReviewSubmission)['Type']

type IdentifiedDraft = Submission['comments'][number] & { readonly id: string }

type Delivery = NonNullable<Submitted['delivery']>

/** Sent once every part reached an agent or went into its live Session; queued while one waits for a Step. */
const deliveryState = (steers: readonly RunSteerSent[]): Delivery['state'] => {
  if (steers.some(sent => sent.steer.delivery === 'failed')) return 'not_delivered'

  return steers.every(sent => sent.steer.delivery === 'delivered' || sent.target === 'session') ? 'sent' : 'queued'
}

const noteRefusal =
  'The note to the Run would hold credentials or a URL query, through a file path or the words around it; change them'

/** The note travels as steers, which refuse what a reviewer's words may hold, such as a URL with a query. */
const requireSteerText = (body: Submission, comments: readonly IdentifiedDraft[], changeRequest: ChangeRequest) => {
  const refused = [
    ...(body.summary === undefined || isSteerText(body.summary) ? [] : ['the summary']),
    ...body.comments.flatMap((comment, index) => (isSteerText(comment.body) ? [] : [`comment ${index + 1}`]))
  ]

  if (refused.length > 0)
    return Effect.fail(
      new BadRequestError(`Remove credentials and URL queries from ${refused.join(', ')}: the Run cannot be sent them`)
    )

  const note = reviewNote({
    changeRequest,
    ...(body.summary === undefined ? undefined : { summary: body.summary }),
    comments
  })

  return note.every(isSteerText) ? Effect.void : Effect.fail(new BadRequestError(noteRefusal))
}

/** Fails as starting the next Run would on its Task's open blockers, before the review is recorded. */
const checkNextRunHold = (recipient: ReviewRecipient, requestedByUserId: string, overrideBlockers?: boolean) =>
  Effect.gen(function* () {
    if (recipient.kind !== 'settled' || recipient.writer.taskId === undefined) return

    yield* (yield* RunOperations).checkHold({
      workspaceId: recipient.writer.workspaceId,
      taskId: recipient.writer.taskId,
      requestedByUserId,
      overrideBlockers
    })
  })

const commentsOf = (actor: ActorContext, changeRequestId: string, reviewId: string) =>
  Effect.flatMap(ChangeRequestService, service =>
    Effect.map(service.listReviewComments(actor, changeRequestId, { reviewId }), list => list.items)
  )

export const ReviewSubmissionRoutes = new Elysia({ tags: ['ChangeRequests'] })
  .post(
    '/change-requests/:changeRequestId/review-submissions',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const requestedByUserId = yield* requesterOf(
            actor,
            'A review is submitted by a person or their delegated agent'
          )

          const service = yield* ChangeRequestService
          const changeRequest = yield* hideForbiddenChangeRequestAccess(service.get(actor, params.changeRequestId))
          const requestsChanges = body.outcome === 'changes_requested'

          const comments = body.comments.map(comment => ({
            ...comment,
            id: createId(),
            headCommitSha: comment.headCommitSha.toLowerCase()
          }))

          if (requestsChanges) yield* requireSteerText(body, comments, changeRequest)

          const recipient = requestsChanges
            ? yield* (yield* RunOperations).reviewRecipient(changeRequest.id)
            : undefined

          if (recipient !== undefined) yield* checkNextRunHold(recipient, requestedByUserId, body.overrideBlockers)

          const review = yield* service.recordReview(actor, changeRequest.id, {
            outcome: body.outcome,
            summary: body.summary?.trim() || defaultSummary(body.outcome, body.comments.length, body.headCommitSha),
            headCommitSha: body.headCommitSha,
            comments
          })

          if (body.outcome === 'approved') yield* announceApproval(actor, review, changeRequest)

          const delivery =
            recipient === undefined
              ? undefined
              : yield* deliver({
                  actor,
                  requestedByUserId,
                  changeRequest,
                  review,
                  recipient,
                  ...(body.summary === undefined ? undefined : { summary: body.summary }),
                  ...(body.overrideBlockers === undefined ? undefined : { overrideBlockers: body.overrideBlockers }),
                  comments: yield* commentsOf(actor, changeRequest.id, review.id)
                })

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return {
            review,
            comments: yield* commentsOf(actor, changeRequest.id, review.id),
            ...(delivery === undefined ? undefined : { delivery })
          } as never
        })
      )
    },
    {
      params,
      body: standard(ChangeRequestReviewSubmission),
      response: { 200: standardResponse(ChangeRequestReviewSubmitted) }
    }
  )
  .post(
    '/change-requests/:changeRequestId/reviews/:reviewId/deliveries',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const requestedByUserId = yield* requesterOf(
            actor,
            'A request for changes is sent by a person or their delegated agent'
          )

          const service = yield* ChangeRequestService

          const { changeRequest, review } = yield* hideForbiddenChangeRequestAccess(
            Effect.gen(function* () {
              const changeRequest = yield* service.get(actor, params.changeRequestId)

              return {
                changeRequest,
                review: yield* service.claimReviewDelivery(actor, changeRequest.id, params.reviewId)
              }
            })
          )

          const recordFailure = (error: Error) =>
            service.recordReviewDelivery(actor, review.id, { error: error.message })

          const recipient = yield* (yield* RunOperations)
            .reviewRecipient(changeRequest.id)
            .pipe(Effect.tapError(recordFailure))

          yield* checkNextRunHold(recipient, requestedByUserId, body?.overrideBlockers).pipe(
            Effect.tapError(recordFailure)
          )

          const sent = yield* deliver({
            actor,
            requestedByUserId,
            changeRequest,
            review,
            recipient,
            summary: review.summary,
            ...(body?.overrideBlockers === undefined ? undefined : { overrideBlockers: body.overrideBlockers }),
            comments: yield* commentsOf(actor, changeRequest.id, review.id)
          })

          // SAFETY: as above.
          return { review, comments: yield* commentsOf(actor, changeRequest.id, review.id), delivery: sent } as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ changeRequestId: Schema.String, reviewId: Schema.String })),
      body: standard(Schema.UndefinedOr(ReviewDeliveryRetry)),
      response: { 200: standardResponse(ChangeRequestReviewSubmitted) }
    }
  )
  .get(
    '/change-requests/:changeRequestId/review-comments',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        // SAFETY: as above.
        hideForbiddenChangeRequestAccess(
          Effect.flatMap(ChangeRequestService, service => service.listReviewComments(actor, params.changeRequestId))
        ).pipe(Effect.map(list => list as never))
      )
    },
    { params, response: { 200: standardResponse(ChangeRequestReviewCommentList) } }
  )
  .post(
    '/change-requests/:changeRequestId/review-comments/:commentId/resolve',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* requesterOf(actor, 'A review comment is resolved by a person or their delegated agent')
          const service = yield* ChangeRequestService

          // SAFETY: as above.
          return (yield* hideForbiddenChangeRequestAccess(
            service.resolveReviewComment(actor, params.changeRequestId, params.commentId, body.resolved)
          )) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ changeRequestId: Schema.String, commentId: Schema.String })),
      body: standard(ReviewCommentResolve),
      response: { 200: standardResponse(ChangeRequestReviewComment) }
    }
  )

/** Sends the review's note to the Run `recipient` names, or starts one, recording where it went or why it did not. */
function deliver(input: {
  readonly actor: ActorContext
  readonly requestedByUserId: string
  readonly changeRequest: ChangeRequest
  readonly review: ChangeRequestReview
  readonly recipient: ReviewRecipient
  readonly summary?: string
  readonly overrideBlockers?: boolean
  readonly comments: readonly ReviewComment[]
}) {
  const { actor, changeRequest, review, recipient } = input

  return Effect.gen(function* () {
    const service = yield* ChangeRequestService

    if (recipient.kind === 'none') {
      yield* service.recordReviewDelivery(actor, review.id, { error: recipient.reason })

      return { state: 'not_delivered', reason: recipient.reason } satisfies Delivery
    }

    const operations = yield* RunOperations
    const runs = yield* RunService

    const parts = reviewNote({
      changeRequest,
      ...(input.summary === undefined ? undefined : { summary: input.summary }),
      comments: input.comments
    })

    const sent = Effect.gen(function* () {
      if (!parts.every(isSteerText)) return yield* new BadRequestError(noteRefusal)

      if (recipient.kind === 'working') yield* requireRunAccess(actor, yield* runs.get(recipient.runId))

      const runId = recipient.kind === 'working' ? recipient.runId : (yield* startNext(input, recipient.writer)).run.id

      const steers = yield* operations.steerBranchWriters({
        runId,
        ...(recipient.kind === 'working' && recipient.stepAttemptId !== undefined
          ? { stepAttemptId: recipient.stepAttemptId }
          : undefined),
        parts,
        sender: actorRef(actor),
        idempotencyKey: `review:${review.id}:${createId()}`
      })

      return { runId, steers }
    })

    const writerRunId = recipient.kind === 'working' ? recipient.runId : recipient.writer.id

    return yield* Effect.matchEffect(sent, {
      onFailure: (error: Error) =>
        Effect.as(service.recordReviewDelivery(actor, review.id, { runId: writerRunId, error: error.message }), {
          state: 'not_delivered',
          reason: error.message
        } satisfies Delivery),
      onSuccess: ({ runId, steers }) =>
        Effect.as(
          service.recordReviewDelivery(actor, review.id, { runId, messageIds: steers.map(sent => sent.steer.id) }),
          {
            state: deliveryState(steers),
            runId,
            ...(recipient.kind === 'settled' ? { started: true } : undefined)
          } satisfies Delivery
        )
    })
  })
}

/**
 * The next Run of the writer's Loop, on the reviewed ChangeRequest's branch and repository: for its Task, else with
 * the writer's own Input, which holds what it was asked to do.
 */
function startNext(
  input: Parameters<typeof deliver>[0],
  writer: Extract<ReviewRecipient, { readonly kind: 'settled' }>['writer']
) {
  return Effect.gen(function* () {
    const operations = yield* RunOperations

    const launch = {
      workspaceId: writer.workspaceId,
      loop: writer.loopId,
      input: {
        ...(writer.taskId === undefined ? writer.input : undefined),
        changeRequestId: input.changeRequest.id
      },
      ...(writer.teamId === undefined ? undefined : { teamId: writer.teamId }),
      ...(writer.repoBindingId === undefined ? undefined : { context: { repoBindingId: writer.repoBindingId } }),
      ...(input.overrideBlockers === undefined ? undefined : { overrideBlockers: input.overrideBlockers }),
      actor: actorRef(input.actor),
      requestedByUserId: input.requestedByUserId,
      authorize: yield* teamAuthorizer(input.actor, writer.workspaceId),
      review: input.review.id
    }

    return writer.taskId === undefined
      ? yield* operations.start({
          ...launch,
          ...(writer.inputNotTheirs === true ? { inputNotTheirs: true } : undefined)
        })
      : yield* operations.assign({ ...launch, task: writer.taskId })
  })
}
