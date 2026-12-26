import { ProgramRunStore } from '@kitman/application'
import {
  ClaimHoldInput,
  ClaimRelease,
  MergeThrough,
  mergeTurnResource,
  ResourceClaimList,
  ResourceName,
  resourceNameOf
} from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError, ConflictError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { ChangeRequestService } from '../services/change-request.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { hideForbiddenChangeRequestAccess } from './change-requests'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type ClaimRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<ProgramRunStore | WorkspaceAccessService | ChangeRequestService>
}

const parseContext = createAuthenticatedRouteContextParser<ClaimRouteContext>()

/** The actor as a claim records it, with the person a delegated agent acts for. */
const claimActor = (actor: ActorContext) => ({
  actorType: actor.actorType,
  actorId: actor.actorId,
  ...(actor.actorType === 'delegated_agent' ? { delegatedByUserId: actor.delegatedByUserId } : undefined)
})

const typedResource = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))

/** A typed resource named as claims name it, so `merge:<RepoBinding id>:release/0.14.0` is the turn Conductor takes. */
const namedResource = (typed: string) => {
  const resource = resourceNameOf(typed)

  return Schema.is(ResourceName)(resource)
    ? Effect.succeed(resource)
    : Effect.fail(new BadRequestError(`${typed} is not a resource name`))
}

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
          "The Workspace's held resources: the Run holding each, whether it kept it after failing and why, the person holding it by hand and why, and the Runs waiting for it. A private Team's Runs and its repositories' turns are left out for people outside the Team."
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
          const resource = yield* namedResource(params.resource)

          yield* ProgramRunStore.use(store =>
            store.releaseClaim({
              workspaceId: params.workspaceId,
              resource,
              reason: body.reason,
              actor: claimActor(actor),
              ...(hiddenTeamIds === undefined ? undefined : { hiddenTeamIds })
            })
          )

          return { released: resource }
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String, resource: typedResource })),
      body: standard(ClaimRelease),
      response: { 200: standardResponse(Schema.Struct({ released: Schema.String })) },
      detail: {
        description:
          "Lets a held resource go, with why, which is audited: a person's hold first, else the Run's claim. The oldest Run waiting for it gets it. Any Workspace member may, but a private Team's claim, or a turn on its repository, reads as not found to people outside the Team."
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/claims/:resource/hold',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const { hiddenTeamIds } = yield* member(actor, params.workspaceId)
          const resource = yield* namedResource(params.resource)

          yield* ProgramRunStore.use(store =>
            store.holdClaim({
              workspaceId: params.workspaceId,
              resource,
              reason: body.reason,
              actor: claimActor(actor),
              ...(hiddenTeamIds === undefined ? undefined : { hiddenTeamIds })
            })
          )

          return { held: resource }
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String, resource: typedResource })),
      body: standard(ClaimHoldInput),
      response: { 200: standardResponse(Schema.Struct({ held: Schema.String })) },
      detail: {
        description:
          "Holds a resource by hand, with why, which is audited: no Run gets it until it is let go, and a Run holding it now keeps it until it lets go. Holding `merge:<RepoBinding>:<branch>` stops Conductor merging into that branch. Any Workspace member may; one another person holds is a conflict. A private Team's repository's turns read as not found to people outside the Team."
      }
    }
  )
  .post(
    '/change-requests/:changeRequestId/merge-through',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const changeRequest = yield* hideForbiddenChangeRequestAccess(
            ChangeRequestService.use(service => service.get(actor, params.changeRequestId))
          )

          if (changeRequest.status === 'merged' || changeRequest.status === 'closed')
            return yield* new ConflictError(`The ChangeRequest is ${changeRequest.status}`)

          yield* member(actor, changeRequest.workspaceId)

          const resource = mergeTurnResource(changeRequest.repoBindingId, changeRequest.targetBranch)

          yield* ProgramRunStore.use(store =>
            store.letThrough({
              workspaceId: changeRequest.workspaceId,
              resource,
              changeRequestId: changeRequest.id,
              actor: claimActor(actor)
            })
          )

          return { resource, changeRequestId: changeRequest.id }
        })
      )
    },
    {
      params: standard(Schema.Struct({ changeRequestId: Schema.String.check(Schema.isMinLength(1)) })),
      response: { 200: standardResponse(MergeThrough) },
      detail: {
        description:
          "Lets one ChangeRequest merge while a person holds its target branch's merge turn: its Conductor gets the turn, which stays held for every other Run. Audited. Not found when nobody holds the turn."
      }
    }
  )
