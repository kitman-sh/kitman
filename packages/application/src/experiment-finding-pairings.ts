import {
  createId,
  extractSideFindingsFromOutput,
  findingRuleOf,
  normalizeFindingFile,
  pairFindings,
  parseFindingIdLocation,
  summarizeExperimentFindingPairings as summarizePairingClusters,
  type ExperimentFindingPairing,
  type ExperimentFindingPairingSummary,
  type ExperimentOwner,
  type ReviewFindingFate,
  type ReviewFindingSeverity,
  type ReviewPairedReferenceEntry,
  type ReviewPairReferenceFinding
} from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import {
  experimentPairElements,
  experiments,
  experimentFindingPairings,
  experimentSideAttempts,
  reviewFindings,
  runs,
  stepAttempts
} from '@kitman/db'
import { readableRun, TeamReader } from '@kitman/db/team-reader'
import { and, asc, eq, inArray, isNull, ne, notInArray, or } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import { ApplicationNotFoundError } from './errors'
import { isPairElementExcludedIn } from './experiment-pair-elements'
import type { Transaction } from './program-journal'

type Reader = KitmanDbValue | Transaction

const maxRootHops = 100

const ownerOfRow = (row: { readonly workspaceId: string; readonly teamId: string | null }): ExperimentOwner => ({
  workspaceId: row.workspaceId,
  ...(row.teamId === null ? undefined : { teamId: row.teamId })
})

const ownerWhere = (
  table: { readonly workspaceId: AnyPgColumn; readonly teamId: AnyPgColumn },
  owner: ExperimentOwner
) =>
  and(
    eq(table.workspaceId, owner.workspaceId),
    owner.teamId === undefined ? isNull(table.teamId) : eq(table.teamId, owner.teamId)
  )

const objectOf = (value: JsonValue | null | undefined): JsonObject | undefined =>
  value !== null && value !== undefined && RuntimeType.isJsonObject(value) ? value : undefined

const positiveIntOf = (value: JsonValue | undefined): number | undefined =>
  RuntimeType.isNumber(value) && Number.isInteger(value) && value >= 1 ? value : undefined

const metadataSeatAndRound = (executionJson: { readonly metadata?: Record<string, JsonValue> } | null | undefined) => {
  const metadata = executionJson?.metadata

  if (metadata === undefined) return {}
  const rawSeat = metadata.seat
  const seat = RuntimeType.isString(rawSeat) && rawSeat.trim().length > 0 ? rawSeat.trim() : undefined
  const round = positiveIntOf(metadata.round)

  return {
    ...(seat === undefined ? undefined : { seat }),
    ...(round === undefined ? undefined : { round })
  }
}

/** Resolves the cluster root Run id by walking `parentRunId` (and `continuesRunId` when no parent exists). */
export const clusterRootRunIdOf = (
  tx: Pick<Transaction, 'select'>,
  run: Pick<typeof runs.$inferSelect, 'id' | 'parentRunId' | 'continuesRunId'>
): Effect.Effect<string, Error> =>
  Effect.gen(function* () {
    const visited = new Set<string>([run.id])
    let current = run

    for (let hop = 0; hop < maxRootHops; hop++) {
      const nextId = current.parentRunId ?? current.continuesRunId

      if (nextId === null || visited.has(nextId)) break
      visited.add(nextId)

      const [parent] = yield* tx
        .select({
          id: runs.id,
          parentRunId: runs.parentRunId,
          continuesRunId: runs.continuesRunId
        })
        .from(runs)
        .where(eq(runs.id, nextId))
        .limit(1)

      if (parent === undefined) break
      current = parent
    }

    return current.id
  })

type OutputFindingLocation = {
  readonly file: string
  readonly line: number
  readonly endLine?: number | undefined
  readonly rule?: string | undefined
  readonly detail?: string | undefined
}

