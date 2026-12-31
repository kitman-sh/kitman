import { normalizeDiffStatSha, type RunDiffStat, type RunDiffStatListing } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { changeRequests, repoBindings, runDiffStatJobs, runDiffStats, runs } from '@kitman/db'
import { and, asc, desc, eq, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb, type KitmanDbValue } from './db'
import { ForgeWrites } from './host-effect'
import type { Transaction } from './program-journal'
import { forgeTarget, type ChangeRequestRepository } from './program-run/forge-effects'

/** What diff stat reads ask of the forge; it never writes. */
export type DiffStatReader = {
  readonly diffStat: (input: {
    readonly base: string
    readonly head: string
  }) => Effect.Effect<RunDiffStatListing | undefined, Error>
}

export type DiffStatReaders = {
  readonly changeRequests: (repository: ChangeRequestRepository) => Effect.Effect<DiffStatReader, Error>
}

type DiffStatJobRow = typeof runDiffStatJobs.$inferSelect

const maxErrorLength = 500

const errorText = (error: Error) => error.message.slice(0, maxErrorLength)

/**
 * Enqueues a diff stat job keyed by `(runId, headSha)` inside the caller's transaction.
 * Non-SHA refs (such as `origin/main` at Run admission) are skipped, and duplicate keys are ignored.
 */
export const enqueueRunDiffStatIn = (
  tx: Transaction,
  input: {
    readonly runId: string
    readonly headSha: string | null | undefined
    readonly changeRequestId?: string | null | undefined
  }
) =>
  Effect.gen(function* () {
    const headSha = normalizeDiffStatSha(input.headSha)

    if (headSha === undefined) return false
    const now = yield* currentDate

    const inserted = yield* tx
      .insert(runDiffStatJobs)
      .values({
        runId: input.runId,
        headSha,
        changeRequestId: input.changeRequestId ?? null,
        status: 'pending',
        attempts: 0,
        lastError: null,
        enqueuedAt: now,
        updatedAt: now
      })
      .onConflictDoNothing({ target: [runDiffStatJobs.runId, runDiffStatJobs.headSha] })
      .returning({ runId: runDiffStatJobs.runId })

    return inserted.length > 0
  })

const notForked = sql`coalesce(${changeRequests.providerMetadataJson} -> 'forked', 'false'::jsonb) <> 'true'::jsonb`

/**
 * Enqueues a diff stat job for every Run whose repository and branch match a non-forked ChangeRequest whose head changed.
 */
export const enqueueChangeRequestDiffStatsIn = (
  tx: Transaction,
  input: {
    readonly workspaceId: string
    readonly repoBindingId: string
    readonly sourceBranch: string
    readonly changeRequestId: string
    readonly headSha: string | null | undefined
  }
) =>
  Effect.gen(function* () {
    const headSha = normalizeDiffStatSha(input.headSha)

    if (headSha === undefined) return 0

    const [changeRequest] = yield* tx
      .select({ id: changeRequests.id })
      .from(changeRequests)
      .where(
        and(eq(changeRequests.id, input.changeRequestId), eq(changeRequests.workspaceId, input.workspaceId), notForked)
      )
      .limit(1)

    if (changeRequest === undefined) return 0

    const matchingRuns = yield* tx
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.workspaceId, input.workspaceId),
          eq(runs.repoBindingId, input.repoBindingId),
          eq(runs.branch, input.sourceBranch)
        )
      )

    let enqueued = 0

    for (const run of matchingRuns) {
      if (yield* enqueueRunDiffStatIn(tx, { runId: run.id, headSha, changeRequestId: input.changeRequestId }))
        enqueued += 1
    }

    return enqueued
  })

/** Returns the persisted diff stat for `run`'s current head, or undefined when none is stored for that head. */
export const diffStatFor = (
  db: Pick<KitmanDbValue, 'select'>,
  run: Pick<typeof runs.$inferSelect, 'id' | 'headRevision'>
): Effect.Effect<RunDiffStat | undefined, Error> => {
  const headSha = normalizeDiffStatSha(run.headRevision)

  if (headSha === undefined) return Effect.undefined

  return Effect.map(
    db
      .select()
      .from(runDiffStats)
      .where(and(eq(runDiffStats.runId, run.id), eq(runDiffStats.headSha, headSha)))
      .limit(1),
    ([row]) =>
      row === undefined
        ? undefined
        : {
            runId: row.runId,
            baseSha: row.baseSha,
            headSha: row.headSha,
            files: row.filesJson,
            complete: row.complete,
            at: row.at
          }
  )
}

