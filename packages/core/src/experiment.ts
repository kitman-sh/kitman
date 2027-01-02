import * as Schema from 'effect/Schema'
import * as RuntimeType from './runtime-type'
import {
  AgentRuleAgentMatch,
  AgentRuleFactPredicate,
  AgentRuleIdentifier,
  AgentRuleSet,
  AgentRuleSetInput,
  applyAgentRuleInstructionPatches,
  applyAgentRuleSkillsPatch,
  type ExpandedModelProfileRef,
  type ResolvedRuleCandidate
} from './agent-rule'
import { Id, Timestamp } from './common'
import {
  DefaultExperimentErrorRate,
  ExperimentErrorRate,
  ExperimentErrorRateHelp,
  isValidExperimentErrorRate
} from './error-rate'
import {
  ExperimentConcludedReason,
  ExperimentGuardrail,
  ExperimentShares,
  ExperimentVeto,
  ExperimentVerdictSummary
} from './experiment-verdict'
import { AgentEfforts, matchesAgentFamily, type AgentEffort } from './loop-layers'
import {
  antigravityRejectsEffort,
  ModelProfileHarness,
  ModelProfileName,
  ModelProfileOwner,
  type ModelProfile
} from './model-profile'
import { SimilarLexicalReason, SimilarMode } from './similar'

/** The Owner of an Experiment: the Workspace, or one of its Teams. */
export const ExperimentOwner = ModelProfileOwner

export type ExperimentOwner = ModelProfileOwner

export const ExperimentDesigns = ['replay', 'paired', 'shadow', 'split', 'canary', 'bandit'] as const

export const ExperimentDesign = Schema.Literals(ExperimentDesigns)

export type ExperimentDesign = (typeof ExperimentDesign)['Type']

export const ExperimentUnits = ['step', 'run', 'task', 'person'] as const

export const ExperimentUnit = Schema.Literals(ExperimentUnits)

export type ExperimentUnit = (typeof ExperimentUnit)['Type']

export const ExperimentStatuses = ['draft', 'running', 'stopped', 'concluded'] as const

export const ExperimentStatus = Schema.Literals(ExperimentStatuses)

export type ExperimentStatus = (typeof ExperimentStatus)['Type']

export const ExperimentStops = ['auto'] as const

export const ExperimentStop = Schema.Literal('auto')

export type ExperimentStop = (typeof ExperimentStop)['Type']

export const ExperimentQualityMeasures = ['finding_fates'] as const

export const ExperimentQualityMeasure = Schema.Literals(ExperimentQualityMeasures)

export type ExperimentQualityMeasure = (typeof ExperimentQualityMeasure)['Type']

export const ExperimentRevisionActions = [
  'created',
  'updated',
  'started',
  'advanced',
  'vetoed',
  'stopped',
  'concluded',
  'deleted'
] as const

export const ExperimentRevisionAction = Schema.Literals(ExperimentRevisionActions)

export type ExperimentRevisionAction = (typeof ExperimentRevisionAction)['Type']

export const ExperimentArmRoles = ['live_not_arm', 'baseline_live', 'side', 'live_arm'] as const

export const ExperimentArmRole = Schema.Literals(ExperimentArmRoles)

export type ExperimentArmRole = (typeof ExperimentArmRole)['Type']

export const ExperimentArmUnavailableReason = Schema.Literal('arm_unavailable')

export type ExperimentArmUnavailableReason = (typeof ExperimentArmUnavailableReason)['Type']

export { DefaultExperimentErrorRate, ExperimentErrorRate, ExperimentErrorRateHelp, isValidExperimentErrorRate }

/** Non-empty name for an Experiment. */
export const ExperimentName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160))

export type ExperimentName = (typeof ExperimentName)['Type']

/** Non-empty name for an Experiment arm. */
export const ExperimentArmName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))

export type ExperimentArmName = (typeof ExperimentArmName)['Type']

/** Signal name in an Experiment's `measure.signals`. */
export const ExperimentSignalName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))

export type ExperimentSignalName = (typeof ExperimentSignalName)['Type']

/**
 * Experiment match (ADR-0145).
 * When `exact` is true, `agent` matches only that exact Agent id rather than its extends chain.
 */
export const ExperimentMatch = Schema.Struct({
  agent: Schema.optionalKey(AgentRuleAgentMatch),
  exact: Schema.optionalKey(Schema.Boolean),
  role: Schema.optionalKey(AgentRuleIdentifier),
  loop: Schema.optionalKey(AgentRuleIdentifier),
  facts: Schema.optionalKey(AgentRuleFactPredicate)
})

export type ExperimentMatch = (typeof ExperimentMatch)['Type']

/** Whether a Classifier's model stage receives few-shot tagged neighbour examples. */
export const ExperimentNeighbourExamples = Schema.Literals(['on', 'off'])

export type ExperimentNeighbourExamples = (typeof ExperimentNeighbourExamples)['Type']

/** Prefix used in `Experiment.match.agent` for Classifier shadow agreement Experiments. */
export const ClassifierAgreementAgentPrefix = 'classifier-agreement:'

/** Builds the synthetic `match.agent` key scoping a shadow agreement Experiment to one Classifier. */
export const classifierAgreementExperimentAgent = (classifierId: string): string =>
  `${ClassifierAgreementAgentPrefix}${classifierId}`

/** Extracts the Classifier id from a shadow agreement Experiment's `match`, or `undefined`. */
export const parseClassifierAgreementExperimentId = (match: ExperimentMatch): string | undefined => {
  if (!RuntimeType.isString(match.agent) || !match.agent.startsWith(ClassifierAgreementAgentPrefix)) return undefined

  const id = match.agent.slice(ClassifierAgreementAgentPrefix.length)

  return id.length > 0 ? id : undefined
}

/** Returns true when an Experiment measures a Classifier shadow model stage's `classifier.agreement` net score. */
export const isClassifierAgreementExperiment = (experiment: {
  readonly match: ExperimentMatch
  readonly measure: ExperimentMeasure
}): boolean =>
  parseClassifierAgreementExperimentId(experiment.match) !== undefined &&
  experiment.measure.signals.includes('classifier.agreement')

/** Arm patch selecting a Classifier revision and/or neighbour examples mode instead of Agent Rule fields. */
export const ExperimentClassifierArmSet = Schema.Struct({
  classifierRevision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  neighbourExamples: Schema.optionalKey(ExperimentNeighbourExamples)
}).check(
  Schema.makeFilter(set => set.classifierRevision !== undefined || set.neighbourExamples !== undefined, {
    expected: 'a classifierRevision or neighbourExamples patch'
  })
)