const parseOutputFindingsById = (outputJson: JsonValue | null | undefined): Map<string, OutputFindingLocation> => {
  const map = new Map<string, OutputFindingLocation>()
  const output = objectOf(outputJson)

  if (output === undefined) return map

  const collect = (value: JsonValue | undefined) => {
    if (!Array.isArray(value)) return

    for (const item of value) {
      if (!RuntimeType.isJsonObject(item)) continue
      const id = item.id
      const file = item.file
      const line = item.line

      if (!RuntimeType.isString(id) || id.length === 0 || map.has(id)) continue

      if (!RuntimeType.isString(file) || !RuntimeType.isNumber(line) || !Number.isInteger(line)) continue
      const rawEndLine = item.endLine
      const endLine = RuntimeType.isNumber(rawEndLine) && Number.isInteger(rawEndLine) ? rawEndLine : undefined
      const detail = RuntimeType.isString(item.detail) ? item.detail : undefined
      const rule = findingRuleOf({ rule: RuntimeType.isString(item.rule) ? item.rule : undefined, detail })

      map.set(id, {
        file,
        line,
        ...(endLine === undefined ? undefined : { endLine }),
        ...(rule === undefined ? undefined : { rule }),
        ...(detail === undefined ? undefined : { detail })
      })
    }
  }

  collect(output.findings)
  collect(output.outOfScopeFindings)

  return map
}

const parseAttemptSeatFindingsByAnchor = (
  submittedOutputs: readonly (JsonValue | null)[]
): Map<string, { readonly endLine?: number; readonly rule?: string }> => {
  const map = new Map<string, { readonly endLine?: number; readonly rule?: string }>()

  for (const outputJson of submittedOutputs) {
    const findings = extractSideFindingsFromOutput(outputJson)

    if (findings === undefined) continue

    for (const finding of findings) {
      const anchor = `${normalizeFindingFile(finding.file)}:${finding.line}`
      const existing = map.get(anchor)
      const rule = findingRuleOf(finding)

      if (existing === undefined) {
        map.set(anchor, {
          ...(finding.endLine === undefined ? undefined : { endLine: finding.endLine }),
          ...(rule === undefined ? undefined : { rule })
        })
      } else {
        map.set(anchor, {
          ...(existing.endLine !== undefined
            ? { endLine: existing.endLine }
            : finding.endLine === undefined
              ? undefined
              : { endLine: finding.endLine }),
          ...(existing.rule !== undefined ? { rule: existing.rule } : rule === undefined ? undefined : { rule })
        })
      }
    }
  }

  return map
}

/**
 * Loads a completed Review Run's indexed findings (`review_findings`) enriched with file, line window,
 * and rule metadata from the Run's merged Output and its raising `StepAttempt` Outputs.
 */
