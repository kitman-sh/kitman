import { budgetHistory, deleteBudget, KitmanDb, listBudgets, setBudget, showBudget } from '@kitman/application'
import {
  Budget,
  BudgetDeleted,
  BudgetHistory,
  BudgetList,
  BudgetName,
  BudgetQuery,
  BudgetSetInput,
  type BudgetOwner
} from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import { TeamReader } from '@kitman/db/team-reader'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { NotFoundError } from '../http-error'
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

type BudgetRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<KitmanDb | TeamService | WorkspaceAccessService>
}

const parseContext = createAuthenticatedRouteContextParser<BudgetRouteContext>()

const contextOf = <Context extends object>(context: Context) => {
  const { actor, run } = routeContextCandidates(context)

  return parseContext(actor, run)
}

const workspaceParams = standard(Schema.Struct({ workspaceId: Schema.String }))

const nameParams = standard(Schema.Struct({ workspaceId: Schema.String, name: BudgetName }))

/**
 * Checks access to a Budget's Owner (mirrors `model-profiles.ts` / ADR-0076):
 * - Editors of a Workspace Budget must be a Workspace owner or admin.
 * - Readers of a Workspace Budget must be a Workspace member.
 * - Team Budgets require Team content access; non-members of a private Team get 404.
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

    if (owner.teamId === undefined) return { workspaceId: owner.workspaceId } satisfies BudgetOwner
    const team = yield* (yield* TeamService).get(owner.teamId, owner.workspaceId)

    if (team.workspaceId !== owner.workspaceId) return yield* new NotFoundError('Team not found')
    yield* requireTeamContentAccessForActor(access, actor, teamContent(team))

    return { workspaceId: owner.workspaceId, teamId: team.id } satisfies BudgetOwner
  })

/**
 * Budgets: named USD spend budgets over UTC calendar periods (`day`, `week`, `month`)
 * exposed as `budget.<name>.*` Facts for Agent Rules (KIT-850).
 */
export const BudgetRoutes = new Elysia({ tags: ['Budgets'] })
  .get(
    '/workspaces/:workspaceId/budgets',
    ({ params, query, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(query.teamId === undefined ? undefined : { teamId: query.teamId }) },
            false
          )

          const reader = yield* TeamReader

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db => listBudgets(db, owner, { reader }))) as never
        })
      )
    },
    {
      params: workspaceParams,
      transform: rawQuery,
      query: standard(BudgetQuery),
      response: { 200: standardResponse(BudgetList) },
      detail: {
        description:
          'Lists active Budgets with live current-period spend, remaining USD, spent_share, and completeness. With teamId, Team Budgets shadow Workspace Budgets of the same name.'
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/budgets/:name',
    ({ params, query, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(query.teamId === undefined ? undefined : { teamId: query.teamId }) },
            false
          )

          const reader = yield* TeamReader

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db => showBudget(db, owner, params.name, { reader }))) as never
        })
      )
    },
    {
      params: nameParams,
      transform: rawQuery,
      query: standard(BudgetQuery),
      response: { 200: standardResponse(Budget) },
      detail: {
        description:
          'Shows an active Budget by name with live current-period spend status. With teamId, a Team Budget shadows a Workspace Budget of the same name.'
      }
    }
  )
  .put(
    '/workspaces/:workspaceId/budgets/:name',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'A person sets budgets')

          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(body.teamId === undefined ? undefined : { teamId: body.teamId }) },
            true
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db =>
            setBudget(db, owner, params.name, {
              amountUsd: body.amountUsd,
              period: body.period,
              ...(body.match === undefined ? undefined : { match: body.match }),
              userId
            })
          )) as never
        })
      )
    },
    {
      params: nameParams,
      body: standard(BudgetSetInput),
      response: { 200: standardResponse(Budget) },
      detail: {
        description:
          'Creates or updates a revisioned Workspace or Team Budget. amountUsd is required and must be a finite number greater than 0.'
      }
    }
  )
  .delete(
    '/workspaces/:workspaceId/budgets/:name',
    ({ params, query, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'A person deletes budgets')

          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(query.teamId === undefined ? undefined : { teamId: query.teamId }) },
            true
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db => deleteBudget(db, owner, params.name, userId))) as never
        })
      )
    },
    {
      params: nameParams,
      transform: rawQuery,
      query: standard(BudgetQuery),
      response: { 200: standardResponse(BudgetDeleted) },
      detail: {
        description:
          'Deletes an active Budget for the Workspace or Team by appending a deleted revision; prior revisions remain readable.'
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/budgets/:name/history',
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
          return (yield* KitmanDb.use(db => budgetHistory(db, owner, params.name))) as never
        })
      )
    },
    {
      params: nameParams,
      transform: rawQuery,
      query: standard(BudgetQuery),
      response: { 200: standardResponse(BudgetHistory) },
      detail: {
        description: 'Lists all immutable revisions of an Owner Budget, including deleted Budgets.'
      }
    }
  )
