import { NetworkHostStore } from '@kitman/application'
import {
  NetworkHost,
  networkHostRefused,
  NetworkHostList,
  NetworkHostQuery,
  type NetworkHostScope,
  NetworkHostSummary
} from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import { TeamReader } from '@kitman/db/team-reader'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import { teamReaderOf, type ActorContext } from '../auth/actor-context'
import { BadRequestError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { rawQuery } from '../raw-query'
import { teamResourceActor } from '../services/team-resource-actor'
import type { WorkspaceAccessService } from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type NetworkHostRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<NetworkHostStore | WorkspaceAccessService>
}

const parseContext = createAuthenticatedRouteContextParser<NetworkHostRouteContext>()

/** The one level a change names; it never falls back to the Workspace, whose hosts reach every Team. */
const oneScope = ({ level, teamId, runId }: NetworkHostQuery): Effect.Effect<NetworkHostScope, BadRequestError> => {
  const [scope, ...others]: NetworkHostScope[] = [
    ...(level === undefined ? [] : [{ level }]),
    ...(teamId === undefined ? [] : [{ teamId }]),
    ...(runId === undefined ? [] : [{ runId }])
  ]

  return scope === undefined || others.length > 0
    ? Effect.fail(new BadRequestError('Name one of level=workspace, teamId or runId'))
    : Effect.succeed(scope)
}

const effectOf = ({ effect }: NetworkHostQuery) => (effect === undefined ? undefined : { effect })

const hostParams = standard(Schema.Struct({ workspaceId: Schema.String, host: NetworkHost }), {
  refused: networkHostRefused
})

const runIn = <A, E, HandlerContext extends object>(
  context: HandlerContext,
  effect: (actor: ActorContext) => Effect.Effect<A, E, NetworkHostStore | WorkspaceAccessService>
) => {
  const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
  const { actor, run } = parseContext(actorCandidate, runCandidate)

  return run(effect(actor))
}

const rule =
  "Name one level: `level: workspace`, `teamId` or `runId`. A member of the Team, or a Workspace owner or admin, may change a Team's; the Workspace's take an owner or admin; a Run's take a person who may answer its Questions. Only a person may, never an agent. A repository names its own hosts in its kitman.config.ts. A host never opens the network: only an Agent declaring `open` does."

export const NetworkHostRoutes = new Elysia({ tags: ['Network hosts'] })
  .get(
    '/workspaces/:workspaceId/network-hosts',
    ({ params, query, ...context }) =>
      runIn(context, actor =>
        Effect.gen(function* () {
          const viewer = yield* teamResourceActor(actor, params.workspaceId)

          return {
            items: [
              ...(yield* NetworkHostStore.use(store =>
                store.list({
                  workspaceId: params.workspaceId,
                  ...query,
                  ...(viewer.hiddenTeamIds === undefined ? undefined : { hiddenTeamIds: viewer.hiddenTeamIds })
                })
              ).pipe(Effect.provideService(TeamReader, teamReaderOf(actor))))
            ]
          }
        })
      ),
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      transform: rawQuery,
      query: standard(NetworkHostQuery),
      response: { 200: standardResponse(NetworkHostList) },
      detail: {
        description:
          "The hosts the Workspace and its Teams let their agent Steps and checks reach besides Kitman's defaults (`effect: allow`), and those they block (`effect: block`); or one level's, and one effect's. A Run's are listed only by its `runId`, and stay listed once it settles."
      }
    }
  )
  .put(
    '/workspaces/:workspaceId/network-hosts/:host',
    ({ params, body, ...context }) =>
      runIn(context, actor =>
        Effect.gen(function* () {
          const adder = yield* teamResourceActor(actor, params.workspaceId)
          const scope = yield* oneScope(body)

          return yield* NetworkHostStore.use(store =>
            store.add({ ...scope, ...effectOf(body), workspaceId: params.workspaceId, host: params.host, actor: adder })
          )
        })
      ),
    {
      params: hostParams,
      body: standard(NetworkHostQuery),
      response: { 200: standardResponse(NetworkHostSummary) },
      detail: {
        description: `Lets the agent Steps and checks of the Workspace, a Team or a Run reach a host: \`example.com\`, \`example.com:8443\` or \`*.example.com\`. A Run's host also reaches its Child Runs, and counts until the Run settles and again once it is resumed. With \`effect: block\` it blocks the host for them instead, whatever allows it below or beside; a Run cannot block, and Kitman's own hosts and the model hosts of the Harnesses the Workspace's Runners offer cannot be blocked. ${rule} Audited.`
      }
    }
  )
  .delete(
    '/workspaces/:workspaceId/network-hosts/:host',
    ({ params, query, ...context }) =>
      runIn(context, actor =>
        Effect.gen(function* () {
          const remover = yield* teamResourceActor(actor, params.workspaceId)
          const scope = yield* oneScope(query)

          yield* NetworkHostStore.use(store =>
            store.remove({
              ...scope,
              ...effectOf(query),
              workspaceId: params.workspaceId,
              host: params.host,
              actor: remover
            })
          )

          return { removed: params.host }
        })
      ),
    {
      params: hostParams,
      transform: rawQuery,
      query: standard(NetworkHostQuery),
      response: { 200: standardResponse(Schema.Struct({ removed: Schema.String })) },
      detail: {
        description: `Takes an allowed host away from the Workspace, a Team or a Run, or with \`effect: block\` lifts its block. ${rule} Audited.`
      }
    }
  )