export const loadReviewReferenceFindingsIn = (
  tx: Reader,
  referenceRun: Pick<typeof runs.$inferSelect, 'id' | 'workspaceId' | 'outputJson'>,
  options?: { readonly seat?: string | undefined }
): Effect.Effect<readonly ReviewPairReferenceFinding[], Error> =>
  Effect.gen(function* () {
    const indexed = yield* tx
      .select()
      .from(reviewFindings)
      .where(
        and(eq(reviewFindings.workspaceId, referenceRun.workspaceId), eq(reviewFindings.reviewRunId, referenceRun.id))
      )
      .orderBy(asc(reviewFindings.reviewLineage), asc(reviewFindings.findingId))

    if (indexed.length === 0) return []

    const seatFilter = options?.seat
    const filtered = seatFilter === undefined ? indexed : indexed.filter(row => row.seats.includes(seatFilter))

    if (filtered.length === 0) return []

    const outputById = parseOutputFindingsById(referenceRun.outputJson)
    const raisingAttemptIds = [...new Set(filtered.flatMap(row => row.raisedBy))]

    const raisingAttempts =
      raisingAttemptIds.length === 0
        ? []
        : yield* tx
            .select({ id: stepAttempts.id, submittedOutputJson: stepAttempts.submittedOutputJson })
            .from(stepAttempts)
            .where(inArray(stepAttempts.id, raisingAttemptIds))

    const attemptOutputById = new Map<string, JsonValue | null>(
      raisingAttempts.map(attempt => [attempt.id, attempt.submittedOutputJson])
    )

    const allAttemptAnchors = parseAttemptSeatFindingsByAnchor(
      raisingAttempts.map(attempt => attempt.submittedOutputJson)
    )

    const references: ReviewPairReferenceFinding[] = []

    for (const row of filtered) {
      const fromOutput = outputById.get(row.findingId)
      const fallback = fromOutput === undefined ? parseFindingIdLocation(row.findingId) : undefined
      const file = fromOutput?.file ?? fallback?.file ?? ''
      const line = fromOutput?.line ?? fallback?.line ?? 0

      if (normalizeFindingFile(file).length === 0) continue

      const rowAnchors =
        row.raisedBy.length > 0
          ? parseAttemptSeatFindingsByAnchor(row.raisedBy.map(attemptId => attemptOutputById.get(attemptId) ?? null))
          : allAttemptAnchors

      const enriched =
        rowAnchors.get(`${normalizeFindingFile(file)}:${line}`) ??
        allAttemptAnchors.get(`${normalizeFindingFile(file)}:${line}`)

      const endLine = fromOutput?.endLine ?? fallback?.endLine ?? enriched?.endLine
      const rule = fromOutput?.rule ?? enriched?.rule

      references.push({
        findingId: row.findingId,
        reviewLineage: row.reviewLineage,
        file,
        line,
        ...(endLine === undefined ? undefined : { endLine }),
        ...(rule === undefined ? undefined : { rule }),
        ...(fromOutput?.detail === undefined ? undefined : { detail: fromOutput.detail }),
        severity: row.severity,
        blocking: row.blocking,
        seats: [...row.seats],
        fate: row.fate
      })
    }

    return references
  })

const storePairingIn = (
  tx: Transaction,
  input: {
    readonly sideRow: typeof experimentSideAttempts.$inferSelect
    readonly referenceRun: Pick<
      typeof runs.$inferSelect,
      'id' | 'workspaceId' | 'parentRunId' | 'continuesRunId' | 'outputJson'
    >
    readonly seat?: string | undefined
    readonly round?: number | undefined
    readonly sideOutputJson: JsonValue
    readonly now: Date
  }
): Effect.Effect<boolean, Error> =>
  Effect.gen(function* () {
    const sideFindings = extractSideFindingsFromOutput(input.sideOutputJson)

    if (sideFindings === undefined) return false

    const referenceFindings = yield* loadReviewReferenceFindingsIn(tx, input.referenceRun, {
      ...(input.seat === undefined ? undefined : { seat: input.seat })
    })

    const paired = pairFindings(referenceFindings, [
      {
        arm: input.sideRow.arm,
        sideAttemptId: input.sideRow.id,
        ...(input.seat === undefined ? undefined : { seat: input.seat }),
        ...(input.round === undefined ? undefined : { round: input.round }),
        findings: sideFindings
      }
    ])

    const armResult = paired.arms[0]

    if (armResult === undefined) return false

    const rootRunId = yield* clusterRootRunIdOf(tx, input.referenceRun)

    yield* tx
      .insert(experimentFindingPairings)
      .values({
        id: createId(),
        experimentId: input.sideRow.experimentId,
        workspaceId: input.sideRow.workspaceId,
        teamId: input.sideRow.teamId,
        sideAttemptId: input.sideRow.id,
        referenceRunId: input.referenceRun.id,
        rootRunId,
        pairElementId: input.sideRow.pairElementId,
        arm: input.sideRow.arm,
        seat: input.seat ?? null,
        round: input.round ?? null,
        referenceCount: armResult.referenceCount,
        foundCount: armResult.foundCount,
        unmatchedCount: armResult.unmatchedCount,
        referencesJson: armResult.reference,
        unmatchedJson: armResult.unmatched,
        pairedAt: input.now,
        updatedAt: input.now
      })
      .onConflictDoUpdate({
        target: [
          experimentFindingPairings.experimentId,
          experimentFindingPairings.pairElementId,
          experimentFindingPairings.arm
        ],
        set: {
          sideAttemptId: input.sideRow.id,
          referenceRunId: input.referenceRun.id,
          rootRunId,
          seat: input.seat ?? null,
          round: input.round ?? null,
          referenceCount: armResult.referenceCount,
          foundCount: armResult.foundCount,
          unmatchedCount: armResult.unmatchedCount,
          referencesJson: armResult.reference,
          unmatchedJson: armResult.unmatched,
          updatedAt: input.now
        }
      })

    return true
  })

