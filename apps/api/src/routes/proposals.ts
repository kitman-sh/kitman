import { rawQuery } from '../raw-query'
import * as Schema from 'effect/Schema'
import { Numeric, standard, standardResponse } from '@kitman/core/schema'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import {
  MissionProposalDiff,
  Proposal,
  ProposalApplication,
  ProposalCheck,
  ProposalComment,
  ProposalDecisionInput,
  ProposalDecisionResult,
  ProposalDecisionView,
  ProposalMessage,
  ProposalMessagePage,
  ProposalReplyCreate,
  ProposalRevision,
  ProposalSafeString,
  ProposalStatus,
  ProposalTargetType,
  PersonsDecision
} from '@kitman/core'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError, NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { TeamService } from '../services/team-context.service'
import type { CitedProposalAccess } from '@kitman/application'
import { requireShown, shownTo } from '../services/cited-proposal-visibility'
import type { ForgeContentAccess } from '../services/forge-content-access.service'
import { ProposalService } from '../services/proposal.service'
import {
  requireTeamContentAccessForActor,
  WorkspaceAccessService,
  teamContent
} from '../services/workspace-access.service'

type ProposalRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<
    ProposalService | TeamService | WorkspaceAccessService | CitedProposalAccess | ForgeContentAccess
  >
}

const parseProposalRouteContext = createAuthenticatedRouteContextParser<ProposalRouteContext>()

const ProposalList = Schema.Struct({ items: Schema.Array(Proposal) })

const ProposalDetail = Schema.Struct({
  proposal: Proposal,
  revisions: Schema.Array(ProposalRevision),
  comments: Schema.Array(ProposalComment),
  checks: Schema.Array(ProposalCheck)
})

const ProposalRevisionQuery = Schema.Struct({
  revision: Schema.optionalKey(Numeric.check(Schema.isGreaterThanOrEqualTo(1)))
})

const MissionProposalList = Schema.Struct({
  items: Schema.Array(Schema.Struct({ proposal: Proposal, revision: ProposalRevision }))
})

/** What deciding a Proposal recorded; an applied mission Proposal's names the Mission it created. */
const AppliedProposal = Schema.Struct({
  ...ProposalApplication.fields,
  revertOfApplicationId: Schema.optionalKey(Schema.String),
  missionId: Schema.optionalKey(Schema.String)
})

const ProposalQuery = Schema.Struct({
  status: Schema.optionalKey(ProposalStatus),
  targetType: Schema.optionalKey(ProposalTargetType),
  limit: Schema.optionalKey(Numeric.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))),
  offset: Schema.optionalKey(Numeric.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(10_000)))
})

/** A Task Proposal names the Team its Task goes to; `revisionId` is the revision reviewed, required for a mission Proposal. */
const ProposalApproval = Schema.Struct({
  ...PersonsDecision.fields,
  teamId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  revisionId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

const ProposalApplicationInputSchema = Schema.Struct({
  ...PersonsDecision.fields,
  revisionId: Schema.String.check(Schema.isMinLength(1)),
  targetVersionBefore: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))),
  targetVersionAfter: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))),
  revertOfApplicationId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  reason: Schema.optionalKey(ProposalSafeString)
})

const ProposalMessagesQuery = Schema.Struct({
  limit: Schema.optionalKey(Numeric.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))),
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512)))
})

function requireProposalVisible(
  actor: ActorContext,
  proposal: Proposal,
  services: {
    readonly proposalService: typeof ProposalService.Service
    readonly teamService: typeof TeamService.Service
    readonly workspaceAccess: typeof WorkspaceAccessService.Service
  }
) {
  return Effect.gen(function* () {
    if (proposal.target.type === 'mission') {
      yield* hideForbiddenProposalAccess(services.proposalService.requireMissionProposalVisible(actor, proposal))
    } else if (proposal.teamId === undefined) {
      yield* hideForbiddenProposalAccess(services.workspaceAccess.requireWorkspaceMember(actor, proposal.workspaceId))
    } else {
      const team = yield* services.teamService.get(proposal.teamId)
      yield* hideForbiddenProposalAccess(
        requireTeamContentAccessForActor(services.workspaceAccess, actor, teamContent(team))
      )
    }

    yield* requireShown(actor, proposal.workspaceId, { kind: 'proposal', id: proposal.id })
  })
}

function hideForbiddenProposalAccess<A, R>(effect: Effect.Effect<A, Error, R>) {
  return Effect.catchIf(
    effect,
    error => error instanceof ForbiddenError,
    () => Effect.fail(new NotFoundError('Proposal not found'))
  )
}

