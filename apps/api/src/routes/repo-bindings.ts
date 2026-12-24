import * as Schema from 'effect/Schema'
import * as Struct from 'effect/Struct'
import { standard, standardResponse } from '@kitman/core/schema'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import { VerificationStore } from '@kitman/application'
import { StandingConstraints, type StandingConstraint as StandingConstraintRecord } from '@kitman/oversight'
import {
  ApprovedCheck,
  RepositoryCheck,
  ApprovedVerification,
  ApprovedVerificationList,
  TeamDeliverySettings,
  TeamDeliverySettingsUpdate,
  RepoBinding,
  RepoBindingCreate,
  RepoBindingList,
  RepositoryReadiness,
  StandingConstraint,
  StandingConstraintAdd,
  StandingConstraintList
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
  readonly run: RunEffect<
    | RepoBindingService
    | TeamService
    | WorkspaceAccessService
    | VerificationStore
    | StandingConstraints
    | RepositoryReadinessService
  >
}

const parseRepoBindingRouteContext = createAuthenticatedRouteContextParser<RepoBindingRouteContext>()

/** The Workspace's repository, which its members may see; approvals are only a person's to change. */
function requireRepository(actor: ActorContext, workspaceId: string, repoBindingId: string, change: boolean) {
  return Effect.gen(function* () {
    yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, workspaceId)

    if (change && actor.actorType !== 'human')
      return yield* new ForbiddenError('Only a person can change the approved verifications')

    const repoBinding = yield* (yield* RepoBindingService).resolve({ workspaceId, teamId: null }, repoBindingId).pipe(
      Effect.catchIf(
        error => error instanceof BadRequestError,
        () => Effect.fail(new NotFoundError('Repository not found'))
      )
    )

    return { repoBinding, userId: actor.actorType === 'human' ? actor.userId : '' }
  })
}

const workspaceParams = Schema.Struct({ workspaceId: Schema.String })

const verificationParams = Schema.Struct({ workspaceId: Schema.String, repoBindingId: Schema.String })

const standingConstraintOf = (constraint: StandingConstraintRecord) => ({
  id: constraint.id,
  repoBindingId: constraint.repoBindingId,
  text: constraint.text,
  addedByUserId: constraint.addedByUserId,
  createdAt: constraint.createdAt.toISOString()
})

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
      params: standard(verificationParams),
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
          const { repoBinding } = yield* requireRepository(actor, params.workspaceId, params.repoBindingId, false)

          return yield* (yield* RepositoryReadinessService).of(repoBinding)
        })
      )
    },
    { params: standard(verificationParams), response: { 200: standardResponse(RepositoryReadiness) } }
  )
  .get(
    '/workspaces/:workspaceId/repo-bindings/:repoBindingId/verifications',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRepoBindingRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const { repoBinding } = yield* requireRepository(actor, params.workspaceId, params.repoBindingId, false)

          return { items: [...(yield* (yield* VerificationStore).list(repoBinding.id))] }
        })
      )
    },
    { params: standard(verificationParams), response: { 200: standardResponse(ApprovedVerificationList) } }
  )
  .put(
    '/workspaces/:workspaceId/repo-bindings/:repoBindingId/verifications/:name',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRepoBindingRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const { repoBinding, userId } = yield* requireRepository(
            actor,
            params.workspaceId,
            params.repoBindingId,
            true
          )

          const { kind, ...check } = body

          return yield* (yield* VerificationStore).approve({
            workspaceId: repoBinding.workspaceId,
            teamId: repoBinding.teamId ?? null,
            repoBindingId: repoBinding.id,
            check: { ...check, name: params.name },
            ...(kind === undefined ? undefined : { kind }),
            actor: { actorType: 'human', actorId: userId }
          })
        })
      )
    },
    {
      params: standard(
        Schema.Struct({ workspaceId: Schema.String, repoBindingId: Schema.String, name: ApprovedCheck.fields.name })
      ),
      body: standard(
        Schema.Struct({
          // A check's Secrets come only from the base branch's Repository Profile, which a merge approves.
          // When it runs, and on what, only the Profile says.
          ...Struct.omit(RepositoryCheck.fields, ['name', 'secrets', 'tier', 'affected']),
          /** A command runs only in a `command` Step that names it; a check when left out. */
          kind: Schema.optionalKey(Schema.Literals(['check', 'command']))
        })
      ),
      response: { 200: standardResponse(ApprovedVerification) }
    }
  )
  .delete(
    '/workspaces/:workspaceId/repo-bindings/:repoBindingId/verifications/:name',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRepoBindingRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const { repoBinding, userId } = yield* requireRepository(
            actor,
            params.workspaceId,
            params.repoBindingId,
            true
          )

          yield* (yield* VerificationStore).remove({
            repoBindingId: repoBinding.id,
            name: params.name,
            actor: { actorType: 'human', actorId: userId }
          })

          return { removed: params.name }
        })
      )
    },
    {
      params: standard(
        Schema.Struct({ workspaceId: Schema.String, repoBindingId: Schema.String, name: Schema.String })
      ),
      response: { 200: standardResponse(Schema.Struct({ removed: Schema.String })) }
    }
  )
  .get(
    '/workspaces/:workspaceId/repo-bindings/:repoBindingId/constraints',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRepoBindingRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const { repoBinding } = yield* requireRepository(actor, params.workspaceId, params.repoBindingId, false)

          return { items: (yield* (yield* StandingConstraints).list(repoBinding.id)).map(standingConstraintOf) }
        })
      )
    },
    {
      params: standard(verificationParams),
      response: { 200: standardResponse(StandingConstraintList) },
      detail: { description: "The repository's standing constraints, which every Run on it starts with." }
    }
  )
  .post(
    '/workspaces/:workspaceId/repo-bindings/:repoBindingId/constraints',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRepoBindingRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const { repoBinding, userId } = yield* requireRepository(
            actor,
            params.workspaceId,
            params.repoBindingId,
            true
          )

          return standingConstraintOf(
            yield* (yield* StandingConstraints).add({
              workspaceId: repoBinding.workspaceId,
              teamId: repoBinding.teamId ?? null,
              repoBindingId: repoBinding.id,
              text: body.text,
              addedByUserId: userId
            })
          )
        })
      )
    },
    {
      params: standard(verificationParams),
      body: standard(StandingConstraintAdd),
      response: { 200: standardResponse(StandingConstraint) },
      detail: {
        description:
          'Add a standing constraint that every later Run on the repository starts with; `rule:protected_paths:<glob>[,<glob>…]` spells a rule. Runs already admitted keep their Intent.'
      }
    }
  )
  .delete(
    '/workspaces/:workspaceId/repo-bindings/:repoBindingId/constraints/:constraintId',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRepoBindingRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const { repoBinding } = yield* requireRepository(actor, params.workspaceId, params.repoBindingId, true)
          yield* (yield* StandingConstraints).remove({ repoBindingId: repoBinding.id, id: params.constraintId })

          return { removed: params.constraintId }
        })
      )
    },
    {
      params: standard(
        Schema.Struct({ workspaceId: Schema.String, repoBindingId: Schema.String, constraintId: Schema.String })
      ),
      response: { 200: standardResponse(Schema.Struct({ removed: Schema.String })) }
    }
  )