/**
 * Pairs a newly completed, non-overhead side attempt against its reference Review Run's indexed findings.
 * Preserves KIT-837's lock order: only performs unlocked reads on `runs`, `review_findings`, and `step_attempts`,
 * then upserts into `experiment_finding_pairings`.
 *
 * When the reference Review Run has not yet completed (e.g. a live `paired`/`shadow` side attempt finishing early),
 * pairing is deferred until `indexReviewRunFindingsIn` runs for that Review Run.
 */
export const pairSideAttemptWithReferenceIn = (
  tx: Transaction,
  sideRow: typeof experimentSideAttempts.$inferSelect,
  attempt: Pick<typeof stepAttempts.$inferSelect, 'executionJson'>,
  outputJson: JsonValue | undefined,
  now: Date
): Effect.Effect<boolean, Error> =>
  Effect.gen(function* () {
    if (sideRow.overhead) return false

    if (yield* isPairElementExcludedIn(tx, sideRow.experimentId, sideRow.pairElementId)) return false

    const effectiveOutput = outputJson ?? sideRow.outputJson

    if (effectiveOutput === null || effectiveOutput === undefined) return false

    const [referenceRun] = yield* tx
      .select({
        id: runs.id,
        workspaceId: runs.workspaceId,
        role: runs.role,
        status: runs.status,
        parentRunId: runs.parentRunId,
        continuesRunId: runs.continuesRunId,
        outputJson: runs.outputJson
      })
      .from(runs)
      .where(and(eq(runs.id, sideRow.runId), eq(runs.workspaceId, sideRow.workspaceId)))
      .limit(1)

    if (referenceRun === undefined || referenceRun.role !== 'review' || referenceRun.status !== 'completed')
      return false

    const { seat, round } = metadataSeatAndRound(attempt.executionJson)

    return yield* storePairingIn(tx, {
      sideRow,
      referenceRun,
      ...(seat === undefined ? undefined : { seat }),
      ...(round === undefined ? undefined : { round }),
      sideOutputJson: effectiveOutput,
      now
    })
  })

/**
 * Pairs any already-completed non-overhead side attempts attached to a live Review Run once that Review Run
 * finishes and indexes its findings (covering paired/shadow runs where a side attempt finishes first).
 */
