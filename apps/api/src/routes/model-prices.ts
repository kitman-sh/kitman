import {
  KitmanDb,
  listModelPrices,
  modelPriceHistory,
  setModelPriceOverride,
  showModelPrice
} from '@kitman/application'
import {
  ModelPriceHistory,
  ModelPriceHistoryQuery,
  ModelPriceList,
  ModelPriceListQuery,
  ModelPriceOverrideInput,
  ModelPriceShow,
  ModelPriceShowQuery,
  type ModelProfileOwner
} from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError, NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { rawQuery } from '../raw-query'
import { TeamService } from '../services/team-context.service'
import {
  requireTeamContentAccessForActor,
  requireWorkspaceOwnerOrAdminForActor,
  teamContent,
  WorkspaceAccessService
} from '../services/workspace-access.service'
import { requesterOf } from './loops'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type ModelPriceRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<KitmanDb | TeamService | WorkspaceAccessService>
}

const parseContext = createAuthenticatedRouteContextParser<ModelPriceRouteContext>()

const contextOf = <Context extends object>(context: Context) => {
  const { actor, run } = routeContextCandidates(context)

  return parseContext(actor, run)
}

const workspaceParams = standard(Schema.Struct({ workspaceId: Schema.String }))

const decodeModelParam = (raw: string): Effect.Effect<string, BadRequestError> =>
  Effect.try({
    try: () => decodeURIComponent(raw),
    catch: () => new BadRequestError('Invalid percent-encoding in model parameter')
  })

const modelParams = standard(Schema.Struct({ workspaceId: Schema.String, model: Schema.String }))

/**
 * Checks access to a price override's Owner (mirrors `model-profiles.ts` / ADR-0076):
 * - Editors of a Workspace price override must be a Workspace owner or admin.
 * - Readers of a Workspace price list/show/history must be a Workspace member.
 * - Team overrides require Team content access; non-members of a private Team get 404.
 */
const requireOwnerAccess = (
  actor: ActorContext,
  owner: { readonly workspaceId: string; readonly teamId?: string | undefined },
  change: boolean
) =>
  Effect.gen(function* () {
    const access = yield* WorkspaceAccessService

    if (change && owner.teamId === undefined)
      yield* requireWorkspaceOwnerOrAdminForActor(access, actor, owner.workspaceId)
    else yield* access.requireWorkspaceMember(actor, owner.workspaceId)

    if (owner.teamId === undefined) return { workspaceId: owner.workspaceId } satisfies ModelProfileOwner
    const team = yield* (yield* TeamService).get(owner.teamId, owner.workspaceId)

    if (team.workspaceId !== owner.workspaceId) return yield* new NotFoundError('Team not found')
    yield* requireTeamContentAccessForActor(access, actor, teamContent(team))

    return { workspaceId: owner.workspaceId, teamId: team.id } satisfies ModelProfileOwner
  })

/**
 * Model prices: versioned list-price catalogue and revisioned per-field Workspace/Team overrides (ADR-0145 / KIT-848).
 */
export const ModelPriceRoutes = new Elysia({ tags: ['Prices'] })
  .get(
    '/workspaces/:workspaceId/prices',
    ({ params, query, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(query.teamId === undefined ? undefined : { teamId: query.teamId }) },
            false
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db =>
            listModelPrices(db, owner, { ...(query.harness === undefined ? undefined : { harness: query.harness }) })
          )) as never
        })
      )
    },
    {
      params: workspaceParams,
      transform: rawQuery,
      query: standard(ModelPriceListQuery),
      response: { 200: standardResponse(ModelPriceList) },
      detail: {
        description:
          'Lists shipped model price catalogue entries with effective USD-per-1M-token prices for the Workspace (or Team with teamId), plus any custom model overrides.'
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/prices/:model',
    ({ params, query, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(query.teamId === undefined ? undefined : { teamId: query.teamId }) },
            false
          )

          const model = yield* decodeModelParam(params.model)

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db =>
            showModelPrice(db, owner, model, {
              ...(query.harness === undefined ? undefined : { harness: query.harness }),
              ...(query.profile === undefined ? undefined : { profile: query.profile })
            })
          )) as never
        })
      )
    },
    {
      params: modelParams,
      transform: rawQuery,
      query: standard(ModelPriceShowQuery),
      response: { 200: standardResponse(ModelPriceShow) },
      detail: {
        description:
          'Shows the catalogue entry (if any), effective per-field USD-per-1M-token prices with source provenance, and matching overrides for a model (resolving aliases).'
      }
    }
  )
  .put(
    '/workspaces/:workspaceId/prices/:model',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'A person sets model price overrides')

          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(body.teamId === undefined ? undefined : { teamId: body.teamId }) },
            true
          )

          const model = yield* decodeModelParam(params.model)

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db =>
            setModelPriceOverride(db, owner, model, {
              ...(body.harness === undefined ? undefined : { harness: body.harness }),
              ...(body.profile === undefined ? undefined : { profile: body.profile }),
              ...(body.input === undefined ? undefined : { input: body.input }),
              ...(body.output === undefined ? undefined : { output: body.output }),
              ...(body.cache === undefined ? undefined : { cache: body.cache }),
              userId
            })
          )) as never
        })
      )
    },
    {
      params: modelParams,
      body: standard(ModelPriceOverrideInput),
      response: { 200: standardResponse(ModelPriceShow) },
      detail: {
        description:
          'Sets a revisioned Workspace or Team price override (USD per 1M tokens) for a model or Model Profile. 0 is allowed (e.g. subscriptions); omitted fields inherit from the next layer.'
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/prices/:model/history',
    ({ params, query, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(query.teamId === undefined ? undefined : { teamId: query.teamId }) },
            false
          )

          const model = yield* decodeModelParam(params.model)

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db =>
            modelPriceHistory(db, owner, model, {
              ...(query.harness === undefined ? undefined : { harness: query.harness }),
              ...(query.profile === undefined ? undefined : { profile: query.profile })
            })
          )) as never
        })
      )
    },
    {
      params: modelParams,
      transform: rawQuery,
      query: standard(ModelPriceHistoryQuery),
      response: { 200: standardResponse(ModelPriceHistory) },
      detail: {
        description:
          'Lists immutable override revisions for a model (optionally scoped to a Harness or Model Profile) within the Workspace or Team.'
      }
    }
  )
