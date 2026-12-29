import { unclaimedEnvironmentRetentionDays } from '@kitman/core/runner-environment'
import { currentDate, toDate } from '@kitman/core/time'
import { runFiles, runnerSizes, runnerUnclaimedEnvironments, runs, workUnits } from '@kitman/db'
import { sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { KitmanDb } from './db'

export const settledWorkUnitRetentionDays = 14

export const expiredRunFileRetentionDays = 30

export const runnerSizeRetentionDays = 90

const retentionBatchSize = 5000

const dayMs = 86_400_000

type RetentionOptions = { readonly retentionDays?: number; readonly batchSize?: number }

/** Deletes the rows of `table` whose `ctid` the query `expired` selects, and returns how many. */
const pruneInBatches = (
  table: typeof workUnits | typeof runFiles | typeof runnerSizes | typeof runnerUnclaimedEnvironments,
  { retentionDays, batchSize = retentionBatchSize }: RetentionOptions & { readonly retentionDays: number },
  expired: (cutoff: string) => SQL
) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const cutoff = toDate((yield* currentDate).getTime() - retentionDays * dayMs).toISOString()
    let total = 0

    while (true) {
      const deleted = yield* db
        .delete(table)
        .where(sql`ctid IN (${expired(cutoff)} LIMIT ${batchSize})`)
        .returning({ id: table.id })

      total += deleted.length

      if (deleted.length < batchSize) break
    }

    return total
  })

/**
 * Deletes settled or suspended `work_units` belonging to completed, failed, canceled, or expired Runs older than
 * `retentionDays` (default 14 days), in bounded batches. Returns the total number of rows deleted.
 */
export const pruneSettledWorkUnits = (options?: RetentionOptions) =>
  pruneInBatches(
    workUnits,
    { retentionDays: settledWorkUnitRetentionDays, ...options },
    cutoff => sql`
      SELECT wu.ctid
      FROM ${workUnits} AS wu
      JOIN ${runs} AS r ON r.id = wu.run_id
      WHERE wu.status IN ('suspended', 'completed', 'failed', 'canceled')
        AND r.status IN ('completed', 'failed', 'canceled', 'expired')
        AND coalesce(wu.settled_at, wu.updated_at) < ${cutoff}::timestamp
        AND coalesce(r.completed_at, r.updated_at) < ${cutoff}::timestamp
    `
  )

/**
 * Deletes terminal `run_files` tombstones (`refused`, `removed`, `expired`) older than `retentionDays` (default 30
 * days), in bounded batches. Returns the total number of rows deleted.
 */
export const pruneExpiredRunFiles = (options?: RetentionOptions) =>
  pruneInBatches(
    runFiles,
    { retentionDays: expiredRunFileRetentionDays, ...options },
    cutoff => sql`
      SELECT rf.ctid
      FROM ${runFiles} AS rf
      WHERE rf.status IN ('refused', 'removed', 'expired')
        AND coalesce(rf.removed_at, rf.updated_at) < ${cutoff}::timestamp
    `
  )

/**
 * Deletes `runner_sizes` of work that ended over `retentionDays` ago (default 90 days), in bounded batches. Returns the
 * total number of rows deleted.
 */
export const pruneRunnerSizes = (options?: RetentionOptions) =>
  pruneInBatches(
    runnerSizes,
    { retentionDays: runnerSizeRetentionDays, ...options },
    cutoff => sql`
      SELECT size.ctid
      FROM ${runnerSizes} AS size
      WHERE size.ended_at < ${cutoff}::timestamp
    `
  )

/**
 * Deletes `runner_unclaimed_environments` whose Runner reported nothing of them for `retentionDays` (default 30 days),
 * in bounded batches. Returns the total number of rows deleted.
 */
export const pruneUnclaimedEnvironments = (options?: RetentionOptions) =>
  pruneInBatches(
    runnerUnclaimedEnvironments,
    { retentionDays: unclaimedEnvironmentRetentionDays, ...options },
    cutoff => sql`
      SELECT made.ctid
      FROM ${runnerUnclaimedEnvironments} AS made
      WHERE greatest(made.wanted_at, made.started_at, made.ended_at) < ${cutoff}::timestamp
    `
  )
