import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import { ExperimentArmName, ExperimentOwner } from './experiment'
import { ReviewFindingFate, ReviewFindingSeverity } from './review-finding'
import * as RuntimeType from './runtime-type'

/** Match outcome for a reference finding against a side attempt, or for an extra side finding. */
export const ReviewFindingPairStatuses = ['found', 'missed', 'unmatched'] as const

export const ReviewFindingPairStatus = Schema.Literals(ReviewFindingPairStatuses)

export type ReviewFindingPairStatus = (typeof ReviewFindingPairStatus)['Type']

export const ReviewFindingReferencePairStatus = Schema.Literals(['found', 'missed'])

export type ReviewFindingReferencePairStatus = (typeof ReviewFindingReferencePairStatus)['Type']

/** Reference finding input to `pairFindings` (from indexed `review_findings` + Review output). */
export interface ReviewPairReferenceFinding {
  readonly findingId: string
  readonly reviewLineage?: string | undefined
  readonly file: string
  readonly line: number
  readonly endLine?: number | undefined
  readonly rule?: string | undefined
  readonly detail?: string | undefined
  readonly severity?: ReviewFindingSeverity | undefined
  readonly blocking?: boolean | undefined
  readonly seats?: readonly string[] | undefined
  readonly fate?: ReviewFindingFate | undefined
}

/** One finding emitted by a side attempt's Review seat Output. */
export interface ReviewPairCandidateFinding {
  readonly file: string
  readonly line: number
  readonly endLine?: number | undefined
  readonly rule?: string | undefined
  readonly detail?: string | undefined
  readonly severity?: ReviewFindingSeverity | undefined
}

/** One arm's side-attempt Output for the same seat and round. */
export interface ReviewPairSideOutput {
  readonly arm: string
  readonly sideAttemptId?: string | undefined
  readonly seat?: string | undefined
  readonly round?: number | undefined
  readonly findings: readonly ReviewPairCandidateFinding[]
}

/** Side finding metadata attached to a `found` reference entry. */
export const ReviewPairedSideRef = Schema.Struct({
  file: Schema.String,
  line: Schema.Int,
  endLine: Schema.optionalKey(Schema.Int),
  rule: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  severity: Schema.optionalKey(ReviewFindingSeverity)
})

export type ReviewPairedSideRef = (typeof ReviewPairedSideRef)['Type']

/** A reference finding paired against one arm (`found` or `missed`), keeping its fate beside it. */
export const ReviewPairedReferenceEntry = Schema.Struct({
  findingId: Schema.String.check(Schema.isMinLength(1)),
  reviewLineage: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  file: Schema.String,
  line: Schema.Int,
  endLine: Schema.optionalKey(Schema.Int),
  rule: Schema.optionalKey(Schema.String),
  severity: Schema.optionalKey(ReviewFindingSeverity),
  blocking: Schema.optionalKey(Schema.Boolean),
  seats: Schema.optionalKey(Schema.Array(Schema.String)),
  fate: Schema.optionalKey(ReviewFindingFate),
  status: ReviewFindingReferencePairStatus,
  matchedFinding: Schema.optionalKey(ReviewPairedSideRef)
})

export type ReviewPairedReferenceEntry = (typeof ReviewPairedReferenceEntry)['Type']

/** A side finding that matched no reference finding. */
export const ReviewUnmatchedSideFinding = Schema.Struct({
  status: Schema.Literal('unmatched'),
  file: Schema.String,
  line: Schema.Int,
  endLine: Schema.optionalKey(Schema.Int),
  rule: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  severity: Schema.optionalKey(ReviewFindingSeverity)
})

export type ReviewUnmatchedSideFinding = (typeof ReviewUnmatchedSideFinding)['Type']

/** Pairing result for one arm's side-attempt Output. */
export interface ReviewFindingArmPairing {
  readonly arm: string
  readonly sideAttemptId?: string | undefined
  readonly seat?: string | undefined
  readonly round?: number | undefined
  readonly reference: readonly ReviewPairedReferenceEntry[]
  readonly unmatched: readonly ReviewUnmatchedSideFinding[]
  readonly referenceCount: number
  readonly foundCount: number
  readonly unmatchedCount: number
  readonly foundShare: number | null
}

/** Result of `pairFindings(reference, sideOutputs)`. */
export interface ReviewFindingPairingResult {
  readonly arms: readonly ReviewFindingArmPairing[]
}

