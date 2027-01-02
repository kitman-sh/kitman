import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import { ExperimentErrorRate } from './error-rate'

export const ExperimentShares = Schema.Record(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
)

export type ExperimentShares = (typeof ExperimentShares)['Type']

export const ExperimentGuardrail = Schema.Struct({
  signal: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  margin: Schema.Finite
})

export type ExperimentGuardrail = (typeof ExperimentGuardrail)['Type']

export const ExperimentVerdictInterval = Schema.Struct({
  low: Schema.Finite,
  high: Schema.Finite
})

export type ExperimentVerdictInterval = (typeof ExperimentVerdictInterval)['Type']

export const ExperimentVeto = Schema.Struct({
  signal: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  margin: Schema.Finite,
  challenger: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  baseline: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  interval: ExperimentVerdictInterval,
  nPairs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  errorRate: ExperimentErrorRate,
  stepIndex: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  vetoedAt: Timestamp
})

export type ExperimentVeto = (typeof ExperimentVeto)['Type']

export const ExperimentVerdictDecisions = ['better', 'worse', 'not_worse', 'no_difference_shown_yet'] as const

export const ExperimentVerdictDecision = Schema.Literals(ExperimentVerdictDecisions)

export type ExperimentVerdictDecision = (typeof ExperimentVerdictDecision)['Type']

export const ExperimentConcludedReasons = ['all_decided', 'sample_exhausted'] as const

export const ExperimentConcludedReason = Schema.Literals(ExperimentConcludedReasons)

export type ExperimentConcludedReason = (typeof ExperimentConcludedReason)['Type']

export const ExperimentMeasureKinds = ['quality', 'difference', 'sign'] as const

export const ExperimentMeasureKind = Schema.Literals(ExperimentMeasureKinds)

export type ExperimentMeasureKind = (typeof ExperimentMeasureKind)['Type']

export const ExperimentMeasureDirections = ['higher_is_better', 'lower_is_better'] as const

export const ExperimentMeasureDirection = Schema.Literals(ExperimentMeasureDirections)

export type ExperimentMeasureDirection = (typeof ExperimentMeasureDirection)['Type']

export const ExperimentVerdictExcludedCounts = Schema.Struct({
  incomplete: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  armUnavailable: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  skipped: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  missingData: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  total: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
})

export type ExperimentVerdictExcludedCounts = (typeof ExperimentVerdictExcludedCounts)['Type']

export const ExperimentAAFloor = Schema.Struct({
  experimentId: Schema.optionalKey(Id),
  floor: Schema.Finite,
  errorRate: Schema.Finite,
  nClusters: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
})

export type ExperimentAAFloor = (typeof ExperimentAAFloor)['Type']

export const ExperimentMeasureVerdict = Schema.Struct({
  challenger: Schema.String.check(Schema.isMinLength(1)),
  baseline: Schema.String.check(Schema.isMinLength(1)),
  measure: Schema.String.check(Schema.isMinLength(1)),
  kind: ExperimentMeasureKind,
  direction: ExperimentMeasureDirection,
  verdict: ExperimentVerdictDecision,
  interval: ExperimentVerdictInterval,
  nClusters: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  excluded: ExperimentVerdictExcludedCounts,
  floor: Schema.optionalKey(ExperimentAAFloor)
})

export type ExperimentMeasureVerdict = (typeof ExperimentMeasureVerdict)['Type']

export const ExperimentVerdictSummary = Schema.Struct({
  errorRate: Schema.Finite,
  perInterval: Schema.NullOr(Schema.Finite),
  isAA: Schema.Boolean,
  concludedReason: Schema.optionalKey(ExperimentConcludedReason),
  aaFloor: Schema.optionalKey(ExperimentAAFloor),
  measures: Schema.Array(ExperimentMeasureVerdict),
  proposalOutcome: Schema.optionalKey(
    Schema.Literals(['proposed', 'several_arms_qualify', 'none_qualifies', 'aa_experiment'])
  ),
  qualifyingArms: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1)))),
  proposalMessage: Schema.optionalKey(Schema.String),
  proposalId: Schema.optionalKey(Id)
})

export type ExperimentVerdictSummary = (typeof ExperimentVerdictSummary)['Type']

export const ExperimentProposalOutcomes = [
  'proposed',
  'several_arms_qualify',
  'none_qualifies',
  'aa_experiment'
] as const

export type ExperimentProposalOutcome = (typeof ExperimentProposalOutcomes)[number]

