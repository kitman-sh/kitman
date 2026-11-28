import { rawQuery } from '../raw-query'
import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import { Memory, MemoryEdit, MemoryList, MemoryListQuery, MemoryPropose, MemoryTransitionResult } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import type { RunEffect } from '../plugins/effect'
import type { CitedProposalAccess } from '@kitman/application'
import { shownTo } from '../services/cited-proposal-visibility'
import type { ForgeContentAccess } from '../services/forge-content-access.service'
import { MemoryService } from '../services/memory.service'

type MemoryRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<MemoryService | CitedProposalAccess | ForgeContentAccess>
}

const parseMemoryRouteContext = createAuthenticatedRouteContextParser<MemoryRouteContext>()

export const MemoryRoutes = new Elysia({ tags: ['Memory'] })
  .use(
    new Elysia({ prefix: '/workspaces/:workspaceId/memories' })
      .get(
        '/',
        ({ params, query, ...context }) => {
          const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
          const { actor, run } = parseMemoryRouteContext(actorCandidate, runCandidate)

          return run(
            Effect.gen(function* () {
              const service = yield* MemoryService

              const { items } = yield* service.list(actor, params.workspaceId, query)

              return { items: yield* shownTo(actor, params.workspaceId, 'memory', items) }
            })
          )
        },
        {
          params: standard(Schema.Struct({ workspaceId: Schema.String })),
          transform: rawQuery,
          query: standard(MemoryListQuery),
          response: { 200: standardResponse(MemoryList) }
        }
      )
      .post(
        '/propose',
        ({ params, body, ...context }) => {
          const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
          const { actor, run } = parseMemoryRouteContext(actorCandidate, runCandidate)

          return run(
            Effect.gen(function* () {
              const service = yield* MemoryService

              return yield* service.propose(actor, params.workspaceId, body)
            })
          )
        },
        {
          params: standard(Schema.Struct({ workspaceId: Schema.String })),
          body: standard(MemoryPropose),
          response: { 200: standardResponse(Memory) }
        }
      )
  )
  .patch(
    '/memories/:memoryId',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseMemoryRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* MemoryService

          return yield* service.edit(actor, params.memoryId, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ memoryId: Schema.String })),
      body: standard(MemoryEdit),
      response: { 200: standardResponse(Memory) }
    }
  )
  .post(
    '/memories/:memoryId/approve',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseMemoryRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* MemoryService

          return yield* service.approve(actor, params.memoryId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ memoryId: Schema.String })),
      response: { 200: standardResponse(MemoryTransitionResult) }
    }
  )
  .post(
    '/memories/:memoryId/reject',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseMemoryRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* MemoryService

          return yield* service.reject(actor, params.memoryId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ memoryId: Schema.String })),
      response: { 200: standardResponse(MemoryTransitionResult) }
    }
  )
  .post(
    '/memories/:memoryId/deprecate',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseMemoryRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* MemoryService

          return yield* service.deprecate(actor, params.memoryId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ memoryId: Schema.String })),
      response: { 200: standardResponse(MemoryTransitionResult) }
    }
  )