export type ExperimentClassifierArmSet = (typeof ExperimentClassifierArmSet)['Type']

/** Arm patch selecting the retrieval mode (`hybrid` or `lexical_only`) for `similar()`. */
export const ExperimentSimilarArmSet = Schema.Struct({
  mode: SimilarMode
})

export type ExperimentSimilarArmSet = (typeof ExperimentSimilarArmSet)['Type']

/** Input `set` for an Experiment arm: a Classifier arm patch, a `similar()` mode patch, or an Agent Rule `set`. */
export const ExperimentArmSetInput = Schema.Union([
  ExperimentClassifierArmSet,
  ExperimentSimilarArmSet,
  AgentRuleSetInput
])

export type ExperimentArmSetInput = (typeof ExperimentArmSetInput)['Type']

/** Stored `set` for an Experiment arm: a Classifier arm patch, a `similar()` mode patch, or a validated Agent Rule `set`. */
export const ExperimentArmSet = Schema.Union([ExperimentClassifierArmSet, ExperimentSimilarArmSet, AgentRuleSet])

export type ExperimentArmSet = (typeof ExperimentArmSet)['Type']

/** Returns true when an arm's `set` patches a Classifier (`classifierRevision` or `neighbourExamples`). */
export const isClassifierArmSet = (set: ExperimentArmSet | ExperimentArmSetInput): set is ExperimentClassifierArmSet =>
  ('classifierRevision' in set && set.classifierRevision !== undefined) ||
  ('neighbourExamples' in set && set.neighbourExamples !== undefined)

/** Returns true when an arm's `set` patches `similar()` retrieval mode (`hybrid` or `lexical_only`). */
export const isSimilarArmSet = (set: ExperimentArmSet | ExperimentArmSetInput): set is ExperimentSimilarArmSet =>
  'mode' in set && set.mode !== undefined

type ExperimentArmPatchKind = 'classifier' | 'similar' | 'agent_rule'

const experimentArmPatchKind = (set: ExperimentArmSet | ExperimentArmSetInput): ExperimentArmPatchKind => {
  if (isClassifierArmSet(set)) return 'classifier'

  if (isSimilarArmSet(set)) return 'similar'

  return 'agent_rule'
}

/** Returns an error message when arms mix different patch kinds (`classifier`, `similar`, `agent_rule`). */
export const validateExperimentArmKinds = (
  arms: readonly (ExperimentArm | ExperimentArmInput)[]
): string | undefined => {
  const firstArm = arms[0]

  if (firstArm === undefined) return undefined

  const expectedKind = experimentArmPatchKind(firstArm.set)

  for (const arm of arms.slice(1)) {
    const armKind = experimentArmPatchKind(arm.set)

    if (armKind !== expectedKind) {
      return `All arms in an Experiment must use the same patch kind (got "${expectedKind}" on "${firstArm.name}" and "${armKind}" on "${arm.name}").`
    }
  }

  return undefined
}

/** Returns an error message when a `similar()` mode Experiment uses a unit other than `person` or `task`. */
export const validateSimilarExperimentUnit = (
  arms: readonly (ExperimentArm | ExperimentArmInput)[],
  unit: ExperimentUnit
): string | undefined => {
  if (arms.length > 0 && arms.every(arm => isSimilarArmSet(arm.set)) && unit !== 'person' && unit !== 'task') {
    return `Similar mode Experiments only support unit "person" or "task" (got "${unit}").`
  }

  return undefined
}

/** Snapshot of a Model Profile revision pinned onto an Experiment arm when the Experiment starts. */
export const ExperimentPinnedProfile = Schema.Struct({
  name: ModelProfileName,
  profileId: Id,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  owner: ModelProfileOwner,
  harness: ModelProfileHarness,
  model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  effort: Schema.optionalKey(Schema.Literals(AgentEfforts)),
  contextWindow: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)))
})

export type ExperimentPinnedProfile = (typeof ExperimentPinnedProfile)['Type']

/** Input arm when creating or updating a draft Experiment. */
export const ExperimentArmInput = Schema.Struct({
  name: ExperimentArmName,
  set: ExperimentArmSetInput
})

export type ExperimentArmInput = (typeof ExperimentArmInput)['Type']

/** Stored arm on an Experiment (with `pinnedProfiles` populated when `start` runs). */
export const ExperimentArm = Schema.Struct({
  name: ExperimentArmName,
  set: ExperimentArmSet,
  pinnedProfiles: Schema.optionalKey(Schema.Array(ExperimentPinnedProfile))
})

export type ExperimentArm = (typeof ExperimentArm)['Type']

/** Measures tracked by an Experiment. */
export const ExperimentMeasure = Schema.Struct({
  signals: Schema.Array(ExperimentSignalName),
  quality: Schema.optionalKey(ExperimentQualityMeasure)
})

export type ExperimentMeasure = (typeof ExperimentMeasure)['Type']

/** Computes the Bonferroni split `perInterval = errorRate / (m * k)` used by verdicts. */
export const experimentPerIntervalErrorRate = (experiment: {
  readonly errorRate: number
  readonly measure: ExperimentMeasure
  readonly arms: readonly unknown[]
}): number | null => {
  const m = experiment.measure.signals.length + (experiment.measure.quality === undefined ? 0 : 1)
  const k = Math.max(0, experiment.arms.length - 1)
  const denom = m * k

  return denom === 0 ? null : experiment.errorRate / denom
}

/** Window and sample cap for a Replay Experiment (`design: 'replay'`). There is no default `limit`. */
export const ReplaySample = Schema.Struct({
  since: Timestamp,
  until: Schema.optionalKey(Timestamp),
  limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
})

export type ReplaySample = (typeof ReplaySample)['Type']

export const ReplaySkipReasons = [
  'no_record',
  'no_output',
  'no_launch',
  'no_pinned_head',
  'kit_version_gone',
  'not_readable',
  'repo_gone',
  'commit_gone'
] as const

export const ReplaySkipReason = Schema.Literals(ReplaySkipReasons)

export type ReplaySkipReason = (typeof ReplaySkipReason)['Type']

/** Per-arm completion progress shown for a Replay Experiment. */
export const ReplayArmProgress = Schema.Struct({
  arm: ExperimentArmName,
  done: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  total: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
})

export type ReplayArmProgress = (typeof ReplayArmProgress)['Type']

/** Count of Replay attempts skipped for a given reason. */
export const ReplaySkipCount = Schema.Struct({
  reason: ReplaySkipReason,
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
})

export type ReplaySkipCount = (typeof ReplaySkipCount)['Type']

/** Progress summary returned on `experiments.show` for Replay Experiments. */
export const ReplayProgress = Schema.Struct({
  arms: Schema.Array(ReplayArmProgress),
  skips: Schema.Array(ReplaySkipCount)
})