/** Truncation ceiling for predictable plug-in bets in the hedged capital process (Waudby-Smith & Ramdas). */
export const BETTING_CS_LAMBDA_CAP = 0.5

/** Default bisection tolerance for inverting the hedged capital process. */
export const BETTING_CS_BISECTION_TOLERANCE = 1e-4

export interface ExperimentMeasureSpec {
  readonly kind: ExperimentMeasureKind
  readonly direction: ExperimentMeasureDirection
  /** Whether fallbacks count against the assigned arm (intention-to-treat) instead of being excluded. */
  readonly intentionToTreat: boolean
}

const lowerIsBetterSignSignals = new Set<string>([
  'tokens.input',
  'tokens.output',
  'tokens.cache',
  'latency.ms',
  'attempts.to_serve',
  'holds.hit'
])

/**
 * Returns the S3 verdict specification for a measure name, or `undefined` when the measure
 * is not handled by S3 verdicts (e.g. `price.usd`, which arrives in s4-prices).
 * Tokens are never called "cost" in S3 verdicts.
 */
export const experimentMeasureSpecOf = (measure: string): ExperimentMeasureSpec | undefined => {
  if (measure === 'finding_fates') {
    return {
      kind: 'quality',
      direction: 'higher_is_better',
      intentionToTreat: false
    }
  }

  if (measure === 'served' || measure === 'classifier.agreement') {
    return {
      kind: 'difference',
      direction: 'higher_is_better',
      intentionToTreat: true
    }
  }

  if (lowerIsBetterSignSignals.has(measure)) {
    return {
      kind: 'sign',
      direction: 'lower_is_better',
      intentionToTreat: measure === 'attempts.to_serve'
    }
  }

  return undefined
}

/**
 * Per-cluster sign statistic for lower-is-better measures:
 * - `1` when challenger cluster mean is strictly better (lower) than baseline's;
 * - `0.5` on a tie;
 * - `0` when worse (higher).
 */
export const clusterSignStatistic = (baselineMean: number, challengerMean: number): 0 | 0.5 | 1 => {
  if (challengerMean < baselineMean) return 1

  if (challengerMean > baselineMean) return 0

  return 0.5
}

/**
 * Per-Task net agreement score for a Classifier shadow model stage against human corrections:
 * - baseline is correct when the static stage decided and agreed;
 * - challenger is correct when it decided and agreed (static if static decided, else model);
 * - challenger is also wrong when the model stage decided and disagreed;
 * - `net = correct_challenger - correct_baseline - (wrong_challenger - wrong_baseline)`, in `[-1, 1]`.
 *
 * Returns `null` when neither stage has a saved prediction for the Task.
 */
export const classifierAgreementNetScore = (input: {
  readonly staticAgreement: boolean | null
  readonly modelAgreement: boolean | null
}): number | null => {
  if (input.staticAgreement === null && input.modelAgreement === null) return null

  const correctBaseline = input.staticAgreement === true ? 1 : 0
  const wrongBaseline = input.staticAgreement === false ? 1 : 0
  const challengerAgreed = input.staticAgreement !== null ? input.staticAgreement : input.modelAgreement
  const correctChallenger = challengerAgreed === true ? 1 : 0
  const wrongChallenger = challengerAgreed === false || input.modelAgreement === false ? 1 : 0

  return correctChallenger - correctBaseline - (wrongChallenger - wrongBaseline)
}

/**
 * Per-cluster McNemar contrast for `finding_fates`:
 * `q = (found_B - found_A) / union` in `[-1, 1]`, or `null` when `union === 0`.
 */
export const clusterQualityContrast = (foundA: number, foundB: number, union: number): number | null => {
  if (!Number.isFinite(union) || union <= 0) return null

  return Math.max(-1, Math.min(1, (foundB - foundA) / union))
}

const normalizeUnitObservation = (value: number, domain: 'unit' | 'signed'): number => {
  if (!Number.isFinite(value)) {
    throw new RangeError(`Betting confidence sequence observation must be finite (got ${String(value)}).`)
  }

  if (domain === 'signed') {
    if (value < -1 || value > 1) {
      throw new RangeError(`Signed betting confidence sequence observation must be in [-1, 1] (got ${String(value)}).`)
    }

    return (value + 1) / 2
  }

  if (value < 0 || value > 1) {
    throw new RangeError(`Unit betting confidence sequence observation must be in [0, 1] (got ${String(value)}).`)
  }

  return value
}

