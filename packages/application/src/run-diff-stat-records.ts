import { normalizeDiffStatSha, type RunDiffStat } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { changeRequests, runDiffStatJobs, runDiffStats, runs } from '@kitman/db'
import { and, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'

/** Matches ChangeRequests that do not come from a forked repository. */
export const notForked = sql`coalesce(${changeRequests.providerMetadataJson} -> 'forked', 'false'::jsonb) <> 'true'::jsonb`

/** Returns the persisted diff stat for `run`'s current head, or undefined when none is stored for that head. */
export const diffStatFor = (
  db: Pick<Transaction, 'select'>,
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