export type ReplayProgress = (typeof ReplayProgress)['Type']

export const ExperimentPairElementStatuses = ['open', 'complete', 'incomplete', 'arm_unavailable', 'skipped'] as const

export const ExperimentPairElementStatus = Schema.Literals(ExperimentPairElementStatuses)

export type ExperimentPairElementStatus = (typeof ExperimentPairElementStatus)['Type']

export const ExperimentPairSkipReasons = [
  'arm_unavailable',
  'no_launch',
  'no_pinned_head',
  'kit_version_gone',
  'not_readable',
  'repo_gone',
  'commit_gone'
] as const

export const ExperimentPairSkipReason = Schema.Literals(ExperimentPairSkipReasons)

export type ExperimentPairSkipReason = (typeof ExperimentPairSkipReason)['Type']

/** Count of paired/shadow pair elements excluded or skipped for a given reason. */
export const ExperimentPairSkipCount = Schema.Struct({
  reason: ExperimentPairSkipReason,
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
})

export type ExperimentPairSkipCount = (typeof ExperimentPairSkipCount)['Type']

/** Pair-element progress and exclusion counts returned on `experiments.show` for paired/shadow Experiments. */
export const ExperimentPairProgress = Schema.Struct({
  open: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  complete: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  incomplete: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  armUnavailable: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  skipped: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  skips: Schema.Array(ExperimentPairSkipCount)
})

export type ExperimentPairProgress = (typeof ExperimentPairProgress)['Type']

/** Tracked pair element for a live StepAttempt matched by a paired or shadow Experiment (KIT-840). */
export const ExperimentPairElement = Schema.Struct({
  id: Id,
  experimentId: Id,
  owner: ExperimentOwner,
  runId: Id,
  liveStepAttemptId: Id,
  pairElementId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  design: Schema.Literals(['paired', 'shadow']),
  pinnedCommitSha: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
  status: ExperimentPairElementStatus,
  skipReason: Schema.optionalKey(ExperimentPairSkipReason),
  liveArmUnavailable: Schema.Boolean,
  liveHasOutput: Schema.Boolean,
  expectedArms: Schema.Array(ExperimentArmName),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  completedAt: Schema.optionalKey(Timestamp)
})

export type ExperimentPairElement = (typeof ExperimentPairElement)['Type']

/** Validates a Replay Experiment sample window and explicit `limit`. */
export const validateReplayExperimentSample = (
  design: ExperimentDesign,
  sample: ReplaySample | undefined
): string | undefined => {
  if (sample === undefined) return undefined

  if (design !== 'replay') return `sample is only allowed when design is "replay" (got "${design}").`

  if (!Number.isInteger(sample.limit) || sample.limit < 1)
    return 'sample.limit must be an integer greater than or equal to 1.'

  const sinceMs = Date.parse(sample.since)

  if (!Number.isFinite(sinceMs)) return 'sample.since must be a valid ISO timestamp.'

  if (sample.until !== undefined) {
    const untilMs = Date.parse(sample.until)

    if (!Number.isFinite(untilMs)) return 'sample.until must be a valid ISO timestamp.'

    if (untilMs < sinceMs) return 'sample.until must be greater than or equal to sample.since.'
  }

  return undefined
}

/** Integer percent steps (1..100, strictly increasing) for a canary Experiment's challenger arm. */
export const ExperimentCanarySteps = Schema.Array(
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))
).check(Schema.isMinLength(1))

export type ExperimentCanarySteps = (typeof ExperimentCanarySteps)['Type']

export { ExperimentGuardrail, ExperimentShares, ExperimentVeto }

/** Returns true when a split or canary Experiment uses agent-rule arms and requires shares/steps and guardrails. */
export const requiresExperimentTrafficConfig = (
  design: ExperimentDesign,
  arms: readonly (ExperimentArm | ExperimentArmInput)[]
): boolean => {
  if (design !== 'split' && design !== 'canary') return false

  if (
    arms.length > 0 &&
    (arms.every(arm => isSimilarArmSet(arm.set)) || arms.every(arm => isClassifierArmSet(arm.set)))
  )
    return false

  return true
}

/** Validates `shares` for a `split` Experiment: every declared arm present, integer >= 1, summing to 100. */
export const validateExperimentShares = (
  design: ExperimentDesign,
  arms: readonly (ExperimentArm | ExperimentArmInput)[],
  shares: ExperimentShares | undefined,
  required = requiresExperimentTrafficConfig(design, arms)
): string | undefined => {
  if (shares === undefined) {
    return design === 'split' && required
      ? 'shares is required when design is "split" (every arm present, integer >= 1, summing to 100).'
      : undefined
  }

  if (design !== 'split') return `shares is only allowed when design is "split" (got "${design}").`

  const armNames = new Set(arms.map(arm => arm.name))
  const shareKeys = Object.keys(shares)

  for (const name of armNames) {
    if (!Object.prototype.hasOwnProperty.call(shares, name)) {
      return `shares is missing arm "${name}".`
    }
  }

  for (const key of shareKeys) {
    if (!armNames.has(key)) {
      return `shares contains unknown arm "${key}".`
    }
  }

  let total = 0

  for (const name of armNames) {
    const value = shares[name]

    if (value === undefined || !Number.isInteger(value) || value < 1) {
      return `shares["${name}"] must be an integer percent >= 1 (got ${String(value)}).`
    }

    total += value
  }

  if (total !== 100) return `shares must sum to 100 (got ${total}).`

  return undefined
}

/** Validates `steps` and two-arm constraint for a `canary` Experiment. */
export const validateExperimentCanarySteps = (
  design: ExperimentDesign,
  arms: readonly (ExperimentArm | ExperimentArmInput)[],
  steps: readonly number[] | undefined,
  required = requiresExperimentTrafficConfig(design, arms)
): string | undefined => {
  if (steps === undefined) {
    if (design === 'canary' && required) {
      if (arms.length !== 2) return `Canary Experiments require exactly 2 arms (got ${arms.length}).`

      return 'steps is required when design is "canary" (non-empty strictly increasing integer percents in [1, 100]).'
    }

    return undefined
  }

  if (design !== 'canary') return `steps is only allowed when design is "canary" (got "${design}").`

  if (arms.length !== 2) return `Canary Experiments require exactly 2 arms (got ${arms.length}).`

  if (steps.length === 0) return 'steps must be a non-empty array of integer percents in [1, 100].'

  let previous = 0

  for (let i = 0; i < steps.length; i++) {
    const value = steps[i]

    if (value === undefined || !Number.isInteger(value) || value < 1 || value > 100) {
      return `steps[${i}] must be an integer percent in [1, 100] (got ${String(value)}).`
    }

    if (i > 0 && value <= previous) {
      return `steps must be strictly increasing (steps[${i}] = ${value} <= steps[${i - 1}] = ${previous}).`
    }

    previous = value
  }

  return undefined
}