/**
 * Computes predictable plug-in bets (truncated at `1/2`) for the hedged capital process of
 * Waudby-Smith & Ramdas ("Estimating means of bounded random variables by betting").
 *
 * Uses prior mean `1/2` and prior variance `1/4`, updated strictly predictably:
 *   `muHat_t = (1/2 + sum_{i<=t} X_i) / (t + 1)`
 *   `sigma2_t = (1/4 + sum_{i<=t} (X_i - muHat_i)^2) / (t + 1)`
 *   `lambda_t = min(1/2, sqrt(2 * logFactor / (sigma2_{t-1} * t * log(1 + t))))`
 */
const predictablePlugInLambdas = (xs: readonly number[], logFactor: number): Float64Array => {
  const lambdas = new Float64Array(xs.length)
  let sum = 0
  let sumSq = 0

  for (let i = 0; i < xs.length; i++) {
    const t = i + 1
    const sigma2Prev = (0.25 + sumSq) / t
    const raw = Math.sqrt((2 * logFactor) / (sigma2Prev * t * Math.log(1 + t)))

    lambdas[i] = Math.min(BETTING_CS_LAMBDA_CAP, raw)

    const x = xs[i] ?? 0

    sum += x
    const muCur = (0.5 + sum) / (t + 1)

    sumSq += (x - muCur) * (x - muCur)
  }

  return lambdas
}

const isLowerRejected = (
  xs: readonly number[],
  lambdas: Float64Array,
  count: number,
  m: number,
  threshold: number
): boolean => {
  let logWealth = 0

  for (let i = 0; i < count; i++) {
    const x = xs[i] ?? 0
    const lambda = lambdas[i] ?? 0

    logWealth += Math.log1p(lambda * (x - m))

    if (logWealth >= threshold) return true
  }

  return false
}

const isUpperRejected = (
  xs: readonly number[],
  lambdas: Float64Array,
  count: number,
  m: number,
  threshold: number
): boolean => {
  let logWealth = 0

  for (let i = 0; i < count; i++) {
    const x = xs[i] ?? 0
    const lambda = lambdas[i] ?? 0

    logWealth += Math.log1p(-lambda * (x - m))

    if (logWealth >= threshold) return true
  }

  return false
}

const bisectBound = (predicate: (m: number) => boolean, side: 'lower' | 'upper', unitTolerance: number): number => {
  if (side === 'lower') {
    if (!predicate(0)) return 0

    if (predicate(1)) return 1

    let lo = 0
    let hi = 1

    while (hi - lo > unitTolerance) {
      const mid = (lo + hi) / 2

      if (predicate(mid)) lo = mid
      else hi = mid
    }

    return hi
  }

  if (!predicate(1)) return 1

  if (predicate(0)) return 0

  let lo = 0
  let hi = 1

  while (hi - lo > unitTolerance) {
    const mid = (lo + hi) / 2

    if (predicate(mid)) hi = mid
    else lo = mid
  }

  return lo
}

const intervalAtLook = (
  xs: readonly number[],
  lambdas: Float64Array,
  count: number,
  threshold: number,
  oneSidedUpper: boolean,
  domain: 'unit' | 'signed',
  unitTolerance: number
): ExperimentVerdictInterval => {
  if (count === 0) {
    return domain === 'signed' ? { low: -1, high: 1 } : { low: 0, high: 1 }
  }

  let unitLow = oneSidedUpper
    ? 0
    : bisectBound(m => isLowerRejected(xs, lambdas, count, m, threshold), 'lower', unitTolerance)

  let unitHigh = bisectBound(m => isUpperRejected(xs, lambdas, count, m, threshold), 'upper', unitTolerance)

  if (unitLow > unitHigh) {
    const mid = (unitLow + unitHigh) / 2

    unitLow = mid
    unitHigh = mid
  }

  if (domain === 'signed') {
    return {
      low: Math.max(-1, Math.min(1, 2 * unitLow - 1)),
      high: Math.max(-1, Math.min(1, 2 * unitHigh - 1))
    }
  }

  return {
    low: Math.max(0, Math.min(1, unitLow)),
    high: Math.max(0, Math.min(1, unitHigh))
  }
}