export interface PairFindingsOptions {
  /**
   * Optional symmetric expansion added to each finding's `[line, endLine]` interval when checking overlap.
   * Defaults to `0` (exact interval overlap — ADR-0145 ships no arbitrary thresholds).
   */
  readonly lineWindow?: number | undefined
}

/** Stored pairing record for one Experiment side attempt (pair element + arm). */
export const ExperimentFindingPairing = Schema.Struct({
  id: Id,
  experimentId: Id,
  owner: ExperimentOwner,
  sideAttemptId: Id,
  referenceRunId: Id,
  rootRunId: Id,
  pairElementId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  arm: ExperimentArmName,
  seat: Schema.optionalKey(Schema.String),
  round: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  referenceCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  foundCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  unmatchedCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  foundShare: Schema.NullOr(Schema.Finite),
  reference: Schema.Array(ReviewPairedReferenceEntry),
  unmatched: Schema.Array(ReviewUnmatchedSideFinding),
  pairedAt: Timestamp,
  updatedAt: Timestamp
})

export type ExperimentFindingPairing = (typeof ExperimentFindingPairing)['Type']

/** Reference finding entry in a cluster (`rootRunId`) + arm summary, with its fate kept beside it. */
export const ReviewClusterReferenceEntry = Schema.Struct({
  ...ReviewPairedReferenceEntry.fields,
  pairElementId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))
})

export type ReviewClusterReferenceEntry = (typeof ReviewClusterReferenceEntry)['Type']

/** Per-cluster (`rootRunId`) and arm summary feeding the `finding_fates` quality measure (s3-verdicts). */
export const ExperimentFindingClusterSummary = Schema.Struct({
  rootRunId: Id,
  arm: ExperimentArmName,
  referenceCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  foundCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  unmatchedCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  foundShare: Schema.NullOr(Schema.Finite),
  pairElementIds: Schema.Array(Schema.String),
  references: Schema.Array(ReviewClusterReferenceEntry),
  unmatched: Schema.Array(ReviewUnmatchedSideFinding)
})

export type ExperimentFindingClusterSummary = (typeof ExperimentFindingClusterSummary)['Type']

/** Experiment-wide summary of stored Review finding pairings grouped by `(rootRunId, arm)`. */
export const ExperimentFindingPairingSummary = Schema.Struct({
  experimentId: Id,
  owner: ExperimentOwner,
  clusters: Schema.Array(ExperimentFindingClusterSummary)
})

export type ExperimentFindingPairingSummary = (typeof ExperimentFindingPairingSummary)['Type']

const leadingRulePattern = /^\[([^\]\r\n]+)\](?:\s|$)/u

const findingIdLocationPattern = /^(.+):(\d+)(?:-(\d+))?(?:\s+\(\d+\))?$/u

const reviewSeverities = new Set<string>(['blocker', 'major', 'minor'])

const isReviewSeverity = (value: RuntimeType.JsonValue | undefined): value is ReviewFindingSeverity =>
  RuntimeType.isString(value) && reviewSeverities.has(value)

/** Normalizes a repository-relative file path for finding matching. */
export const normalizeFindingFile = (file: string): string => {
  let normalized = file.trim().replaceAll('\\', '/').replaceAll(/\/+/gu, '/')

  while (normalized.startsWith('./')) normalized = normalized.slice(2)

  while (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1)

  return normalized
}

/** Extracts the leading `[rule]` prefix written by Review's `detailOf` helper, if present. */
export const extractRuleFromDetail = (detail: string | undefined): string | undefined => {
  if (detail === undefined) return undefined
  const match = leadingRulePattern.exec(detail.trim())
  const rule = match?.[1]?.trim()

  return rule !== undefined && rule.length > 0 ? rule : undefined
}

/** Normalizes a rule string for equality comparison. */
export const normalizeFindingRule = (rule: string | undefined): string | undefined => {
  if (rule === undefined) return undefined
  const collapsed = rule.trim().replaceAll(/\s+/gu, ' ').toLowerCase()

  return collapsed.length > 0 ? collapsed : undefined
}

/** Resolves the effective rule from explicit `rule` first, falling back to `[rule]` in `detail`. */
export const findingRuleOf = (finding: {
  readonly rule?: string | undefined
  readonly detail?: string | undefined
}): string | undefined => {
  const explicit = finding.rule?.trim()

  if (explicit !== undefined && explicit.length > 0) return explicit

  return extractRuleFromDetail(finding.detail)
}