const markJobFailed = (db: KitmanDbValue, job: DiffStatJobRow, reason: string) =>
  Effect.gen(function* () {
    const now = yield* currentDate

    yield* db
      .update(runDiffStatJobs)
      .set({
        status: 'failed',
        attempts: sql`${runDiffStatJobs.attempts} + 1`,
        lastError: reason.slice(0, maxErrorLength),
        updatedAt: now
      })
      .where(
        and(
          eq(runDiffStatJobs.runId, job.runId),
          eq(runDiffStatJobs.headSha, job.headSha),
          eq(runDiffStatJobs.status, 'pending')
        )
      )
  })

const resolveChangeRequest = (db: KitmanDbValue, job: DiffStatJobRow, run: typeof runs.$inferSelect) =>
  Effect.gen(function* () {
    if (job.changeRequestId !== null) {
      const [explicit] = yield* db
        .select()
        .from(changeRequests)
        .where(and(eq(changeRequests.id, job.changeRequestId), eq(changeRequests.workspaceId, run.workspaceId)))
        .limit(1)

      if (explicit !== undefined) {
        if (explicit.providerMetadataJson.forked === true) return { kind: 'forked' as const }

        return { kind: 'resolved' as const, changeRequest: explicit }
      }
    }

    if (run.repoBindingId === null || run.branch === null)
      return { kind: 'resolved' as const, changeRequest: undefined }

    const [found] = yield* db
      .select()
      .from(changeRequests)
      .where(
        and(
          eq(changeRequests.workspaceId, run.workspaceId),
          eq(changeRequests.repoBindingId, run.repoBindingId),
          eq(changeRequests.sourceBranch, run.branch),
          notForked
        )
      )
      .orderBy(
        sql`case when ${changeRequests.status} in ('open', 'draft') then 0 else 1 end`,
        desc(changeRequests.lastObservedAt),
        desc(changeRequests.updatedAt)
      )
      .limit(1)

    return { kind: 'resolved' as const, changeRequest: found }
  })

const processOne = (db: KitmanDbValue, forges: DiffStatReaders, job: DiffStatJobRow) =>
  Effect.gen(function* () {
    const [run] = yield* db.select().from(runs).where(eq(runs.id, job.runId)).limit(1)

    if (run === undefined) {
      yield* markJobFailed(db, job, 'run_not_found')

      return false
    }

    if (run.repoBindingId === null) {
      yield* markJobFailed(db, job, 'repo_binding_missing')

      return false
    }

    const [repo] = yield* db.select().from(repoBindings).where(eq(repoBindings.id, run.repoBindingId)).limit(1)

    if (repo === undefined) {
      yield* markJobFailed(db, job, 'repo_binding_missing')

      return false
    }

    const target = forgeTarget(repo)

    if (target === undefined) {
      yield* markJobFailed(db, job, 'no_forge')

      return false
    }

    const resolved = yield* resolveChangeRequest(db, job, run)

    if (resolved.kind === 'forked') {
      yield* markJobFailed(db, job, 'change_request_forked')

      return false
    }

    const { changeRequest } = resolved

    const base =
      changeRequest !== undefined
        ? (changeRequest.providerMetadataJson.baseCommitSha ?? changeRequest.targetBranch)
        : (run.baseBranch ?? repo.defaultTargetBranch)

    const listing = yield* Effect.flatMap(forges.changeRequests(target), reader =>
      reader.diffStat({ base, head: job.headSha })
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
            attempts: sql`${runDiffStatJobs.attempts} + 1`,
            lastError: null,
            updatedAt: now
          })
          .where(
            and(
              eq(runDiffStatJobs.runId, job.runId),
              eq(runDiffStatJobs.headSha, job.headSha),
              eq(runDiffStatJobs.status, 'pending')
            )
          )
      })
    )

    return true
  })

/** Drains up to `limit` pending diff stat jobs, storing rows only when the forge answers. */
export const processPendingRunDiffStats = (
  forges: DiffStatReaders,
  options: { readonly limit?: number | undefined } = {}
) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const limit = options.limit ?? 50

    const pending = yield* db
      .select()
      .from(runDiffStatJobs)
      .where(eq(runDiffStatJobs.status, 'pending'))
      .orderBy(asc(runDiffStatJobs.enqueuedAt))
      .limit(limit)

    const outcomes = yield* Effect.forEach(pending, job => processOne(db, forges, job), { concurrency: 4 })
    const stored = outcomes.filter(Boolean).length

    return { processed: pending.length, stored, failed: pending.length - stored }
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

    return RunDiffStats.of({
      processPending: processPendingRunDiffStats(forges).pipe(Effect.provideService(KitmanDb, db)),
      diffStatFor: run => diffStatFor(db, run)
    })
  })
)