export interface BettingConfidenceSequenceOptions {
  readonly alpha: number
  /** When true, computes a one-sided upper confidence bound (all budget on the upper tail), used for the A/A floor. */
  readonly oneSidedUpper?: boolean | undefined
  /** `'unit'` for `[0, 1]` statistics (default); `'signed'` maps `[-1, 1]` to `[0, 1]` and back. */
  readonly domain?: 'unit' | 'signed' | undefined
  /** Target interval endpoint precision in the observation's own domain (default `1e-4`). */
  readonly tolerance?: number | undefined
}

export interface BettingConfidenceSequenceResult extends ExperimentVerdictInterval {
  readonly n: number
}

/**
 * Computes the running anytime-valid betting confidence sequence interval at the final look
 * using the hedged capital process of Waudby-Smith & Ramdas in log-space.
 *
 * Inverted by bisection to `tolerance` (default `1e-4` in the output domain).
 */
const isValidAlpha = (value: number): boolean => Number.isFinite(value) && value > 0 && value < 1

export const bettingConfidenceSequence = (
  observations: readonly number[],
  options: BettingConfidenceSequenceOptions
): BettingConfidenceSequenceResult => {
  if (!isValidAlpha(options.alpha)) {
    throw new RangeError(`Betting confidence sequence alpha must be strictly in (0, 1) (got ${String(options.alpha)}).`)
  }

  const domain = options.domain ?? 'unit'
  const oneSidedUpper = options.oneSidedUpper === true
  const tolerance = options.tolerance ?? BETTING_CS_BISECTION_TOLERANCE

  if (observations.length === 0) {
    return domain === 'signed' ? { low: -1, high: 1, n: 0 } : { low: 0, high: 1, n: 0 }
  }

  const unitTolerance = domain === 'signed' ? tolerance / 2 : tolerance
  const threshold = Math.log(oneSidedUpper ? 1 / options.alpha : 2 / options.alpha)
  const xs = observations.map(value => normalizeUnitObservation(value, domain))
  const lambdas = predictablePlugInLambdas(xs, threshold)
  const interval = intervalAtLook(xs, lambdas, xs.length, threshold, oneSidedUpper, domain, unitTolerance)

  return { ...interval, n: xs.length }
}

/**
 * Computes the anytime-valid betting confidence sequence interval at every interim look `1..n`
 * in a single pass of precomputed predictable bets.
 */
export const bettingConfidenceSequenceLooks = (
  observations: readonly number[],
  options: BettingConfidenceSequenceOptions
): readonly BettingConfidenceSequenceResult[] => {
  if (!isValidAlpha(options.alpha)) {
    throw new RangeError(`Betting confidence sequence alpha must be strictly in (0, 1) (got ${String(options.alpha)}).`)
  }

  const domain = options.domain ?? 'unit'
  const oneSidedUpper = options.oneSidedUpper === true
  const tolerance = options.tolerance ?? BETTING_CS_BISECTION_TOLERANCE
  const unitTolerance = domain === 'signed' ? tolerance / 2 : tolerance
  const threshold = Math.log(oneSidedUpper ? 1 / options.alpha : 2 / options.alpha)
  const xs = observations.map(value => normalizeUnitObservation(value, domain))
  const lambdas = predictablePlugInLambdas(xs, threshold)

  const looks: BettingConfidenceSequenceResult[] = []

  for (let count = 1; count <= xs.length; count++) {
    const interval = intervalAtLook(xs, lambdas, count, threshold, oneSidedUpper, domain, unitTolerance)

    looks.push({ ...interval, n: count })
  }

  return looks
}

/**
 * Computes an A/A Experiment's measured noise floor: the one-sided upper bound of the
 * betting confidence sequence for the mean of `|q|` over its clusters at the A/A's own `errorRate`.
 */
export const computeAAFloor = (absQValues: readonly number[], errorRate: number): number => {
  for (const value of absQValues) {
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      throw new RangeError(`A/A |q| observation must be in [0, 1] (got ${String(value)}).`)
    }
  }

  return bettingConfidenceSequence(absQValues, {
    alpha: errorRate,
    oneSidedUpper: true,
    domain: 'unit',
    tolerance: BETTING_CS_BISECTION_TOLERANCE
  }).high
}

/** Computes the Bonferroni error rate `errorRate / guardrailCount` used by split/canary guardrail CS checks. */
export const experimentGuardrailErrorRate = (errorRate: number, guardrailCount: number): number | null => {
  if (!Number.isFinite(errorRate) || errorRate <= 0 || errorRate >= 1 || guardrailCount <= 0) return null

  return errorRate / guardrailCount
}

