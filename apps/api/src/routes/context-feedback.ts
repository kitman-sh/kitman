import { standard, standardResponse } from '@kitman/core/schema'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import { ContextRelevanceFeedbackCreate, ContextRelevanceFeedbackCreateResult } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import type { RunEffect } from '../plugins/effect'
import { ContextFeedbackService } from '../services/context-feedback.service'

type ContextFeedbackRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<ContextFeedbackService>
}

const parseContextFeedbackRouteContext = createAuthenticatedRouteContextParser<ContextFeedbackRouteContext>()

export const ContextFeedbackRoutes = new Elysia({ tags: ['ContextFeedback'] }).post(
  '/context-feedback',
  ({ body, ...context }) => {
    const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
    const { actor, run } = parseContextFeedbackRouteContext(actorCandidate, runCandidate)

    return run(
      Effect.gen(function* () {
        const result = yield* Effect.gen(function* () {
          const service = yield* ContextFeedbackService

          return yield* service.record(actor, body)
        })

        return Response.json(result)
      })
    )
  },
  {
    body: standard(ContextRelevanceFeedbackCreate),
    response: { 200: standardResponse(ContextRelevanceFeedbackCreateResult) }
  }
)
