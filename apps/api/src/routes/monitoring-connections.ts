import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import { MonitoringConnections } from '@kitman/application'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import { ForbiddenError } from '../http-error'
import type { ActorContext } from '../auth/actor-context'
import type { RunEffect } from '../plugins/effect'
import { canManageWorkspace, WorkspaceAccessService } from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type MonitoringConnectionRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<MonitoringConnections | WorkspaceAccessService>
}

const parseContext = createAuthenticatedRouteContextParser<MonitoringConnectionRouteContext>()

export const MonitoringConnectionRoutes = new Elysia({ tags: ['Connections'] }).put(
  '/workspaces/:workspaceId/monitoring-connections/:key',
  ({ params, body, ...context }) => {
    const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
    const { actor, run } = parseContext(actorCandidate, runCandidate)

    return run(
      Effect.gen(function* () {
        const access = yield* WorkspaceAccessService

        if (!canManageWorkspace(yield* access.requireWorkspaceMember(actor, params.workspaceId)))
          return yield* new ForbiddenError('Workspace owner or admin required')

        return yield* (yield* MonitoringConnections).connect({
          workspaceId: params.workspaceId,
          teamId: body.teamId,
          key: params.key
        })
      })
    )
  },
  {
    params: standard(
      Schema.Struct({
        workspaceId: Schema.String,
        key: Schema.String.check(Schema.isPattern(new RegExp('^[a-z0-9][a-z0-9-]{0,62}$', 'u')))
      })
    ),
    body: standard(Schema.Struct({ teamId: Schema.String.check(Schema.isMinLength(1)) })),
    response: {
      200: standardResponse(Schema.Struct({ connectionId: Schema.String, key: Schema.String, secret: Schema.String }))
    },
    detail: {
      description:
        'Connects a monitoring tool to a Team. The secret is shown once; the tool signs each alert it posts to /workspaces/{workspaceId}/connections/monitoring/{key}/alerts with it.'
    }
  }
)
