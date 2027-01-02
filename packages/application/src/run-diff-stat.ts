import { normalizeDiffStatSha, type RunDiffPatchListing, type RunDiffStat, type RunDiffStatListing } from '@kitman/core'
import { currentDate, toDate } from '@kitman/core/time'
import { runDiffStatJobs, runDiffStats, runs } from '@kitman/db'
import { and, asc, eq, isNull, lte, or, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import { KitmanDb, type KitmanDbValue } from './db'
import { ForgeWrites } from './host-effect'
import type { ChangeRequestRepository } from './program-run/forge-effects'
import { triggerRunClassificationsForRun } from './run-classifications'
import { diffStatFor, resolveRunDiffTarget } from './run-diff-stat-records'
import { SecretStore, type SecretStoreValue } from './secret.store'
import { SimilarService, type SimilarServiceValue } from './similar'

export {
  diffStatFor,
  enqueueChangeRequestDiffStatsIn,
  enqueueRunDiffStatIn,
  resolveRunDiffTarget,
  type RunDiffTarget
} from './run-diff-stat-records'

/** What diff stat reads ask of the forge; it never writes. */
export type DiffStatReader = {
  readonly diffStat: (input: {
    readonly base: string
    readonly head: string
  }) => Effect.Effect<RunDiffStatListing | undefined, Error>
  readonly diffPatches?: (input: {
    readonly base: string
    readonly head: string
  }) => Effect.Effect<RunDiffPatchListing | undefined, Error>
}

export type DiffStatReaders = {
  readonly changeRequests: (repository: ChangeRequestRepository) => Effect.Effect<DiffStatReader, Error>
}

type DiffStatJobRow = typeof runDiffStatJobs.$inferSelect

const maxErrorLength = 500

const jobLeaseMs = 5 * 60_000

const errorText = (error: Error) => error.message.slice(0, maxErrorLength)

const markJobFailed = (db: KitmanDbValue, job: DiffStatJobRow, reason: string) =>
  Effect.gen(function* () {
    const now = yield* currentDate

    yield* db
      .update(runDiffStatJobs)
      .set({
        status: 'failed',
        lockedUntil: null,
        attempts: sql`${runDiffStatJobs.attempts} + 1`,
        lastError: reason.slice(0, maxErrorLength),
        updatedAt: now
      })
      .where(
        and(
          eq(runDiffStatJobs.runId, job.runId),
          eq(runDiffStatJobs.headSha, job.headSha),
          eq(runDiffStatJobs.status, 'running')
        )
      )
  })

const processOne = (
  db: KitmanDbValue,
  forges: DiffStatReaders,
  job: DiffStatJobRow,
  secretStore: SecretStoreValue | undefined,
  similar?: SimilarServiceValue
) =>
  Effect.gen(function* () {
    const [run] = yield* db.select().from(runs).where(eq(runs.id, job.runId)).limit(1)

    if (run === undefined) {
      yield* markJobFailed(db, job, 'run_not_found')

      return false
    }

    const target = yield* resolveRunDiffTarget(db, run, job.changeRequestId)

    if (target.kind === 'skip') {
      yield* markJobFailed(db, job, target.reason)

      return false
    }

    const listing = yield* Effect.flatMap(forges.changeRequests(target.repository), reader =>
      reader.diffStat({ base: target.base, head: job.headSha })
    ).pipe(
      Effect.catch(error =>
        Effect.logWarning('run_diff_stat.forge_failed', errorText(error)).pipe(
          Effect.annotateLogs({ run_id: job.runId, head_sha: job.headSha }),
          Effect.as(undefined)
        )
      )
    )

    if (listing === undefined) {
      yield* markJobFailed(db, job, 'forge_no_result')

      return false
    }

    const complete =
      listing.truncated !== true && listing.files.every(file => file.added !== null && file.removed !== null)

    const baseSha = normalizeDiffStatSha(listing.baseSha) ?? listing.baseSha
    const now = yield* currentDate

    yield* db.transaction(tx =>
      Effect.gen(function* () {
        yield* tx
          .insert(runDiffStats)
          .values({
            runId: job.runId,
            baseSha,
            headSha: job.headSha,
            filesJson: listing.files,
            complete,
            at: now
          })
          .onConflictDoNothing({ target: [runDiffStats.runId, runDiffStats.headSha] })

        yield* tx
          .update(runDiffStatJobs)
          .set({
            status: 'done',
            lockedUntil: null,
            attempts: sql`${runDiffStatJobs.attempts} + 1`,
            lastError: null,
            updatedAt: now
          })
          .where(
            and(
              eq(runDiffStatJobs.runId, job.runId),
              eq(runDiffStatJobs.headSha, job.headSha),
              eq(runDiffStatJobs.status, 'running')
            )
          )
      })
    )

    yield* triggerRunClassificationsForRun(db, job.runId, {
      forges,
      now,
      ...(similar === undefined ? undefined : { similar }),
      ...(secretStore === undefined ? undefined : { resolveRedact: () => secretStore.redactor(job.runId) })
    }).pipe(
      Effect.catch(error =>
        Effect.logWarning('run_diff_stat.classification_trigger_failed', errorText(error)).pipe(
          Effect.annotateLogs({ run_id: job.runId, head_sha: job.headSha })
        )
      )
    )

    return true
  })

/** Drains up to `limit` pending diff stat jobs, storing rows only when the forge answers. */
export const processPendingRunDiffStats = (
  forges: DiffStatReaders,
  options: {
    readonly limit?: number | undefined
    readonly secretStore?: SecretStoreValue | undefined
    readonly similar?: SimilarServiceValue | undefined
  } = {}
) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const secretStore = options.secretStore ?? Option.getOrUndefined(yield* Effect.serviceOption(SecretStore))
    const similar = options.similar ?? Option.getOrUndefined(yield* Effect.serviceOption(SimilarService))
    const limit = options.limit ?? 50

    const claimed = yield* db.transaction(tx =>
      Effect.gen(function* () {
        const now = yield* currentDate
        const lockedUntil = toDate(now.getTime() + jobLeaseMs)

        const rows = yield* tx
          .select()
          .from(runDiffStatJobs)
          .where(
            or(
              eq(runDiffStatJobs.status, 'pending'),
              and(
                eq(runDiffStatJobs.status, 'running'),
                or(isNull(runDiffStatJobs.lockedUntil), lte(runDiffStatJobs.lockedUntil, now))
              )
            )
          )
          .orderBy(asc(runDiffStatJobs.enqueuedAt))
          .limit(limit)
          .for('update', { skipLocked: true })

        if (rows.length > 0) {
          yield* tx
            .update(runDiffStatJobs)
            .set({
              status: 'running',
              lockedUntil,
              updatedAt: now
            })
            .where(
              or(
                ...rows.map(job => and(eq(runDiffStatJobs.runId, job.runId), eq(runDiffStatJobs.headSha, job.headSha)))
              )
            )
        }

        return rows
      })
    )

    const outcomes = yield* Effect.forEach(claimed, job => processOne(db, forges, job, secretStore, similar), {
      concurrency: 4
    })

    const stored = outcomes.filter(Boolean).length

    return { processed: claimed.length, stored, failed: claimed.length - stored }
  })

/** Reads and persists diff stats for heads that Runs reach. */
export class RunDiffStats extends Context.Service<
  RunDiffStats,
  {
    readonly processPending: Effect.Effect<
      { readonly processed: number; readonly stored: number; readonly failed: number },
      Error
    >
    readonly diffStatFor: (
      run: Pick<typeof runs.$inferSelect, 'id' | 'headRevision'>
    ) => Effect.Effect<RunDiffStat | undefined, Error>
  }
>()('RunDiffStats') {}

export const RunDiffStatsLive = Layer.effect(
  RunDiffStats,
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const forges = yield* ForgeWrites
    const secretStore = Option.getOrUndefined(yield* Effect.serviceOption(SecretStore))
    const similar = Option.getOrUndefined(yield* Effect.serviceOption(SimilarService))

    return RunDiffStats.of({
      processPending: processPendingRunDiffStats(forges, { secretStore, similar }).pipe(
        Effect.provideService(KitmanDb, db)
      ),
      diffStatFor: run => diffStatFor(db, run)
    })
  })
)
