import { rawQuery } from '../raw-query'
import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import { GlobalSearchPage, GlobalSearchQuery } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import type { RunEffect } from '../plugins/effect'
import { GlobalSearchService } from '../services/global-search.service'
import { TeamService } from '../services/team-context.service'
import { canManageWorkspace, WorkspaceAccessService } from '../services/workspace-access.service'

type GlobalSearchRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<GlobalSearchService | TeamService | WorkspaceAccessService>
}

const parseGlobalSearchRouteContext = createAuthenticatedRouteContextParser<GlobalSearchRouteContext>()

export const GlobalSearchRoutes = new Elysia({ tags: ['Search'] }).get(
  '/teams/:teamId/global-search',
  ({ params, query, ...context }) => {
    const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
    const { actor, run } = parseGlobalSearchRouteContext(actorCandidate, runCandidate)

    return run(
      Effect.gen(function* () {
        const teams = yield* TeamService
        const workspaceAccess = yield* WorkspaceAccessService
        const search = yield* GlobalSearchService
        const team = yield* teams.get(params.teamId)

        // Membership is Team content access (ADR-0053); its role also decides what the page shows.
        const membership = yield* workspaceAccess.requireWorkspaceMember(actor, team.workspaceId)

        // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
        return (yield* search.search({
          workspaceId: team.workspaceId,
          teamId: team.id,
          query: query.query ?? '',
          ...(query.limit === undefined ? undefined : { limit: query.limit }),
          ...(query.cursor === undefined ? undefined : { cursor: query.cursor }),
          includeRunners: canManageWorkspace(membership)
        })) as never
      })
    )
  },
  {
    params: standard(Schema.Struct({ teamId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)) })),
    transform: rawQuery,
    query: standard(GlobalSearchQuery),
    response: { 200: standardResponse(GlobalSearchPage) }
  }
)
