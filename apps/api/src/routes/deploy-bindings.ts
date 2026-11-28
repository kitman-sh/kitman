import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import { DeployBindingStore } from '@kitman/application'
import { DeployBinding, DeployBindingCreate, DeployBindingList } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { canManageWorkspace, WorkspaceAccessService } from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type DeployBindingRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<DeployBindingStore | WorkspaceAccessService>
}

const parseContext = createAuthenticatedRouteContextParser<DeployBindingRouteContext>()

/** The Workspace owner or admin a binding acts for; an agent acting for nobody binds nothing. */
const requireAdminPerson = (actor: ActorContext, workspaceId: string) =>
  Effect.gen(function* () {
    const snapshot = yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, workspaceId)

    if (!canManageWorkspace(snapshot)) return yield* new ForbiddenError('Workspace owner or admin required')

    if (actor.actorType === 'agent') return yield* new ForbiddenError('A Deploy Binding acts for a person')

    return actor.actorType === 'human' ? actor.userId : actor.delegatedByUserId
  })

const workspaceParams = Schema.Struct({ workspaceId: Schema.String })

export const DeployBindingRoutes = new Elysia({ tags: ['DeployBindings'] })
  .get(
    '/workspaces/:workspaceId/deploy-bindings',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, params.workspaceId)

          return { items: [...(yield* (yield* DeployBindingStore).list(params.workspaceId))] }
        })
      )
    },
    {
      params: standard(workspaceParams),
      response: { 200: standardResponse(DeployBindingList) },
      detail: { description: "The Workspace's Deploy Bindings: which repository branch deploys which Kit from CI." }
    }
  )
  .post(
    '/workspaces/:workspaceId/deploy-bindings',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const createdByUserId = yield* requireAdminPerson(actor, params.workspaceId)

          return yield* (yield* DeployBindingStore).create({
            ...body,
            workspaceId: params.workspaceId,
            createdByUserId
          })
        })
      )
    },
    {
      params: standard(workspaceParams),
      body: standard(DeployBindingCreate),
      response: { 200: standardResponse(DeployBinding) },
      detail: {
        description:
          "Binds a branch of one of the Workspace's RepoBindings to deploy a Kit from CI, acting for the owner or admin who binds it."
      }
    }
  )
  .delete(
    '/workspaces/:workspaceId/deploy-bindings/:bindingId',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* requireAdminPerson(actor, params.workspaceId)
          yield* (yield* DeployBindingStore).remove({ workspaceId: params.workspaceId, id: params.bindingId })

          return { removed: params.bindingId }
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String, bindingId: Schema.String })),
      response: { 200: standardResponse(Schema.Struct({ removed: Schema.String })) },
      detail: { description: 'Removes a Deploy Binding; its pipeline can no longer deploy.' }
    }
  )
