import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import {
  ForgeConnection,
  ForgeConnectionList,
  ForgeConnectionWrite,
  ForgeGroupList,
  ForgeRepositoryBind,
  ForgeRepositoryBindResult,
  ForgeRepositoryList,
  ForgeTokenConnect,
  GithubConnectComplete,
  GithubConnectStart,
  GitlabConnectComplete,
  GitlabConnectStart
} from '@kitman/core'
import type { VerificationStore } from '@kitman/application'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import { ForbiddenError } from '../http-error'
import type { ActorContext } from '../auth/actor-context'
import type { RunEffect } from '../plugins/effect'
import { ForgeConnectionService } from '../services/forge-connection.service'
import { GithubAppService } from '../services/github-app.service'
import { GitlabOAuthService } from '../services/gitlab-oauth.service'
import type { TeamService } from '../services/team-context.service'
import type { RepoBindingService } from '../services/repo-binding.service'
import { bindChosenRepositories, choosableGroups, choosableRepositories } from '../services/repository-choice'
import { canManageWorkspace, WorkspaceAccessService } from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type ForgeConnectionRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<
    | ForgeConnectionService
    | GithubAppService
    | GitlabOAuthService
    | TeamService
    | RepoBindingService
    | VerificationStore
    | WorkspaceAccessService
  >
}

const parseContext = createAuthenticatedRouteContextParser<ForgeConnectionRouteContext>()

function requireAdmin(actor: ActorContext, workspaceId: string) {
  return Effect.gen(function* () {
    const access = yield* WorkspaceAccessService
    const snapshot = yield* access.requireWorkspaceMember(actor, workspaceId)

    if (!canManageWorkspace(snapshot)) return yield* new ForbiddenError('Workspace owner or admin required')
  })
}

export const ForgeConnectionRoutes = new Elysia({ tags: ['ForgeConnections'] })
  .get(
    '/workspaces/:workspaceId/forge-connections',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, params.workspaceId)

          return yield* (yield* ForgeConnectionService).list(params.workspaceId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      response: { 200: standardResponse(ForgeConnectionList) }
    }
  )
  .put(
    '/workspaces/:workspaceId/forge-connections',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* requireAdmin(actor, params.workspaceId)

          return yield* (yield* ForgeConnectionService).connect(params.workspaceId, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      body: standard(ForgeConnectionWrite),
      response: { 200: standardResponse(ForgeConnection) }
    }
  )
  .post(
    '/workspaces/:workspaceId/forge-connections/token',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* requireAdmin(actor, params.workspaceId)

          return yield* (yield* ForgeConnectionService).connectToken(params.workspaceId, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      body: standard(ForgeTokenConnect),
      response: { 200: standardResponse(ForgeConnection) },
      detail: {
        description:
          'Connect any forge `forges` supports with its address and an access token. Kitman checks the token by reading the account it belongs to, stores it encrypted and never returns it, and records what the forge reports it can do. Refused, with the reason, when the forge rejects the token, cannot be reached, or is at an address Kitman may not call; nothing is stored then.'
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/forge-connections/:connectionId/test',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* requireAdmin(actor, params.workspaceId)

          return yield* (yield* ForgeConnectionService).test(params.workspaceId, params.connectionId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String, connectionId: Schema.String })),
      response: { 200: standardResponse(ForgeConnection) }
    }
  )
  .get(
    '/workspaces/:workspaceId/forge-connections/:connectionId/repositories',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* requireAdmin(actor, params.workspaceId)

          return yield* choosableRepositories(params.workspaceId, params.connectionId, query.page)
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String, connectionId: Schema.String })),
      query: standard(
        Schema.Struct({
          page: Schema.optionalKey(Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)))
        })
      ),
      response: { 200: standardResponse(ForgeRepositoryList) }
    }
  )
  .get(
    '/workspaces/:workspaceId/forge-connections/:connectionId/groups',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* requireAdmin(actor, params.workspaceId)

          return yield* choosableGroups(params.workspaceId, params.connectionId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String, connectionId: Schema.String })),
      response: { 200: standardResponse(ForgeGroupList) }
    }
  )
  .post(
    '/workspaces/:workspaceId/forge-connections/:connectionId/repo-bindings',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* requireAdmin(actor, params.workspaceId)

          if (actor.actorType !== 'human')
            return yield* new ForbiddenError('Only a person can approve the verifications binding brings in')

          return yield* bindChosenRepositories(actor, params.workspaceId, params.connectionId, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String, connectionId: Schema.String })),
      body: standard(ForgeRepositoryBind),
      response: { 200: standardResponse(ForgeRepositoryBindResult) },
      detail: {
        description:
          'Bind repositories the connection reaches, and the projects of chosen GitLab groups (subgroups included), into one Team, existing or new, each on its default branch with its package.json check scripts approved as verifications. Repositories the Workspace has bound already are left as they are and reported. People only.'
      }
    }
  )
  .delete(
    '/workspaces/:workspaceId/forge-connections/:connectionId',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* requireAdmin(actor, params.workspaceId)

          return yield* (yield* ForgeConnectionService).disconnect(params.workspaceId, params.connectionId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String, connectionId: Schema.String })),
      response: { 200: standardResponse(ForgeConnection) }
    }
  )
  .post(
    '/workspaces/:workspaceId/forge-connections/github',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(Effect.flatMap(GithubAppService, github => github.start(actor, params.workspaceId)))
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      response: { 200: standardResponse(GithubConnectStart) }
    }
  )
  .post(
    '/forge-connections/github',
    ({ body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(Effect.flatMap(GithubAppService, github => github.complete(actor, body)))
    },
    {
      body: standard(GithubConnectComplete),
      response: { 200: standardResponse(ForgeConnection) }
    }
  )
  .post(
    '/workspaces/:workspaceId/forge-connections/gitlab',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(Effect.flatMap(GitlabOAuthService, gitlab => gitlab.start(actor, params.workspaceId)))
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      response: { 200: standardResponse(GitlabConnectStart) }
    }
  )
  .post(
    '/forge-connections/gitlab',
    ({ body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(Effect.flatMap(GitlabOAuthService, gitlab => gitlab.complete(actor, body)))
    },
    {
      body: standard(GitlabConnectComplete),
      response: { 200: standardResponse(ForgeConnection) }
    }
  )
