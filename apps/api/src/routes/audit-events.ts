import { rawQuery } from '../raw-query'
import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import { AuditEventList, AuditEventListQuery } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import { teamReaderOf, type ActorContext } from '../auth/actor-context'
import { personCalling } from '../auth/person-deciding'
import { BadRequestError, ForbiddenError, NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { AuditService } from '../services/audit.service'
import type { TeamService } from '../services/team-context.service'
import { TaskService } from '../services/task.service'
import { requireTeamContentAccessForActor, WorkspaceAccessService } from '../services/workspace-access.service'

type AuditEventRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<AuditService | TeamService | TaskService | WorkspaceAccessService>
}

const parseAuditEventRouteContext = createAuthenticatedRouteContextParser<AuditEventRouteContext>()

function hideForbiddenTaskAccess<R>(effect: Effect.Effect<void, Error, R>) {
  return Effect.catchIf(
    effect,
    error => error instanceof ForbiddenError,
    () => Effect.fail(new NotFoundError('Task not found'))
  )
}

function hasWorkspaceAuditAccess(membership: { readonly workspaceRole?: string }) {
  const role = membership.workspaceRole?.toLowerCase()

  return role === 'admin' || role === 'owner'
}

export const AuditEventRoutes = new Elysia({ prefix: '/workspaces/:workspaceId/audit-events', tags: ['Audit'] }).get(
  '/',
  ({ params, query, ...context }) => {
    const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
    const { actor, run } = parseAuditEventRouteContext(actorCandidate, runCandidate)

    return run(
      Effect.gen(function* () {
        const workspaceAccess = yield* WorkspaceAccessService
        const membership = yield* workspaceAccess.requireWorkspaceMember(actor, params.workspaceId)

        if ((query.entityType === undefined) !== (query.entityId === undefined)) {
          return yield* new BadRequestError('entityType and entityId must be provided together')
        }

        const reader = teamReaderOf(actor)
        const doneFor = query.mine === undefined ? undefined : personCalling(actor)

        if (query.mine !== undefined && doneFor === undefined)
          return yield* new ForbiddenError('Only a person, or their own agent outside any Run, lists what they did')

        if (query.entityType === 'task' && query.entityId !== undefined) {
          const taskService = yield* TaskService
          const task = yield* taskService.get(query.entityId)

          if (task.workspaceId !== params.workspaceId) return yield* new NotFoundError('Task not found')
          yield* hideForbiddenTaskAccess(requireTeamContentAccessForActor(workspaceAccess, actor, task))
        } else if (doneFor === undefined && !hasWorkspaceAuditAccess(membership)) {
          return yield* new ForbiddenError('Workspace audit search requires an admin role')
        }

        const service = yield* AuditService

        const result = yield* service.list({
          workspaceId: params.workspaceId,
          ...(reader === undefined ? undefined : { reader }),
          ...(doneFor === undefined ? undefined : { doneFor }),
          ...(query.entityType === undefined ? undefined : { entityType: query.entityType }),
          ...(query.entityId === undefined ? undefined : { entityId: query.entityId }),
          ...(query.action === undefined ? undefined : { action: query.action }),
          ...(query.actorType === undefined ? undefined : { actorType: query.actorType }),
          ...(query.actorId === undefined ? undefined : { actorId: query.actorId }),
          ...(query.search === undefined ? undefined : { search: query.search }),
          ...(query.target === undefined ? undefined : { target: query.target }),
          ...(query.team === undefined ? undefined : { team: query.team }),
          ...(query.task === undefined ? undefined : { task: query.task }),
          ...(query.loop === undefined ? undefined : { loop: query.loop }),
          ...(query.proposal === undefined ? undefined : { proposal: query.proposal }),
          ...(query.risk === undefined ? undefined : { risk: query.risk }),
          ...(query.createdAfter === undefined ? undefined : { createdAfter: query.createdAfter }),
          ...(query.cursor === undefined ? undefined : { cursor: query.cursor }),
          ...(query.limit === undefined ? undefined : { limit: query.limit })
        })

        return {
          items: result.items,
          pageInfo: result.pageInfo ?? { limit: query.limit ?? 20, hasNextPage: false }
        }
      })
    )
  },
  {
    params: standard(Schema.Struct({ workspaceId: Schema.String })),
    transform: rawQuery,
    query: standard(AuditEventListQuery),
    response: { 200: standardResponse(AuditEventList) }
  }
)
