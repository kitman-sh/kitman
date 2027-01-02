import * as Schema from 'effect/Schema'
import * as RuntimeType from './runtime-type'
import { ActorType, Id, Timestamp } from './common'
import { SimilarKind, SimilarMatchedBy } from './similar'

export const ContextPackModes = ['planning', 'implementation', 'debugging', 'review', 'handoff'] as const

export const ContextPackIndexEntryKinds = [
  'task',
  'team',
  'kit',
  'memory',
  'decision',
  'session',
  'session_update',
  'proposal',
  'task_dependency',
  'repo_binding',
  'agent_environment',
  'loop_step'
] as const

export const ContextPackRetrievalRefKinds = [
  'kit',
  'memory',
  'decision',
  'session',
  'session_update',
  'proposal',
  'task_dependency',
  'repo_binding',
  'agent_environment',
  'loop_step'
] as const

export const DefaultContextPackMode = 'implementation' satisfies (typeof ContextPackModes)[number]

export const ContextPackMode = Schema.Union([
  Schema.Literal('planning'),
  Schema.Literal('implementation'),
  Schema.Literal('debugging'),
  Schema.Literal('review'),
  Schema.Literal('handoff')
])

const ContextPackIndexEntryKind = Schema.Literals(ContextPackIndexEntryKinds)

export const ContextPackRetrievalRefKind = Schema.Literals(ContextPackRetrievalRefKinds)

export const ContextPackLaunchBrief = Schema.Struct({
  mode: ContextPackMode,
  taskTitle: Schema.String.check(Schema.isMinLength(1)),
  teamName: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  summary: Schema.String.check(Schema.isMinLength(1))
})

export const ContextPackIndexEntry = Schema.Struct({
  kind: ContextPackIndexEntryKind,
  id: Id,
  title: Schema.String.check(Schema.isMinLength(1)),
  reason: Schema.String.check(Schema.isMinLength(1))
})

export const ContextPackRetrievalRef = Schema.Struct({
  kind: ContextPackRetrievalRefKind,
  id: Id,
  label: Schema.String.check(Schema.isMinLength(1))
})

const ContextPackReadinessEvidence = Schema.Struct({
  scopeAvailable: Schema.Boolean,
  acceptanceCriteriaAvailable: Schema.Boolean,
  dependenciesSatisfied: Schema.Boolean,
  executionPlanAvailable: Schema.Boolean,
  repoBindingAvailable: Schema.Boolean,
  verificationCommands: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))).check(
    Schema.isMaxLength(50)
  ),
  deliveryTargetAvailable: Schema.Boolean
})

export function normalizeContextPackVerificationCommands<InputType>(input: InputType): string[] {
  if (!Array.isArray(input)) return []

  return input
    .filter((command): command is string => RuntimeType.isString(command))
    .map(command => command.trim())
    .filter(command => command.length > 0)
}

export const ContextPackRelatedRef = Schema.Struct({
  kind: SimilarKind,
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  matchedBy: SimilarMatchedBy,
  rank: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
})

export const ContextPackRelatedModes = ['hybrid', 'lexical_only', 'unavailable'] as const

export const ContextPackRelatedMode = Schema.Literals(ContextPackRelatedModes)

export const ContextPackRelevanceSummary = Schema.Struct({
  included: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  omitted: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  notes: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  readiness: Schema.optionalKey(ContextPackReadinessEvidence),
  relatedRefs: Schema.optionalKey(Schema.Array(ContextPackRelatedRef)),
  relatedMode: Schema.optionalKey(ContextPackRelatedMode)
})

export const ContextPackBudget = Schema.Struct({
  maxMarkdownChars: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  markdownChars: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  indexedItemCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  retrievalRefCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
})

export const ContextPack = Schema.Struct({
  contextPackId: Id,
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  taskId: Id,
  mode: ContextPackMode,
  contentMarkdown: Schema.String.check(Schema.isMinLength(1)),
  launchBrief: ContextPackLaunchBrief,
  contextIndex: Schema.Array(ContextPackIndexEntry),
  retrievalRefs: Schema.Array(ContextPackRetrievalRef),
  relevanceSummary: ContextPackRelevanceSummary,
  budget: ContextPackBudget,
  includedKitIds: Schema.Array(Id),
  includedMemoryIds: Schema.Array(Id),
  includedDecisionIds: Schema.Array(Id),
  includedProposalIds: Schema.Array(Id),
  includedSessionIds: Schema.Array(Id),
  createdByActorType: ActorType,
  createdByActorId: Id,
  createdAt: Timestamp
})

export const ContextPackGenerate = Schema.Struct({
  mode: Schema.optionalKey(ContextPackMode)
})

export const ContextPackLatestQuery = Schema.Struct({
  mode: Schema.optionalKey(ContextPackMode)
})

export const ContextPackResult = Schema.Struct({
  contextPackId: Id,
  mode: ContextPackMode,
  contentMarkdown: Schema.String.check(Schema.isMinLength(1)),
  launchBrief: Schema.optionalKey(ContextPackLaunchBrief),
  contextIndex: Schema.optionalKey(Schema.Array(ContextPackIndexEntry)),
  retrievalRefs: Schema.optionalKey(Schema.Array(ContextPackRetrievalRef)),
  relevanceSummary: Schema.optionalKey(ContextPackRelevanceSummary),
  budget: Schema.optionalKey(ContextPackBudget),
  includedDecisionIds: Schema.optionalKey(Schema.Array(Id)),
  includedProposalIds: Schema.optionalKey(Schema.Array(Id))
})

export const ContextPackRetrievalInput = Schema.Struct({
  contextPackId: Id,
  ref: ContextPackRetrievalRef
})

export const ContextPackRetrievedContext = Schema.Struct({
  contextPackId: Id,
  ref: ContextPackRetrievalRef,
  contentMarkdown: Schema.String.check(Schema.isMinLength(1)),
  safety: Schema.Struct({
    rawContentIncluded: Schema.Boolean,
    notes: Schema.Array(Schema.String.check(Schema.isMinLength(1)))
  })
})

export type ContextPackMode = (typeof ContextPackMode)['Type']

type ContextPackIndexEntryKind = (typeof ContextPackIndexEntryKind)['Type']

export type ContextPackRetrievalRefKind = (typeof ContextPackRetrievalRefKind)['Type']

export type ContextPackLaunchBrief = (typeof ContextPackLaunchBrief)['Type']

export type ContextPackIndexEntry = (typeof ContextPackIndexEntry)['Type']

export type ContextPackRetrievalRef = (typeof ContextPackRetrievalRef)['Type']

type ContextPackReadinessEvidence = (typeof ContextPackReadinessEvidence)['Type']

export type ContextPackRelatedRef = (typeof ContextPackRelatedRef)['Type']

export type ContextPackRelatedMode = (typeof ContextPackRelatedMode)['Type']

export type ContextPackRelevanceSummary = (typeof ContextPackRelevanceSummary)['Type']

export type ContextPackBudget = (typeof ContextPackBudget)['Type']

export type ContextPack = (typeof ContextPack)['Type']

export type ContextPackGenerate = (typeof ContextPackGenerate)['Type']

export type ContextPackLatestQuery = (typeof ContextPackLatestQuery)['Type']

export type ContextPackResult = (typeof ContextPackResult)['Type']

export type ContextPackRetrievalInput = (typeof ContextPackRetrievalInput)['Type']

export type ContextPackRetrievedContext = (typeof ContextPackRetrievedContext)['Type']