/**
 * Parses `file:line`, `file:line (2)`, or `file:start-end` finding ids produced by Review's merge.
 * Returns `{ file: '', line: 0 }` when the id is not a file/line anchor (e.g. `gap: ...`).
 */
export const parseFindingIdLocation = (findingId: string) => {
  const match = findingIdLocationPattern.exec(findingId.trim())

  if (match === null) return { file: '', line: 0 }

  const file = match[1] ?? ''
  const start = Number.parseInt(match[2] ?? '', 10)
  const rawEnd = match[3] === undefined ? undefined : Number.parseInt(match[3], 10)

  if (!Number.isInteger(start) || start < 0) return { file: '', line: 0 }

  if (rawEnd !== undefined && Number.isInteger(rawEnd) && rawEnd >= start) {
    return rawEnd === start ? { file, line: start } : { file, line: start, endLine: rawEnd }
  }

  return { file, line: start }
}

/** Computes a normalized closed `[start, end]` line window for a finding. */
export const lineWindowOf = (finding: { readonly line: number; readonly endLine?: number | undefined }) => {
  const end = finding.endLine ?? finding.line

  return {
    start: Math.min(finding.line, end),
    end: Math.max(finding.line, end)
  }
}

/** Returns true when two closed line intervals overlap (optionally expanded by `tolerance`). */
export const lineWindowsOverlap = (
  left: { readonly line: number; readonly endLine?: number | undefined },
  right: { readonly line: number; readonly endLine?: number | undefined },
  tolerance = 0
): boolean => {
  const a = lineWindowOf(left)
  const b = lineWindowOf(right)
  const pad = Math.max(0, tolerance)

  return a.start - pad <= b.end && b.start - pad <= a.end
}

const overlapLength = (
  left: { readonly line: number; readonly endLine?: number | undefined },
  right: { readonly line: number; readonly endLine?: number | undefined }
): number => {
  const a = lineWindowOf(left)
  const b = lineWindowOf(right)

  return Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start) + 1)
}

/**
 * Checks whether a reference finding and a side finding match using Review's merge keys:
 * normalized file path, overlapping line window, and normalized rule equality.
 */
export const findingsPairMatch = (
  reference: {
    readonly file: string
    readonly line: number
    readonly endLine?: number | undefined
    readonly rule?: string | undefined
    readonly detail?: string | undefined
  },
  side: {
    readonly file: string
    readonly line: number
    readonly endLine?: number | undefined
    readonly rule?: string | undefined
    readonly detail?: string | undefined
  },
  tolerance = 0
): boolean => {
  const refFile = normalizeFindingFile(reference.file)
  const sideFile = normalizeFindingFile(side.file)

  if (refFile.length === 0 || sideFile.length === 0 || refFile !== sideFile) return false

  if (!lineWindowsOverlap(reference, side, tolerance)) return false

  const refRule = normalizeFindingRule(findingRuleOf(reference))
  const sideRule = normalizeFindingRule(findingRuleOf(side))

  return refRule === sideRule
}

/**
 * Extracts side findings from a submitted Review seat `Output` JSON value.
 * Returns `undefined` when `output` is not an object with a `findings` array.
 */
export const extractSideFindingsFromOutput = (
  output: RuntimeType.JsonValue | null | undefined
): readonly ReviewPairCandidateFinding[] | undefined => {
  if (output === null || output === undefined || !RuntimeType.isJsonObject(output)) return undefined
  const raw = output.findings

  if (!Array.isArray(raw)) return undefined

  const extracted: ReviewPairCandidateFinding[] = []

  for (const item of raw) {
    if (!RuntimeType.isJsonObject(item)) continue
    const file = item.file
    const line = item.line

    if (!RuntimeType.isString(file) || !RuntimeType.isNumber(line) || !Number.isInteger(line)) continue

    const rawEndLine = item.endLine
    const endLine = RuntimeType.isNumber(rawEndLine) && Number.isInteger(rawEndLine) ? rawEndLine : undefined
    const detail = RuntimeType.isString(item.detail) ? item.detail : undefined
    const rule = findingRuleOf({ rule: RuntimeType.isString(item.rule) ? item.rule : undefined, detail })
    const severity = isReviewSeverity(item.severity) ? item.severity : undefined

    extracted.push({
      file,
      line,
      ...(endLine === undefined ? undefined : { endLine }),
      ...(rule === undefined ? undefined : { rule }),
      ...(detail === undefined ? undefined : { detail }),
      ...(severity === undefined ? undefined : { severity })
    })
  }

  return extracted
}

