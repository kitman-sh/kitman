import { currentDate } from '@kitman/core/time'
import {
  createId,
  type ContextRelevanceFeedback,
  type ContextRelevanceFeedbackCreate,
  type ContextRelevanceFeedbackCreateResult,
  type ProposalApprovalPolicy,
  type ProposalPayload,
  type ProposalRenderedDiff,
  type ProposalRiskSummary,
  type ProposalTargetRef
} from '@kitman/core'
import { contextFeedback, contextPacks, stepAttempts, workSessions } from '@kitman/db'
import { and, eq } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError, InternalError, NotFoundError, toApiError } from '../http-error'
import { Db } from '../infra/db'
import { ProposalService } from './proposal.service'
import { WorkspaceAccessService } from './workspace-access.service'

interface ContextFeedbackServiceValue {
  readonly record: (
    actor: ActorContext,
    input: ContextRelevanceFeedbackCreate
  ) => Effect.Effect<ContextRelevanceFeedbackCreateResult, Error>
}

export class ContextFeedbackService extends Context.Service<ContextFeedbackService, ContextFeedbackServiceValue>()(
  'ContextFeedbackService'
) {}

type ContextFeedbackRow = typeof contextFeedback.$inferSelect

type ContextPackRow = typeof contextPacks.$inferSelect

const UnsafeFeedbackTextPattern =
  /sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]+|\bBearer\s+[A-Za-z0-9._~+/=-]+|https?:\/\/\S*(?:asset|download|upload|presigned|signed)\S*|diff --git|raw logs?|terminal output|raw transcripts?|source code|file content/i

function delegatedByUserId(actor: ActorContext) {
  return actor.actorType === 'delegated_agent' ? actor.delegatedByUserId : null
}

function toFeedback(row: ContextFeedbackRow): ContextRelevanceFeedback {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    ...(row.teamId === null ? undefined : { teamId: row.teamId }),
    taskId: row.taskId,
    contextPackId: row.contextPackId,
    ...(row.sessionId === null ? undefined : { sessionId: row.sessionId }),
    ...(row.stepAttemptId === null ? undefined : { stepAttemptId: row.stepAttemptId }),
    kind: row.kind,
    ...(row.retrievalRefKind === null ? undefined : { retrievalRefKind: row.retrievalRefKind }),
    ...(row.retrievalRefId === null ? undefined : { retrievalRefId: row.retrievalRefId }),
    content: row.content,
    ...(row.evidence === null ? undefined : { evidence: row.evidence }),
    ...(row.generatedProposalId === null ? undefined : { generatedProposalId: row.generatedProposalId }),
    createdByActorType: row.createdByActorType,
    createdByActorId: row.createdByActorId,
    createdAt: row.createdAt.toISOString()
  }
}

function approvalPolicy(): ProposalApprovalPolicy {
  return {
    mode: 'require_other_team_member',
    requireDifferentApprover: true,
    autonomousAgentApprovalAllowed: false,
    deniedViolationCodes: []
  }
}

function proposalTarget(input: ContextRelevanceFeedbackCreate, contextPack: ContextPackRow): ProposalTargetRef {
  const candidate = input.proposalCandidate

  if (candidate === undefined) return { type: 'context_relevance', scopeType: 'task', scopeId: contextPack.taskId }

  return {
    type: candidate.targetType,
    scopeType: 'task',
    scopeId: contextPack.taskId
  }
}

function assertSafeFeedbackText(input: ContextRelevanceFeedbackCreate) {
  const values = [
    input.content,
    input.evidence,
    input.proposalCandidate?.title,
    input.proposalCandidate?.summary,
    input.proposalCandidate?.suggestedChange
  ]

  if (values.some(value => value !== undefined && UnsafeFeedbackTextPattern.test(value))) {
    throw new BadRequestError(
      'Context feedback must not contain raw provider, code, log, transcript, diff, asset URL, or secret payloads'
    )
  }
}

function proposalPayload(
  feedbackId: string,
  input: ContextRelevanceFeedbackCreate,
  contextPack: ContextPackRow
): ProposalPayload {
  const targetType = input.proposalCandidate?.targetType ?? 'context_relevance'

  return {
    [targetType]: {
      feedbackId,
      contextPackId: contextPack.id,
      taskId: contextPack.taskId,
      kind: input.kind,
      content: input.content,
      ...(input.evidence === undefined ? undefined : { evidence: input.evidence }),
      ...(input.proposalCandidate?.suggestedChange === undefined
        ? undefined
        : { suggestedChange: input.proposalCandidate.suggestedChange })
    }
  }
}

