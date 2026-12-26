import { NotFoundError } from '../http-error'
import { rawQuery } from '../raw-query'
import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import { SecretStore, type SecretActor } from '@kitman/application'
import {
  SecretList,
  SecretName,
  SecretRefQuery,
  SecretScopeQuery,
  SecretSet,
  secretSetRefused,
  SecretSummary
} from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Redacted from 'effect/Redacted'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import type { RunEffect } from '../plugins/effect'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import { queriedDeployTarget } from './secret-ref'

type SecretRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<SecretStore | WorkspaceAccessService>
}

const parseContext = createAuthenticatedRouteContextParser<SecretRouteContext>()

/** The actor with their role in the Workspace, which the store checks against the Secret's scope. */
const secretActor = (actor: ActorContext, workspaceId: string, teamId: string | undefined) =>
  Effect.gen(function* () {
    const snapshot = yield* WorkspaceAccessService.use(access => access.requireWorkspaceMember(actor, workspaceId))

    if (teamId !== undefined && snapshot.hiddenTeamIds?.has(teamId)) return yield* new NotFoundError('Team not found')

    return {
      actorType: actor.actorType,
      actorId: actor.actorId,
      ...(snapshot.workspaceRole === undefined ? undefined : { workspaceRole: snapshot.workspaceRole })
    } satisfies SecretActor
  })

const scope = (workspaceId: string, teamId: string | undefined) => ({
  workspaceId,
  ...(teamId === undefined ? undefined : { teamId })
})

const secretParams = Schema.Struct({ workspaceId: Schema.String, name: SecretName })

export const SecretRoutes = new Elysia({ tags: ['Secrets'] })
  .get(
    '/workspaces/:workspaceId/secrets',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* secretActor(actor, params.workspaceId, query.teamId)

          return {
            items: [...(yield* SecretStore.use(store => store.list(scope(params.workspaceId, query.teamId))))]
          }
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      transform: rawQuery,
      query: standard(SecretScopeQuery),
      response: { 200: standardResponse(SecretList) },
      detail: {
        description: "The Workspace's Secrets, or one Team's: names, scope, who set each and when; never values."
      }
    }
  )
  .put(
    '/workspaces/:workspaceId/secrets/:name',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const setter = yield* secretActor(actor, params.workspaceId, body.teamId)

          return yield* SecretStore.use(store =>
            store.set({
              ...scope(params.workspaceId, body.teamId),
              name: params.name,
              value: Redacted.make(body.value),
              ...(body.hosts === undefined ? undefined : { hosts: body.hosts }),
              ...(body.deployTarget === undefined ? undefined : { deployTarget: body.deployTarget }),
              actor: setter
            })
          )
        })
      )
    },
    {
      params: standard(secretParams),
      body: standard(SecretSet, { refused: secretSetRefused }),
      response: { 200: standardResponse(SecretSummary) },
      detail: {
        description:
          "Sets or replaces a Secret for a Team, or for the Workspace without teamId. Any member may set a Team's; the Workspace's take an owner or admin. `hosts` are where a Step's reference to it may be swapped for its value; a Secret with none reaches no Step. With `deployTarget` it is the target's alone, takes no hosts and an owner or admin, and reaches only a deploy to it on a Runner it names, once a person approved its deploy files. Audited without the value."
      }
    }
  )
  .delete(
    '/workspaces/:workspaceId/secrets/:name',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const remover = yield* secretActor(actor, params.workspaceId, query.teamId)

          yield* SecretStore.use(store =>
            store.remove({
              ...scope(params.workspaceId, query.teamId),
              ...queriedDeployTarget(query),
              name: params.name,
              actor: remover
            })
          )

          return { removed: params.name }
        })
      )
    },
    {
      params: standard(secretParams),
      transform: rawQuery,
      query: standard(SecretRefQuery),
      response: { 200: standardResponse(Schema.Struct({ removed: Schema.String })) },
      detail: {
        description:
          "Deletes a Team's Secret, or the Workspace's without teamId; with repoBindingId and deployTarget, the one set for that Deploy Target. Audited."
      }
    }
  )
