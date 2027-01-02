import {
  ExperimentPairSkipReasons,
  safeFailureSummary,
  type ExperimentOwner,
  type ExperimentPairElement,
  type ExperimentPairProgress,
  type ExperimentPairSkipCount,
  type ExperimentPairSkipReason
} from '@kitman/core'
import {
  experimentPairElements,
  experiments,
  experimentSideAttempts,
  questions,
  runs,
  stepAttempts,
  workUnits
} from '@kitman/db'
import { readableRun, TeamReader } from '@kitman/db/team-reader'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import { ApplicationNotFoundError } from './errors'
import type { Transaction } from './program-run/agent-step-unit'
import { failPendingSteers } from './steering-pending'

type Reader = KitmanDbValue | Transaction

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

export const toExperimentPairElement = (row: typeof experimentPairElements.$inferSelect): ExperimentPairElement => ({
  id: row.id,
  experimentId: row.experimentId,
  owner: ownerOfRow(row),
  runId: row.runId,
  liveStepAttemptId: row.liveStepAttemptId,
  pairElementId: row.pairElementId,
  design: row.design,
  ...(row.pinnedCommitSha === null ? undefined : { pinnedCommitSha: row.pinnedCommitSha }),
  status: row.status,
  ...(row.skipReason === null ? undefined : { skipReason: row.skipReason }),
  liveArmUnavailable: row.liveArmUnavailable,
  liveHasOutput: row.liveHasOutput,
  expectedArms: [...row.expectedArmsJson],
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
  ...(row.completedAt === null ? undefined : { completedAt: row.completedAt.toISOString() })
})

/**
 * Returns true when a tracked pair element must be excluded from quality pairs:
 * - `arm_unavailable`, `incomplete`, or `skipped` elements never enter quality pairs;
 * - in `shadow` design, any pair whose live attempt fell back (`liveArmUnavailable`) is excluded.
 * Missing rows (e.g. `replay` Experiments or direct side-attempt fixtures) are NOT excluded.
 */
export const isPairElementExcludedFromQualityPairs = (element: {
  readonly design: 'paired' | 'shadow'
  readonly status: typeof experimentPairElements.$inferSelect.status
  readonly liveArmUnavailable: boolean
}): boolean =>
  element.status === 'arm_unavailable' ||
  element.status === 'incomplete' ||
  element.status === 'skipped' ||
  (element.design === 'shadow' && element.liveArmUnavailable)

/** Checks whether `(experimentId, pairElementId)` is excluded from quality pairs. */
export const isPairElementExcludedIn = (
  tx: Reader,
  experimentId: string,
  pairElementId: string
): Effect.Effect<boolean, Error> =>
  Effect.map(
    tx
      .select({
        design: experimentPairElements.design,
        status: experimentPairElements.status,
        liveArmUnavailable: experimentPairElements.liveArmUnavailable
      })
      .from(experimentPairElements)
      .where(
        and(
          eq(experimentPairElements.experimentId, experimentId),
          eq(experimentPairElements.pairElementId, pairElementId)
        )
      )
      .limit(1),
    ([row]) => (row === undefined ? false : isPairElementExcludedFromQualityPairs(row))
  )

const allExpectedSideOutputsPresentIn = (
  tx: Reader,
  experimentId: string,
  pairElementId: string,
  expectedArms: readonly string[]
): Effect.Effect<boolean, Error> =>
  Effect.gen(function* () {
    if (expectedArms.length === 0) return true

    const rows = yield* tx
      .select({ arm: experimentSideAttempts.arm })
      .from(experimentSideAttempts)
      .where(
        and(
          eq(experimentSideAttempts.experimentId, experimentId),
          eq(experimentSideAttempts.pairElementId, pairElementId),
          eq(experimentSideAttempts.status, 'completed'),
          eq(experimentSideAttempts.overhead, false),
          sql`${experimentSideAttempts.outputJson} IS NOT NULL`,
          inArray(experimentSideAttempts.arm, [...expectedArms])
        )
      )

    const done = new Set(rows.map(row => row.arm))

    return expectedArms.every(arm => done.has(arm))
  })

