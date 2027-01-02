import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import {
  PersonsDecision,
  TeamDeliverySettings,
  TeamDeliverySettingsUpdate,
  RepoBinding,
  RepoBindingCreate,
  RepoBindingList,
  RepositoryReadiness,
  RepoTokenList,
  RepoTokenPurpose,
  repoTokenPurposeRefused,
  RepoTokenSet,
  repoTokenSetRefused,
  RepoTokenSummary
} from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Redacted from 'effect/Redacted'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { personDeciding } from '../auth/person-deciding'
import { BadRequestError, ForbiddenError, NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { TeamService } from '../services/team-context.service'
import { RepoBindingService } from '../services/repo-binding.service'
import { RepositoryReadinessService } from '../services/repository-readiness.service'
import { RepoTokens } from '../services/repo-tokens.service'
import {
  requireWorkspaceOwnerOrAdminForActor,
  requireTeamContentAccessForActor,
  WorkspaceAccessService,
  canManageWorkspace,
  teamContent
} from '../services/workspace-access.service'

type RepoBindingRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<
    RepoBindingService | RepoTokens | TeamService | WorkspaceAccessService | RepositoryReadinessService
  >
}

const parseRepoBindingRouteContext = createAuthenticatedRouteContextParser<RepoBindingRouteContext>()

const workspaceParams = Schema.Struct({ workspaceId: Schema.String })

const repoBindingParams = Schema.Struct({ workspaceId: Schema.String, repoBindingId: Schema.String })

const repoTokenParams = standard(
  Schema.Struct({ workspaceId: Schema.String, repoBindingId: Schema.String, purpose: RepoTokenPurpose }),
  { refused: repoTokenPurposeRefused }
)

/** A person signed in as themselves sends no body. */
const DecisionBody = Schema.UndefinedOr(PersonsDecision)

const surfaceOfferRule =
  'Only a Workspace owner or admin may call it, in person or through their own agent, which sends personsWords.'

const tokenRule = 'Whoever may bind the repository may, but never an agent.'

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
          const service = yield* RepoBindingService

          // A Runner reports from this list which repositories it reaches, before it holds any work of theirs.
          return yield* actor.actorType === 'agent' && actor.runnerId !== undefined
            ? service.listServed(params.workspaceId, actor.runnerId)
            : service.list(params.workspaceId)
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
          const access = yield* WorkspaceAccessService
          const member = yield* access.requireWorkspaceMember(actor, params.workspaceId)

          if (body.teamId !== undefined)
            yield* requireTeamContentAccessForActor(
              access,
              actor,
              teamContent(yield* (yield* TeamService).get(body.teamId, params.workspaceId))
            )

          return yield* (yield* RepoBindingService).create(params.workspaceId, body, {
            changeSettings: canManageWorkspace(member)
          })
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
          yield* requireWorkspaceOwnerOrAdminForActor(yield* WorkspaceAccessService, actor, params.workspaceId)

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
  .post(
    '/workspaces/:workspaceId/repo-bindings/:repoBindingId/surface-offer/decline',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRepoBindingRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* requireWorkspaceOwnerOrAdminForActor(yield* WorkspaceAccessService, actor, params.workspaceId)

          const decided = yield* personDeciding(
            actor,
            body?.personsWords,
            new ForbiddenError('Only a person may decline the Surface offer')
          )

          return yield* (yield* RepoBindingService).declineSurfaceOffer(
            params.workspaceId,
            params.repoBindingId,
            decided
          )
        })
      )
    },
    {
      params: standard(repoBindingParams),
      body: standard(DecisionBody),
      response: { 200: standardResponse(RepoBinding) },
      detail: {
        description: `Records that the Surface onboarding offer for a repository was declined (idempotent). ${surfaceOfferRule}`
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/repo-bindings/:repoBindingId/surface-offer/reoffer',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRepoBindingRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* requireWorkspaceOwnerOrAdminForActor(yield* WorkspaceAccessService, actor, params.workspaceId)

          const decided = yield* personDeciding(
            actor,
            body?.personsWords,
            new ForbiddenError('Only a person may have the Surface offered again')
          )

          return yield* (yield* RepoBindingService).reofferSurface(params.workspaceId, params.repoBindingId, decided)
        })
      )
    },
    {
      params: standard(repoBindingParams),
      body: standard(DecisionBody),
      response: { 200: standardResponse(RepoBinding) },
      detail: {
        description: `Clears a previous refusal of the Surface onboarding offer for a repository so readiness offers it again (idempotent). ${surfaceOfferRule}`
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/repo-bindings/:repoBindingId/tokens',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRepoBindingRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, params.workspaceId)

          return yield* (yield* RepoTokens).list({ actor, ...params })
        })
      )
    },
    {
      params: standard(repoBindingParams),
      response: { 200: standardResponse(RepoTokenList) },
      detail: {
        description: `The tokens entered for a GitLab repository: each one's purpose, who entered it, when, and when it ends; never the token. ${tokenRule}`
      }
    }
  )
  .put(
    '/workspaces/:workspaceId/repo-bindings/:repoBindingId/tokens/:purpose',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRepoBindingRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, params.workspaceId)

          return yield* (yield* RepoTokens).set({ actor, ...params, token: Redacted.make(body.token) })
        })
      )
    },
    {
      params: repoTokenParams,
      body: standard(RepoTokenSet, { refused: repoTokenSetRefused }),
      response: { 200: standardResponse(RepoTokenSummary) },
      detail: {
        description: `Enters a GitLab repository's token for one purpose, or replaces it. Kitman asks GitLab what the token may do, and refuses one that has ended, reaches another project, or lacks a permission the purpose needs. ${tokenRule} Audited without the token.`
      }
    }
  )
  .delete(
    '/workspaces/:workspaceId/repo-bindings/:repoBindingId/tokens/:purpose',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRepoBindingRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, params.workspaceId)
          yield* (yield* RepoTokens).remove({ actor, ...params })

          return { removed: params.purpose }
        })
      )
    },
    {
      params: repoTokenParams,
      response: { 200: standardResponse(Schema.Struct({ removed: RepoTokenPurpose })) },
      detail: {
        description: `Forgets a GitLab repository's token for one purpose; GitLab keeps it until it ends or is revoked there. ${tokenRule} Audited.`
      }
    }
  )
