import { rawQuery } from '../raw-query'
import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import { ApplicationError, KitStore, type DeployBindingStore } from '@kitman/application'
import {
  KitBundleUpload,
  KitDeployRequest,
  KitDetail,
  KitDevRequest,
  KitDevVersion,
  KitDigest,
  KitList,
  KitName,
  KitPlanRequest,
  KitPlanResult,
  KitScopeQuery,
  KitVersionSummary
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import { Base64 } from 'effect/encoding'
import * as Result from 'effect/Result'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import type { RunEffect } from '../plugins/effect'
import { authenticatePipeline, type CiTokens } from '../services/ci-tokens'
import { kitActor, WorkspaceAccessService } from '../services/workspace-access.service'
import {
  createAuthenticatedRouteContextParser,
  createPublicRouteContextParser,
  routeContextCandidates
} from './route-context'

type KitRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<KitStore | WorkspaceAccessService | DeployBindingStore | CiTokens>
}

const parseContext = createAuthenticatedRouteContextParser<KitRouteContext>()

const parseRun = createPublicRouteContextParser<KitRouteContext>()

/**
 * Who uploads, plans or deploys: the signed-in actor, or a CI pipeline through its Deploy Binding. A binding deploys to
 * its own layer.
 */
const pipelineCaller = <ContextValue extends object>(
  context: ContextValue,
  workspaceId: string,
  request: { readonly kitName?: string; readonly teamId?: string | undefined; readonly deploy: boolean }
) => {
  const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
  const ciIdToken = Object.getOwnPropertyDescriptor(context, 'ciIdToken')?.value

  if (RuntimeType.isString(ciIdToken))
    return {
      ...parseRun(runCandidate),
      caller: authenticatePipeline({ token: ciIdToken, workspaceId, ...request })
    }

  const { actor, run } = parseContext(actorCandidate, runCandidate)

  return {
    run,
    caller: Effect.map(kitActor(actor, workspaceId, request.teamId), deployer => ({
      actor: deployer,
      teamId: request.teamId
    }))
  }
}

const workspaceParams = Schema.Struct({ workspaceId: Schema.String })

const kitParams = Schema.Struct({ workspaceId: Schema.String, name: KitName })

const scope = (workspaceId: string, teamId: string | undefined) => ({
  workspaceId,
  ...(teamId === undefined ? undefined : { teamId })
})

export const KitRoutes = new Elysia({ tags: ['Kits'] })
  .put(
    '/workspaces/:workspaceId/kit-bundles/:digest',
    ({ params, body, ...context }) => {
      const { run, caller } = pipelineCaller(context, params.workspaceId, { deploy: false })

      return run(
        Effect.gen(function* () {
          yield* caller

          const bundle = Base64.decode(body.bundle)

          if (Result.isFailure(bundle))
            return yield* new ApplicationError('bundle_digest_mismatch', 'The bundle is not base64')

          yield* KitStore.use(store => store.uploadBundle({ digest: params.digest, bundle: bundle.success }))

          return { digest: params.digest }
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String, digest: KitDigest })),
      body: standard(KitBundleUpload),
      response: { 200: standardResponse(Schema.Struct({ digest: KitDigest })) },
      detail: {
        description: 'Uploads a built Kit bundle under its SHA-256 digest; idempotent, refused when the bytes differ.'
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/kits/plan',
    ({ params, body, ...context }) => {
      const { run, caller } = pipelineCaller(context, params.workspaceId, {
        kitName: body.name,
        teamId: body.teamId,
        deploy: false
      })

      return run(
        Effect.gen(function* () {
          const { teamId } = yield* caller

          return yield* KitStore.use(store => store.plan({ ...body, ...scope(params.workspaceId, teamId) }))
        })
      )
    },
    {
      params: standard(workspaceParams),
      body: standard(KitPlanRequest),
      response: { 200: standardResponse(KitPlanResult) },
      detail: {
        description:
          'Plans deploying an uploaded Kit: the Loops and Agents it creates, changes and removes against its current version, and conflicts.'
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/kits/deploy',
    ({ params, body, ...context }) => {
      const { run, caller } = pipelineCaller(context, params.workspaceId, {
        kitName: body.name,
        teamId: body.teamId,
        deploy: true
      })

      return run(
        Effect.gen(function* () {
          const { actor, teamId } = yield* caller

          return yield* KitStore.use(store => store.deploy({ ...body, ...scope(params.workspaceId, teamId), actor }))
        })
      )
    },
    {
      params: standard(workspaceParams),
      body: standard(KitDeployRequest),
      response: { 200: standardResponse(KitVersionSummary) },
      detail: {
        description:
          'Deploys an uploaded Kit in one transaction against expectedVersion. Any member deploys to a Team; the Workspace takes an owner or admin.'
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/kits/dev',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const author = yield* kitActor(actor, params.workspaceId)

          return yield* KitStore.use(store =>
            store.createDev({ ...body, workspaceId: params.workspaceId, actor: author })
          )
        })
      )
    },
    {
      params: standard(workspaceParams),
      body: standard(KitDevRequest),
      response: { 200: standardResponse(KitDevVersion) },
      detail: {
        description:
          "Stores an uploaded build of the author's working tree as a dev version: it resolves for no one, only its author starts Runs of it, and only their personal Runner runs them."
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/kits',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* kitActor(actor, params.workspaceId, query.teamId)

          const { hiddenTeamIds } = yield* WorkspaceAccessService.use(access =>
            access.requireWorkspaceMember(actor, params.workspaceId)
          )

          const listed = yield* KitStore.use(store => store.list(scope(params.workspaceId, query.teamId)))

          return { items: listed.filter(kit => kit.teamId === undefined || !hiddenTeamIds?.has(kit.teamId)) }
        })
      )
    },
    {
      params: standard(workspaceParams),
      transform: rawQuery,
      query: standard(KitScopeQuery),
      response: { 200: standardResponse(KitList) },
      detail: {
        description: "The Workspace's Kits, and one Team's with teamId, with their current versions."
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/kits/:name',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* kitActor(actor, params.workspaceId, query.teamId)

          return yield* KitStore.use(store =>
            store.show({ ...scope(params.workspaceId, query.teamId), name: params.name })
          )
        })
      )
    },
    {
      params: standard(kitParams),
      transform: rawQuery,
      query: standard(KitScopeQuery),
      response: { 200: standardResponse(KitDetail) },
      detail: {
        description: "A Kit in the Workspace's layer, or a Team's with teamId, with every version."
      }
    }
  )
  .delete(
    '/workspaces/:workspaceId/kits/:name',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const remover = yield* kitActor(actor, params.workspaceId, query.teamId)

          yield* KitStore.use(store =>
            store.remove({ ...scope(params.workspaceId, query.teamId), name: params.name, actor: remover })
          )

          return { removed: params.name }
        })
      )
    },
    {
      params: standard(kitParams),
      transform: rawQuery,
      query: standard(KitScopeQuery),
      response: { 200: standardResponse(Schema.Struct({ removed: Schema.String })) },
      detail: { description: 'Removes a Kit and the Loops and Agents it declares. Audited.' }
    }
  )
