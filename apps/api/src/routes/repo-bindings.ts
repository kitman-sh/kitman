import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import {
  TeamDeliverySettings,
  TeamDeliverySettingsUpdate,
  RepoBinding,
  RepoBindingCreate,
  RepoBindingList,
  RepositoryReadiness
} from '@kitman/core'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError, ForbiddenError, NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { TeamService } from '../services/team-context.service'
import { RepoBindingService } from '../services/repo-binding.service'
import { RepositoryReadinessService } from '../services/repository-readiness.service'
import {
  requireTeamContentAccessForActor,
  WorkspaceAccessService,
  canManageWorkspace,
  teamContent
} from '../services/workspace-access.service'

type RepoBindingRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<RepoBindingService | TeamService | WorkspaceAccessService | RepositoryReadinessService>
}

const parseRepoBindingRouteContext = createAuthenticatedRouteContextParser<RepoBindingRouteContext>()

const workspaceParams = Schema.Struct({ workspaceId: Schema.String })

const repoBindingParams = Schema.Struct({ workspaceId: Schema.String, repoBindingId: Schema.String })

export const RepoBindingRoutes = new Elysia({ tags: ['RepoBindings'] })
  .get(
    '/teams/:teamId/delivery-settings',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRepoBindingRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const teams = yield* TeamService
          const access = yield* WorkspaceAccessService
          const service = yield* RepoBindingService
          const team = yield* teams.get(params.teamId)
          yield* requireTeamContentAccessForActor(access, actor, teamContent(team))

          return yield* service.getTeamSettings(team.workspaceId, team.id)
        })
      )
    },
    {
      params: standard(Schema.Struct({ teamId: Schema.String })),
      response: { 200: standardResponse(TeamDeliverySettings) }
    }
  )
  .patch(
    '/teams/:teamId/delivery-settings',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRepoBindingRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const teams = yield* TeamService
          const access = yield* WorkspaceAccessService
          const service = yield* RepoBindingService
          const team = yield* teams.get(params.teamId)
          yield* requireTeamContentAccessForActor(access, actor, teamContent(team))

          if (body.agentsStateScope !== undefined && actor.actorType !== 'human')
            return yield* new ForbiddenError("Only a person chooses whether agents must state a Task's scope")

          if (body.delivery === undefined) return yield* service.updateTeamSettings(team.workspaceId, team.id, body)

          // Full auto lets Loops merge and release with nobody asked: only an owner or admin signed in as themselves.
          if (actor.actorType !== 'human') return yield* new ForbiddenError('Only a person chooses how a Team delivers')

          if (!canManageWorkspace(yield* access.requireWorkspaceMember(actor, team.workspaceId)))
            return yield* new ForbiddenError('Workspace owner or admin required to change how a Team delivers')

          return yield* service.updateTeamSettings(team.workspaceId, team.id, body, actor)
        })
      )
    },
    {
      params: standard(Schema.Struct({ teamId: Schema.String })),
      body: standard(TeamDeliverySettingsUpdate),
      response: { 200: standardResponse(TeamDeliverySettings) }
    }
  )
  .get(
    '/workspaces/:workspaceId/repo-bindings',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRepoBindingRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, params.workspaceId)

          return yield* (yield* RepoBindingService).list(params.workspaceId)
        })
      )
    },
    {
      params: standard(workspaceParams),
      response: { 200: standardResponse(RepoBindingList) }
    }
  )
  .post(
    '/workspaces/:workspaceId/repo-bindings',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRepoBindingRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, params.workspaceId)

          return yield* (yield* RepoBindingService).create(params.workspaceId, body)
        })
      )
    },
    {
      params: standard(workspaceParams),
      body: standard(RepoBindingCreate),
      response: { 200: standardResponse(RepoBinding) }
    }
  )
  .delete(
    '/workspaces/:workspaceId/repo-bindings/:repoBindingId',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRepoBindingRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, params.workspaceId)

          return yield* (yield* RepoBindingService).remove(params.workspaceId, params.repoBindingId)
        })
      )
    },
    {
      params: standard(repoBindingParams),
      response: { 200: standardResponse(RepoBinding) }
    }
  )
  .get(
    '/workspaces/:workspaceId/repo-bindings/:repoBindingId/readiness',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRepoBindingRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, params.workspaceId)

          const repoBinding = yield* (yield* RepoBindingService)
            .resolve({ workspaceId: params.workspaceId, teamId: null }, params.repoBindingId)
            .pipe(
              Effect.catchIf(
                error => error instanceof BadRequestError,
                () => Effect.fail(new NotFoundError('Repository not found'))
              )
            )

          return yield* (yield* RepositoryReadinessService).of(repoBinding)
        })
      )
    },
    { params: standard(repoBindingParams), response: { 200: standardResponse(RepositoryReadiness) } }
  )
