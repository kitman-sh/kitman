import { inputDefaultSettings, KitmanDb, updateInputDefault, type InputDefaultScope } from '@kitman/application'
import { LoopInputDefaults, LoopInputDefaultUpdate } from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import { MissionQueries } from '@kitman/tasks/application'
import { MissionId } from '@kitman/tasks/domain'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { TeamService } from '../services/team-context.service'
import {
  requireTeamContentAccessForActor,
  requireWorkspaceOwnerOrAdminForActor,
  teamContent,
  WorkspaceAccessService
} from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import { requesterOf } from './loops'
import { rawQuery } from '../raw-query'

type InputDefaultRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<KitmanDb | TeamService | WorkspaceAccessService | MissionQueries>
}

const parseContext = createAuthenticatedRouteContextParser<InputDefaultRouteContext>()

const contextOf = <Context extends object>(context: Context) => {
  const { actor, run } = routeContextCandidates(context)

  return parseContext(actor, run)
}

const params = standard(Schema.Struct({ workspaceId: Schema.String, loop: Schema.String }))

const ScopeQuery = Schema.Struct({
  teamId: Schema.optionalKey(Schema.String),
  missionId: Schema.optionalKey(Schema.String)
})

const response = { 200: standardResponse(LoopInputDefaults) }

/**
 * The scope with the Team's id, after checking the actor may change it: the Workspace's needs an owner or admin, a
 * Team's its content, a Project's that it is in the Workspace. A Project read in a Team inherits that Team's.
 */
const requireScope = (
  actor: ActorContext,
  scope: { readonly workspaceId: string; readonly teamId?: string; readonly projectId?: string },
  change: boolean
) =>
  Effect.gen(function* () {
    const access = yield* WorkspaceAccessService

    if (change && scope.teamId === undefined && scope.projectId === undefined)
      yield* requireWorkspaceOwnerOrAdminForActor(access, actor, scope.workspaceId)
    else yield* access.requireWorkspaceMember(actor, scope.workspaceId)

    if (scope.projectId !== undefined)
      yield* (yield* MissionQueries).get({ workspaceId: scope.workspaceId, projectId: MissionId.make(scope.projectId) })

    if (scope.teamId === undefined) return { workspaceId: scope.workspaceId, projectId: scope.projectId }
    const team = yield* (yield* TeamService).get(scope.teamId, scope.workspaceId)

    if (team.workspaceId !== scope.workspaceId) return yield* new NotFoundError('Team not found')
    yield* requireTeamContentAccessForActor(access, actor, teamContent(team))

    return { workspaceId: scope.workspaceId, teamId: team.id, projectId: scope.projectId } satisfies InputDefaultScope
  })

/**
 * Input Defaults: a Loop's Input values the Workspace, a Team or a Project sets for every Run of it there, or for the
 * Runs one When Clause starts, and the When Clauses each layer turned off.
 */
export const InputDefaultRoutes = new Elysia({ tags: ['Loop runs'] })
  .get(
    '/workspaces/:workspaceId/program-loops/:loop/input-defaults',
    ({ params, query, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const scope = yield* requireScope(
            actor,
            {
              workspaceId: params.workspaceId,
              ...(query.teamId === undefined ? undefined : { teamId: query.teamId }),
              ...(query.missionId === undefined ? undefined : { projectId: query.missionId })
            },
            false
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* KitmanDb.use(db => inputDefaultSettings(db, scope, params.loop))) as never
        })
      )
    },
    {
      params,
      transform: rawQuery,
      query: standard(ScopeQuery),
      response,
      detail: {
        description:
          "A layer's Input Defaults for the Loop: the Workspace's, or with teamId a Team's, or with missionId a Mission's (read in teamId's Team when given). Each entry, the Loop-wide one first and then each When Clause's, has its own values, whether it turned that clause off, why the Loop's Input schema refuses a value, and what it inherits for each field with the layer it comes from."
      }
    }
  )
  .put(
    '/workspaces/:workspaceId/program-loops/:loop/input-defaults',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'A person sets Input Defaults')

          const scope = yield* requireScope(
            actor,
            {
              workspaceId: params.workspaceId,
              ...(body.teamId === undefined ? undefined : { teamId: body.teamId }),
              ...(body.missionId === undefined ? undefined : { projectId: body.missionId })
            },
            true
          )

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* KitmanDb.use(db =>
            updateInputDefault(db, scope, {
              loop: params.loop,
              when: body.when,
              values: body.values,
              unset: body.unset,
              off: body.off,
              userId
            })
          )) as never
        })
      )
    },
    {
      params,
      body: standard(LoopInputDefaultUpdate),
      response,
      detail: {
        description:
          "Changes a layer's Input Default for the Loop, or with when for one of its When Clauses: values sets those fields, unset removes these, and off turns that When Clause off or back on for the layer. A field the Loop's Input does not declare, or a value its schema refuses, is refused."
      }
    }
  )
  .delete(
    '/workspaces/:workspaceId/program-loops/:loop/input-defaults',
    ({ params, query, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const userId = yield* requesterOf(actor, 'A person clears Input Defaults')
          const { when, ...rest } = query
          const scope = yield* requireScope(actor, { workspaceId: params.workspaceId, ...rest }, true)

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* KitmanDb.use(db =>
            updateInputDefault(db, scope, { loop: params.loop, when, clear: true, userId })
          )) as never
        })
      )
    },
    {
      params,
      transform: rawQuery,
      query: standard(Schema.Struct({ ...ScopeQuery.fields, when: Schema.optionalKey(Schema.String) })),
      response,
      detail: {
        description:
          "Clears a layer's Input Default for the Loop, or with when for one of its When Clauses, turning that clause back on for the layer."
      }
    }
  )
