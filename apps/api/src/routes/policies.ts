import { PolicyStore } from '@kitman/application'
import {
  PolicyBlockList,
  PolicyBlockSummary,
  PolicyName,
  PolicyQuery,
  type PolicyQuery as PolicyQueryValue,
  type PolicyScope
} from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError, NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { rawQuery } from '../raw-query'
import { RunService } from '../services/run.service'
import { teamResourceActor } from '../services/team-resource-actor'
import type { WorkspaceAccessService } from '../services/workspace-access.service'
import { requireRunAccess } from './loops'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type PolicyRouteServices = PolicyStore | RunService | WorkspaceAccessService

type PolicyRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<PolicyRouteServices>
}

const parseContext = createAuthenticatedRouteContextParser<PolicyRouteContext>()

const oneScope = ({ level, teamId, runId }: PolicyQueryValue): Effect.Effect<PolicyScope, BadRequestError> => {
  const [scope, ...others]: PolicyScope[] = [
    ...(level === undefined ? [] : [{ level }]),
    ...(teamId === undefined ? [] : [{ teamId }]),
    ...(runId === undefined ? [] : [{ runId }])
  ]

  return scope === undefined || others.length > 0
    ? Effect.fail(new BadRequestError('Name one of level=workspace, teamId or runId'))
    : Effect.succeed(scope)
}

/** The one level the request names and who asks, once they may see a Run it names. */
const requested = (actor: ActorContext, workspaceId: string, query: PolicyQueryValue) =>
  Effect.gen(function* () {
    const asker = yield* teamResourceActor(actor, workspaceId)
    const scope = yield* oneScope(query)

    if ('runId' in scope) {
      const run = yield* RunService.use(runs => runs.get(scope.runId))

      if (run.workspaceId !== workspaceId) return yield* new NotFoundError('Run not found')
      yield* requireRunAccess(actor, run)
    }

    return { workspaceId, scope, asker }
  })

const policyParams = standard(Schema.Struct({ workspaceId: Schema.String, policy: PolicyName }))

const runIn = <A, E, HandlerContext extends object>(
  context: HandlerContext,
  effect: (actor: ActorContext) => Effect.Effect<A, E, PolicyRouteServices>
) => {
  const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
  const { actor, run } = parseContext(actorCandidate, runCandidate)

  return run(effect(actor))
}

const rule =
  "Name one level: `level: workspace`, `teamId` or `runId`. The Workspace's take an owner or admin, a Team's who may change its network hosts, and a Run's who may answer its Questions. Only a person may, never an agent. A repository sets its own in its kitman.config.ts, as `sandbox.webSearch: 'blocked'` or `sandbox.subscriptions: 'blocked'`."

export const PolicyRoutes = new Elysia({ tags: ['Policies'] })
  .get(
    '/workspaces/:workspaceId/policies',
    ({ params, query, ...context }) =>
      runIn(context, actor =>
        Effect.gen(function* () {
          const { workspaceId, scope, asker } = yield* requested(actor, params.workspaceId, query)

          return {
            items: [
              ...(yield* PolicyStore.use(store =>
                store.list({
                  workspaceId,
                  scope,
                  ...(asker.hiddenTeamIds === undefined ? undefined : { hiddenTeamIds: asker.hiddenTeamIds })
                })
              ))
            ]
          }
        })
      ),
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      transform: rawQuery,
      query: standard(PolicyQuery),
      response: { 200: standardResponse(PolicyBlockList) },
      detail: {
        description:
          "Each level that blocks a policy for the Workspace, a Team or a Run: its own block and those above it, highest first. A block of a Team or Run hidden from who asks has only its policy and level. A policy no level blocks is allowed. A repository's block is in its kitman.config.ts and is not listed."
      }
    }
  )
  .put(
    '/workspaces/:workspaceId/policies/:policy',
    ({ params, body, ...context }) =>
      runIn(context, actor =>
        Effect.gen(function* () {
          const { workspaceId, scope, asker } = yield* requested(actor, params.workspaceId, body)

          return yield* PolicyStore.use(store =>
            store.block({ workspaceId, scope, policy: params.policy, actor: asker })
          )
        })
      ),
    {
      params: policyParams,
      body: standard(PolicyQuery),
      response: { 200: standardResponse(PolicyBlockSummary) },
      detail: {
        description: `Blocks a policy for the Runs of the Workspace, a Team or a Run: \`webSearch\`, or \`subscriptions\`, which leaves their agents only API keys to sign in with. It holds from each one's next Step on. No level below can lift it. ${rule} Audited.`
      }
    }
  )
  .delete(
    '/workspaces/:workspaceId/policies/:policy',
    ({ params, query, ...context }) =>
      runIn(context, actor =>
        Effect.gen(function* () {
          const { workspaceId, scope, asker } = yield* requested(actor, params.workspaceId, query)

          yield* PolicyStore.use(store => store.unblock({ workspaceId, scope, policy: params.policy, actor: asker }))

          return { unblocked: params.policy }
        })
      ),
    {
      params: policyParams,
      transform: rawQuery,
      query: standard(PolicyQuery),
      response: { 200: standardResponse(Schema.Struct({ unblocked: PolicyName })) },
      detail: {
        description: `Lifts the block a level itself set, and no other level's. ${rule} Audited.`
      }
    }
  )
