import { rawQuery } from '../raw-query'
import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import { Follow, FollowCreate, FollowDelete, FollowList, FollowListQuery } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { FollowingService } from '../services/following.service'

type FollowingRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<FollowingService>
}

const parseFollowingRouteContext = createAuthenticatedRouteContextParser<FollowingRouteContext>()

export const FollowingRoutes = new Elysia({ name: 'kitman/following', tags: ['Following'] })
  .get(
    '/workspaces/:workspaceId/follows',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseFollowingRouteContext(actorCandidate, runCandidate)

      if (query.cursor !== undefined && query.limit === undefined)
        throw new BadRequestError('A Follow-list continuation cursor requires a page limit.')

      return run(
        Effect.gen(function* () {
          const service = yield* FollowingService

          return yield* service.list(actor, params.workspaceId, query)
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String.check(Schema.isMinLength(1)) })),
      transform: rawQuery,
      query: standard(FollowListQuery),
      response: { 200: standardResponse(FollowList) }
    }
  )
  .put(
    '/workspaces/:workspaceId/follows',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseFollowingRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* FollowingService

          return yield* service.follow(actor, params.workspaceId, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String.check(Schema.isMinLength(1)) })),
      body: standard(FollowCreate),
      response: { 200: standardResponse(Follow) }
    }
  )
  .delete(
    '/workspaces/:workspaceId/follows/:followId',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseFollowingRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* FollowingService

          return yield* service.unfollow(actor, params.workspaceId, params.followId)
        })
      )
    },
    {
      params: standard(
        Schema.Struct({
          workspaceId: Schema.String.check(Schema.isMinLength(1)),
          followId: Schema.String.check(Schema.isMinLength(1))
        })
      ),
      response: { 200: standardResponse(FollowDelete) }
    }
  )
