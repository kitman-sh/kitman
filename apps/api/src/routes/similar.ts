import { ApplicationError, SimilarService } from '@kitman/application'
import { SimilarClickInput, SimilarClickResult, SimilarInput, SimilarResult } from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError, ForbiddenError, HttpError, NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type SimilarRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<SimilarService | WorkspaceAccessService>
}

const parseSimilarRouteContext = createAuthenticatedRouteContextParser<SimilarRouteContext>()

const mapSimilarError = (error: Error): Error => {
  if (error instanceof ApplicationError) {
    switch (error.code) {
      case 'not_found':
        return new NotFoundError(error.message)
      case 'forbidden':
        return new ForbiddenError(error.message)
      case 'invalid_cursor':
      case 'invalid_similar_input':
        return new BadRequestError(error.message)
      case 'cursor_expired':
        return new HttpError(409, 'cursor_expired', error.message)
    }
  }

  return error
}

const similarActorOf = (actor: ActorContext) => ({
  actorType: actor.actorType,
  actorId: actor.actorId,
  ...(actor.actorType === 'delegated_agent' ? { delegatedByUserId: actor.delegatedByUserId } : undefined)
})

const WorkspaceParams = standard(
  Schema.Struct({ workspaceId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)) })
)

export const SimilarRoutes = new Elysia({ tags: ['Search'] })
  .post(
    '/workspaces/:workspaceId/similar',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseSimilarRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const workspaceAccess = yield* WorkspaceAccessService
          const similar = yield* SimilarService

          yield* workspaceAccess.requireWorkspaceMember(actor, params.workspaceId)

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* similar.find({
            workspaceId: params.workspaceId,
            actor: similarActorOf(actor),
            ...body
          })) as never
        }).pipe(Effect.mapError(mapSimilarError))
      )
    },
    {
      params: WorkspaceParams,
      body: standard(SimilarInput),
      response: { 200: standardResponse(SimilarResult) }
    }
  )
  .post(
    '/workspaces/:workspaceId/similar/clicks',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseSimilarRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const workspaceAccess = yield* WorkspaceAccessService
          const similar = yield* SimilarService

          yield* workspaceAccess.requireWorkspaceMember(actor, params.workspaceId)

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* similar.recordClick({
            workspaceId: params.workspaceId,
            actor: similarActorOf(actor),
            ...body
          })) as never
        }).pipe(Effect.mapError(mapSimilarError))
      )
    },
    {
      params: WorkspaceParams,
      body: standard(SimilarClickInput),
      response: { 200: standardResponse(SimilarClickResult) }
    }
  )
