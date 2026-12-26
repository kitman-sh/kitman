import { rawQuery } from '../raw-query'
import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import {
  Memory,
  MemoryEdit,
  MemoryList,
  MemoryListQuery,
  MemoryPropose,
  MemoryTransitionResult,
  MemoryWithdrawal,
  MemoryWritten
} from '@kitman/core'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import type { RunEffect } from '../plugins/effect'
import type { CitedProposalAccess } from '@kitman/application'
import { requireShown, shownTo } from '../services/cited-proposal-visibility'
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

              const { items, nextCursor, review } = yield* service.list(actor, params.workspaceId, query)
              const shown = yield* shownTo(actor, params.workspaceId, 'memory', items)

              return {
                items: shown,
                ...(nextCursor === undefined ? undefined : { nextCursor }),
                ...(review === undefined ? undefined : { review })
              }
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
        '/',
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
          response: { 200: standardResponse(MemoryWritten) },
          detail: {
            description:
              'Writes Memory about a scope, a Vision or a Mission: accepted at once for one of its reviewers, otherwise proposed for them to review. A proposal about a Vision or Mission with the words of one still open stores nothing and answers `already_proposed`.'
          }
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
          response: { 200: standardResponse(MemoryWritten) }
        }
      )
  )
  .get(
    '/memories/:memoryId',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseMemoryRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const memory = yield* (yield* MemoryService).get(actor, params.memoryId)
          yield* requireShown(actor, memory.workspaceId, { kind: 'memory', id: memory.id })

          return memory
        })
      )
    },
    {
      params: standard(Schema.Struct({ memoryId: Schema.String })),
      response: { 200: standardResponse(Memory) },
      detail: {
        description: 'One Memory: accepted Memory for those who can see its scope, any other for its reviewers.'
      }
    }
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
    '/memories/:memoryId/withdraw',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseMemoryRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* MemoryService

          return yield* service.withdraw(actor, params.memoryId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ memoryId: Schema.String })),
      response: { 200: standardResponse(MemoryWithdrawal) }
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