export const pairCompletedSideAttemptsForReferenceRunIn = (
  tx: Transaction,
  referenceRun: Pick<
    typeof runs.$inferSelect,
    'id' | 'workspaceId' | 'role' | 'parentRunId' | 'continuesRunId' | 'outputJson'
  >,
  now: Date
): Effect.Effect<number, Error> =>
  Effect.gen(function* () {
    if (referenceRun.role !== 'review') return 0

    const completedSides = yield* tx
      .select({
        side: experimentSideAttempts,
        executionJson: stepAttempts.executionJson
      })
      .from(experimentSideAttempts)
      .innerJoin(stepAttempts, eq(stepAttempts.id, experimentSideAttempts.stepAttemptId))
      .where(
        and(
          eq(experimentSideAttempts.workspaceId, referenceRun.workspaceId),
          eq(experimentSideAttempts.runId, referenceRun.id),
          eq(experimentSideAttempts.status, 'completed'),
          eq(experimentSideAttempts.overhead, false)
        )
      )
      .orderBy(asc(experimentSideAttempts.createdAt), asc(experimentSideAttempts.id))

    let stored = 0

    for (const { side, executionJson } of completedSides) {
      if (side.outputJson === null) continue

      if (yield* isPairElementExcludedIn(tx, side.experimentId, side.pairElementId)) continue
      const { seat, round } = metadataSeatAndRound(executionJson)

      const didStore = yield* storePairingIn(tx, {
        sideRow: side,
        referenceRun,
        ...(seat === undefined ? undefined : { seat }),
        ...(round === undefined ? undefined : { round }),
        sideOutputJson: side.outputJson,
        now
      })

      if (didStore) stored++
    }

    return stored
  })

const foundShareOf = (foundCount: number, referenceCount: number): number | null =>
  referenceCount === 0 ? null : foundCount / referenceCount

const liveFatesFor = (
  db: Reader,
  workspaceId: string,
  rows: readonly (typeof experimentFindingPairings.$inferSelect)[]
): Effect.Effect<
  Map<
    string,
    { readonly fate: ReviewFindingFate; readonly severity: ReviewFindingSeverity; readonly blocking: boolean }
  >,
  Error
> =>
  Effect.gen(function* () {
    const pairs = new Map<string, { readonly reviewLineage: string; readonly findingId: string }>()

    for (const row of rows) {
      for (const ref of row.referencesJson) {
        if (ref.reviewLineage === undefined) continue
        pairs.set(encodeJsonStringSync([ref.reviewLineage, ref.findingId]), {
          reviewLineage: ref.reviewLineage,
          findingId: ref.findingId
        })
      }
    }

    const result = new Map<
      string,
      { readonly fate: ReviewFindingFate; readonly severity: ReviewFindingSeverity; readonly blocking: boolean }
    >()

    if (pairs.size === 0) return result

    const lineages = [...new Set([...pairs.values()].map(entry => entry.reviewLineage))]
    const findingIds = [...new Set([...pairs.values()].map(entry => entry.findingId))]

    const found = yield* db
      .select({
        reviewLineage: reviewFindings.reviewLineage,
        findingId: reviewFindings.findingId,
        fate: reviewFindings.fate,
        severity: reviewFindings.severity,
        blocking: reviewFindings.blocking
      })
      .from(reviewFindings)
      .where(
        and(
          eq(reviewFindings.workspaceId, workspaceId),
          inArray(reviewFindings.reviewLineage, lineages),
          inArray(reviewFindings.findingId, findingIds)
        )
      )

    for (const row of found) {
      const key = encodeJsonStringSync([row.reviewLineage, row.findingId])

      if (pairs.has(key)) {
        result.set(key, {
          fate: row.fate,
          severity: row.severity,
          blocking: row.blocking
        })
      }
    }

    return result
  })

const withLiveFates = (
  references: readonly ReviewPairedReferenceEntry[],
  fates: Map<
    string,
    { readonly fate: ReviewFindingFate; readonly severity: ReviewFindingSeverity; readonly blocking: boolean }
  >
): readonly ReviewPairedReferenceEntry[] =>
  references.map(ref => {
    if (ref.reviewLineage === undefined) return ref
    const live = fates.get(encodeJsonStringSync([ref.reviewLineage, ref.findingId]))

    if (live === undefined) return ref

    return {
      ...ref,
      fate: live.fate,
      severity: live.severity,
      blocking: live.blocking
    }
  })

/**
 * Lists stored finding pairings for an Experiment visible to the current `TeamReader`
 * (strict Workspace/Team/Transcripts isolation via `readableRun`), excluding yielded/overhead attempts,
 * and refreshing each reference finding's `fate` from `review_findings`.
 */
