import {
  FeedbackIntakeReceipt,
  FeedbackIntakeStatus,
  FeedbackIntakeStatusQuery
} from '@kitman/core/kitman-feedback-intake'
import { standard, standardResponse } from '@kitman/core/schema'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import type { ClientOf } from '../infra/client-address'
import type { RunEffect } from '../plugins/effect'
import { KitmanFeedbackService } from '../services/kitman-feedback.service'
import { createPublicRouteContextParser, routeContextCandidates } from './route-context'

const parsePublic = createPublicRouteContextParser<{ readonly run: RunEffect<KitmanFeedbackService> }>()

const bearer = (request: Request) => /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '')?.[1] ?? ''

/** ADR-0111's public intake: unauthenticated; a receipt's status token is the only credential its status needs. */
export const createFeedbackIntakeRoutes = (clientOf: ClientOf) =>
  new Elysia({ tags: ['Kitman Feedback'] })
    .post(
      '/feedback/intake',
      ({ body, request, server, ...context }) => {
        const { run } = parsePublic(routeContextCandidates(context).run)

        return run(Effect.flatMap(KitmanFeedbackService, feedback => feedback.intake(body, clientOf(request, server))))
      },
      { body: standard(Schema.Json), response: { 200: standardResponse(FeedbackIntakeReceipt) } }
    )
    .get(
      '/feedback/intake/:receiptId',
      ({ params, query, request, ...context }) => {
        const { run } = parsePublic(routeContextCandidates(context).run)

        return run(
          Effect.flatMap(KitmanFeedbackService, feedback =>
            feedback.intakeStatus(params.receiptId, bearer(request), query.after, request.signal)
          ),
          { signal: request.signal }
        )
      },
      {
        params: standard(Schema.Struct({ receiptId: Schema.String })),
        query: standard(FeedbackIntakeStatusQuery),
        response: { 200: standardResponse(FeedbackIntakeStatus) }
      }
    )