const allowedNumericGuardrailSignals = new Set<string>([
  'tokens.input',
  'tokens.output',
  'tokens.cache',
  'latency.ms',
  'attempts.to_serve',
  'holds.hit'
])

/** Returns the guardrail value kind (`boolean` or `numeric`) for supported attempt/Step Signals, or `undefined`. */
export const experimentGuardrailSignalKind = (signal: string): 'boolean' | 'numeric' | undefined => {
  if (signal === 'served') return 'boolean'

  if (allowedNumericGuardrailSignals.has(signal)) return 'numeric'

  return undefined
}

/** Validates a single guardrail entry (`signal` and `margin`). */
export const validateExperimentGuardrail = (guardrail: {
  readonly signal: string
  readonly margin?: number | undefined
}): string | undefined => {
  if (guardrail.signal === 'price.usd') {
    return 'Guardrail signal "price.usd" is not available before price tracking (s4-prices).'
  }

  if (guardrail.signal === 'failed.reason') {
    return 'Guardrail signal "failed.reason" is an enum Signal and cannot be used; use "served".'
  }

  if (guardrail.signal === 'finding.fate') {
    return 'Guardrail signal "finding.fate" is an enum Signal and cannot be used.'
  }

  const kind = experimentGuardrailSignalKind(guardrail.signal)

  if (kind === undefined) {
    return `Guardrail signal "${guardrail.signal}" must be a numeric or boolean attempt or Step Signal with a known direction (such as served, latency.ms, attempts.to_serve, holds.hit, tokens.input, tokens.output, or tokens.cache).`
  }

  if (guardrail.margin === undefined || !Number.isFinite(guardrail.margin)) {
    return `Guardrail "${guardrail.signal}" requires a finite numeric margin.`
  }

  if (kind === 'boolean') {
    if (guardrail.margin < 0 || guardrail.margin >= 1) {
      return `Guardrail "${guardrail.signal}" margin must be in [0, 1) (got ${guardrail.margin}).`
    }
  } else if (guardrail.margin < 0 || guardrail.margin >= 0.5) {
    return `Guardrail "${guardrail.signal}" margin must be in [0, 0.5) (got ${guardrail.margin}).`
  }

  return undefined
}

/** Validates `guardrails` for an Experiment (required with >= 1 entry on split/canary agent-rule Experiments). */
export const validateExperimentGuardrails = (
  design: ExperimentDesign,
  arms: readonly (ExperimentArm | ExperimentArmInput)[],
  guardrails: readonly { readonly signal: string; readonly margin?: number | undefined }[] | undefined,
  required = requiresExperimentTrafficConfig(design, arms)
): string | undefined => {
  if (guardrails === undefined) {
    return required ? 'guardrails is required for split and canary Experiments (at least one entry).' : undefined
  }

  if (guardrails.length === 0) return 'guardrails must contain at least one entry.'

  const seen = new Set<string>()

  for (const guardrail of guardrails) {
    if (seen.has(guardrail.signal)) {
      return `Duplicate guardrail signal "${guardrail.signal}".`
    }

    seen.add(guardrail.signal)

    const error = validateExperimentGuardrail(guardrail)

    if (error !== undefined) return error
  }

  return undefined
}

/** Validates that `measure.quality` is not used on live-traffic `split` or `canary` Experiments. */
export const validateExperimentMeasureForDesign = (
  design: ExperimentDesign,
  measure: ExperimentMeasure
): string | undefined => {
  if ((design === 'split' || design === 'canary') && measure.quality !== undefined) {
    return `measure.quality ("${measure.quality}") is not yet supported for "${design}" Experiments because live-traffic finding_fates requires paired finding evaluations.`
  }

  return undefined
}

/** Validates shares, canary steps, and guardrails together. */
export const validateExperimentTrafficConfig = (input: {
  readonly design: ExperimentDesign
  readonly arms: readonly (ExperimentArm | ExperimentArmInput)[]
  readonly shares?: ExperimentShares | undefined
  readonly steps?: readonly number[] | undefined
  readonly guardrails?: readonly { readonly signal: string; readonly margin?: number | undefined }[] | undefined
}): string | undefined => {
  const required = requiresExperimentTrafficConfig(input.design, input.arms)

  return (
    validateExperimentShares(input.design, input.arms, input.shares, required) ??
    validateExperimentCanarySteps(input.design, input.arms, input.steps, required) ??
    validateExperimentGuardrails(input.design, input.arms, input.guardrails, required)
  )
}

/** Returns the current `{ [arm]: percent }` shares for a split or canary Experiment. */
export const experimentCurrentShares = (experiment: {
  readonly design: ExperimentDesign
  readonly arms: readonly Pick<ExperimentArm, 'name'>[]
  readonly baseline: string
  readonly shares?: ExperimentShares | undefined
  readonly steps?: readonly number[] | undefined
  readonly currentStepIndex?: number | undefined
}): ExperimentShares | undefined => {
  if (experiment.design === 'split') return experiment.shares

  if (experiment.design === 'canary') {
    if (experiment.steps === undefined || experiment.steps.length === 0) return undefined

    const challenger = experiment.arms.find(arm => arm.name !== experiment.baseline)

    if (challenger === undefined) return undefined

    const index = Math.min(Math.max(0, experiment.currentStepIndex ?? 0), experiment.steps.length - 1)
    const challengerShare = experiment.steps[index]

    if (challengerShare === undefined) return undefined

    return {
      [experiment.baseline]: 100 - challengerShare,
      [challenger.name]: challengerShare
    }
  }

  return undefined
}

/** An Experiment owned by a Workspace or Team, with immutable revisions (ADR-0145). */
export const Experiment = Schema.Struct({
  id: Id,
  owner: ExperimentOwner,
  name: ExperimentName,
  match: ExperimentMatch,
  arms: Schema.Array(ExperimentArm).check(Schema.isMinLength(2)),
  baseline: ExperimentArmName,
  design: ExperimentDesign,
  shares: Schema.optionalKey(ExperimentShares),
  steps: Schema.optionalKey(ExperimentCanarySteps),
  currentStepIndex: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  guardrails: Schema.optionalKey(Schema.Array(ExperimentGuardrail).check(Schema.isMinLength(1))),
  veto: Schema.optionalKey(ExperimentVeto),
  sample: Schema.optionalKey(ReplaySample),
  unit: ExperimentUnit,
  measure: ExperimentMeasure,
  errorRate: ExperimentErrorRate,
  stop: ExperimentStop,
  status: ExperimentStatus,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  startedAt: Schema.optionalKey(Timestamp),
  stoppedAt: Schema.optionalKey(Timestamp),
  aaFloor: Schema.optionalKey(Schema.Finite),
  aaExperimentId: Schema.optionalKey(Id),
  aaErrorRate: Schema.optionalKey(ExperimentErrorRate),
  concludedReason: Schema.optionalKey(ExperimentConcludedReason),
  sampleDrawnAt: Schema.optionalKey(Timestamp),
  createdBy: Id,
  createdAt: Timestamp,
  updatedAt: Timestamp
})