const maybeCompletePairElementIn = (
  tx: Transaction,
  element: typeof experimentPairElements.$inferSelect,
  now: Date
): Effect.Effect<boolean, Error> =>
  Effect.gen(function* () {
    if (element.status !== 'open') return false

    if (element.design === 'shadow' && (element.liveArmUnavailable || !element.liveHasOutput)) return false

    const sidesComplete = yield* allExpectedSideOutputsPresentIn(
      tx,
      element.experimentId,
      element.pairElementId,
      element.expectedArmsJson
    )

    if (!sidesComplete) return false

    const [updated] = yield* tx
      .update(experimentPairElements)
      .set({
        status: 'complete',
        completedAt: now,
        updatedAt: now
      })
      .where(and(eq(experimentPairElements.id, element.id), eq(experimentPairElements.status, 'open')))
      .returning({ id: experimentPairElements.id })

    return updated !== undefined
  })

/**
 * Marks a pair element's live attempt as having produced an Output and transitions the element
 * to `complete` when every expected side attempt output is also present.
 * Never locks `experiments` to preserve KIT-837 lock order (`experiments -> step_attempts -> work_units -> runs -> experiment_side_attempts -> experiment_pair_elements`).
 */
export const markLivePairElementOutputIn = (
  tx: Transaction,
  experimentId: string,
  liveStepAttemptId: string,
  now: Date
): Effect.Effect<boolean, Error> =>
  Effect.gen(function* () {
    const [updated] = yield* tx
      .update(experimentPairElements)
      .set({ liveHasOutput: true, updatedAt: now })
      .where(
        and(
          eq(experimentPairElements.experimentId, experimentId),
          eq(experimentPairElements.liveStepAttemptId, liveStepAttemptId),
          eq(experimentPairElements.status, 'open')
        )
      )
      .returning()

    if (updated === undefined) return false

    return yield* maybeCompletePairElementIn(tx, updated, now)
  })

/**
 * Re-checks pair element completeness after a non-overhead side attempt finishes with an Output.
 * Transitions `open` -> `complete` once every expected side attempt (and for `shadow`, the live attempt) has an Output.
 */
export const refreshPairElementOnSideOutputIn = (
  tx: Transaction,
  experimentId: string,
  pairElementId: string,
  now: Date
): Effect.Effect<boolean, Error> =>
  Effect.gen(function* () {
    const [element] = yield* tx
      .select()
      .from(experimentPairElements)
      .where(
        and(
          eq(experimentPairElements.experimentId, experimentId),
          eq(experimentPairElements.pairElementId, pairElementId),
          eq(experimentPairElements.status, 'open')
        )
      )
      .for('update')
      .limit(1)

    if (element === undefined) return false

    return yield* maybeCompletePairElementIn(tx, element, now)
  })

/**
 * Marks every still-`open` pair element of a stopping Experiment as `incomplete` so it is
 * counted apart and never enters a measure.
 */
export const markIncompletePairElementsOnStopIn = (
  tx: Transaction,
  owner: ExperimentOwner,
  experimentId: string,
  now: Date
): Effect.Effect<{ readonly incompleteCount: number }, Error> =>
  Effect.map(
    tx
      .update(experimentPairElements)
      .set({
        status: 'incomplete',
        updatedAt: now
      })
      .where(
        and(
          ownerWhere(experimentPairElements, owner),
          eq(experimentPairElements.experimentId, experimentId),
          eq(experimentPairElements.status, 'open')
        )
      )
      .returning({ id: experimentPairElements.id }),
    rows => ({ incompleteCount: rows.length })
  )

