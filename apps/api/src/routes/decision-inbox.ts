import { rawQuery } from '../raw-query'
import * as Schema from 'effect/Schema'
import { Numeric, standard, standardResponse } from '@kitman/core/schema'
import type { CitedProposalAccess, ProgramRunStore } from '@kitman/application'
import { DecisionInboxCount, DecisionInboxDecision, DecisionInboxNeedsYou, DecisionRef } from '@kitman/core'
import type { TaskQueries } from '@kitman/tasks/application'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import type { RunEffect } from '../plugins/effect'
import type { Db } from '../infra/db'
import {
  readDecisionInboxCount,
  readDecisionInboxDecision,
  readDecisionInboxNeedsYou,
  resolveDecisionInboxViewer
} from '../services/decision-inbox.service'
import type { ForgeContentAccess } from '../services/forge-content-access.service'
import type { ProposalService } from '../services/proposal.service'
import type { WorkspaceAccessService } from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type DecisionInboxServices =
  | Db
  | WorkspaceAccessService
  | ProposalService
  | CitedProposalAccess
  | ForgeContentAccess
  | TaskQueries
  | ProgramRunStore

type DecisionInboxRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<DecisionInboxServices>
}

const parseContext = createAuthenticatedRouteContextParser<DecisionInboxRouteContext>()

const WorkspaceParams = Schema.Struct({
  workspaceId: Schema.String.check(Schema.isMinLength(1))
})

const DecisionParams = Schema.Struct({
  workspaceId: Schema.String.check(Schema.isMinLength(1)),
  ref: DecisionRef.fields.ref,
  id: DecisionRef.fields.id
})

const NeedsYouQuery = Schema.Struct({
  limit: Schema.optionalKey(Numeric.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))),
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)))
})

const DecisionQuery = Schema.Struct({
  messagesLimit: Schema.optionalKey(Numeric.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)))
})

export const DecisionInboxRoutes = new Elysia({ tags: ['Decision Inbox'] })
  .get(
    '/workspaces/:workspaceId/decision-inbox/needs-you',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const viewer = yield* resolveDecisionInboxViewer(actor, params.workspaceId)

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* readDecisionInboxNeedsYou(actor, viewer, query)) as never
        })
      )
    },
    {
      params: standard(WorkspaceParams),
      transform: rawQuery,
      query: standard(NeedsYouQuery),
      response: { 200: standardResponse(DecisionInboxNeedsYou) },
      detail: {
        description:
          'Open Questions whose PM turn ended (or that had no PM), Proposals and Mission drafts waiting on you, ranked by held Tasks then age.'
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/decision-inbox/decisions/:ref/:id',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const viewer = yield* resolveDecisionInboxViewer(actor, params.workspaceId)

          // SAFETY: Elysia validates this body against the route's declared response schema; the service type and the schema's static type differ only nominally.
          return (yield* readDecisionInboxDecision(actor, viewer, { ref: params.ref, id: params.id }, query)) as never
        })
      )
    },
    {
      params: standard(DecisionParams),
      transform: rawQuery,
      query: standard(DecisionQuery),
      response: { 200: standardResponse(DecisionInboxDecision) },
      detail: {
        description:
          'Read one decision in full by DecisionRef: its schema, acceptsDrafts, askerWriting, first page of conversation, hand-on reasons, viewer-only pending answer, and held Tasks with projected status.'
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/decision-inbox/count',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const viewer = yield* resolveDecisionInboxViewer(actor, params.workspaceId)

          return yield* readDecisionInboxCount(actor, viewer)
        })
      )
    },
    {
      params: standard(WorkspaceParams),
      response: { 200: standardResponse(DecisionInboxCount) },
      detail: {
        description: 'Exact Needs you count for your rail badge and desktop app.'
      }
    }
  )
