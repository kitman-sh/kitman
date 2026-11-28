import { rawQuery } from '../raw-query'
import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import {
  ContextPackGenerate,
  ContextPackLatestQuery,
  ContextPackRetrievalRef,
  ContextPackRetrievedContext,
  ContextPackResult
} from '@kitman/core'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import type { RunEffect } from '../plugins/effect'
import { ContextPackService } from '../services/context-pack.service'

type ContextPackRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<ContextPackService>
}

const parseContextPackRouteContext = createAuthenticatedRouteContextParser<ContextPackRouteContext>()

export const ContextPackRoutes = new Elysia({ tags: ['ContextPacks'] })
  .post(
    '/tasks/:taskId/context-packs',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContextPackRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const result = yield* Effect.gen(function* () {
            const service = yield* ContextPackService

            return yield* service.generate(actor, params.taskId, body)
          })

          return Response.json(result)
        })
      )
    },
    {
      params: standard(Schema.Struct({ taskId: Schema.String })),
      body: standard(ContextPackGenerate),
      response: { 200: standardResponse(ContextPackResult) }
    }
  )
  .get(
    '/context-packs/:contextPackId',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContextPackRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const result = yield* Effect.gen(function* () {
            const service = yield* ContextPackService

            return yield* service.get(actor, params.contextPackId)
          })

          return Response.json(result)
        })
      )
    },
    {
      params: standard(Schema.Struct({ contextPackId: Schema.String })),
      response: { 200: standardResponse(ContextPackResult) }
    }
  )
  .post(
    '/context-packs/:contextPackId/retrieval-refs/resolve',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContextPackRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const result = yield* Effect.gen(function* () {
            const service = yield* ContextPackService

            return yield* service.retrieve(actor, { contextPackId: params.contextPackId, ref: body })
          })

          return Response.json(result)
        })
      )
    },
    {
      params: standard(Schema.Struct({ contextPackId: Schema.String })),
      body: standard(ContextPackRetrievalRef),
      response: { 200: standardResponse(ContextPackRetrievedContext) }
    }
  )
  .get(
    '/tasks/:taskId/context-packs/latest',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContextPackRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const result = yield* Effect.gen(function* () {
            const service = yield* ContextPackService

            return yield* service.latest(actor, params.taskId, query)
          })

          return Response.json(result)
        })
      )
    },
    {
      params: standard(Schema.Struct({ taskId: Schema.String })),
      transform: rawQuery,
      query: standard(ContextPackLatestQuery),
      response: { 200: standardResponse(ContextPackResult) }
    }
  )