function renderedDiff(feedbackId: string, input: ContextRelevanceFeedbackCreate): ProposalRenderedDiff {
  return {
    format: 'summary',
    title: input.proposalCandidate?.title ?? 'Improve ContextPack relevance',
    summary: input.proposalCandidate?.summary ?? input.content,
    sections: [
      {
        title: 'Feedback-derived context improvement',
        afterSummary: input.proposalCandidate?.suggestedChange ?? input.content,
        risk: 'low'
      }
    ],
    refs: [{ kind: 'context_relevance', id: feedbackId, title: 'Context relevance feedback' }]
  }
}

function riskSummary(input: ContextRelevanceFeedbackCreate): ProposalRiskSummary {
  const level = input.proposalCandidate?.riskLevel ?? 'low'

  return {
    level,
    summary: 'Feedback-derived context proposal candidate.',
    reasons: ['Created from ContextPack relevance feedback.']
  }
}

export const ContextFeedbackServiceLive = Layer.effect(
  ContextFeedbackService,
  Effect.gen(function* () {
    const db = yield* Db
    const workspaceAccess = yield* WorkspaceAccessService
    const proposals = yield* ProposalService

    const findContextPack = (contextPackId: string) =>
      Effect.gen(function* () {
        const [contextPack] = yield* db.select().from(contextPacks).where(eq(contextPacks.id, contextPackId)).limit(1)

        if (!contextPack) return yield* new NotFoundError('ContextPack not found')

        return contextPack
      })

    const requireAccess = (actor: ActorContext, contextPack: ContextPackRow) =>
      workspaceAccess.requireWorkspaceMember(actor, contextPack.workspaceId)

    const validateSessionAndStepAttempt = (contextPack: ContextPackRow, input: ContextRelevanceFeedbackCreate) =>
      Effect.gen(function* () {
        if (input.sessionId !== undefined) {
          const [session] = yield* db
            .select()
            .from(workSessions)
            .where(and(eq(workSessions.id, input.sessionId), eq(workSessions.taskId, contextPack.taskId)))
            .limit(1)

          if (!session) return yield* new NotFoundError('Session not found')
        }

        if (input.stepAttemptId !== undefined) {
          const [attempt] = yield* db
            .select()
            .from(stepAttempts)
            .where(and(eq(stepAttempts.id, input.stepAttemptId), eq(stepAttempts.taskId, contextPack.taskId)))
            .limit(1)

          if (!attempt) return yield* new NotFoundError('StepAttempt not found')
        }
      })

    const createProposal = (
      actor: ActorContext,
      feedbackId: string,
      contextPack: ContextPackRow,
      input: ContextRelevanceFeedbackCreate
    ) =>
      Effect.gen(function* () {
        if (input.proposalCandidate === undefined) return

        return yield* proposals.propose(actor, {
          workspaceId: contextPack.workspaceId,
          ...(contextPack.teamId === null ? undefined : { teamId: contextPack.teamId }),
          taskId: contextPack.taskId,
          target: proposalTarget(input, contextPack),
          title: input.proposalCandidate.title,
          summary: input.proposalCandidate.summary,
          riskLevel: input.proposalCandidate.riskLevel ?? 'low',
          approvalPolicy: approvalPolicy(),
          payload: proposalPayload(feedbackId, input, contextPack),
          renderedDiff: renderedDiff(feedbackId, input),
          riskSummary: riskSummary(input)
        })
      })

    return ContextFeedbackService.of({
      record: (actor, input) =>
        Effect.gen(function* () {
          const contextPack = yield* findContextPack(input.contextPackId)
          yield* requireAccess(actor, contextPack)
          yield* validateSessionAndStepAttempt(contextPack, input)
          yield* Effect.try({
            try: () => assertSafeFeedbackText(input),
            catch: toApiError
          })
          const feedbackId = createId()

          const [inserted] = yield* db
            .insert(contextFeedback)
            .values({
              id: feedbackId,
              workspaceId: contextPack.workspaceId,
              teamId: contextPack.teamId,
              taskId: contextPack.taskId,
              contextPackId: contextPack.id,
              sessionId: input.sessionId ?? null,
              stepAttemptId: input.stepAttemptId ?? null,
              kind: input.kind,
              retrievalRefKind: input.retrievalRefKind ?? null,
              retrievalRefId: input.retrievalRefId ?? null,
              content: input.content,
              evidence: input.evidence ?? null,
              generatedProposalId: null,
              createdByActorType: actor.actorType,
              createdByActorId: actor.actorId,
              delegatedByUserId: delegatedByUserId(actor),
              createdAt: yield* currentDate
            })
            .returning()

          if (!inserted) return yield* new InternalError({ message: 'Context feedback insert did not return a row' })
          const proposal = yield* createProposal(actor, feedbackId, contextPack, input)

          return {
            feedback: toFeedback(inserted),
            ...(proposal === undefined ? undefined : { proposal })
          }
        })
    })
  })
)