export type Experiment = (typeof Experiment)['Type']

/** Served-mode breakdown entry reported alongside a `similar()` Experiment so fallback rates sit beside the verdict. */
export const ExperimentServedModeCount = Schema.Struct({
  arm: ExperimentArmName,
  assignedMode: SimilarMode,
  servedMode: SimilarMode,
  lexicalReason: Schema.optionalKey(SimilarLexicalReason),
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
})

export type ExperimentServedModeCount = (typeof ExperimentServedModeCount)['Type']

/** Returned by `experiments.show`: the Experiment together with its Bonferroni `perInterval` error rate, optional served-mode counts, optional replay progress, and optional paired/shadow pair counts. */
export const ExperimentShow = Schema.Struct({
  ...Experiment.fields,
  perInterval: Schema.NullOr(Schema.Finite),
  servedModes: Schema.optionalKey(Schema.Array(ExperimentServedModeCount)),
  replay: Schema.optionalKey(ReplayProgress),
  pairs: Schema.optionalKey(ExperimentPairProgress),
  verdicts: Schema.optionalKey(ExperimentVerdictSummary)
})

export type ExperimentShow = (typeof ExperimentShow)['Type']

/** Immutable revision written for every lifecycle change of an Experiment. */
export const ExperimentRevision = Schema.Struct({
  id: Id,
  experimentId: Id,
  owner: ExperimentOwner,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  action: ExperimentRevisionAction,
  name: ExperimentName,
  match: ExperimentMatch,
  arms: Schema.Array(ExperimentArm).check(Schema.isMinLength(2)),
  baseline: ExperimentArmName,
  design: ExperimentDesign,
  shares: Schema.optionalKey(ExperimentShares),
  steps: Schema.optionalKey(ExperimentCanarySteps),
  currentStepIndex: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  guardrails: Schema.optionalKey(Schema.Array(ExperimentGuardrail).check(Schema.isMinLength(1))),
  veto: Schema.optionalKey(ExperimentVeto),
  sample: Schema.optionalKey(ReplaySample),
  unit: ExperimentUnit,
  measure: ExperimentMeasure,
  errorRate: ExperimentErrorRate,
  stop: ExperimentStop,
  status: ExperimentStatus,
  createdBy: Id,
  createdAt: Timestamp
})

export type ExperimentRevision = (typeof ExperimentRevision)['Type']

/** Sticky per-unit assignment recorded on first assignment with the arm's pinned Profile revisions. */
export const ExperimentAssignment = Schema.Struct({
  id: Id,
  experimentId: Id,
  owner: ExperimentOwner,
  unit: ExperimentUnit,
  unitKey: Schema.String.check(Schema.isMinLength(1)),
  arm: ExperimentArmName,
  stepIndex: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  vetoedAt: Schema.optionalKey(Timestamp),
  pinnedProfiles: Schema.Array(ExperimentPinnedProfile),
  assignedAt: Timestamp
})

export type ExperimentAssignment = (typeof ExperimentAssignment)['Type']

/** Normalizes `match.agent`: deduplicates and sorts arrays; collapses a 1-element array to a string. */
export const normalizeExperimentMatch = (match: ExperimentMatch): ExperimentMatch => {
  const agents =
    match.agent === undefined
      ? undefined
      : Array.isArray(match.agent)
        ? [...new Set(match.agent)].sort((a, b) => a.localeCompare(b))
        : RuntimeType.isString(match.agent)
          ? [match.agent]
          : undefined

  return {
    ...(agents === undefined ? undefined : { agent: agents.length === 1 ? agents[0] : agents }),
    ...(match.exact === undefined ? undefined : { exact: match.exact }),
    ...(match.role === undefined ? undefined : { role: match.role }),
    ...(match.loop === undefined ? undefined : { loop: match.loop }),
    ...(match.facts === undefined ? undefined : { facts: match.facts })
  }
}

const agentKeyList = (agent: ExperimentMatch['agent']): readonly string[] | undefined =>
  agent === undefined ? undefined : Array.isArray(agent) ? agent : RuntimeType.isString(agent) ? [agent] : undefined

/**
 * Returns true when two Experiment matches can select the same Steps.
 * Matches overlap unless their `agent`, `role`, or `loop` keys are disjoint.
 * Fact predicates always count as overlapping.
 */
export const experimentsOverlap = (left: ExperimentMatch, right: ExperimentMatch): boolean => {
  if (left.loop !== undefined && right.loop !== undefined && left.loop !== right.loop) return false

  if (left.role !== undefined && right.role !== undefined && left.role !== right.role) return false

  const leftAgents = agentKeyList(left.agent)
  const rightAgents = agentKeyList(right.agent)

  if (leftAgents !== undefined && rightAgents !== undefined) {
    const rightSet = new Set(rightAgents)

    if (!leftAgents.some(agent => rightSet.has(agent))) return false
  }

  return true
}

/** Returns true when `match` selects the given resolved Agent, optional role, and optional loop. */
export const experimentMatches = (
  match: ExperimentMatch,
  target: {
    readonly agent: { readonly id: string; readonly extendsChain: readonly string[] }
    readonly role?: string | undefined
    readonly loop?: string | undefined
  }
): boolean => {
  if (match.loop !== undefined && match.loop !== target.loop) return false

  if (match.role !== undefined && match.role !== target.role) return false

  if (match.agent === undefined) return true
  const targets = Array.isArray(match.agent) ? match.agent : [match.agent]

  return match.exact === true
    ? targets.includes(target.agent.id)
    : targets.some(id => matchesAgentFamily(target.agent, id))
}

/** Returns the unique Model Profile names referenced by an Experiment arm's `set.candidates`. */
export const experimentArmProfileNames = (set: ExperimentArmSet | ExperimentArmSetInput): string[] => {
  if (isClassifierArmSet(set) || isSimilarArmSet(set)) return []

  const names = new Set<string>()

  for (const candidate of set.candidates ?? []) {
    if (RuntimeType.isString(candidate)) names.add(candidate)
  }

  return [...names]
}