export const listExperimentFindingPairings = (
  db: Reader,
  owner: ExperimentOwner,
  experimentId: string,
  options?: { readonly rootRunId?: string | undefined; readonly arm?: string | undefined }
): Effect.Effect<readonly ExperimentFindingPairing[], Error> =>
  Effect.gen(function* () {
    const reader = yield* TeamReader

    const [experiment] = yield* db
      .select({ id: experiments.id })
      .from(experiments)
      .where(and(ownerWhere(experiments, owner), eq(experiments.id, experimentId)))
      .limit(1)

    if (experiment === undefined) return yield* new ApplicationNotFoundError(`Experiment "${experimentId}" not found`)

    const rows = yield* db
      .select({ pairing: experimentFindingPairings })
      .from(experimentFindingPairings)
      .innerJoin(runs, eq(runs.id, experimentFindingPairings.referenceRunId))
      .innerJoin(experimentSideAttempts, eq(experimentSideAttempts.id, experimentFindingPairings.sideAttemptId))
      .leftJoin(
        experimentPairElements,
        and(
          eq(experimentPairElements.experimentId, experimentFindingPairings.experimentId),
          eq(experimentPairElements.pairElementId, experimentFindingPairings.pairElementId)
        )
      )
      .where(
        and(
          ownerWhere(experimentFindingPairings, owner),
          eq(experimentFindingPairings.experimentId, experimentId),
          eq(experimentSideAttempts.status, 'completed'),
          eq(experimentSideAttempts.overhead, false),
          or(
            isNull(experimentPairElements.id),
            and(
              notInArray(experimentPairElements.status, ['arm_unavailable', 'incomplete', 'skipped']),
              or(ne(experimentPairElements.design, 'shadow'), eq(experimentPairElements.liveArmUnavailable, false))
            )
          ),
          options?.rootRunId === undefined ? undefined : eq(experimentFindingPairings.rootRunId, options.rootRunId),
          options?.arm === undefined ? undefined : eq(experimentFindingPairings.arm, options.arm),
          readableRun(reader)
        )
      )
      .orderBy(
        asc(experimentFindingPairings.rootRunId),
        asc(experimentFindingPairings.pairElementId),
        asc(experimentFindingPairings.arm)
      )

    const pairings = rows.map(row => row.pairing)
    const fates = yield* liveFatesFor(db, owner.workspaceId, pairings)

    return pairings.map(row => ({
      id: row.id,
      experimentId: row.experimentId,
      owner: ownerOfRow(row),
      sideAttemptId: row.sideAttemptId,
      referenceRunId: row.referenceRunId,
      rootRunId: row.rootRunId,
      pairElementId: row.pairElementId,
      arm: row.arm,
      ...(row.seat === null ? undefined : { seat: row.seat }),
      ...(row.round === null ? undefined : { round: row.round }),
      referenceCount: row.referenceCount,
      foundCount: row.foundCount,
      unmatchedCount: row.unmatchedCount,
      foundShare: foundShareOf(row.foundCount, row.referenceCount),
      reference: withLiveFates(row.referencesJson, fates),
      unmatched: [...row.unmatchedJson],
      pairedAt: row.pairedAt.toISOString(),
      updatedAt: row.updatedAt.toISOString()
    }))
  })

/**
 * Summarizes an Experiment's stored Review finding pairings per cluster (`rootRunId`) and `arm`,
 * giving the share of reference findings found and keeping each reference finding's latest `fate` beside it.
 * Enforces Workspace/Team/Transcripts isolation via `listExperimentFindingPairings`.
 */
export const summarizeExperimentFindingPairings = (
  db: Reader,
  owner: ExperimentOwner,
  experimentId: string
): Effect.Effect<ExperimentFindingPairingSummary, Error> =>
  Effect.gen(function* () {
    const pairings = yield* listExperimentFindingPairings(db, owner, experimentId)

    return {
      experimentId,
      owner,
      clusters: summarizePairingClusters(pairings)
    }
  })
