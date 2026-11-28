import { ProgramRunStore } from '@kitman/application'
import { ClaimRelease, ResourceClaimList, ResourceName } from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import type { RunEffect } from '../plugins/effect'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type ClaimRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<ProgramRunStore | WorkspaceAccessService>
}

const parseContext = createAuthenticatedRouteContextParser<ClaimRouteContext>()

const member = (actor: ActorContext, workspaceId: string) =>
  WorkspaceAccessService.use(access => access.requireWorkspaceMember(actor, workspaceId))

export const ClaimRoutes = new Elysia({ tags: ['Claims'] })
  .get(
    '/workspaces/:workspaceId/claims',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const { hiddenTeamIds } = yield* member(actor, params.workspaceId)

          return {
            items: [...(yield* ProgramRunStore.use(store => store.listClaims(params.workspaceId, hiddenTeamIds)))]
          }
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      response: { 200: standardResponse(ResourceClaimList) },
      detail: {
        description:
          "The Workspace's held resources: the Run holding each, whether it kept it after failing and why, and the Runs waiting for it. A private Team's Runs are left out for people outside the Team."
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/claims/:resource/release',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const { hiddenTeamIds } = yield* member(actor, params.workspaceId)

          yield* ProgramRunStore.use(store =>
            store.releaseClaim({
              workspaceId: params.workspaceId,
              resource: params.resource,
              reason: body.reason,
              actor: { actorType: actor.actorType, actorId: actor.actorId },
              ...(hiddenTeamIds === undefined ? undefined : { hiddenTeamIds })
            })
          )

          return { released: params.resource }
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String, resource: ResourceName })),
      body: standard(ClaimRelease),
      response: { 200: standardResponse(Schema.Struct({ released: Schema.String })) },
      detail: {
        description:
          "Lets a held resource go, with why, which is audited; the oldest Run waiting for it gets it. Any Workspace member may, but a private Team's claim reads as not found to people outside the Team."
      }
    }
  )