export const ProposalRoutes = new Elysia({ tags: ['Proposals'] })
  .get(
    '/workspaces/:workspaceId/proposals',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseProposalRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, params.workspaceId)

          const { items } = yield* (yield* ProposalService).listForWorkspace(params.workspaceId, {
            ...query,
            readFor: actor
          })

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return { items: yield* shownTo(actor, params.workspaceId, 'proposal', items) } as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      transform: rawQuery,
      query: standard(ProposalQuery),
      response: { 200: standardResponse(ProposalList) }
    }
  )
  .get(
    '/teams/:teamId/proposals',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseProposalRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const teamService = yield* TeamService
          const proposalService = yield* ProposalService
          const workspaceAccess = yield* WorkspaceAccessService
          const team = yield* teamService.get(params.teamId)

          yield* requireTeamContentAccessForActor(workspaceAccess, actor, teamContent(team))

          const { items } = yield* proposalService.list(team.id, { ...query, readFor: actor })

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return { items: yield* shownTo(actor, team.workspaceId, 'proposal', items) } as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ teamId: Schema.String })),
      transform: rawQuery,
      query: standard(ProposalQuery),
      response: { 200: standardResponse(ProposalList) }
    }
  )
  .get(
    '/proposals/:proposalId',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseProposalRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const teamService = yield* TeamService
          const proposalService = yield* ProposalService
          const workspaceAccess = yield* WorkspaceAccessService

          const detail = yield* proposalService.get(
            params.proposalId,
            query.revision === undefined ? {} : { revision: query.revision }
          )

          yield* requireProposalVisible(actor, detail.proposal, { proposalService, teamService, workspaceAccess })

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return detail as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ proposalId: Schema.String })),
      transform: rawQuery,
      query: standard(ProposalRevisionQuery),
      response: { 200: standardResponse(ProposalDetail) }
    }
  )
  .get(
    '/proposals/:proposalId/decision',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseProposalRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const teamService = yield* TeamService
          const proposalService = yield* ProposalService
          const workspaceAccess = yield* WorkspaceAccessService
          const detail = yield* proposalService.get(params.proposalId)

          yield* requireProposalVisible(actor, detail.proposal, { proposalService, teamService, workspaceAccess })

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* proposalService.decision(actor, params.proposalId)) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ proposalId: Schema.String })),
      response: { 200: standardResponse(ProposalDecisionView) }
    }
  )
  .post(
    '/proposals/:proposalId/decide',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseProposalRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* (yield* ProposalService).decide(actor, params.proposalId, body)) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ proposalId: Schema.String })),
      body: standard(ProposalDecisionInput),
      response: { 200: standardResponse(ProposalDecisionResult) }
    }
  )
  .get(
    '/proposals/:proposalId/messages',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseProposalRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const teamService = yield* TeamService
          const proposalService = yield* ProposalService
          const workspaceAccess = yield* WorkspaceAccessService
          const detail = yield* proposalService.get(params.proposalId)

          yield* requireProposalVisible(actor, detail.proposal, { proposalService, teamService, workspaceAccess })

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* proposalService.messages(params.proposalId, query)) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ proposalId: Schema.String })),
      transform: rawQuery,
      query: standard(ProposalMessagesQuery),
      response: { 200: standardResponse(ProposalMessagePage) }
    }
  )
  .post(
    '/proposals/:proposalId/replies',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseProposalRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* (yield* ProposalService).reply(actor, params.proposalId, body)) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ proposalId: Schema.String })),
      body: standard(ProposalReplyCreate),
      response: { 200: standardResponse(ProposalMessage) }
    }
  )
  .post(
    '/proposals/:proposalId/approve',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseProposalRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          return yield* (yield* ProposalService).approve(actor, params.proposalId, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ proposalId: Schema.String })),
      body: standard(ProposalApproval),
      response: { 200: standardResponse(Proposal) }
    }
  )
  .post(
    '/proposals/:proposalId/reject',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseProposalRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const proposalService = yield* ProposalService

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* proposalService.reject(actor, params.proposalId, body)) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ proposalId: Schema.String })),
      body: standard(ProposalApplicationInputSchema),
      response: { 200: standardResponse(AppliedProposal) }
    }
  )
  .post(
    '/proposals/:proposalId/apply',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseProposalRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const proposalService = yield* ProposalService
          const detail = yield* proposalService.get(params.proposalId)

          if (
            detail.proposal.target.type === 'model_profile' ||
            detail.proposal.target.type === 'agent_rule' ||
            detail.proposal.target.type === 'classifier'
          ) {
            // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
            return (yield* proposalService.apply(actor, params.proposalId, body)) as never
          }

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* proposalService.applyMission(actor, params.proposalId, body)) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ proposalId: Schema.String })),
      body: standard(ProposalApplicationInputSchema),
      response: { 200: standardResponse(AppliedProposal) }
    }
  )
  .post(
    '/proposals/:proposalId/revert',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseProposalRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const proposalService = yield* ProposalService

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* proposalService.revert(actor, params.proposalId, body)) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ proposalId: Schema.String })),
      body: standard(ProposalApplicationInputSchema),
      response: { 200: standardResponse(AppliedProposal) }
    }
  )
  .get(
    '/visions/:visionId/mission-proposals',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseProposalRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* (yield* ProposalService).listForVision(actor, params.visionId)) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ visionId: Schema.String })),
      response: { 200: standardResponse(MissionProposalList) }
    }
  )
  .post(
    '/visions/:visionId/mission-proposals',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseProposalRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          return yield* (yield* ProposalService).proposeMission(actor, params.visionId, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ visionId: Schema.String })),
      body: standard(MissionProposalDiff),
      response: { 200: standardResponse(Proposal) }
    }
  )
  .post(
    '/visions/:visionId/mission-proposals/:proposalId/revisions',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseProposalRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* (yield* ProposalService).reviseMission(
            actor,
            params.visionId,
            params.proposalId,
            body
          )) as never
        })
      )
    },
    {
      params: standard(Schema.Struct({ visionId: Schema.String, proposalId: Schema.String })),
      body: standard(MissionProposalDiff),
      response: { 200: standardResponse(ProposalRevision) }
    }
  )
