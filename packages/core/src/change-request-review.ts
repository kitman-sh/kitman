import * as Schema from 'effect/Schema'
import { ActorType, Id, Timestamp } from './common'
import { RunStarted } from './loop'
import { RepoBindingProvider } from './repo-binding'

export const ChangeRequestReviewOutcomes = [
  'approved',
  'changes_requested',
  'commented',
  'needs_human',
  'failed'
] as const

export const ChangeRequestReviewProviderActionKinds = [
  'provider_review',
  'provider_comment',
  'provider_approval',
  'provider_change_request'
] as const

/** What a forge's review state decides, if anything. */
export const forgeReviewOutcome = (state: string | undefined): 'approved' | 'changes_requested' | undefined => {
  if (state === 'approved') return 'approved'

  return state === 'changes_requested' ? 'changes_requested' : undefined
}

/** The provider action a person's decision on the forge is recorded as, in a review with no Kitman reviewer. */
export const forgeReviewActionKinds = {
  approved: 'provider_approval',
  changes_requested: 'provider_change_request'
} as const satisfies Record<'approved' | 'changes_requested', (typeof ChangeRequestReviewProviderActionKinds)[number]>

const ChangeRequestReviewSafeSummaryPattern =
  '^(?!.*(?:```|diff --git|@@|terminal log|raw log|provider payload|provider comment|raw provider|token|secret|password|import |export |function |class |const |let |var |def |select |where |from |fn |=>|sk-|ghp_|glpat-|Bearer |eyJ))[A-Za-z0-9][A-Za-z0-9 .,!?_-]{0,3999}$'

const ChangeRequestReviewSafeMetadataTextPattern =
  '^(?!.*(?:token|secret|password|sk-|ghp_|glpat-|Bearer |eyJ))[A-Za-z0-9][A-Za-z0-9 ._:-]{0,239}$'

const ChangeRequestReviewSafeProviderIdPattern =
  '^(?!.*(?:token|secret|password|sk-|ghp_|glpat-|Bearer |eyJ))[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$'

const ChangeRequestReviewSafeHostPattern = '^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$'

const ChangeRequestReviewSafeUrlPattern =
  '^(?!.*(?:sk-|ghp_|glpat-|Bearer |token|secret|password))[Hh][Tt][Tt][Pp][Ss]?://[^\\s`<>]{1,2040}$'

export const ChangeRequestReviewOutcome = Schema.Literals(ChangeRequestReviewOutcomes)

export const ChangeRequestReviewProviderActionKind = Schema.Literals(ChangeRequestReviewProviderActionKinds)

export const ChangeRequestReviewSafeSummary = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4000),
  Schema.isPattern(new RegExp(ChangeRequestReviewSafeSummaryPattern, 'u'))
)

const ChangeRequestReviewSafeMetadataString = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(240),
  Schema.isPattern(new RegExp(ChangeRequestReviewSafeMetadataTextPattern, 'u'))
)

const ChangeRequestReviewProviderActionMetadata = Schema.Struct({
  providerState: Schema.optionalKey(ChangeRequestReviewSafeMetadataString),
  providerStatus: Schema.optionalKey(ChangeRequestReviewSafeMetadataString),
  positionCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  threadCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  noteCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  actionCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  blocking: Schema.optionalKey(Schema.Boolean),
  resolved: Schema.optionalKey(Schema.Boolean)
})

export const ChangeRequestReviewSafeMetadata = ChangeRequestReviewProviderActionMetadata

const ChangeRequestReviewSafeProviderHost = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(253),
  Schema.isPattern(new RegExp(ChangeRequestReviewSafeHostPattern, 'u'))
)

const ChangeRequestReviewSafeProviderId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(160),
  Schema.isPattern(new RegExp(ChangeRequestReviewSafeProviderIdPattern, 'u'))
)

const ChangeRequestReviewSafeProviderUrl = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(2048),
  Schema.isPattern(new RegExp(ChangeRequestReviewSafeUrlPattern, 'u'))
)

export const ChangeRequestReviewProviderActionRef = Schema.Struct({
  kind: ChangeRequestReviewProviderActionKind,
  provider: RepoBindingProvider,
  host: ChangeRequestReviewSafeProviderHost,
  externalId: ChangeRequestReviewSafeProviderId,
  url: Schema.optionalKey(ChangeRequestReviewSafeProviderUrl),
  submittedAt: Schema.optionalKey(Timestamp),
  metadata: Schema.optionalKey(ChangeRequestReviewProviderActionMetadata)
})

export const ChangeRequestReview = Schema.Struct({
  id: Id,
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  changeRequestId: Id,
  sessionId: Schema.optionalKey(Id),
  stepAttemptId: Schema.optionalKey(Id),
  reviewerActorType: Schema.optionalKey(ActorType),
  reviewerActorId: Schema.optionalKey(Id),
  outcome: ChangeRequestReviewOutcome,
  /** The head revision reviewed; an approval approves only this commit. */
  headCommitSha: Schema.optionalKey(Schema.String),
  /** A person's words, or an agent's summary held to ChangeRequestReviewSafeSummary when it was written. */
  summary: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
  providerActionRefs: Schema.Array(ChangeRequestReviewProviderActionRef).check(Schema.isMaxLength(50)),
  createdAt: Timestamp,
  updatedAt: Timestamp
})

export const ChangeRequestReviewList = Schema.Struct({
  items: Schema.Array(ChangeRequestReview),
  nextCursor: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

export const ChangeRequestReviewDetail = Schema.Struct({
  changeRequestReview: ChangeRequestReview
})

/** A person's words on a settled Run's ChangeRequest. */
export const RunChangesRequest = Schema.Struct({
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
  /** As on `RunStart`, for the next Run. */
  overrideBlockers: Schema.optionalKey(Schema.Boolean)
})

/** The review that recorded them, and the next Run of the Loop that makes them. */
export const RunChangesRequested = Schema.Struct({
  review: ChangeRequestReview,
  next: RunStarted
})

export type RunChangesRequest = (typeof RunChangesRequest)['Type']

export type RunChangesRequested = (typeof RunChangesRequested)['Type']

export type ChangeRequestReviewOutcome = (typeof ChangeRequestReviewOutcome)['Type']

export type ChangeRequestReviewProviderActionKind = (typeof ChangeRequestReviewProviderActionKind)['Type']

export type ChangeRequestReviewSafeSummary = (typeof ChangeRequestReviewSafeSummary)['Type']

type ChangeRequestReviewSafeMetadataString = (typeof ChangeRequestReviewSafeMetadataString)['Type']

type ChangeRequestReviewProviderActionMetadata = (typeof ChangeRequestReviewProviderActionMetadata)['Type']

export type ChangeRequestReviewSafeMetadata = (typeof ChangeRequestReviewSafeMetadata)['Type']

type ChangeRequestReviewSafeProviderHost = (typeof ChangeRequestReviewSafeProviderHost)['Type']

type ChangeRequestReviewSafeProviderId = (typeof ChangeRequestReviewSafeProviderId)['Type']

type ChangeRequestReviewSafeProviderUrl = (typeof ChangeRequestReviewSafeProviderUrl)['Type']

export type ChangeRequestReviewProviderActionRef = (typeof ChangeRequestReviewProviderActionRef)['Type']

export type ChangeRequestReview = (typeof ChangeRequestReview)['Type']

export type ChangeRequestReviewList = (typeof ChangeRequestReviewList)['Type']

export type ChangeRequestReviewDetail = (typeof ChangeRequestReviewDetail)['Type']
