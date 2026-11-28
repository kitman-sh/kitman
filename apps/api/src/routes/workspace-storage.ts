import { RunFileStore } from '@kitman/application'
import { WorkspaceStorageSaved, WorkspaceStorageSettings, WorkspaceStorageUpdate } from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError, NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { canManageWorkspace, WorkspaceAccessService } from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type WorkspaceStorageRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<RunFileStore | WorkspaceAccessService>
}

const parseContext = createAuthenticatedRouteContextParser<WorkspaceStorageRouteContext>()

/** Someone outside the Workspace learns nothing of it, not even that it exists. */
const member = (actor: ActorContext, workspaceId: string) =>
  Effect.catchCauseIf(
    Effect.flatMap(WorkspaceAccessService, access => access.requireWorkspaceMember(actor, workspaceId)),
    cause => Cause.squash(cause) instanceof ForbiddenError,
    () => Effect.fail(new NotFoundError('Not found'))
  )

const workspaceParams = standard(Schema.Struct({ workspaceId: Schema.String }))

export const WorkspaceStorageRoutes = new Elysia({ tags: ['Workspaces'] })
  .get(
    '/workspaces/:workspaceId/storage',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.andThen(
          member(actor, params.workspaceId),
          RunFileStore.use(store => store.storage(params.workspaceId))
        )
      )
    },
    {
      params: workspaceParams,
      response: { 200: standardResponse(WorkspaceStorageSettings) },
      detail: {
        description:
          'What the Workspace stores against its quota, by Run Files, Task assets and checkpoints, with its limits and how many days it keeps Run Files after their Run settles.'
      }
    }
  )
  .put(
    '/workspaces/:workspaceId/storage',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          if (!canManageWorkspace(yield* member(actor, params.workspaceId)))
            return yield* new ForbiddenError('Workspace owner or admin required')

          return yield* RunFileStore.use(store => store.retain(params.workspaceId, body.runFileRetentionDays))
        })
      )
    },
    {
      params: workspaceParams,
      body: standard(WorkspaceStorageUpdate),
      response: { 200: standardResponse(WorkspaceStorageSaved) },
      detail: {
        description:
          'Sets how many days, 1 to 3650, the Workspace keeps Run Files after their Run settles, or null to keep them as long as their Run. Files past it expire within the hour. Takes an owner or admin; answers how many files the setting will expire.'
      }
    }
  )