/** Computes `experiments.show` pair progress and exclusion counts for a `paired` or `shadow` Experiment. */
export const experimentPairProgressIn = (
  db: Reader,
  owner: ExperimentOwner,
  experimentId: string
): Effect.Effect<ExperimentPairProgress, Error> =>
  Effect.gen(function* () {
    const statusRows = yield* db
      .select({
        status: experimentPairElements.status,
        total: sql<number>`count(*)::int`
      })
      .from(experimentPairElements)
      .where(and(ownerWhere(experimentPairElements, owner), eq(experimentPairElements.experimentId, experimentId)))
      .groupBy(experimentPairElements.status)

    const statusCounts = new Map<string, number>(statusRows.map(row => [row.status, Number(row.total)]))

    const [unavailableRow] = yield* db
      .select({
        total: sql<number>`count(*)::int`
      })
      .from(experimentPairElements)
      .where(
        and(
          ownerWhere(experimentPairElements, owner),
          eq(experimentPairElements.experimentId, experimentId),
          sql`(${experimentPairElements.liveArmUnavailable} IS TRUE OR ${experimentPairElements.status} = 'arm_unavailable')`
        )
      )

    const armUnavailable = Number(unavailableRow?.total ?? 0)

    const skipRows = yield* db
      .select({
        reason: experimentPairElements.skipReason,
        total: sql<number>`count(*)::int`
      })
      .from(experimentPairElements)
      .where(
        and(
          ownerWhere(experimentPairElements, owner),
          eq(experimentPairElements.experimentId, experimentId),
          sql`${experimentPairElements.skipReason} IS NOT NULL`
        )
      )
      .groupBy(experimentPairElements.skipReason)

    const skipByReason = new Map<ExperimentPairSkipReason, number>()

    for (const row of skipRows) {
      if (row.reason === null) continue
      skipByReason.set(row.reason, Number(row.total))
    }

    if (armUnavailable > 0) skipByReason.set('arm_unavailable', armUnavailable)

    const skips: ExperimentPairSkipCount[] = ExperimentPairSkipReasons.flatMap(reason => {
      const count = skipByReason.get(reason)

      return count === undefined || count === 0 ? [] : [{ reason, count }]
    })

    return {
      open: statusCounts.get('open') ?? 0,
      complete: statusCounts.get('complete') ?? 0,
      incomplete: statusCounts.get('incomplete') ?? 0,
      armUnavailable,
      skipped: statusCounts.get('skipped') ?? 0,
      skips
    }
  })

/** Lists tracked pair elements visible to the current `TeamReader` (following Run Transcripts visibility). */
export const listExperimentPairElements = (
  db: Reader,
  owner: ExperimentOwner,
  experimentId: string,
  options?: { readonly status?: ExperimentPairElement['status'] | undefined }
): Effect.Effect<readonly ExperimentPairElement[], Error> =>
  Effect.gen(function* () {
    const reader = yield* TeamReader

    const [existsRow] = yield* db
      .select({ id: experimentPairElements.experimentId })
      .from(experimentPairElements)
      .where(and(ownerWhere(experimentPairElements, owner), eq(experimentPairElements.experimentId, experimentId)))
      .limit(1)

    if (existsRow === undefined) {
      const [exp] = yield* db
        .select({ id: experiments.id })
        .from(experiments)
        .where(and(ownerWhere(experiments, owner), eq(experiments.id, experimentId)))
        .limit(1)

      if (exp === undefined) return yield* new ApplicationNotFoundError(`Experiment "${experimentId}" not found`)

      return []
    }

    const rows = yield* db
      .select({ element: experimentPairElements })
      .from(experimentPairElements)
      .innerJoin(runs, eq(runs.id, experimentPairElements.runId))
      .where(
        and(
          ownerWhere(experimentPairElements, owner),
          eq(experimentPairElements.experimentId, experimentId),
          options?.status === undefined ? undefined : eq(experimentPairElements.status, options.status),
          readableRun(reader)
        )
      )
      .orderBy(asc(experimentPairElements.createdAt), asc(experimentPairElements.id))

    return rows.map(({ element }) => toExperimentPairElement(element))
  })

