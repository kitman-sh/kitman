import { currentDate, toDate } from '@kitman/core/time'
import { runFiles, runnerSizes, runs, workUnits } from '@kitman/db'
import { sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { KitmanDb } from './db'

export const settledWorkUnitRetentionDays = 14

export const expiredRunFileRetentionDays = 30

export const runnerSizeRetentionDays = 90

const retentionBatchSize = 5000

const dayMs = 86_400_000

/**
 * Deletes settled or suspended `work_units` belonging to completed, failed, canceled, or expired Runs older than
 * `retentionDays` (default 14 days), in bounded batches. Returns the total number of rows deleted.
 */
export const pruneSettledWorkUnits = (options?: { readonly retentionDays?: number; readonly batchSize?: number }) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const days = options?.retentionDays ?? settledWorkUnitRetentionDays
    const batchSize = options?.batchSize ?? retentionBatchSize
    const cutoff = toDate((yield* currentDate).getTime() - days * dayMs).toISOString()
    let total = 0

    while (true) {
      const deleted = yield* db
        .delete(workUnits)
        .where(
          sql`ctid IN (
            SELECT wu.ctid
            FROM ${workUnits} AS wu
            JOIN ${runs} AS r ON r.id = wu.run_id
            WHERE wu.status IN ('suspended', 'completed', 'failed', 'canceled')
              AND r.status IN ('completed', 'failed', 'canceled', 'expired')
              AND coalesce(wu.settled_at, wu.updated_at) < ${cutoff}::timestamp
              AND coalesce(r.completed_at, r.updated_at) < ${cutoff}::timestamp
            LIMIT ${batchSize}
          )`
        )
        .returning({ id: workUnits.id })

      total += deleted.length

      if (deleted.length < batchSize) break
    }

    return total
  })

/**
 * Deletes terminal `run_files` tombstones (`refused`, `removed`, `expired`) older than `retentionDays` (default 30
 * days), in bounded batches. Returns the total number of rows deleted.
 */
export const pruneExpiredRunFiles = (options?: { readonly retentionDays?: number; readonly batchSize?: number }) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const days = options?.retentionDays ?? expiredRunFileRetentionDays
    const batchSize = options?.batchSize ?? retentionBatchSize
    const cutoff = toDate((yield* currentDate).getTime() - days * dayMs).toISOString()
    let total = 0

    while (true) {
      const deleted = yield* db
        .delete(runFiles)
        .where(
          sql`ctid IN (
            SELECT rf.ctid
            FROM ${runFiles} AS rf
            WHERE rf.status IN ('refused', 'removed', 'expired')
              AND coalesce(rf.removed_at, rf.updated_at) < ${cutoff}::timestamp
            LIMIT ${batchSize}
          )`
        )
        .returning({ id: runFiles.id })

      total += deleted.length

      if (deleted.length < batchSize) break
    }

    return total
  })

/**
 * Deletes `runner_sizes` of work that ended over `retentionDays` ago (default 90 days), in bounded batches. Returns the
 * total number of rows deleted.
 */
export const pruneRunnerSizes = (options?: { readonly retentionDays?: number; readonly batchSize?: number }) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const days = options?.retentionDays ?? runnerSizeRetentionDays
    const batchSize = options?.batchSize ?? retentionBatchSize
    const cutoff = toDate((yield* currentDate).getTime() - days * dayMs).toISOString()
    let total = 0

    while (true) {
      const deleted = yield* db
        .delete(runnerSizes)
        .where(
          sql`ctid IN (
            SELECT size.ctid
            FROM ${runnerSizes} AS size
            WHERE size.ended_at < ${cutoff}::timestamp
            LIMIT ${batchSize}
          )`
        )
        .returning({ id: runnerSizes.id })

      total += deleted.length

      if (deleted.length < batchSize) break
    }

    return total
  })
