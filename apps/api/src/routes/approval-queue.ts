import { rawQuery } from '../raw-query'
import * as Schema from 'effect/Schema'
import { Numeric, standard, standardResponse } from '@kitman/core/schema'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import { ApprovalQueuePage, ApprovalQueueSourceTypes, ApprovalQueueStatus, ProposalRiskLevels } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import type { RunEffect } from '../plugins/effect'
import type { CitedProposalAccess } from '@kitman/application'
import { ApprovalQueueService } from '../services/approval-queue.service'
import { hiddenFrom } from '../services/cited-proposal-visibility'
import type { ForgeContentAccess } from '../services/forge-content-access.service'
import { TeamService } from '../services/team-context.service'
import { canManageWorkspace, WorkspaceAccessService } from '../services/workspace-access.service'

type ApprovalQueueRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<
    ApprovalQueueService | TeamService | WorkspaceAccessService | CitedProposalAccess | ForgeContentAccess
  >
}

const parseApprovalQueueRouteContext = createAuthenticatedRouteContextParser<ApprovalQueueRouteContext>()

const literalUnion = <const Values extends readonly [string, ...string[]]>(values: Values) => Schema.Literals(values)

export const ApprovalQueueRoutes = new Elysia({ tags: ['Approvals'] }).get(
  '/teams/:teamId/approvals',
  ({ params, query, ...context }) => {
    const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
    const { actor, run } = parseApprovalQueueRouteContext(actorCandidate, runCandidate)

    return run(
      Effect.gen(function* () {
        const approvalQueue = yield* ApprovalQueueService
        const teamService = yield* TeamService
        const workspaceAccess = yield* WorkspaceAccessService
        const team = yield* teamService.get(params.teamId)

        // Membership is Team content access (ADR-0053); its role also decides what the page shows.
        const membership = yield* workspaceAccess.requireWorkspaceMember(actor, team.workspaceId)

        // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
        return (yield* approvalQueue.list({
          actor,
          ...(membership.workspaceRole === undefined ? undefined : { workspaceRole: membership.workspaceRole }),
          workspaceId: team.workspaceId,
          teamId: team.id,
          includeMcp: canManageWorkspace(membership),
          hiddenProposalIds: (yield* hiddenFrom(actor, team.workspaceId)).flatMap(subject =>
            subject.kind === 'proposal' ? [subject.id] : []
          ),
          query
        })) as never
      })
    )
  },
  {
    params: standard(Schema.Struct({ teamId: Schema.String.check(Schema.isMinLength(1)) })),
    transform: rawQuery,
    query: standard(
      Schema.Struct({
        type: Schema.optionalKey(literalUnion(ApprovalQueueSourceTypes)),
        status: Schema.optionalKey(ApprovalQueueStatus),
        riskLevel: Schema.optionalKey(literalUnion(ProposalRiskLevels)),
        age: Schema.optionalKey(literalUnion(['all', '24h', '7d', '30d'])),
        target: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
        scope: Schema.optionalKey(literalUnion(['workspace', 'team'])),
        proposer: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
        reviewer: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
        search: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
        limit: Schema.optionalKey(Numeric.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))),
        cursor: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)))
      })
    ),
    response: { 200: standardResponse(ApprovalQueuePage) }
  }
)