/**
 * Cancels every queued and running side attempt belonging to an Experiment within its Owner.
 * Never touches cross-workspace rows, Run state, or Run Outputs.
 */
export const cancelExperimentSideAttemptsIn = (
  tx: Transaction,
  owner: ExperimentOwner,
  experimentId: string,
  reason: string,
  now: Date
): Effect.Effect<{ readonly canceledCount: number }, Error> =>
  Effect.gen(function* () {
    const safeReason = safeFailureSummary(reason)

    // Read candidates unlocked, then lock in canonical order: step_attempts -> work_units -> experiment_side_attempts
    // (the caller already holds experiments FOR UPDATE), matching submitStepOutput / completeAgentStep / yieldExperimentSideAttempt.
    const candidates = yield* tx
      .select({
        id: experimentSideAttempts.id,
        stepAttemptId: experimentSideAttempts.stepAttemptId
      })
      .from(experimentSideAttempts)
      .where(
        and(
          ownerWhere(experimentSideAttempts, owner),
          eq(experimentSideAttempts.experimentId, experimentId),
          inArray(experimentSideAttempts.status, ['queued', 'running'])
        )
      )
      .orderBy(asc(experimentSideAttempts.stepAttemptId), asc(experimentSideAttempts.id))

    if (candidates.length === 0) return { canceledCount: 0 }

    const candidateSideIds = candidates.map(row => row.id)
    const candidateStepAttemptIds = candidates.map(row => row.stepAttemptId)

    yield* tx
      .select({ id: stepAttempts.id })
      .from(stepAttempts)
      .where(inArray(stepAttempts.id, candidateStepAttemptIds))
      .orderBy(asc(stepAttempts.id))
      .for('update')

    yield* tx
      .select({ id: workUnits.id })
      .from(workUnits)
      .where(inArray(workUnits.id, candidateStepAttemptIds))
      .orderBy(asc(workUnits.id))
      .for('update')

    const active = yield* tx
      .select({
        id: experimentSideAttempts.id,
        stepAttemptId: experimentSideAttempts.stepAttemptId
      })
      .from(experimentSideAttempts)
      .where(
        and(
          ownerWhere(experimentSideAttempts, owner),
          eq(experimentSideAttempts.experimentId, experimentId),
          inArray(experimentSideAttempts.id, candidateSideIds),
          inArray(experimentSideAttempts.status, ['queued', 'running'])
        )
      )
      .orderBy(asc(experimentSideAttempts.id))
      .for('update')

    if (active.length === 0) return { canceledCount: 0 }

    const sideIds = active.map(row => row.id)
    const stepAttemptIds = active.map(row => row.stepAttemptId)

    yield* tx
      .update(experimentSideAttempts)
      .set({
        status: 'canceled',
        failureSummary: safeReason,
        completedAt: now,
        updatedAt: now
      })
      .where(inArray(experimentSideAttempts.id, sideIds))

    yield* tx
      .update(stepAttempts)
      .set({
        status: 'canceled',
        failureSummary: safeReason,
        completedAt: now,
        updatedAt: now
      })
      .where(and(inArray(stepAttempts.id, stepAttemptIds), eq(stepAttempts.status, 'waiting')))

    yield* tx
      .update(workUnits)
      .set({
        status: 'canceled',
        settledAt: now,
        updatedAt: now
      })
      .where(and(inArray(workUnits.id, stepAttemptIds), eq(workUnits.status, 'active')))

    yield* tx
      .update(questions)
      .set({ status: 'no_longer_needed', closedBecause: 'run_ended', resolvedAt: now, updatedAt: now })
      .where(and(inArray(questions.stepAttemptId, stepAttemptIds), eq(questions.status, 'open')))

    for (const stepAttemptId of stepAttemptIds) yield* failPendingSteers(tx, stepAttemptId)

    return { canceledCount: active.length }
  })
