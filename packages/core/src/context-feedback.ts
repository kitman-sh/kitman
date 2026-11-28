import * as Schema from 'effect/Schema'
import { ActorType, Id, Timestamp } from './common'
import { Proposal, ProposalRiskLevel, ProposalSafeString } from './proposal'

const ContextRelevanceFeedbackKinds = [
  'missing_context',
  'irrelevant_context',
  'stale_context',
  'useful_context'
] as const

export const ContextRelevanceFeedbackProposalTargetTypes = [
  'memory',
  'kit',
  'decision',
  'agent_environment_policy',
  'team_context',
  'context_relevance'
] as const

export const ContextRelevanceFeedbackKind = Schema.Literals(ContextRelevanceFeedbackKinds)

const ContextRelevanceFeedbackProposalTargetType = Schema.Literals(ContextRelevanceFeedbackProposalTargetTypes)

const ContextRelevanceFeedbackProposalCandidate = Schema.Struct({
  targetType: ContextRelevanceFeedbackProposalTargetType,
  title: ProposalSafeString,
  summary: ProposalSafeString,
  suggestedChange: ProposalSafeString,
  riskLevel: Schema.optionalKey(ProposalRiskLevel)
})

export const ContextRelevanceFeedbackCreate = Schema.Struct({
  kind: ContextRelevanceFeedbackKind,
  contextPackId: Id,
  sessionId: Schema.optionalKey(Id),
  stepAttemptId: Schema.optionalKey(Id),
  retrievalRefKind: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))),
  retrievalRefId: Schema.optionalKey(Id),
  content: ProposalSafeString,
  evidence: Schema.optionalKey(ProposalSafeString),
  proposalCandidate: Schema.optionalKey(ContextRelevanceFeedbackProposalCandidate)
})

export const ContextRelevanceFeedback = Schema.Struct({
  id: Id,
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  taskId: Id,
  contextPackId: Id,
  sessionId: Schema.optionalKey(Id),
  stepAttemptId: Schema.optionalKey(Id),
  kind: ContextRelevanceFeedbackKind,
  retrievalRefKind: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))),
  retrievalRefId: Schema.optionalKey(Id),
  content: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
  evidence: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000))),
  generatedProposalId: Schema.optionalKey(Id),
  createdByActorType: ActorType,
  createdByActorId: Id,
  createdAt: Timestamp
})

export const ContextRelevanceFeedbackCreateResult = Schema.Struct({
  feedback: ContextRelevanceFeedback,
  proposal: Schema.optionalKey(Proposal)
})

export type ContextRelevanceFeedbackKind = (typeof ContextRelevanceFeedbackKind)['Type']

type ContextRelevanceFeedbackProposalTargetType = (typeof ContextRelevanceFeedbackProposalTargetType)['Type']

type ContextRelevanceFeedbackProposalCandidate = (typeof ContextRelevanceFeedbackProposalCandidate)['Type']

export type ContextRelevanceFeedbackCreate = (typeof ContextRelevanceFeedbackCreate)['Type']

export type ContextRelevanceFeedback = (typeof ContextRelevanceFeedback)['Type']

export type ContextRelevanceFeedbackCreateResult = (typeof ContextRelevanceFeedbackCreateResult)['Type']