/** Returns the unique Model Profile names referenced across all arms of an Experiment. */
export const experimentProfileNames = (arms: readonly (ExperimentArm | ExperimentArmInput)[]): string[] => {
  const names = new Set<string>()

  for (const arm of arms) {
    for (const name of experimentArmProfileNames(arm.set)) names.add(name)
  }

  return [...names]
}

/** Validates structural invariants on Experiment `arms` and `baseline`. */
export const validateExperimentArms = (
  arms: readonly (ExperimentArm | ExperimentArmInput)[],
  baseline: string
): string | undefined => {
  if (arms.length < 2) return 'An Experiment requires at least 2 arms.'

  const seen = new Set<string>()

  for (const arm of arms) {
    if (seen.has(arm.name)) return `Duplicate arm name "${arm.name}".`
    seen.add(arm.name)
  }

  if (!seen.has(baseline)) return `Baseline "${baseline}" does not match any arm name.`

  return validateExperimentArmKinds(arms)
}

const canonicalizeExperimentJson = (value: RuntimeType.JsonValue): RuntimeType.JsonValue => {
  if (Array.isArray(value)) return value.map(item => canonicalizeExperimentJson(item))

  if (RuntimeType.isJsonObject(value)) {
    const sorted: { [key: string]: RuntimeType.JsonValue } = {}

    for (const key of Object.keys(value).sort((a, b) => a.localeCompare(b))) {
      const entry = value[key]

      if (entry !== undefined) sorted[key] = canonicalizeExperimentJson(entry)
    }

    return sorted
  }

  return value
}

/** Produces a canonical equality key for an Experiment `match` after normalization. */
export const canonicalExperimentMatchKey = (match: ExperimentMatch): string => {
  const normalized = normalizeExperimentMatch(match)
  const decoded = Schema.decodeSync(Schema.Json)(normalized)

  return JSON.stringify(canonicalizeExperimentJson(decoded))
}

/** Produces a canonical equality key for an Experiment arm's `set` patch (ignoring arm name and pinnedProfiles). */
export const canonicalExperimentArmSetKey = (set: ExperimentArmSet | ExperimentArmSetInput): string => {
  const decoded = Schema.decodeSync(Schema.Json)(set)

  return JSON.stringify(canonicalizeExperimentJson(decoded))
}

/** Returns true when an Experiment has at least 2 arms and all arms apply identical `set` patches. */
export const isAAExperiment = (arms: readonly (ExperimentArm | ExperimentArmInput)[]): boolean => {
  const first = arms[0]

  if (first === undefined || arms.length < 2) return false
  const expected = canonicalExperimentArmSetKey(first.set)

  return arms.slice(1).every(arm => canonicalExperimentArmSetKey(arm.set) === expected)
}

export interface ResolveWithArmStep {
  readonly agent: { readonly id: string; readonly extendsChain: readonly string[] }
  readonly role?: string | undefined
  readonly loop?: string | undefined
  readonly candidates?: readonly ResolvedRuleCandidate[] | undefined
  readonly effort?: AgentEffort | undefined
  readonly skills?: readonly string[] | undefined
  readonly instructions?: string | undefined
  readonly profiles?: readonly ExpandedModelProfileRef[] | undefined
  /** Skills currently provided by the Owner's Kits. When supplied, missing skills in `add`/`remove` are skipped. */
  readonly providedSkills?: ReadonlySet<string> | undefined
  /** Fallback Profiles lookup for unpinned draft previews; pinned arm profiles always take precedence. */
  readonly fallbackProfiles?: readonly ModelProfile[] | undefined
}

export interface ResolveWithArmResult {
  readonly experimentId: string
  readonly armName: string
  readonly arm: ExperimentArm
  readonly candidates?: readonly ResolvedRuleCandidate[]
  readonly effort?: AgentEffort
  readonly skills?: readonly string[]
  readonly instructions?: string
  readonly profiles: readonly ExpandedModelProfileRef[]
  readonly missingProfiles: readonly string[]
  readonly skippedSkills: readonly string[]
  readonly classifierRevision?: number
  readonly neighbourExamples?: ExperimentNeighbourExamples
  readonly similarMode?: SimilarMode
}

const pinnedProfileToCandidateProfile = (pinned: ExperimentPinnedProfile) => ({
  id: pinned.profileId,
  name: pinned.name,
  revision: pinned.revision,
  owner: pinned.owner,
  harness: pinned.harness,
  model: pinned.model,
  ...(pinned.effort === undefined ? undefined : { effort: pinned.effort })
})

/**
 * Applies an Experiment arm as layer 4 (after Kit, Workspace rules, and Team rules).
 * Profile names referenced by `arm.set.candidates` resolve first against `arm.pinnedProfiles`
 * (frozen at `start`), so later Profile edits never affect a running Experiment.
 */
