import {
  KitmanDb,
  deployTargetsOf,
  listDeploys,
  setDeployTargetRunnersIn,
  setDeployTargetsIn
} from '@kitman/application'
import {
  DeployList,
  DeployTargetName,
  DeployTargetRunnersUpdate,
  DeployTargets,
  DeployTargetsUpdate
} from '@kitman/core'
import { Numeric, standard, standardResponse } from '@kitman/core/schema'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import { teamReaderOf, type ActorContext } from '../auth/actor-context'
import { NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { rawQuery } from '../raw-query'
import { requireWorkspaceOwnerOrAdminForActor, WorkspaceAccessService } from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type DeployRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<KitmanDb | WorkspaceAccessService>
}

const parseContext = createAuthenticatedRouteContextParser<DeployRouteContext>()

const contextOf = <Context extends object>(context: Context) => {
  const { actor, run } = routeContextCandidates(context)

  return parseContext(actor, run)
}

const ListQuery = Schema.Struct({
  repoBindingId: Schema.optionalKey(Schema.String),
  target: Schema.optionalKey(DeployTargetName),
  tag: Schema.optionalKey(Schema.String),
  limit: Schema.optionalKey(Numeric.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(200)))
})

const repositoryParams = Schema.Struct({ workspaceId: Schema.String, repoBindingId: Schema.String })

const readerOf = (actor: ActorContext, workspaceId: string) =>
  Effect.map(
    Effect.flatMap(WorkspaceAccessService, access => access.requireWorkspaceMember(actor, workspaceId)),
    snapshot => ({
      workspaceId,
      hiddenTeamIds: snapshot.hiddenTeamIds ?? new Set<string>()
    })
  )

const found = <A>(value: A | undefined) =>
  value === undefined ? Effect.fail(new NotFoundError('Repository not found')) : Effect.succeed(value)

/** Deploys: each deploy of a tag to a repository's Deploy Target, and what each target runs. */
export const DeployRoutes = new Elysia({ tags: ['Deploys'] })
  .get(
    '/workspaces/:workspaceId/deploys',
    ({ params, query, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const reader = yield* readerOf(actor, params.workspaceId)

          return yield* KitmanDb.use(db => listDeploys(db, reader, query))
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      transform: rawQuery,
      query: standard(ListQuery),
      response: { 200: standardResponse(DeployList) },
      detail: {
        description:
          "The Workspace's Deploys newest first, or with repoBindingId one repository's, and with target or tag only those: each deploy of a tag to a Deploy Target a Loop's recordDeploy Step or a deploy Event recorded, with its revision, status (deployed, failed, rolled_back or rollback_failed), detail, and the Run or Event it came from. A repository the reader may not see is left out."
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/repo-bindings/:repoBindingId/deploy-targets',
    ({ params, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const reader = yield* readerOf(actor, params.workspaceId)

          return yield* found(yield* KitmanDb.use(db => deployTargetsOf(db, reader, params.repoBindingId)))
        })
      )
    },
    {
      params: standard(repositoryParams),
      response: { 200: standardResponse(DeployTargets) },
      detail: {
        description:
          "A repository's Deploy Targets: those its ordered list names, in that order, then any other with a Deploy or Runners, by name. Each says whether the list names it, the only Runners that deploy to it when it names any, with what each one's machine accepts and what it must accept, the deploy files a person last approved for it, what it runs (the tag and revision of its latest deployed or rolled_back Deploy, and since when), and its latest Deploy. A target runs nothing Kitman knows until its first such Deploy."
      }
    }
  )
  .put(
    '/workspaces/:workspaceId/repo-bindings/:repoBindingId/deploy-targets',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          yield* requireWorkspaceOwnerOrAdminForActor(yield* WorkspaceAccessService, actor, params.workspaceId)
          const reader = yield* readerOf(actor, params.workspaceId)

          return yield* found(
            yield* KitmanDb.use(db =>
              db.transaction(tx => setDeployTargetsIn(tx, reader, params.repoBindingId, body.targets))
            )
          )
        })
      )
    },
    {
      params: standard(repositoryParams),
      body: standard(DeployTargetsUpdate),
      response: { 200: standardResponse(DeployTargets) },
      detail: {
        description:
          "Sets a repository's ordered list of Deploy Targets, such as staging then production, which views and promotion read; a name given twice counts once. A Deploy may still name a target the list leaves out."
      }
    }
  )
  .put(
    '/workspaces/:workspaceId/repo-bindings/:repoBindingId/deploy-target-runners',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          yield* requireWorkspaceOwnerOrAdminForActor(yield* WorkspaceAccessService, actor, params.workspaceId)
          const reader = yield* readerOf(actor, params.workspaceId)

          const set = {
            repoBindingId: params.repoBindingId,
            target: body.target,
            runnerIds: body.runners,
            userId: teamReaderOf(actor)?.person
          }

          return yield* found(
            yield* KitmanDb.use(db => db.transaction(tx => setDeployTargetRunnersIn(tx, reader, set)))
          )
        })
      )
    },
    {
      params: standard(repositoryParams),
      body: standard(DeployTargetRunnersUpdate),
      response: { 200: standardResponse(DeployTargets) },
      detail: {
        description:
          "Names, as a Workspace owner or admin, the only Runners that deploy to one of a repository's Deploy Targets, by id, whoever starts the Run; each runs one such deploy at a time beside its other work, and a target one deploy at a time. None named, and the personal Runner of whoever started the Run deploys to it. A Runner must be of the Workspace and serve the repository, and a personal one is named only by its owner unless its role is deploy."
      }
    }
  )
