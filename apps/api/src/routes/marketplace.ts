import { MarketplaceAdd, MarketplaceItem, MarketplaceItemKind, MarketplaceList } from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import type { RunEffect } from '../plugins/effect'
import { MarketplaceService } from '../services/marketplace.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type MarketplaceRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<MarketplaceService>
}

const parseMarketplaceRouteContext = createAuthenticatedRouteContextParser<MarketplaceRouteContext>()

const WorkspaceParams = standard(Schema.Struct({ workspaceId: Schema.String }))

export const MarketplaceRoutes = new Elysia({ tags: ['Marketplace'] })
  .get(
    '/workspaces/:workspaceId/marketplace',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseMarketplaceRouteContext(actorCandidate, runCandidate)

      return run(MarketplaceService.use(service => service.list(actor, params.workspaceId, query)))
    },
    {
      params: WorkspaceParams,
      query: standard(
        Schema.Struct({
          teamId: Schema.optionalKey(Schema.String),
          q: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
          kind: Schema.optionalKey(MarketplaceItemKind)
        })
      ),
      response: { 200: standardResponse(MarketplaceList) }
    }
  )
  .post(
    '/workspaces/:workspaceId/marketplace/add',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseMarketplaceRouteContext(actorCandidate, runCandidate)

      return run(MarketplaceService.use(service => service.add(actor, params.workspaceId, body)))
    },
    {
      params: WorkspaceParams,
      body: standard(MarketplaceAdd),
      response: { 200: standardResponse(MarketplaceItem) }
    }
  )
