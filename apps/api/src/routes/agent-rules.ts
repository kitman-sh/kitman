import {
  agentRuleHistory,
  createAgentRule,
  deleteAgentRule,
  KitmanDb,
  listAgentRules,
  reorderAgentRules,
  restoreAgentRule,
  showAgentRule,
  updateAgentRule
} from '@kitman/application'
import {
  AgentRule,
  AgentRuleCreate,
  AgentRuleDeleted,
  AgentRuleHistory,
  AgentRuleList,
  AgentRuleQuery,
  AgentRuleReorder,
  AgentRuleRestore,
  AgentRuleUpdate,
  type AgentRuleOwner
} from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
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

type AgentRuleRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<KitmanDb | TeamService | WorkspaceAccessService>
}

const parseContext = createAuthenticatedRouteContextParser<AgentRuleRouteContext>()

const contextOf = <Context extends object>(context: Context) => {
  const { actor, run } = routeContextCandidates(context)

  return parseContext(actor, run)
}

const workspaceParams = standard(Schema.Struct({ workspaceId: Schema.String }))

const idParams = standard(Schema.Struct({ workspaceId: Schema.String, id: Schema.String }))

/**
 * Checks access to an Agent Rule's Owner using the same rules as Model Profiles / Loop Input Defaults (ADR-0076):
 * - Editors of a Workspace rule must be a Workspace owner or admin.
 * - Readers of a Workspace rule must be a Workspace member.
 * - Team rules require Team content access; non-members of a private Team get 404.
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

    if (owner.teamId === undefined) return { workspaceId: owner.workspaceId } satisfies AgentRuleOwner
    const team = yield* (yield* TeamService).get(owner.teamId, owner.workspaceId)

    if (team.workspaceId !== owner.workspaceId) return yield* new NotFoundError('Team not found')
    yield* requireTeamContentAccessForActor(access, actor, teamContent(team))

    return { workspaceId: owner.workspaceId, teamId: team.id } satisfies AgentRuleOwner
  })

/**
 * Unconditional Agent Rules owned by a Workspace or Team, with immutable revisions (ADR-0145).
 */
export const AgentRuleRoutes = new Elysia({ tags: ['Agent rules'] })
  .get(
    '/workspaces/:workspaceId/agent-rules',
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
          return (yield* KitmanDb.use(db => listAgentRules(db, owner))) as never
        })
      )
    },
    {
      params: workspaceParams,
      transform: rawQuery,
      query: standard(AgentRuleQuery),
      response: { 200: standardResponse(AgentRuleList) },
      detail: {
        description: 'Lists active unconditional Agent Rules for the Workspace or Team in position order.'
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/agent-rules',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'A person creates Agent Rules')

          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(body.teamId === undefined ? undefined : { teamId: body.teamId }) },
            true
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db =>
            createAgentRule(db, owner, {
              match: body.match,
              set: body.set,
              userId
            })
          )) as never
        })
      )
    },
    {
      params: workspaceParams,
      body: standard(AgentRuleCreate, { onExcessProperty: 'error' }),
      response: { 200: standardResponse(AgentRule) },
      detail: {
        description:
          'Creates an Agent Rule at the end of the Owner list, checks referenced Model Profiles and Classifiers against the Owner (or Workspace for Team rules), and writes revision 1.'
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/agent-rules/reorder',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'A person reorders Agent Rules')

          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(body.teamId === undefined ? undefined : { teamId: body.teamId }) },
            true
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db =>
            reorderAgentRules(db, owner, {
              ruleIds: body.ruleIds,
              userId
            })
          )) as never
        })
      )
    },
    {
      params: workspaceParams,
      body: standard(AgentRuleReorder),
      response: { 200: standardResponse(AgentRuleList) },
      detail: {
        description:
          'Reorders active Agent Rules for an Owner and writes one reordered revision per rule whose position changed.'
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/agent-rules/:id',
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
          return (yield* KitmanDb.use(db => showAgentRule(db, owner, params.id))) as never
        })
      )
    },
    {
      params: idParams,
      transform: rawQuery,
      query: standard(AgentRuleQuery),
      response: { 200: standardResponse(AgentRule) },
      detail: {
        description: 'Shows an active Agent Rule by id for the Workspace or Team.'
      }
    }
  )
  .patch(
    '/workspaces/:workspaceId/agent-rules/:id',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'A person updates Agent Rules')

          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(body.teamId === undefined ? undefined : { teamId: body.teamId }) },
            true
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db =>
            updateAgentRule(db, owner, params.id, {
              ...(body.match === undefined ? undefined : { match: body.match }),
              ...(body.set === undefined ? undefined : { set: body.set }),
              userId
            })
          )) as never
        })
      )
    },
    {
      params: idParams,
      body: standard(AgentRuleUpdate, { onExcessProperty: 'error' }),
      response: { 200: standardResponse(AgentRule) },
      detail: {
        description:
          'Updates an active Agent Rule and writes a new immutable revision, validating referenced Model Profiles and Classifiers. Omitted set fields stay unchanged; pass null to clear candidates, effort, skills, or instructions.'
      }
    }
  )
  .delete(
    '/workspaces/:workspaceId/agent-rules/:id',
    ({ params, query, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'A person deletes Agent Rules')

          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(query.teamId === undefined ? undefined : { teamId: query.teamId }) },
            true
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db => deleteAgentRule(db, owner, params.id, { userId }))) as never
        })
      )
    },
    {
      params: idParams,
      transform: rawQuery,
      query: standard(AgentRuleQuery),
      response: { 200: standardResponse(AgentRuleDeleted) },
      detail: {
        description:
          'Deletes an active Agent Rule by writing a deleted revision. Its revision history remains readable.'
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/agent-rules/:id/history',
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
          return (yield* KitmanDb.use(db => agentRuleHistory(db, owner, params.id))) as never
        })
      )
    },
    {
      params: idParams,
      transform: rawQuery,
      query: standard(AgentRuleQuery),
      response: { 200: standardResponse(AgentRuleHistory) },
      detail: {
        description:
          "Lists every immutable revision of an Owner's Agent Rule in revision order, including deleted rules."
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/agent-rules/:id/restore',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'A person restores Agent Rules')

          const owner = yield* requireOwnerAccess(
            actor,
            { workspaceId: params.workspaceId, ...(body.teamId === undefined ? undefined : { teamId: body.teamId }) },
            true
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
          return (yield* KitmanDb.use(db =>
            restoreAgentRule(db, owner, params.id, { revision: body.revision, userId })
          )) as never
        })
      )
    },
    {
      params: idParams,
      body: standard(AgentRuleRestore),
      response: { 200: standardResponse(AgentRule) },
      detail: {
        description:
          'Restores a prior non-deleted revision of an Agent Rule (even if currently deleted) by writing a new restored revision, validating referenced Model Profiles.'
      }
    }
  )