const toPairedSideRef = (finding: ReviewPairCandidateFinding): ReviewPairedSideRef => {
  const rule = findingRuleOf(finding)

  return {
    file: normalizeFindingFile(finding.file),
    line: finding.line,
    ...(finding.endLine === undefined ? undefined : { endLine: finding.endLine }),
    ...(rule === undefined ? undefined : { rule }),
    ...(finding.detail === undefined ? undefined : { detail: finding.detail }),
    ...(finding.severity === undefined ? undefined : { severity: finding.severity })
  }
}

const toUnmatchedSide = (finding: ReviewPairCandidateFinding): ReviewUnmatchedSideFinding => ({
  status: 'unmatched',
  ...toPairedSideRef(finding)
})

const foundShareOf = (foundCount: number, referenceCount: number): number | null =>
  referenceCount === 0 ? null : foundCount / referenceCount

/**
 * Pairs each arm's side-attempt Review findings against the reference Review's findings using
 * file path, overlapping line window, and rule (matching Review's merge keys).
 *
 * Each reference finding gets `found | missed` per arm (with its `fate` kept beside it when supplied).
 * Each unmatched side finding is recorded as `unmatched`.
 */
export const pairFindings = (
  reference: readonly ReviewPairReferenceFinding[],
  sideOutputs: readonly ReviewPairSideOutput[],
  options?: PairFindingsOptions
): ReviewFindingPairingResult => {
  const tolerance = options?.lineWindow ?? 0

  const arms: ReviewFindingArmPairing[] = sideOutputs.map(sideOutput => {
    const sideFindings = sideOutput.findings

    const candidates: {
      readonly refIndex: number
      readonly sideIndex: number
      readonly exactLine: boolean
      readonly overlap: number
      readonly startDistance: number
    }[] = []

    for (let refIndex = 0; refIndex < reference.length; refIndex++) {
      const refFinding = reference[refIndex]

      if (refFinding === undefined) continue
      const refWindow = lineWindowOf(refFinding)

      for (let sideIndex = 0; sideIndex < sideFindings.length; sideIndex++) {
        const sideFinding = sideFindings[sideIndex]

        if (sideFinding === undefined) continue

        if (!findingsPairMatch(refFinding, sideFinding, tolerance)) continue
        const sideWindow = lineWindowOf(sideFinding)

        candidates.push({
          refIndex,
          sideIndex,
          exactLine: refWindow.start === sideWindow.start && refWindow.end === sideWindow.end,
          overlap: overlapLength(refFinding, sideFinding),
          startDistance: Math.abs(refWindow.start - sideWindow.start)
        })
      }
    }

    candidates.sort((left, right) => {
      if (left.exactLine !== right.exactLine) return left.exactLine ? -1 : 1

      if (left.overlap !== right.overlap) return right.overlap - left.overlap

      if (left.startDistance !== right.startDistance) return left.startDistance - right.startDistance

      if (left.refIndex !== right.refIndex) return left.refIndex - right.refIndex

      return left.sideIndex - right.sideIndex
    })

    const matchedByRef = new Map<number, number>()
    const matchedSides = new Set<number>()

    for (const candidate of candidates) {
      if (matchedByRef.has(candidate.refIndex) || matchedSides.has(candidate.sideIndex)) continue
      matchedByRef.set(candidate.refIndex, candidate.sideIndex)
      matchedSides.add(candidate.sideIndex)
    }

    const pairedReference: ReviewPairedReferenceEntry[] = reference.map((refFinding, refIndex) => {
      const sideIndex = matchedByRef.get(refIndex)
      const matchedSide = sideIndex === undefined ? undefined : sideFindings[sideIndex]
      const rule = findingRuleOf(refFinding)

      const base = {
        findingId: refFinding.findingId,
        ...(refFinding.reviewLineage === undefined ? undefined : { reviewLineage: refFinding.reviewLineage }),
        file: normalizeFindingFile(refFinding.file),
        line: refFinding.line,
        ...(refFinding.endLine === undefined ? undefined : { endLine: refFinding.endLine }),
        ...(rule === undefined ? undefined : { rule }),
        ...(refFinding.severity === undefined ? undefined : { severity: refFinding.severity }),
        ...(refFinding.blocking === undefined ? undefined : { blocking: refFinding.blocking }),
        ...(refFinding.seats === undefined ? undefined : { seats: [...refFinding.seats] }),
        ...(refFinding.fate === undefined ? undefined : { fate: refFinding.fate })
      }

      return matchedSide === undefined
        ? { ...base, status: 'missed' as const }
        : { ...base, status: 'found' as const, matchedFinding: toPairedSideRef(matchedSide) }
    })

    const unmatched: ReviewUnmatchedSideFinding[] = sideFindings.flatMap((sideFinding, sideIndex) =>
      matchedSides.has(sideIndex) ? [] : [toUnmatchedSide(sideFinding)]
    )

    const foundCount = pairedReference.filter(entry => entry.status === 'found').length
    const referenceCount = pairedReference.length

    return {
      arm: sideOutput.arm,
      ...(sideOutput.sideAttemptId === undefined ? undefined : { sideAttemptId: sideOutput.sideAttemptId }),
      ...(sideOutput.seat === undefined ? undefined : { seat: sideOutput.seat }),
      ...(sideOutput.round === undefined ? undefined : { round: sideOutput.round }),
      reference: pairedReference,
      unmatched,
      referenceCount,
      foundCount,
      unmatchedCount: unmatched.length,
      foundShare: foundShareOf(foundCount, referenceCount)
    }
  })

  return { arms }
}

