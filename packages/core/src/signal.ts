import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import { PriceUsdAttribution } from './model-price'
import { SimilarCallSite, SimilarLexicalReason, SimilarMode } from './similar'

export const SignalSubjectKinds = ['attempt', 'step', 'run', 'task', 'impression'] as const

export const SignalSubjectKind = Schema.Literals(SignalSubjectKinds)

export type SignalSubjectKind = (typeof SignalSubjectKind)['Type']

export const SignalValueKinds = ['number', 'boolean', 'enum', 'unknown'] as const

export const SignalValueKind = Schema.Literals(SignalValueKinds)

export type SignalValueKind = (typeof SignalValueKind)['Type']

export const AttemptSignalNames = [
  'tokens.input',
  'tokens.output',
  'tokens.cache',
  'price.usd',
  'latency.ms',
  'served',
  'failed.reason',
  'holds.hit',
  'finding.fate',
  'finding.raised'
] as const

export const StepSignalNames = ['attempts.to_serve', 'served'] as const

export const RunSignalNames = ['rounds.to_green', 'ci.result', 'alignment.verdict', 'cr.merged', 'cr.reverted'] as const

export const TaskSignalNames = [
  'cr.merged',
  'cr.reverted',
  'rework',
  'classifier.agreement',
  'similar.suggestion_decision'
] as const

export const ImpressionSignalNames = ['similar.click'] as const

/** Closed set of platform Signal names emitted by Kitman (ADR-0145 / KIT-833 / KIT-835 / KIT-895). */
export const SignalNames = [
  'tokens.input',
  'tokens.output',
  'tokens.cache',
  'price.usd',
  'latency.ms',
  'served',
  'failed.reason',
  'holds.hit',
  'finding.fate',
  'finding.raised',
  'attempts.to_serve',
  'rounds.to_green',
  'ci.result',
  'alignment.verdict',
  'cr.merged',
  'cr.reverted',
  'rework',
  'classifier.agreement',
  'similar.click',
  'similar.suggestion_decision'
] as const

export const SignalName = Schema.Literals(SignalNames)

export type SignalName = (typeof SignalName)['Type']

/** Signals that can have a `run` or `task` subject; cannot be grouped by attempt-level dimensions. */
export const RunOrTaskSignalNames = [
  'rounds.to_green',
  'ci.result',
  'alignment.verdict',
  'cr.merged',
  'cr.reverted',
  'rework',
  'classifier.agreement',
  'similar.suggestion_decision'
] as const

export const AttemptOnlyGroupDimensions = ['harness', 'model', 'effort', 'profile'] as const

export const SignalGroupDimensions = [
  'harness',
  'model',
  'effort',
  'profile',
  'agent',
  'arm',
  'loop',
  'classifier',
  'revision',
  'stage',
  'mode'
] as const

export const SignalGroupDimension = Schema.Literals(SignalGroupDimensions)

export type SignalGroupDimension = (typeof SignalGroupDimension)['Type']

export const SignalAttemptFailureReasons = [
  'out_of_quota',
  'rate_limited',
  'login_refused',
  'failed_to_start',
  'harness_error',
  'timed_out',
  'other',
  'unknown'
] as const

export const SignalAttemptFailureReason = Schema.Literals(SignalAttemptFailureReasons)

export type SignalAttemptFailureReason = (typeof SignalAttemptFailureReason)['Type']

const failureReasonRules: readonly {
  readonly reason: Exclude<SignalAttemptFailureReason, 'other' | 'unknown'>
  readonly phrases: readonly string[]
}[] = [
  { reason: 'out_of_quota', phrases: ['is out of quota', 'out_of_quota'] },
  { reason: 'rate_limited', phrases: ['is rate limited', 'rate_limited'] },
  { reason: 'login_refused', phrases: ['had its login refused', 'login_refused'] },
  { reason: 'failed_to_start', phrases: ['failed to start', 'failed_to_start'] },
  { reason: 'harness_error', phrases: ['stopped in its error state', 'harness_error'] },
  { reason: 'timed_out', phrases: ['timed out', 'time budget', 'timed_out'] }
]

/** Classifies a StepAttempt `failureSummary` into a closed failure reason enum. */
export const classifyAttemptFailureReason = (failureSummary: string | null): SignalAttemptFailureReason => {
  if (failureSummary === null) return 'unknown'
  const normalized = failureSummary.trim().toLowerCase()

  if (normalized.length === 0) return 'unknown'

  for (const rule of failureReasonRules)
    if (rule.phrases.some(phrase => normalized.includes(phrase))) return rule.reason

  return 'other'
}

export const SignalSubject = Schema.Struct({
  kind: SignalSubjectKind,
  id: Schema.String.check(Schema.isMinLength(1))
})

export type SignalSubject = (typeof SignalSubject)['Type']

export const SignalValue = Schema.Union([Schema.Finite, Schema.Boolean, Schema.String, Schema.Literal('unknown')])

