import { ApplicationError, KitStore, type KitActor } from '@kitman/application'
import {
  KitAddRequest,
  KitChain,
  KitInstall,
  KitInstallList,
  KitOwnerQuery,
  KitPinRequest,
  KitPreview,
  KitPreviewQuery,
  KitSetupDownload,
  OwnerKits,
  OwnerKitsQuery,
  KitName
} from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import type { RunEffect } from '../plugins/effect'
import { rawQuery } from '../raw-query'
import { kitActor, type WorkspaceAccessService } from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type KitInstallRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<KitStore | WorkspaceAccessService>
}

const parseContext = createAuthenticatedRouteContextParser<KitInstallRouteContext>()

const workspaceParams = Schema.Struct({ workspaceId: Schema.String })

const installParams = Schema.Struct({ workspaceId: Schema.String, name: KitName })

const setupParams = Schema.Struct({ workspaceId: Schema.String, digest: Schema.String })

/** The caller with the Owner they name: a Team by id, themselves with `me`, else the Workspace. */
const ownerOf = <ContextValue extends object>(
  context: ContextValue,
  workspaceId: string,
  owner: { readonly teamId?: string | undefined; readonly me?: boolean }
) => {
  const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
  const { actor, run } = parseContext(actorCandidate, runCandidate)

  return {
    run,
    caller: Effect.gen(function* () {
      const installer: KitActor = yield* kitActor(actor, workspaceId, owner.teamId)

      if (owner.me === true && installer.userId === undefined)
        return yield* new ApplicationError('forbidden', 'Only a person installs Kits for themselves')

      return {
        actor: installer,
        scope: {
          workspaceId,
          ...(owner.teamId === undefined ? undefined : { teamId: owner.teamId }),
          ...(owner.me === true ? { userId: installer.userId } : undefined)
        }
      }
    })
  }
}

const personOf = <ContextValue extends object>(context: ContextValue, workspaceId: string) => {
  const { run, caller } = ownerOf(context, workspaceId, {})

  return {
    run,
    person: Effect.flatMap(caller, ({ actor }) =>
      actor.userId === undefined
        ? Effect.fail(new ApplicationError('forbidden', 'Only a person has Kits of their own'))
        : Effect.succeed({ workspaceId, userId: actor.userId })
    )
  }
}

const fromQuery = (query: typeof KitOwnerQuery.Type) => ({
  ...(query.teamId === undefined ? undefined : { teamId: query.teamId }),
  me: query.me === 'true'
})

