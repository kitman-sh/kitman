import { KitmanDb, readQuotaView } from '@kitman/application'
import { QuotaView, QuotaViewQuery } from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import { currentDate } from '@kitman/core/time'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import { teamReaderOf, type ActorContext } from '../auth/actor-context'
import { ForbiddenError, NotFoundError, toApiError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { rawQuery } from '../raw-query'
import { TeamService } from '../services/team-context.service'
import {
  humanUserIdForSelfJoin,
  requireTeamContentAccessForActor,
  teamContent,
  WorkspaceAccessService
} from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type QuotaRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<KitmanDb | TeamService | WorkspaceAccessService>
}

const parseContext = createAuthenticatedRouteContextParser<QuotaRouteContext>()

const contextOf = <Context extends object>(context: Context) => {
  const { actor, run } = routeContextCandidates(context)

  return parseContext(actor, run)
}

const workspaceParams = standard(Schema.Struct({ workspaceId: Schema.String }))

/**
 * Quota view: per-Runner, per-bucket `(harness, model)` current holds, reported resets,
 * estimated window length, and usage over attempts the caller may read.
 */
export const QuotaRoutes = new Elysia({ tags: ['Quota'] }).get(
  '/workspaces/:workspaceId/quota',
  ({ params, query, ...context }) => {
    const { actor, run } = contextOf(context)

    return run(
      Effect.gen(function* () {
        const userId = yield* Effect.try({
          try: () => humanUserIdForSelfJoin(actor),
          catch: toApiError
        })

        const access = yield* WorkspaceAccessService

        yield* access.requireWorkspaceMember(actor, params.workspaceId)

        if (query.teamId !== undefined) {
          const team = yield* (yield* TeamService).get(query.teamId, params.workspaceId)

          if (team.workspaceId !== params.workspaceId) return yield* new NotFoundError('Team not found')

          yield* requireTeamContentAccessForActor(access, actor, teamContent(team)).pipe(
            Effect.catchIf(
              error => error instanceof ForbiddenError,
              () => Effect.fail(new NotFoundError('Team not found'))
            )
          )
        }

        const now = yield* currentDate

        // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
        return (yield* KitmanDb.use(db =>
          readQuotaView(db, {
            workspaceId: params.workspaceId,
            ...(query.teamId === undefined ? undefined : { teamId: query.teamId }),
            ...(query.harness === undefined ? undefined : { harness: query.harness }),
            userId,
            reader: teamReaderOf(actor),
            now
          })
        )) as never
      })
    )
  },
  {
    params: workspaceParams,
    transform: rawQuery,
    query: standard(QuotaViewQuery),
    response: { 200: standardResponse(QuotaView) },
    detail: {
      description:
        'Returns per-Runner, per-bucket (harness, model) quota holds, reported reset events, median estimated window length, and token / price.usd usage over readable attempts since the last reported reset. Runners are counted as in runners.models.'
    }
  }
)
