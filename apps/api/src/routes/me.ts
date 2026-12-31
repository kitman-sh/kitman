import { rawQuery } from '../raw-query'
import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import { getUserPreferences, KitmanDb, updateUserPreferences } from '@kitman/application'
import { Me, UserPreferences, UserPreferencesUpdate } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { WorkspaceAccessService } from '../services/workspace-access.service'

type MeRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<WorkspaceAccessService | KitmanDb>
}

const parseMeRouteContext = createAuthenticatedRouteContextParser<MeRouteContext>()

function credentialTypeForActor(actor: ActorContext) {
  if (actor.credentialType) return actor.credentialType

  return actor.actorType === 'human' ? 'human_session' : 'agent_auth'
}

/** Who the actor is; a converse session's grants and an agent's session are not part of that. */
function identityOf(actor: ActorContext) {
  if (actor.actorType === 'delegated_agent') {
    const { sessionId: _session, inStep: _step, ...agent } = actor

    return agent
  }

  if (actor.actorType !== 'human') return actor

  const { converse: _scope, ...person } = actor

  return person
}

const personUserId = (actor: ActorContext) => {
  if (actor.actorType === 'human') return Effect.succeed(actor.userId)

  if (actor.actorType === 'delegated_agent') return Effect.succeed(actor.delegatedByUserId)

  return Effect.fail(new ForbiddenError('Autonomous agents have no personal preferences'))
}

export const MeRoutes = new Elysia({ prefix: '/me', tags: ['Me'] })
  .get(
    '/',
    ({ query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseMeRouteContext(actorCandidate, runCandidate)
      const activeWorkspaceId = query.workspaceId ?? actor.activeWorkspaceId ?? actor.workspaceId

      const base = {
        ...identityOf(actor),
        credentialType: credentialTypeForActor(actor),
        ...(activeWorkspaceId === undefined
          ? undefined
          : { activeWorkspaceId, workspaceId: actor.workspaceId ?? activeWorkspaceId })
      }

      if (activeWorkspaceId === undefined || actor.actorType === 'agent') {
        // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
        return base as never
      }

      return run(
        Effect.gen(function* () {
          const workspaceAccess = yield* WorkspaceAccessService
          const snapshot = yield* workspaceAccess.requireWorkspaceMember(actor, activeWorkspaceId)

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return {
            ...base,
            ...(snapshot.workspaceRole === undefined ? undefined : { workspaceRole: snapshot.workspaceRole })
          } as never
        })
      )
    },
    {
      transform: rawQuery,
      query: standard(Schema.Struct({ workspaceId: Schema.optionalKey(Schema.String) })),
      response: { 200: standardResponse(Me) }
    }
  )
  .get(
    '/preferences',
    context => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseMeRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const userId = yield* personUserId(actor)

          return yield* getUserPreferences(yield* KitmanDb, userId)
        })
      )
    },
    { response: { 200: standardResponse(UserPreferences) } }
  )
  .patch(
    '/preferences',
    ({ body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseMeRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const userId = yield* personUserId(actor)

          return yield* updateUserPreferences(yield* KitmanDb, userId, body)
        })
      )
    },
    {
      body: standard(UserPreferencesUpdate),
      response: { 200: standardResponse(UserPreferences) }
    }
  )