/** Upper bound threshold below which a guardrail interval vetoes the challenger for a given margin. */
export const guardrailVetoThreshold = (kind: ExperimentMeasureKind, margin: number): number =>
  kind === 'sign' ? 0.5 - margin : -margin

/**
 * Returns true when a guardrail confidence sequence interval proves the challenger is worse
 * than baseline by more than `margin`:
 * - boolean (`difference`): `interval.high < -margin`
 * - numeric (`sign`): `interval.high < 0.5 - margin`
 */
export const isGuardrailVetoed = (input: {
  readonly kind: ExperimentMeasureKind
  readonly margin: number
  readonly interval: ExperimentVerdictInterval
  readonly nPairs: number
}): boolean => input.nPairs > 0 && input.interval.high < guardrailVetoThreshold(input.kind, input.margin)

/**
 * Decides the verdict for a measure interval against its no-difference point:
 * - sign statistics (`tokens.*`, `latency.ms`, `attempts.to_serve`, `holds.hit`): null is `0.5`
 * - difference statistics (`served`, `finding_fates`): null is `0`
 * - `not_worse` applies to `quality` only when `interval.low >= -floor` (and neither `better` nor `worse`)
 */
export const decideMeasureVerdict = (input: {
  readonly kind: ExperimentMeasureKind
  readonly interval: ExperimentVerdictInterval
  readonly floor?: number | undefined
  readonly nClusters?: number | undefined
}): ExperimentVerdictDecision => {
  if (input.nClusters === 0) return 'no_difference_shown_yet'

  const noDiff = input.kind === 'sign' ? 0.5 : 0

  if (input.interval.low > noDiff) return 'better'

  if (input.interval.high < noDiff) return 'worse'

  if (
    input.kind === 'quality' &&
    input.floor !== undefined &&
    Number.isFinite(input.floor) &&
    input.floor >= 0 &&
    input.floor < 1 &&
    input.interval.low >= -input.floor
  ) {
    return 'not_worse'
  }

  return 'no_difference_shown_yet'
}

/** Returns true when every measure of every challenger has a verdict other than `no_difference_shown_yet`. */
export const allExperimentMeasuresDecided = (verdicts: readonly ExperimentMeasureVerdict[]): boolean =>
  verdicts.length > 0 && verdicts.every(entry => entry.verdict !== 'no_difference_shown_yet')

export interface ArmQualificationResult {
  readonly qualifies: boolean
  readonly reasons: readonly string[]
}

/**
 * Evaluates whether a challenger arm qualifies to open a Proposal on conclusion (ADR-0145 / KIT-842):
 * - at least one measure is `better`;
 * - every quality measure is `better` or `not_worse`, never `no_difference_shown_yet`;
 * - no measure is `worse`.
 */
export const evaluateArmQualification = (
  verdicts: readonly ExperimentMeasureVerdict[],
  challenger: string
): ArmQualificationResult => {
  const armMeasures = verdicts.filter(entry => entry.challenger === challenger)

  if (armMeasures.length === 0) {
    return {
      qualifies: false,
      reasons: [`no measure verdicts recorded for arm "${challenger}"`]
    }
  }

  const reasons: string[] = []
  const worseMeasures = armMeasures.filter(entry => entry.verdict === 'worse')

  if (worseMeasures.length > 0) {
    reasons.push(`worse on ${worseMeasures.map(entry => `${entry.measure} (worse)`).join(', ')}`)
  }

  const undecidedQuality = armMeasures.filter(
    entry => entry.kind === 'quality' && entry.verdict !== 'better' && entry.verdict !== 'not_worse'
  )

  for (const entry of undecidedQuality) {
    if (entry.verdict === 'no_difference_shown_yet') {
      reasons.push(`quality measure ${entry.measure} is ${entry.verdict}`)
    }
  }

  const betterMeasures = armMeasures.filter(entry => entry.verdict === 'better')

  if (betterMeasures.length === 0) {
    const summary = armMeasures.map(entry => `${entry.measure} (${entry.verdict})`).join(', ')

    reasons.push(`no measure is better (${summary})`)
  }

  return {
    qualifies: reasons.length === 0,
    reasons
  }
}

/** Returns the names of challenger arms that qualify under the conclusion Proposal rule. */
export const qualifyingExperimentArms = (
  summary: Pick<ExperimentVerdictSummary, 'isAA' | 'measures'>,
  challengers: readonly string[]
): readonly string[] => {
  if (summary.isAA) return []

  return challengers.filter(name => evaluateArmQualification(summary.measures, name).qualifies)
}

