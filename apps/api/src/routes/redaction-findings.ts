import { rawQuery } from '../raw-query'
import * as Schema from 'effect/Schema'
import { isDateTime, Numeric, standard, standardResponse } from '@kitman/core/schema'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import { RedactionSurfaceKindSchema, RedactionWaiver } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { RedactionService } from '../services/redaction.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'

type RedactionRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<RedactionService | WorkspaceAccessService>
}

const parseRedactionRouteContext = createAuthenticatedRouteContextParser<RedactionRouteContext>()

function isWorkspaceAuthority(role: string | undefined) {
  const normalized = role?.toLowerCase()

  return normalized === 'owner' || normalized === 'admin'
}

export const RedactionFindingRoutes = new Elysia({
  prefix: '/workspaces/:workspaceId/redaction-findings',
  tags: ['Redaction']
})
  .get(
    '/',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRedactionRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const workspaceAccess = yield* WorkspaceAccessService
          const membership = yield* workspaceAccess.requireWorkspaceMember(actor, params.workspaceId)

          if (!isWorkspaceAuthority(membership.workspaceRole))
            return yield* new ForbiddenError('Redaction findings require workspace authority')
          const service = yield* RedactionService

          return yield* service.list({
            workspaceId: params.workspaceId,
            ...(query.surfaceKind === undefined ? undefined : { surfaceKind: query.surfaceKind }),
            ...(query.surfaceId === undefined ? undefined : { surfaceId: query.surfaceId }),
            ...(query.limit === undefined ? undefined : { limit: query.limit })
          })
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      transform: rawQuery,
      query: standard(
        Schema.Struct({
          surfaceKind: Schema.optionalKey(RedactionSurfaceKindSchema),
          surfaceId: Schema.optionalKey(Schema.String),
          limit: Schema.optionalKey(Numeric.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(500)))
        })
      ),
      response: { 200: standardResponse(Schema.Any) }
    }
  )
  .post(
    '/:findingId/waivers',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRedactionRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const workspaceAccess = yield* WorkspaceAccessService
          const membership = yield* workspaceAccess.requireWorkspaceMember(actor, params.workspaceId)

          if (!isWorkspaceAuthority(membership.workspaceRole))
            return yield* new ForbiddenError('Redaction waivers require workspace authority')
          const service = yield* RedactionService

          return yield* service.waive({
            actor,
            workspaceId: params.workspaceId,
            ...(membership.workspaceRole === undefined ? undefined : { workspaceRole: membership.workspaceRole }),
            findingId: params.findingId,
            reason: body.reason,
            ...(body.expiresAt === undefined ? undefined : { expiresAt: body.expiresAt })
          })
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String, findingId: Schema.String })),
      body: standard(
        Schema.Struct({
          reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
          expiresAt: Schema.optionalKey(Schema.String.check(isDateTime))
        })
      ),
      response: { 200: standardResponse(RedactionWaiver) }
    }
  )