export type SignalValue = (typeof SignalValue)['Type']

export const ClassifierAgreementAttribution = Schema.Struct({
  kind: Schema.Literal('classifier.agreement'),
  classifierId: Id,
  classifierName: Schema.String.check(Schema.isMinLength(1)),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  stage: Schema.Literals(['static', 'model']),
  mode: Schema.optionalKey(Schema.Literals(['live', 'shadow'])),
  model: Schema.optionalKey(Schema.String),
  inputHash: Schema.optionalKey(Schema.String),
  correctionId: Id,
  experimentId: Schema.optionalKey(Id),
  arm: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

export type ClassifierAgreementAttribution = (typeof ClassifierAgreementAttribution)['Type']

export const SimilarSignalAttribution = Schema.Struct({
  kind: Schema.Literal('similar'),
  callSite: SimilarCallSite,
  impressionId: Schema.optionalKey(Id),
  unitKind: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  unitId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  experimentId: Schema.optionalKey(Id),
  arm: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  assignedMode: Schema.optionalKey(SimilarMode),
  servedMode: Schema.optionalKey(SimilarMode),
  lexicalReason: Schema.optionalKey(SimilarLexicalReason)
})

export type SimilarSignalAttribution = (typeof SimilarSignalAttribution)['Type']

export const SignalAttribution = Schema.Union([
  ClassifierAgreementAttribution,
  SimilarSignalAttribution,
  PriceUsdAttribution
])

export type SignalAttribution = (typeof SignalAttribution)['Type']

/** Collision-free linear-chain key for a `finding.fate` Signal on a raising StepAttempt. */
export const findingFateSignalKey = (reviewLineage: string, findingId: string, raisingAttemptId: string): string =>
  JSON.stringify([reviewLineage, findingId, raisingAttemptId])

/**
 * Collision-free linear-chain key for a `classifier.agreement` Signal on a Task.
 * Scoped to `(classifierId, stage)` so a later correction for the same Task and Classifier
 * supersedes the prior head while preserving the composite `signals_supersedes_fkey` invariant;
 * the exact `correctionId` is stored in `attribution_json.correctionId`.
 */
export const classifierAgreementSignalKey = (classifierId: string, stage: 'static' | 'model'): string =>
  JSON.stringify([classifierId, stage])

export const SignalRecord = Schema.Struct({
  id: Id,
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  subject: SignalSubject,
  name: SignalName,
  valueKind: SignalValueKind,
  value: SignalValue,
  unit: Schema.optionalKey(Schema.String),
  at: Timestamp,
  source: Schema.String.check(Schema.isMinLength(1)),
  key: Schema.String.check(Schema.isMinLength(1)),
  supersedes: Schema.optionalKey(Id),
  attribution: Schema.optionalKey(SignalAttribution)
})

export type SignalRecord = (typeof SignalRecord)['Type']

export const SignalQueryGroupKey = Schema.Struct({
  harness: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.String),
  profile: Schema.optionalKey(Schema.String),
  agent: Schema.optionalKey(Schema.String),
  arm: Schema.optionalKey(Schema.String),
  loop: Schema.optionalKey(Schema.String),
  classifier: Schema.optionalKey(Schema.String),
  revision: Schema.optionalKey(Schema.String),
  stage: Schema.optionalKey(Schema.String),
  mode: Schema.optionalKey(Schema.String)
})

export type SignalQueryGroupKey = (typeof SignalQueryGroupKey)['Type']

export const SignalQueryGroup = Schema.Struct({
  key: SignalQueryGroupKey,
  signal: SignalName,
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  sum: Schema.optionalKey(Schema.Finite),
  mean: Schema.optionalKey(Schema.Finite),
  median: Schema.optionalKey(Schema.Finite),
  p90: Schema.optionalKey(Schema.Finite),
  unknown: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  counts: Schema.optionalKey(Schema.Record(Schema.String, Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))))
})

export type SignalQueryGroup = (typeof SignalQueryGroup)['Type']

export const SignalQueryResult = Schema.Struct({
  since: Timestamp,
  until: Schema.optionalKey(Timestamp),
  agent: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  exact: Schema.optionalKey(Schema.Boolean),
  loop: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  teamId: Schema.optionalKey(Id),
  signals: Schema.Array(SignalName),
  by: Schema.Array(SignalGroupDimension),
  groups: Schema.Array(SignalQueryGroup)
})

export type SignalQueryResult = (typeof SignalQueryResult)['Type']

export const runOrTaskSignalNameSet: ReadonlySet<SignalName> = new Set<SignalName>(RunOrTaskSignalNames)

export const impressionSignalNameSet: ReadonlySet<SignalName> = new Set<SignalName>(ImpressionSignalNames)

export const attemptOnlyGroupDimensionSet: ReadonlySet<SignalGroupDimension> = new Set<SignalGroupDimension>(
  AttemptOnlyGroupDimensions
)