const singleLine = (value: string): string => value.replace(/\s+/g, ' ').trim()

/**
 * Builds the human-readable Proposal summary citing the Experiment, each measure's verdict,
 * interval, and cluster count n (tokens, latency, holds/quota, quality), the A/A floor,
 * and the Experiment's errorRate. Never calls tokens "cost".
 */
export const formatExperimentProposalBody = (input: {
  readonly experimentId: string
  readonly experimentName: string
  readonly arm: string
  readonly baseline: string
  readonly qualifies: boolean
  readonly qualificationReasons: readonly string[]
  readonly verdicts: ExperimentVerdictSummary
}): string => {
  const experimentName = singleLine(input.experimentName)
  const arm = singleLine(input.arm)
  const baseline = singleLine(input.baseline)

  const lines: string[] = [
    `Experiment "${experimentName}" (${input.experimentId}), arm "${arm}" vs baseline "${baseline}", errorRate=${input.verdicts.errorRate}.`
  ]

  if (input.verdicts.aaFloor !== undefined) {
    const source =
      input.verdicts.aaFloor.experimentId === undefined ? '' : ` from ${input.verdicts.aaFloor.experimentId}`

    lines.push(
      `A/A floor=${input.verdicts.aaFloor.floor.toFixed(4)} (aaErrorRate=${input.verdicts.aaFloor.errorRate}, n=${input.verdicts.aaFloor.nClusters}${source}).`
    )
  }

  if (!input.qualifies) {
    const reasons = input.qualificationReasons.map(singleLine).join('; ')

    lines.push(`Arm "${arm}" does not qualify: ${reasons}.`)
  }

  const armMeasures = input.verdicts.measures.filter(entry => entry.challenger === input.arm)

  for (const entry of armMeasures) {
    const label = entry.measure === 'holds.hit' ? 'holds.hit (quota)' : entry.measure

    const floorPart =
      entry.floor === undefined ? '' : ` floor=${entry.floor.floor.toFixed(4)} (aaErrorRate=${entry.floor.errorRate})`

    lines.push(
      `${label}: verdict=${entry.verdict} interval=[${entry.interval.low.toFixed(4)}, ${entry.interval.high.toFixed(4)}] n=${entry.nClusters}${floorPart}`
    )
  }

  const joined = lines.join(' ')

  return joined.length <= 3900 ? joined : `${joined.slice(0, 3897)}...`
}

/**
 * Formats an Experiment's verdict summary for human-readable CLI output.
 * Never calls tokens "cost".
 */
export const formatExperimentVerdictLines = (summary: ExperimentVerdictSummary): readonly string[] => {
  const lines: string[] = []

  if (summary.concludedReason !== undefined) {
    lines.push(`  concludedReason=${summary.concludedReason}`)
  }

  if (summary.aaFloor !== undefined) {
    const source = summary.aaFloor.experimentId === undefined ? '' : ` aaExperiment=${summary.aaFloor.experimentId}`

    lines.push(
      `  aaFloor=${summary.aaFloor.floor.toFixed(4)} aaErrorRate=${summary.aaFloor.errorRate} aaClusters=${summary.aaFloor.nClusters}${source}`
    )
  }

  for (const entry of summary.measures) {
    const floorPart =
      entry.floor === undefined ? '' : ` floor=${entry.floor.floor.toFixed(4)} (aaErrorRate=${entry.floor.errorRate})`

    const excludedPart =
      `excluded=${entry.excluded.total}` +
      ` (incomplete=${entry.excluded.incomplete}, arm_unavailable=${entry.excluded.armUnavailable}, skipped=${entry.excluded.skipped}, missing=${entry.excluded.missingData})`

    lines.push(
      `  ${entry.measure} (${entry.challenger} vs ${entry.baseline}): verdict=${entry.verdict} interval=[${entry.interval.low.toFixed(4)}, ${entry.interval.high.toFixed(4)}] n=${entry.nClusters} ${excludedPart}${floorPart}`
    )
  }

  if (summary.proposalMessage !== undefined) {
    const armsSuffix =
      summary.qualifyingArms !== undefined && summary.qualifyingArms.length > 0
        ? ` (${summary.qualifyingArms.join(', ')})`
        : ''

    lines.push(`  proposal: ${summary.proposalMessage}${armsSuffix}`)
  } else if (summary.proposalId !== undefined) {
    lines.push(`  proposal: ${summary.proposalId}`)
  }

  return lines
}
