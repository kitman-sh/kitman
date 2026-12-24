import { NetworkHostStore, type NetworkHostActor } from '@kitman/application'
import {
  NetworkHost,
  networkHostRefused,
  NetworkHostList,
  NetworkHostQuery,
  type NetworkHostScope,
  NetworkHostSummary
} from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { rawQuery } from '../raw-query'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type NetworkHostRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<NetworkHostStore | WorkspaceAccessService>
}

const parseContext = createAuthenticatedRouteContextParser<NetworkHostRouteContext>()

const hostActor = (actor: ActorContext, workspaceId: string) =>
  Effect.gen(function* () {
    const snapshot = yield* WorkspaceAccessService.use(access => access.requireWorkspaceMember(actor, workspaceId))

    const userId = Match.value(actor).pipe(
      Match.when({ actorType: 'human' }, human => human.userId),
      Match.when({ actorType: 'delegated_agent' }, delegated => delegated.delegatedByUserId),
      Match.orElse(() => undefined)
    )

    return {
      actorType: actor.actorType,
      actorId: actor.actorId,
      ...(userId === undefined ? undefined : { userId }),
      ...(snapshot.workspaceRole === undefined ? undefined : { workspaceRole: snapshot.workspaceRole }),
      ...(snapshot.hiddenTeamIds === undefined ? undefined : { hiddenTeamIds: snapshot.hiddenTeamIds })
    } satisfies NetworkHostActor
  })

/** The one level a change names; it never falls back to the Workspace, whose hosts reach every Team. */
const oneScope = ({
  level,
  teamId,
  repoBindingId
}: NetworkHostQuery): Effect.Effect<NetworkHostScope, BadRequestError> => {
  const [scope, ...others]: NetworkHostScope[] = [
    ...(level === undefined ? [] : [{ level }]),
    ...(teamId === undefined ? [] : [{ teamId }]),
    ...(repoBindingId === undefined ? [] : [{ repoBindingId }])
  ]

  return scope === undefined || others.length > 0
    ? Effect.fail(new BadRequestError('Name one of level=workspace, teamId or repoBindingId'))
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
  "Name one level: `level: workspace`, `teamId` or `repoBindingId`. A member of the Team, or a Workspace owner or admin, may change a Team's, or those of a repository the Team owns; the Workspace's, and those of a repository the Workspace owns, take an owner or admin. Only a person may, never an agent. A host never opens the network: only an Agent declaring `open` does."

export const NetworkHostRoutes = new Elysia({ tags: ['Network hosts'] })
  .get(
    '/workspaces/:workspaceId/network-hosts',
    ({ params, query, ...context }) =>
      runIn(context, actor =>
        Effect.gen(function* () {
          const viewer = yield* hostActor(actor, params.workspaceId)

          return {
            items: [
              ...(yield* NetworkHostStore.use(store =>
                store.list({
                  workspaceId: params.workspaceId,
                  ...query,
                  ...(viewer.hiddenTeamIds === undefined ? undefined : { hiddenTeamIds: viewer.hiddenTeamIds })
                })
              ))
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
          "The hosts the Workspace, its Teams and its repositories let their agent Steps and checks reach besides Kitman's defaults (`effect: allow`), and those the Workspace and its Teams block (`effect: block`); or one level's, and one effect's."
      }
    }
  )
  .put(
    '/workspaces/:workspaceId/network-hosts/:host',
    ({ params, body, ...context }) =>
      runIn(context, actor =>
        Effect.gen(function* () {
          const adder = yield* hostActor(actor, params.workspaceId)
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
        description: `Lets the agent Steps and checks of the Workspace, a Team or a repository's Runs reach a host: \`example.com\`, \`example.com:8443\` or \`*.example.com\`. With \`effect: block\` it blocks the host for the Workspace or a Team instead, whatever allows it below or beside. ${rule} Audited.`
      }
    }
  )
  .delete(
    '/workspaces/:workspaceId/network-hosts/:host',
    ({ params, query, ...context }) =>
      runIn(context, actor =>
        Effect.gen(function* () {
          const remover = yield* hostActor(actor, params.workspaceId)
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
        description: `Takes an allowed host away from the Workspace, a Team or a repository, or with \`effect: block\` lifts its block. ${rule} Audited.`
      }
    }
  )