export const resolveWithArm = (
  step: ResolveWithArmStep,
  experiment: Pick<Experiment, 'id'>,
  arm: ExperimentArm
): ResolveWithArmResult => {
  if (isClassifierArmSet(arm.set)) {
    return {
      experimentId: experiment.id,
      armName: arm.name,
      arm,
      ...(step.candidates === undefined ? undefined : { candidates: step.candidates }),
      ...(step.effort === undefined ? undefined : { effort: step.effort }),
      ...(step.skills === undefined ? undefined : { skills: step.skills }),
      ...(step.instructions === undefined ? undefined : { instructions: step.instructions }),
      profiles: step.profiles ?? [],
      missingProfiles: [],
      skippedSkills: [],
      ...(arm.set.classifierRevision === undefined ? undefined : { classifierRevision: arm.set.classifierRevision }),
      ...(arm.set.neighbourExamples === undefined ? undefined : { neighbourExamples: arm.set.neighbourExamples })
    }
  }

  if (isSimilarArmSet(arm.set)) {
    return {
      experimentId: experiment.id,
      armName: arm.name,
      arm,
      ...(step.candidates === undefined ? undefined : { candidates: step.candidates }),
      ...(step.effort === undefined ? undefined : { effort: step.effort }),
      ...(step.skills === undefined ? undefined : { skills: step.skills }),
      ...(step.instructions === undefined ? undefined : { instructions: step.instructions }),
      profiles: step.profiles ?? [],
      missingProfiles: [],
      skippedSkills: [],
      similarMode: arm.set.mode
    }
  }

  const armSet = arm.set
  const effectiveEffort = armSet.effort ?? step.effort
  const skippedSkills: string[] = []
  let currentSkills = step.skills

  if (armSet.skills !== undefined) {
    let effectivePatch = armSet.skills

    if (step.providedSkills !== undefined) {
      const provided = step.providedSkills
      const add: string[] = []
      const remove: string[] = []

      for (const name of armSet.skills.add ?? []) {
        if (provided.has(name)) add.push(name)
        else if (!skippedSkills.includes(name)) skippedSkills.push(name)
      }

      for (const name of armSet.skills.remove ?? []) {
        if (provided.has(name)) remove.push(name)
        else if (!skippedSkills.includes(name)) skippedSkills.push(name)
      }

      effectivePatch = {
        ...(armSet.skills.add === undefined ? undefined : { add }),
        ...(armSet.skills.remove === undefined ? undefined : { remove })
      }
    }

    currentSkills = applyAgentRuleSkillsPatch(currentSkills, effectivePatch).skills
  }

  const currentInstructions =
    armSet.instructions === undefined
      ? step.instructions
      : applyAgentRuleInstructionPatches(step.instructions, armSet.instructions).instructions

  if (armSet.candidates === undefined) {
    const armEffort = armSet.effort

    const candidates =
      step.candidates === undefined
        ? undefined
        : armEffort === undefined
          ? step.candidates
          : step.candidates.map(candidate => {
              if (candidate.effortSource === 'candidate') return candidate

              if (antigravityRejectsEffort(candidate.choice.harness, candidate.choice.model)) return candidate

              return {
                ...candidate,
                choice: {
                  ...candidate.choice,
                  effort: armEffort
                },
                effortSource: 'effort_rule' as const
              }
            })

    return {
      experimentId: experiment.id,
      armName: arm.name,
      arm,
      ...(candidates === undefined ? undefined : { candidates }),
      ...(effectiveEffort === undefined ? undefined : { effort: effectiveEffort }),
      ...(currentSkills === undefined ? undefined : { skills: currentSkills }),
      ...(currentInstructions === undefined ? undefined : { instructions: currentInstructions }),
      profiles: step.profiles ?? [],
      missingProfiles: [],
      skippedSkills
    }
  }

  const profileByName = new Map<
    string,
    {
      readonly id: string
      readonly name: string
      readonly revision: number
      readonly owner: ModelProfileOwner
      readonly harness: string
      readonly model: string
      readonly effort?: AgentEffort | undefined
    }
  >()

  for (const profile of step.fallbackProfiles ?? []) profileByName.set(profile.name, profile)

  for (const pinned of arm.pinnedProfiles ?? []) {
    profileByName.set(pinned.name, pinnedProfileToCandidateProfile(pinned))
  }

  const candidates: ResolvedRuleCandidate[] = []
  const usedProfiles: ExpandedModelProfileRef[] = []
  const seenProfileIds = new Set<string>()
  const missingProfiles: string[] = []

  for (const entry of armSet.candidates) {
    if (RuntimeType.isString(entry)) {
      const profile = profileByName.get(entry)

      if (profile === undefined) {
        if (!missingProfiles.includes(entry)) missingProfiles.push(entry)
        continue
      }

      if (!seenProfileIds.has(profile.id)) {
        seenProfileIds.add(profile.id)
        usedProfiles.push({
          name: profile.name,
          profileId: profile.id,
          revision: profile.revision,
          owner: profile.owner
        })
      }

      const effort =
        profile.effort ?? (antigravityRejectsEffort(profile.harness, profile.model) ? undefined : effectiveEffort)

      const effortSource =
        profile.effort !== undefined
          ? ('candidate' as const)
          : effort === undefined
            ? undefined
            : armSet.effort !== undefined
              ? ('effort_rule' as const)
              : ('base' as const)

      candidates.push({
        choice: {
          harness: profile.harness,
          model: profile.model,
          ...(effort === undefined ? undefined : { effort })
        },
        source: {
          kind: 'profile',
          profileId: profile.id,
          revision: profile.revision
        },
        ...(effortSource === undefined ? undefined : { effortSource })
      })
    } else {
      const effort =
        entry.effort ?? (antigravityRejectsEffort(entry.harness, entry.model) ? undefined : effectiveEffort)

      const effortSource =
        entry.effort !== undefined
          ? ('candidate' as const)
          : effort === undefined
            ? undefined
            : armSet.effort !== undefined
              ? ('effort_rule' as const)
              : ('base' as const)

      candidates.push({
        choice: {
          harness: entry.harness,
          ...(entry.model === undefined ? undefined : { model: entry.model }),
          ...(effort === undefined ? undefined : { effort })
        },
        source: {
          kind: 'experiment_arm',
          experimentId: experiment.id,
          arm: arm.name
        },
        ...(effortSource === undefined ? undefined : { effortSource })
      })
    }
  }

  return {
    experimentId: experiment.id,
    armName: arm.name,
    arm,
    candidates,
    ...(effectiveEffort === undefined ? undefined : { effort: effectiveEffort }),
    ...(currentSkills === undefined ? undefined : { skills: currentSkills }),
    ...(currentInstructions === undefined ? undefined : { instructions: currentInstructions }),
    profiles: usedProfiles,
    missingProfiles,
    skippedSkills
  }
}

export const ExperimentQuery = Schema.Struct({
  teamId: Schema.optionalKey(Id)
})

export type ExperimentQuery = (typeof ExperimentQuery)['Type']

export const ExperimentList = Schema.Struct({
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  items: Schema.Array(Experiment)
})

export type ExperimentList = (typeof ExperimentList)['Type']

export const ExperimentCreate = Schema.Struct({
  teamId: Schema.optionalKey(Id),
  name: ExperimentName,
  match: ExperimentMatch,
  arms: Schema.Array(ExperimentArmInput).check(
    Schema.isMinLength(2),
    Schema.makeFilter(arms => validateExperimentArmKinds(arms) === undefined, {
      expected: 'all arms to use the same patch kind'
    })
  ),
  baseline: ExperimentArmName,
  design: ExperimentDesign,
  shares: Schema.optionalKey(ExperimentShares),
  steps: Schema.optionalKey(ExperimentCanarySteps),
  guardrails: Schema.optionalKey(Schema.Array(ExperimentGuardrail).check(Schema.isMinLength(1))),
  sample: Schema.optionalKey(ReplaySample),
  unit: ExperimentUnit,
  measure: ExperimentMeasure,
  errorRate: Schema.optionalKey(ExperimentErrorRate),
  stop: Schema.optionalKey(ExperimentStop)
}).check(
  Schema.makeFilter(exp => validateSimilarExperimentUnit(exp.arms, exp.unit) === undefined, {
    expected: 'unit "person" or "task" for similar mode Experiments'
  }),
  Schema.makeFilter(exp => validateReplayExperimentSample(exp.design, exp.sample) === undefined, {
    expected: 'a valid sample for replay Experiments'
  }),
  Schema.makeFilter(
    exp =>
      validateExperimentTrafficConfig({
        design: exp.design,
        arms: exp.arms,
        shares: exp.shares,
        steps: exp.steps,
        guardrails: exp.guardrails
      }) === undefined,
    {
      expected: 'valid shares/steps and guardrails for split and canary Experiments'
    }
  ),
  Schema.makeFilter(exp => validateExperimentMeasureForDesign(exp.design, exp.measure) === undefined, {
    expected: 'no measure.quality on split or canary Experiments (finding_fates requires paired finding evaluations)'
  })
)

