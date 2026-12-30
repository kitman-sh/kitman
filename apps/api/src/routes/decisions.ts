import { rawQuery } from '../raw-query'
import * as Schema from 'effect/Schema'
import { Numeric, standard, standardResponse } from '@kitman/core/schema'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import { Decision, DecisionStatus } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError, NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { DecisionService } from '../services/decision.service'
import { TeamService } from '../services/team-context.service'
import {
  requireTeamContentAccessForActor,
  WorkspaceAccessService,
  teamContent
} from '../services/workspace-access.service'

type DecisionRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<DecisionService | TeamService | WorkspaceAccessService>
}

const parseDecisionRouteContext = createAuthenticatedRouteContextParser<DecisionRouteContext>()

const DecisionList = Schema.Struct({
  items: Schema.Array(Decision),
  nextCursor: Schema.optionalKey(Schema.String)
})

const DecisionQuery = Schema.Struct({
  status: Schema.optionalKey(DecisionStatus),
  limit: Schema.optionalKey(Numeric.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))),
  offset: Schema.optionalKey(Numeric.check(Schema.isGreaterThanOrEqualTo(0))),
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

function hideForbiddenDecisionAccess<A, R>(effect: Effect.Effect<A, Error, R>) {
  return Effect.catchIf(
    effect,
    error => error instanceof ForbiddenError,
    () => Effect.fail(new NotFoundError('Decision not found'))
  )
}

export const DecisionRoutes = new Elysia({ tags: ['Decisions'] })
  .get(
    '/teams/:teamId/decisions',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseDecisionRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const decisionService = yield* DecisionService
          const teamService = yield* TeamService
          const workspaceAccess = yield* WorkspaceAccessService
          const team = yield* teamService.get(params.teamId)

          yield* requireTeamContentAccessForActor(workspaceAccess, actor, teamContent(team))

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* decisionService.list('team', team.id, query)) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ teamId: Schema.String })),
      transform: rawQuery,
      query: standard(DecisionQuery),
      response: { 200: standardResponse(DecisionList) }
    }
  )
  .get(
    '/missions/:missionId/decisions',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseDecisionRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const decisionService = yield* DecisionService
          const mission = yield* decisionService.requireMissionVisible(actor, params.missionId)

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* decisionService.list('mission', mission.id, query)) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ missionId: Schema.String })),
      transform: rawQuery,
      query: standard(DecisionQuery),
      response: { 200: standardResponse(DecisionList) }
    }
  )
  .get(
    '/visions/:visionId/decisions',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseDecisionRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const decisionService = yield* DecisionService
          const vision = yield* decisionService.requireVisionVisible(actor, params.visionId)

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* decisionService.list('vision', vision.id, query)) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ visionId: Schema.String })),
      transform: rawQuery,
      query: standard(DecisionQuery),
      response: { 200: standardResponse(DecisionList) }
    }
  )
  .get(
    '/decisions/:decisionId',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseDecisionRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const decisionService = yield* DecisionService
          const teamService = yield* TeamService
          const workspaceAccess = yield* WorkspaceAccessService
          const decision = yield* decisionService.get(params.decisionId)

          if (decision.scopeType === 'team') {
            const team = yield* teamService.get(decision.scopeId)
            yield* hideForbiddenDecisionAccess(
              requireTeamContentAccessForActor(workspaceAccess, actor, teamContent(team))
            )
          } else if (decision.scopeType === 'mission') {
            yield* Effect.catchIf(
              decisionService.requireMissionVisible(actor, decision.scopeId),
              error => error instanceof NotFoundError,
              () => Effect.fail(new NotFoundError('Decision not found'))
            )
          } else if (decision.scopeType === 'vision') {
            yield* Effect.catchIf(
              decisionService.requireVisionVisible(actor, decision.scopeId),
              error => error instanceof NotFoundError,
              () => Effect.fail(new NotFoundError('Decision not found'))
            )
          } else {
            yield* hideForbiddenDecisionAccess(workspaceAccess.requireWorkspaceMember(actor, decision.workspaceId))
          }

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return decision as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ decisionId: Schema.String })),
      response: { 200: standardResponse(Decision) }
    }
  )
  .get(
    '/workspaces/:workspaceId/decisions',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseDecisionRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const decisionService = yield* DecisionService
          const workspaceAccess = yield* WorkspaceAccessService

          yield* workspaceAccess.requireWorkspaceMember(actor, params.workspaceId)

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* decisionService.list('workspace', params.workspaceId, query)) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      transform: rawQuery,
      query: standard(DecisionQuery),
      response: { 200: standardResponse(DecisionList) }
    }
  )
