import {
  estimateQuotaWindow,
  QuotaAccountIdentityUnavailable,
  QuotaAccountLabel,
  type QuotaBucketUsage,
  type QuotaBucketView,
  type QuotaCurrentHold,
  type QuotaResetEvent,
  type QuotaView
} from '@kitman/core'
import { toDate } from '@kitman/core/time'
import { harnessResetEvents, runnerHarnessHolds, runs, signals, stepAttempts, workUnits } from '@kitman/db'
import { readableRun, readableTeam, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, desc, eq, gt, gte, inArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import type { Transaction } from './program-journal'
import { eligibleRunnerRowsForOwner } from './runner-models'

type Reader = KitmanDbValue | Transaction

const RECENT_RESETS_LIMIT = 10

const bucketKeyOf = (runnerId: string, harness: string, model: string | null) =>
  `${runnerId}\0${harness}\0${model ?? ''}`

const normalizeModel = (model: string | null | undefined): string | null => {
  if (model === null || model === undefined) return null
  const trimmed = model.trim()

  return trimmed.length === 0 ? null : trimmed
}

const emptyUsage = (): QuotaBucketUsage => ({
  inputTokens: 0,
  outputTokens: 0,
  cachedTokens: 0,
  totalTokens: 0,
  priceUsd: null,
  pricedAttempts: 0,
  unpricedAttempts: 0,
  attemptCount: 0
})

/**
 * Reads per-Runner, per-bucket `(harness, model)` quota views for the Workspace (or Team).
 * Runners are counted using the same eligibility rules as `runners.models`.
 * Tokens and `price.usd` since the last reported reset sum only over attempts the caller may read.
 */
export const readQuotaView = (
  db: Reader,
  input: {
    readonly workspaceId: string
    readonly teamId?: string | undefined
    readonly harness?: string | undefined
    readonly userId: string
    readonly reader: TeamReaderValue | undefined
    readonly now: Date
  }
): Effect.Effect<QuotaView, Error> =>
  Effect.gen(function* () {
    const { workspaceId, teamId, harness: harnessFilter, userId, reader, now } = input

    const eligibleRunners = yield* eligibleRunnerRowsForOwner(db, { workspaceId, teamId, userId, now })

    const base: QuotaView = {
      workspaceId,
      ...(teamId === undefined ? undefined : { teamId }),
      accountGrouping: QuotaAccountLabel,
      accountIdentity: QuotaAccountIdentityUnavailable,
      items: []
    }

    if (eligibleRunners.length === 0) return base

    const runnerNames = new Map(eligibleRunners.map(runner => [runner.id, runner.name]))
    const runnerIds = eligibleRunners.map(runner => runner.id)

    const holdRows = yield* db
      .select({
        runnerId: runnerHarnessHolds.runnerId,
        harness: runnerHarnessHolds.harness,
        model: runnerHarnessHolds.model,
        wayIn: runnerHarnessHolds.wayIn,
        reason: runnerHarnessHolds.reason,
        until: runnerHarnessHolds.until,
        quotaResetsAt: runnerHarnessHolds.quotaResetsAt
      })
      .from(runnerHarnessHolds)
      .where(
        and(
          inArray(runnerHarnessHolds.runnerId, runnerIds),
          gt(runnerHarnessHolds.until, now),
          harnessFilter === undefined ? undefined : eq(runnerHarnessHolds.harness, harnessFilter)
        )
      )

    const resetRows = yield* db
      .select({
        id: harnessResetEvents.id,
        runnerId: harnessResetEvents.runnerId,
        harness: harnessResetEvents.harness,
        model: harnessResetEvents.model,
        reason: harnessResetEvents.reason,
        reportedResetAt: harnessResetEvents.reportedResetAt,
        reportedAt: harnessResetEvents.reportedAt,
        attemptId: harnessResetEvents.attemptId
      })
      .from(harnessResetEvents)
      .where(
        and(
          inArray(harnessResetEvents.runnerId, runnerIds),
          harnessFilter === undefined ? undefined : eq(harnessResetEvents.harness, harnessFilter)
        )
      )
      .orderBy(
        desc(harnessResetEvents.reportedResetAt),
        desc(harnessResetEvents.reportedAt),
        desc(harnessResetEvents.id)
      )

    type BucketAccumulator = {
      readonly runnerId: string
      readonly harness: string
      readonly model: string | null
      currentHold: QuotaCurrentHold | null
      resets: QuotaResetEvent[]
      resetDates: Date[]
    }

    const buckets = new Map<string, BucketAccumulator>()

    const ensureBucket = (runnerId: string, harness: string, model: string | null) => {
      const key = bucketKeyOf(runnerId, harness, model)
      let bucket = buckets.get(key)

      if (bucket === undefined) {
        bucket = { runnerId, harness, model, currentHold: null, resets: [], resetDates: [] }
        buckets.set(key, bucket)
      }

      return bucket
    }

    for (const row of holdRows) {
      const model = normalizeModel(row.model)
      const bucket = ensureBucket(row.runnerId, row.harness, model)

      bucket.currentHold = {
        harness: row.harness,
        model,
        ...(row.wayIn === null ? undefined : { wayIn: row.wayIn }),
        reason: row.reason,
        until: row.until.toISOString(),
        ...(row.quotaResetsAt === null ? undefined : { quotaResetsAt: row.quotaResetsAt.toISOString() })
      }
    }

    for (const row of resetRows) {
      const model = normalizeModel(row.model)
      const bucket = ensureBucket(row.runnerId, row.harness, model)

      bucket.resetDates.push(row.reportedResetAt)

      if (bucket.resets.length < RECENT_RESETS_LIMIT) {
        bucket.resets.push({
          id: row.id,
          runnerId: row.runnerId,
          harness: row.harness,
          model,
          reason: row.reason,
          reportedResetAt: row.reportedResetAt.toISOString(),
          reportedAt: row.reportedAt.toISOString(),
          attemptId: row.attemptId
        })
      }
    }

    if (buckets.size === 0) return base

    const bucketsWithResets = [...buckets.values()].filter(bucket => bucket.resetDates.length > 0)
    const usageByBucket = new Map<string, QuotaBucketUsage>()

    if (bucketsWithResets.length > 0) {
      const lastResetByBucket = new Map<string, number>()
      let minLastResetMs = Number.POSITIVE_INFINITY

      for (const bucket of bucketsWithResets) {
        const lastMs = Math.max(...bucket.resetDates.map(date => date.getTime()))

        lastResetByBucket.set(bucketKeyOf(bucket.runnerId, bucket.harness, bucket.model), lastMs)

        if (lastMs < minLastResetMs) minLastResetMs = lastMs
      }

      const runnerExpr = sql<
        string | null
      >`coalesce(${stepAttempts.choiceRecordJson} -> 'claim' ->> 'runnerId', ${workUnits.leaseOwnerId})`

      const harnessExpr = sql<
        string | null
      >`coalesce(nullif(${stepAttempts.choiceRecordJson} -> 'claim' -> 'chosen' ->> 'harness', ''), nullif(${stepAttempts.launchJson} ->> 'harness', ''))`

      const modelExpr = sql<
        string | null
      >`coalesce(nullif(${stepAttempts.choiceRecordJson} -> 'claim' -> 'chosen' ->> 'model', ''), nullif(${stepAttempts.launchJson} ->> 'model', ''))`

      const attemptAtExpr = sql<Date>`coalesce(${stepAttempts.completedAt}, ${stepAttempts.startedAt}, ${stepAttempts.createdAt})`

      const candidateAttempts = yield* db
        .select({
          id: stepAttempts.id,
          runnerId: runnerExpr,
          harness: harnessExpr,
          model: modelExpr,
          completedAt: stepAttempts.completedAt,
          startedAt: stepAttempts.startedAt,
          createdAt: stepAttempts.createdAt,
          tokensReported: stepAttempts.tokensReported,
          inputTokens: stepAttempts.inputTokens,
          outputTokens: stepAttempts.outputTokens,
          cachedTokens: stepAttempts.cachedTokens
        })
        .from(stepAttempts)
        .innerJoin(runs, eq(runs.id, stepAttempts.runId))
        .leftJoin(workUnits, eq(workUnits.id, stepAttempts.id))
        .where(
          and(
            eq(runs.workspaceId, workspaceId),
            teamId === undefined ? undefined : eq(runs.teamId, teamId),
            readableRun(reader),
            inArray(runnerExpr, runnerIds),
            harnessFilter === undefined ? undefined : eq(harnessExpr, harnessFilter),
            gte(attemptAtExpr, toDate(minLastResetMs))
          )
        )

      const matchingAttempts = candidateAttempts.filter(attempt => {
        if (attempt.runnerId === null || attempt.harness === null) return false
        const key = bucketKeyOf(attempt.runnerId, attempt.harness, normalizeModel(attempt.model))
        const lastResetMs = lastResetByBucket.get(key)

        if (lastResetMs === undefined) return false
        const attemptAt = attempt.completedAt ?? attempt.startedAt ?? attempt.createdAt

        return attemptAt.getTime() > lastResetMs
      })

      const attemptIds = matchingAttempts.map(attempt => attempt.id)
      const priceByAttempt = new Map<string, { readonly valueKind: string; readonly valueNumber: number | null }>()

      if (attemptIds.length > 0) {
        const priceRows = yield* db
          .select({
            subjectId: signals.subjectId,
            valueKind: signals.valueKind,
            valueNumber: signals.valueNumber
          })
          .from(signals)
          .where(
            and(
              eq(signals.workspaceId, workspaceId),
              eq(signals.subjectKind, 'attempt'),
              eq(signals.name, 'price.usd'),
              inArray(signals.subjectId, attemptIds),
              eq(signals.key, signals.subjectId),
              readableTeam(signals.teamId, reader),
              sql`NOT EXISTS (SELECT 1 FROM ${signals} AS newer WHERE newer.supersedes = ${signals.id})`
            )
          )

        for (const row of priceRows) {
          priceByAttempt.set(row.subjectId, { valueKind: row.valueKind, valueNumber: row.valueNumber })
        }
      }

      for (const bucket of bucketsWithResets) {
        usageByBucket.set(bucketKeyOf(bucket.runnerId, bucket.harness, bucket.model), emptyUsage())
      }

      for (const attempt of matchingAttempts) {
        if (attempt.runnerId === null || attempt.harness === null) continue
        const key = bucketKeyOf(attempt.runnerId, attempt.harness, normalizeModel(attempt.model))
        const current = usageByBucket.get(key)

        if (current === undefined) continue

        const reported = attempt.tokensReported === true
        const inputTokens = current.inputTokens + (reported ? (attempt.inputTokens ?? 0) : 0)
        const outputTokens = current.outputTokens + (reported ? (attempt.outputTokens ?? 0) : 0)
        const cachedTokens = current.cachedTokens + (reported ? (attempt.cachedTokens ?? 0) : 0)
        const totalTokens = inputTokens + outputTokens + cachedTokens

        const priceSignal = priceByAttempt.get(attempt.id)

        const isPriced =
          priceSignal?.valueKind === 'number' &&
          priceSignal.valueNumber !== null &&
          Number.isFinite(priceSignal.valueNumber)

        usageByBucket.set(key, {
          inputTokens,
          outputTokens,
          cachedTokens,
          totalTokens,
          priceUsd: isPriced ? (current.priceUsd ?? 0) + priceSignal.valueNumber : current.priceUsd,
          pricedAttempts: current.pricedAttempts + (isPriced ? 1 : 0),
          unpricedAttempts: current.unpricedAttempts + (isPriced ? 0 : 1),
          attemptCount: current.attemptCount + 1
        })
      }
    }

    const items: QuotaBucketView[] = [...buckets.values()]
      .map(bucket => {
        const key = bucketKeyOf(bucket.runnerId, bucket.harness, bucket.model)
        const estimatedWindow = estimateQuotaWindow(bucket.resetDates)

        return {
          runnerId: bucket.runnerId,
          runnerName: runnerNames.get(bucket.runnerId) ?? bucket.runnerId,
          harness: bucket.harness,
          model: bucket.model,
          account: {
            label: QuotaAccountLabel,
            identity: QuotaAccountIdentityUnavailable
          },
          currentHold: bucket.currentHold,
          recentResets: bucket.resets,
          estimatedWindow,
          usageSinceLastReset: usageByBucket.get(key) ?? null
        }
      })
      .toSorted((left, right) => {
        return (
          left.runnerName.localeCompare(right.runnerName) ||
          left.runnerId.localeCompare(right.runnerId) ||
          left.harness.localeCompare(right.harness) ||
          (left.model ?? '').localeCompare(right.model ?? '')
        )
      })

    return {
      ...base,
      items
    }
  })
