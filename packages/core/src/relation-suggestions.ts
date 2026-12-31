import * as Schema from 'effect/Schema'
import { Id } from './common'
import { PersonsDecision } from './persons-decision'
import { SimilarLexicalReason, SimilarMatchedBy, SimilarMode } from './similar'

export const RelationSuggestionSources = ['similar', 'run'] as const

export const RelationSuggestionSource = Schema.Literals(RelationSuggestionSources)

export type RelationSuggestionSource = (typeof RelationSuggestionSource)['Type']

export const RelationSuggestionVerdicts = ['duplicate_of', 'related', 'distinct'] as const

export const RelationSuggestionVerdict = Schema.Literals(RelationSuggestionVerdicts)

export type RelationSuggestionVerdict = (typeof RelationSuggestionVerdict)['Type']

export const RelationSuggestionStates = ['open', 'accepted', 'dismissed'] as const

export const RelationSuggestionState = Schema.Literals(RelationSuggestionStates)

export type RelationSuggestionState = (typeof RelationSuggestionState)['Type']

export const RelationSuggestionAcceptKinds = ['duplicate', 'related'] as const

export const RelationSuggestionAcceptKind = Schema.Literals(RelationSuggestionAcceptKinds)

export type RelationSuggestionAcceptKind = (typeof RelationSuggestionAcceptKind)['Type']

export const RelationSuggestionDefaultLimit = 20

export const RelationSuggestionMaxLimit = 50

export const RelationSuggestionTeamSummary = Schema.Struct({
  id: Schema.String,
  key: Schema.String,
  name: Schema.String
})

export type RelationSuggestionTeamSummary = (typeof RelationSuggestionTeamSummary)['Type']

export const RelationSuggestionCandidate = Schema.Struct({
  id: Schema.String,
  key: Schema.String,
  title: Schema.String,
  team: RelationSuggestionTeamSummary,
  stateCategory: Schema.String,
  stateName: Schema.String,
  link: Schema.String
})

export type RelationSuggestionCandidate = (typeof RelationSuggestionCandidate)['Type']

export const RelationSuggestionItem = Schema.Struct({
  candidateTaskId: Schema.String,
  candidate: RelationSuggestionCandidate,
  source: RelationSuggestionSource,
  runId: Schema.NullOr(Schema.String),
  step: Schema.NullOr(Schema.String),
  verdict: Schema.NullOr(RelationSuggestionVerdict),
  reason: Schema.NullOr(Schema.String),
  state: RelationSuggestionState,
  matchedBy: Schema.optionalKey(SimilarMatchedBy),
  rank: Schema.optionalKey(Schema.Int)
})

export type RelationSuggestionItem = (typeof RelationSuggestionItem)['Type']

export const RelationSuggestionList = Schema.Struct({
  items: Schema.Array(RelationSuggestionItem),
  mode: Schema.optionalKey(SimilarMode),
  lexicalReason: Schema.optionalKey(SimilarLexicalReason),
  impressionId: Schema.optionalKey(Id)
})

export type RelationSuggestionList = (typeof RelationSuggestionList)['Type']

export const RelationSuggestionRecord = Schema.Struct({
  id: Schema.String,
  workspaceId: Schema.String,
  taskId: Schema.String,
  candidateTaskId: Schema.String,
  source: RelationSuggestionSource,
  runId: Schema.NullOr(Schema.String),
  step: Schema.NullOr(Schema.String),
  verdict: Schema.NullOr(RelationSuggestionVerdict),
  reason: Schema.NullOr(Schema.String),
  state: RelationSuggestionState,
  decidedBy: Schema.NullOr(Schema.String),
  decidedAt: Schema.NullOr(Schema.String),
  impressionId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String
})

export type RelationSuggestionRecord = (typeof RelationSuggestionRecord)['Type']

export const RelationSuggestionAcceptInput = Schema.Struct({
  kind: RelationSuggestionAcceptKind,
  impressionId: Schema.optionalKey(Id),
  ...PersonsDecision.fields
})

export type RelationSuggestionAcceptInput = (typeof RelationSuggestionAcceptInput)['Type']

export const RelationSuggestionDismissInput = Schema.Struct({
  impressionId: Schema.optionalKey(Id),
  ...PersonsDecision.fields
})

export type RelationSuggestionDismissInput = (typeof RelationSuggestionDismissInput)['Type']

export const RelationSuggestionAcceptResult = Schema.Struct({
  suggestion: RelationSuggestionRecord,
  relation: Schema.Struct({
    id: Schema.String,
    kind: RelationSuggestionAcceptKind,
    taskId: Schema.String,
    relatedTaskId: Schema.String
  })
})

export type RelationSuggestionAcceptResult = (typeof RelationSuggestionAcceptResult)['Type']

export const RelationSuggestionListQuery = Schema.Struct({
  limit: Schema.optionalKey(
    Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: RelationSuggestionMaxLimit }))
  )
})

export type RelationSuggestionListQuery = (typeof RelationSuggestionListQuery)['Type']

/** One candidate judgement passed to the `suggestRelations` host step. */
export const SuggestRelationEntry = Schema.Struct({
  candidateTaskId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  verdict: RelationSuggestionVerdict,
  reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_000))
})

export type SuggestRelationEntry = (typeof SuggestRelationEntry)['Type']

/** Request for the `suggestRelations` host step. */
export const SuggestRelationsRequest = Schema.Struct({
  taskId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  suggestions: Schema.Array(SuggestRelationEntry)
})

export type SuggestRelationsRequest = (typeof SuggestRelationsRequest)['Type']

/** One stored suggestion entry returned by `suggestRelations` (reflects preserved state/fields if already decided). */
export const SuggestRelationResultEntry = Schema.Struct({
  candidateTaskId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  verdict: Schema.NullOr(RelationSuggestionVerdict),
  reason: Schema.NullOr(Schema.String),
  state: RelationSuggestionState
})

export type SuggestRelationResultEntry = (typeof SuggestRelationResultEntry)['Type']

/** Result returned by the `suggestRelations` host step. */
export const SuggestRelationsResult = Schema.Struct({
  suggestions: Schema.Array(SuggestRelationResultEntry)
})

export type SuggestRelationsResult = (typeof SuggestRelationsResult)['Type']