/**
 * Aggregates stored pair-element pairings by cluster (`rootRunId`) and `arm`, giving the share of
 * reference findings found and keeping each reference finding's fate beside it.
 *
 * When multiple pair elements share the same `(rootRunId, arm)` and reference finding key
 * `(reviewLineage, findingId)`, the finding is counted once with `'found'` winning over `'missed'`.
 */
export const summarizeExperimentFindingPairings = (
  pairings: readonly Pick<ExperimentFindingPairing, 'rootRunId' | 'arm' | 'pairElementId' | 'reference' | 'unmatched'>[]
): readonly ExperimentFindingClusterSummary[] => {
  const byCluster = new Map<
    string,
    {
      readonly rootRunId: string
      readonly arm: string
      readonly pairElementIds: Set<string>
      readonly referencesByKey: Map<string, ReviewClusterReferenceEntry>
      readonly unmatched: ReviewUnmatchedSideFinding[]
    }
  >()

  for (const pairing of pairings) {
    const clusterKey = JSON.stringify([pairing.rootRunId, pairing.arm])

    let bucket = byCluster.get(clusterKey)

    if (bucket === undefined) {
      bucket = {
        rootRunId: pairing.rootRunId,
        arm: pairing.arm,
        pairElementIds: new Set<string>(),
        referencesByKey: new Map<string, ReviewClusterReferenceEntry>(),
        unmatched: []
      }
      byCluster.set(clusterKey, bucket)
    }

    bucket.pairElementIds.add(pairing.pairElementId)

    for (const ref of pairing.reference) {
      const refKey = JSON.stringify([ref.reviewLineage ?? '', ref.findingId])
      const existing = bucket.referencesByKey.get(refKey)

      if (existing === undefined) {
        bucket.referencesByKey.set(refKey, { ...ref, pairElementId: pairing.pairElementId })
      } else if (existing.status === 'missed' && ref.status === 'found') {
        bucket.referencesByKey.set(refKey, { ...ref, pairElementId: pairing.pairElementId })
      } else if (existing.fate === undefined && ref.fate !== undefined) {
        bucket.referencesByKey.set(refKey, { ...existing, fate: ref.fate })
      }
    }

    for (const extra of pairing.unmatched) bucket.unmatched.push(extra)
  }

  return [...byCluster.values()]
    .map(bucket => {
      const references = [...bucket.referencesByKey.values()]
      const referenceCount = references.length
      const foundCount = references.filter(entry => entry.status === 'found').length

      return {
        rootRunId: bucket.rootRunId,
        arm: bucket.arm,
        referenceCount,
        foundCount,
        unmatchedCount: bucket.unmatched.length,
        foundShare: foundShareOf(foundCount, referenceCount),
        pairElementIds: [...bucket.pairElementIds].sort((left, right) => left.localeCompare(right)),
        references,
        unmatched: bucket.unmatched
      }
    })
    .sort((left, right) => {
      const byRoot = left.rootRunId.localeCompare(right.rootRunId)

      return byRoot !== 0 ? byRoot : left.arm.localeCompare(right.arm)
    })
}
