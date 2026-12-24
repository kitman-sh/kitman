import { RegistryConnectionStore } from '@kitman/application'
import {
  RegistryConnectionAdd,
  registryConnectionAddRefused,
  RegistryConnectionList,
  RegistryConnectionName,
  registryConnectionNameRefused,
  RegistryConnectionQuery,
  RegistryConnectionSummary
} from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import * as Effect from 'effect/Effect'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { rawQuery } from '../raw-query'
import { teamResourceActor } from '../services/team-resource-actor'
import type { WorkspaceAccessService } from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type RegistryConnectionRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<RegistryConnectionStore | WorkspaceAccessService>
}

const parseContext = createAuthenticatedRouteContextParser<RegistryConnectionRouteContext>()

const runIn = <A, E, HandlerContext extends object>(
  context: HandlerContext,
  effect: (actor: ActorContext) => Effect.Effect<A, E, RegistryConnectionStore | WorkspaceAccessService>
) => {
  const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
  const { actor, run } = parseContext(actorCandidate, runCandidate)

  return run(effect(actor))
}

const connectionParams = standard(Schema.Struct({ workspaceId: Schema.String, name: RegistryConnectionName }), {
  refused: registryConnectionNameRefused
})

const rule = "A Team's takes a member of the Team or a Workspace owner or admin; the Workspace's an owner or admin."

export const RegistryConnectionRoutes = new Elysia({ tags: ['Registry Connections'] })
  .get(
    '/workspaces/:workspaceId/registry-connections',
    ({ params, query, ...context }) =>
      runIn(context, actor =>
        Effect.gen(function* () {
          const { hiddenTeamIds } = yield* teamResourceActor(actor, params.workspaceId)

          if (query.teamId !== undefined && hiddenTeamIds?.has(query.teamId))
            return yield* new NotFoundError('Team not found')

          return {
            items: [
              ...(yield* RegistryConnectionStore.use(store =>
                store.list({
                  workspaceId: params.workspaceId,
                  ...query,
                  ...(hiddenTeamIds === undefined ? undefined : { hiddenTeamIds })
                })
              ))
            ]
          }
        })
      ),
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      transform: rawQuery,
      query: standard(RegistryConnectionQuery),
      response: { 200: standardResponse(RegistryConnectionList) },
      detail: {
        description:
          "The Workspace's Registry Connections, or one Team's: name, host, path prefix, user name, who set each and when; never credentials."
      }
    }
  )
  .put(
    '/workspaces/:workspaceId/registry-connections/:name',
    ({ params, body, ...context }) =>
      runIn(context, actor =>
        Effect.gen(function* () {
          const adder = yield* teamResourceActor(actor, params.workspaceId)

          return yield* RegistryConnectionStore.use(store =>
            store.add({
              ...body,
              ...params,
              credential: Redacted.make(body.credential),
              actor: adder
            })
          )
        })
      ),
    {
      params: connectionParams,
      body: standard(RegistryConnectionAdd, { refused: registryConnectionAddRefused }),
      response: { 200: standardResponse(RegistryConnectionSummary) },
      detail: {
        description: `Adds a push credential for one container registry to a Team, or to the Workspace without teamId, or replaces the one of that name. Kitman logs in at the registry's token endpoint first, asking to push to \`repository\`, or else to \`pathPrefix\`, and refuses a credential that cannot, with the registry's status. ${rule} Audited without the credential.`
      }
    }
  )
  .delete(
    '/workspaces/:workspaceId/registry-connections/:name',
    ({ params, query, ...context }) =>
      runIn(context, actor =>
        Effect.gen(function* () {
          const remover = yield* teamResourceActor(actor, params.workspaceId)

          yield* RegistryConnectionStore.use(store => store.remove({ ...query, ...params, actor: remover }))

          return { removed: params.name }
        })
      ),
    {
      params: connectionParams,
      transform: rawQuery,
      query: standard(RegistryConnectionQuery),
      response: { 200: standardResponse(Schema.Struct({ removed: Schema.String })) },
      detail: {
        description: `Removes a Team's Registry Connection, or the Workspace's without teamId. ${rule} Audited.`
      }
    }
  )
