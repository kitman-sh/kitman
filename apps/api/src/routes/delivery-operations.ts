import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import { DeliveryOperationRequest, DeliveryOperationResult, TaskDeliveryOperations } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import type { RunEffect } from '../plugins/effect'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import { DeliveryOperationService } from '../services/delivery-operation.service'

type DeliveryOperationRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<DeliveryOperationService>
}

const parseDeliveryOperationRouteContext = createAuthenticatedRouteContextParser<DeliveryOperationRouteContext>()

export const DeliveryOperationRoutes = new Elysia({ tags: ['DeliveryOperations'] })
  .get(
    '/tasks/:taskId/delivery-operations',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseDeliveryOperationRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* DeliveryOperationService

          return yield* service.list(actor, params.taskId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ taskId: Schema.String.check(Schema.isMinLength(1)) })),
      response: { 200: standardResponse(TaskDeliveryOperations) }
    }
  )
  .post(
    '/delivery-operations',
    ({ body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseDeliveryOperationRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* DeliveryOperationService

          return yield* service.execute(actor, body)
        })
      )
    },
    {
      body: standard(DeliveryOperationRequest),
      response: { 200: standardResponse(DeliveryOperationResult) }
    }
  )