export const KitInstallRoutes = new Elysia({ tags: ['Kits'] })
  .get(
    '/workspaces/:workspaceId/kit-installs',
    ({ params, query, ...context }) => {
      const { run, caller } = ownerOf(context, params.workspaceId, fromQuery(query))

      return run(
        Effect.gen(function* () {
          const { scope } = yield* caller

          return { items: [...(yield* KitStore.use(store => store.installs(scope)))] }
        })
      )
    },
    {
      params: standard(workspaceParams),
      transform: rawQuery,
      query: standard(KitOwnerQuery),
      response: { 200: standardResponse(KitInstallList) },
      detail: {
        description: "The Kits installed from npm on the Workspace, a Team (teamId), or the caller's own (me=true)."
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/kit-installs/preview',
    ({ params, query, ...context }) => {
      const { run, caller } = ownerOf(context, params.workspaceId, {})

      return run(
        Effect.gen(function* () {
          yield* caller

          return yield* KitStore.use(store => store.preview({ ...query, workspaceId: params.workspaceId }))
        })
      )
    },
    {
      params: standard(workspaceParams),
      transform: rawQuery,
      query: standard(KitPreviewQuery),
      response: { 200: standardResponse(KitPreview) },
      detail: {
        description:
          'What an npm Kit brings before it is added: its Loops and When Clauses, Agents, skills, plugins and hooks, MCP servers and hosts, and the Secrets its MCP config names. Records nothing.'
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/kit-installs',
    ({ params, body, ...context }) => {
      const { run, caller } = ownerOf(context, params.workspaceId, body)

      return run(
        Effect.gen(function* () {
          const { actor, scope } = yield* caller

          return yield* KitStore.use(store => store.install({ ...scope, name: body.name, actor }))
        })
      )
    },
    {
      params: standard(workspaceParams),
      body: standard(KitAddRequest),
      response: { 200: standardResponse(KitInstall) },
      detail: {
        description:
          "Adds an npm Kit to the Workspace (owner or admin), a Team (teamId, any member) or the caller (me), following the Workspace's release channel unless pinned; its Loops act for the caller. Added again, it acts for the caller and checks for a newer version now."
      }
    }
  )
  .put(
    '/workspaces/:workspaceId/kit-installs/:name/pin',
    ({ params, query, body, ...context }) => {
      const { run, caller } = ownerOf(context, params.workspaceId, fromQuery(query))

      return run(
        Effect.gen(function* () {
          const { actor, scope } = yield* caller

          return yield* KitStore.use(store => store.pin({ ...scope, name: params.name, version: body.version, actor }))
        })
      )
    },
    {
      params: standard(installParams),
      transform: rawQuery,
      query: standard(KitOwnerQuery),
      body: standard(KitPinRequest),
      response: { 200: standardResponse(KitInstall) },
      detail: { description: 'Installs that npm version of an installed Kit and keeps it there.' }
    }
  )
  .delete(
    '/workspaces/:workspaceId/kit-installs/:name/pin',
    ({ params, query, ...context }) => {
      const { run, caller } = ownerOf(context, params.workspaceId, fromQuery(query))

      return run(
        Effect.gen(function* () {
          const { actor, scope } = yield* caller

          return yield* KitStore.use(store => store.unpin({ ...scope, name: params.name, actor }))
        })
      )
    },
    {
      params: standard(installParams),
      transform: rawQuery,
      query: standard(KitOwnerQuery),
      response: { 200: standardResponse(KitInstall) },
      detail: { description: "Lets an installed Kit follow its Workspace's release channel again, checking now." }
    }
  )
  .get(
    '/workspaces/:workspaceId/owner-kits',
    ({ params, query, ...context }) => {
      const { run, caller } = ownerOf(context, params.workspaceId, query)

      return run(Effect.flatMap(caller, ({ scope }) => KitStore.use(store => store.ownerKits(scope))))
    },
    {
      params: standard(workspaceParams),
      transform: rawQuery,
      query: standard(OwnerKitsQuery),
      response: { 200: standardResponse(OwnerKits) },
      detail: {
        description:
          "The Kits a Team's (teamId) or the Workspace's Tasks get, nearest first, each with its version and whether deployed or installed."
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/kit-chain',
    ({ params, ...context }) => {
      const { run, person } = personOf(context, params.workspaceId)

      return run(Effect.flatMap(person, caller => KitStore.use(store => store.chain(caller))))
    },
    {
      params: standard(workspaceParams),
      response: { 200: standardResponse(KitChain) },
      detail: {
        description:
          "The Kits the caller's machines get, nearest first: their own, each of their Teams', the Workspace's, then Kitman's, each with its version and setup digest. Installs with no version are listed as skipped with their problem."
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/kit-chain/setups/:digest',
    ({ params, ...context }) => {
      const { run, person } = personOf(context, params.workspaceId)

      return run(
        Effect.flatMap(person, caller =>
          KitStore.use(store => store.chainSetup({ ...caller, digest: params.digest })).pipe(
            Effect.map(archive => ({ archive }))
          )
        )
      )
    },
    {
      params: standard(setupParams),
      response: { 200: standardResponse(KitSetupDownload) },
      detail: { description: "A setup archive of a Kit in the caller's chain, by its digest; any other is not found." }
    }
  )
  .delete(
    '/workspaces/:workspaceId/kit-installs/:name',
    ({ params, query, ...context }) => {
      const { run, caller } = ownerOf(context, params.workspaceId, fromQuery(query))

      return run(
        Effect.gen(function* () {
          const { actor, scope } = yield* caller

          yield* KitStore.use(store => store.remove({ ...scope, name: params.name, actor }))

          return { removed: params.name }
        })
      )
    },
    {
      params: standard(installParams),
      transform: rawQuery,
      query: standard(KitOwnerQuery),
      response: { 200: standardResponse(Schema.Struct({ removed: Schema.String })) },
      detail: {
        description: 'Removes an installed Kit: its Loops stop starting and its setup stops reaching agents. Audited.'
      }
    }
  )
