import { KitmanDb, readAgentResolveTask, resolveAgentDryRun } from '@kitman/application'
import { AgentResolveRequest, AgentResolveResponse, type AgentRuleOwner } from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import { teamReaderOf, type ActorContext } from '../auth/actor-context'
import { ForbiddenError, NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { ForgeContentAccess } from '../services/forge-content-access.service'
import { TeamService } from '../services/team-context.service'
import {
  requireTeamContentAccessForActor,
  teamContent,
  WorkspaceAccessService
} from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type AgentResolveRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<KitmanDb | TeamService | WorkspaceAccessService | ForgeContentAccess>
}

const parseContext = createAuthenticatedRouteContextParser<AgentResolveRouteContext>()

const contextOf = <Context extends object>(context: Context) => {
  const { actor, run } = routeContextCandidates(context)

  return parseContext(actor, run)
}

const workspaceParams = standard(Schema.Struct({ workspaceId: Schema.String.check(Schema.isMinLength(1)) }))

const requireOwnerReadAccess = (
  actor: ActorContext,
  owner: { readonly workspaceId: string; readonly teamId?: string | undefined }
) =>
  Effect.gen(function* () {
    const access = yield* WorkspaceAccessService

    yield* access.requireWorkspaceMember(actor, owner.workspaceId)

    if (owner.teamId === undefined) return { workspaceId: owner.workspaceId } satisfies AgentRuleOwner

    const team = yield* (yield* TeamService).get(owner.teamId, owner.workspaceId)

    if (team.workspaceId !== owner.workspaceId) return yield* new NotFoundError('Team not found')

    yield* requireTeamContentAccessForActor(access, actor, teamContent(team))

    return { workspaceId: owner.workspaceId, teamId: team.id } satisfies AgentRuleOwner
  })

/**
 * Read-only dry-run resolution of an Agent for an Owner, optional Loop/role, optional Task, and optional Facts (KIT-822).
 */
export const AgentResolveRoutes = new Elysia({ tags: ['Agent rules'] }).post(
  '/workspaces/:workspaceId/agents/resolve',
  ({ params, body, ...context }) => {
    const { actor, run } = contextOf(context)

    return run(
      Effect.gen(function* () {
        const owner = yield* requireOwnerReadAccess(actor, {
          workspaceId: params.workspaceId,
          ...(body.teamId === undefined ? undefined : { teamId: body.teamId })
        })

        let task = undefined
        let canReadTaskPaths = false

        if (body.taskId !== undefined) {
          const taskRef = body.taskId
          const reader = teamReaderOf(actor)

          task = yield* KitmanDb.use(db => readAgentResolveTask(db, owner.workspaceId, taskRef, reader))

          if (task === undefined) return yield* new NotFoundError('Task not found')

          const taskTeamId = task.teamId
          const access = yield* WorkspaceAccessService

          yield* requireTeamContentAccessForActor(access, actor, {
            workspaceId: owner.workspaceId,
            teamId: taskTeamId
          }).pipe(
            Effect.catchIf(
              error => error instanceof ForbiddenError,
              () => Effect.fail(new NotFoundError('Task not found'))
            )
          )

          const forgeContent = yield* ForgeContentAccess

          canReadTaskPaths = yield* forgeContent.readable(actor, {
            workspaceId: owner.workspaceId,
            teamId: taskTeamId
          })
        }

        // SAFETY: Elysia validates this body against the route's declared response schema; nominal types match.
        return (yield* KitmanDb.use(db =>
          resolveAgentDryRun(db, {
            ...owner,
            agent: body.agent,
            ...(body.loop === undefined ? undefined : { loop: body.loop }),
            ...(body.role === undefined ? undefined : { role: body.role }),
            ...(task === undefined ? undefined : { task }),
            ...(body.facts === undefined ? undefined : { facts: body.facts }),
            canReadTaskPaths
          })
        )) as never
      })
    )
  },
  {
    params: workspaceParams,
    body: standard(AgentResolveRequest, { onExcessProperty: 'error' }),
    response: { 200: standardResponse(AgentResolveResponse) },
    detail: {
      description:
        'Dry-run resolves an Agent for an Owner, optional Loop/role, optional Task, and optional Facts without writing anything. Returns resolved Agent fields, ordered candidates with sources, rules considered and matched, Classifier results and stages, and every Fact read with its value and origin (given, task, or unknown). Task-derived path Facts are redacted without ForgeContentAccess.'
    }
  }
)