export type ExperimentCreate = (typeof ExperimentCreate)['Type']

export const ExperimentUpdate = Schema.Struct({
  teamId: Schema.optionalKey(Id),
  name: Schema.optionalKey(ExperimentName),
  match: Schema.optionalKey(ExperimentMatch),
  arms: Schema.optionalKey(
    Schema.Array(ExperimentArmInput).check(
      Schema.isMinLength(2),
      Schema.makeFilter(arms => validateExperimentArmKinds(arms) === undefined, {
        expected: 'all arms to use the same patch kind'
      })
    )
  ),
  baseline: Schema.optionalKey(ExperimentArmName),
  design: Schema.optionalKey(ExperimentDesign),
  shares: Schema.optionalKey(Schema.NullOr(ExperimentShares)),
  steps: Schema.optionalKey(Schema.NullOr(ExperimentCanarySteps)),
  guardrails: Schema.optionalKey(Schema.NullOr(Schema.Array(ExperimentGuardrail).check(Schema.isMinLength(1)))),
  sample: Schema.optionalKey(Schema.NullOr(ReplaySample)),
  unit: Schema.optionalKey(ExperimentUnit),
  measure: Schema.optionalKey(ExperimentMeasure),
  errorRate: Schema.optionalKey(ExperimentErrorRate),
  stop: Schema.optionalKey(ExperimentStop)
}).check(
  Schema.makeFilter(
    exp =>
      exp.arms === undefined ||
      exp.unit === undefined ||
      validateSimilarExperimentUnit(exp.arms, exp.unit) === undefined,
    {
      expected: 'unit "person" or "task" for similar mode Experiments'
    }
  ),
  Schema.makeFilter(
    exp => {
      if (exp.guardrails === undefined || exp.guardrails === null) return true

      return validateExperimentGuardrails(exp.design ?? 'split', exp.arms ?? [], exp.guardrails, false) === undefined
    },
    {
      expected: 'valid guardrails with numeric or boolean attempt/Step Signals and valid margins'
    }
  ),
  Schema.makeFilter(
    exp =>
      exp.design === undefined ||
      exp.measure === undefined ||
      validateExperimentMeasureForDesign(exp.design, exp.measure) === undefined,
    {
      expected: 'no measure.quality on split or canary Experiments (finding_fates requires paired finding evaluations)'
    }
  )
)

export type ExperimentUpdate = (typeof ExperimentUpdate)['Type']

export const ExperimentActionInput = Schema.Struct({
  teamId: Schema.optionalKey(Id)
})

export type ExperimentActionInput = (typeof ExperimentActionInput)['Type']

export const ExperimentAdvanceInput = Schema.Struct({
  teamId: Schema.optionalKey(Id),
  personsWords: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)))
})

export type ExperimentAdvanceInput = (typeof ExperimentAdvanceInput)['Type']

export const ExperimentProposeInput = Schema.Struct({
  teamId: Schema.optionalKey(Id),
  arm: ExperimentArmName
})

export type ExperimentProposeInput = (typeof ExperimentProposeInput)['Type']

export const ExperimentDeleted = Schema.Struct({
  id: Id,
  owner: ExperimentOwner,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  deleted: Schema.Literal(true),
  createdBy: Id,
  createdAt: Timestamp
})

export type ExperimentDeleted = (typeof ExperimentDeleted)['Type']

export const ExperimentHistory = Schema.Struct({
  experimentId: Id,
  owner: ExperimentOwner,
  deleted: Schema.Boolean,
  items: Schema.Array(ExperimentRevision)
})

export type ExperimentHistory = (typeof ExperimentHistory)['Type']

export const ExperimentSideAttemptStatuses = [
  'queued',
  'running',
  'completed',
  'failed',
  'canceled',
  'yielded'
] as const

export const ExperimentSideAttemptStatus = Schema.Literals(ExperimentSideAttemptStatuses)

export type ExperimentSideAttemptStatus = (typeof ExperimentSideAttemptStatus)['Type']

export const ExperimentSideAttemptCheckouts = ['read', 'write'] as const

export const ExperimentSideAttemptCheckout = Schema.Literals(ExperimentSideAttemptCheckouts)

export type ExperimentSideAttemptCheckout = (typeof ExperimentSideAttemptCheckout)['Type']

/** Grant descriptor delivered with an isolated Experiment side attempt. */
export const ExperimentSideAttemptGrant = Schema.Struct({
  experimentId: Id,
  arm: ExperimentArmName,
  pairElementId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  pinnedCommitSha: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  checkout: ExperimentSideAttemptCheckout,
  attemptNumber: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  kitmanGrant: Schema.Literal('read_only_output'),
  allowPush: Schema.Literal(false),
  allowChangeRequest: Schema.Literal(false),
  discardWriteCheckout: Schema.Boolean
})

export type ExperimentSideAttemptGrant = (typeof ExperimentSideAttemptGrant)['Type']

/** Isolated side attempt belonging to an Experiment, arm, and pair element (KIT-837). */
export const ExperimentSideAttempt = Schema.Struct({
  id: Id,
  experimentId: Id,
  owner: ExperimentOwner,
  runId: Id,
  stepAttemptId: Id,
  arm: ExperimentArmName,
  pairElementId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  pinnedCommitSha: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  checkout: ExperimentSideAttemptCheckout,
  status: ExperimentSideAttemptStatus,
  attemptNumber: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  yieldedFromAttemptId: Schema.optionalKey(Id),
  failureSummary: Schema.optionalKey(Schema.String),
  output: Schema.optionalKey(Schema.Unknown),
  tokensReported: Schema.optionalKey(Schema.Boolean),
  inputTokens: Schema.optionalKey(Schema.Int),
  outputTokens: Schema.optionalKey(Schema.Int),
  cachedTokens: Schema.optionalKey(Schema.Int),
  overhead: Schema.Boolean,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  completedAt: Schema.optionalKey(Timestamp)
})

export type ExperimentSideAttempt = (typeof ExperimentSideAttempt)['Type']
