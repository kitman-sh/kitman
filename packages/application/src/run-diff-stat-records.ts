import { normalizeDiffStatSha, type RunDiffStat } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { changeRequests, repoBindings, runDiffStatJobs, runDiffStats, runs } from '@kitman/db'
import { and, desc, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { forgeTarget, type ChangeRequestRepository } from './program-run/forge-effects'
import type { Transaction } from './program-journal'

/** Matches ChangeRequests that do not come from a forked repository. */
export const notForked = sql`coalesce(${changeRequests.providerMetadataJson} -> 'forked', 'false'::jsonb) <> 'true'::jsonb`

export type RunDiffTarget =
  | { readonly kind: 'ok'; readonly repository: ChangeRequestRepository; readonly base: string }
  | { readonly kind: 'skip'; readonly reason: 'repo_binding_missing' | 'no_forge' | 'change_request_forked' }

const resolveChangeRequestForDiff = (
  db: Pick<Transaction, 'select'>,
  run: Pick<typeof runs.$inferSelect, 'workspaceId' | 'repoBindingId' | 'branch'>,
  explicitChangeRequestId?: string | null
) =>
  Effect.gen(function* () {
    if (explicitChangeRequestId !== undefined && explicitChangeRequestId !== null) {
      const [explicit] = yield* db
        .select()
        .from(changeRequests)
        .where(and(eq(changeRequests.id, explicitChangeRequestId), eq(changeRequests.workspaceId, run.workspaceId)))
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
          eq(changeRequests.sourceBranch, run.branch)
        )
      )
      .orderBy(
        sql`case when ${changeRequests.status} in ('open', 'draft') then 0 else 1 end`,
        desc(changeRequests.lastObservedAt),
        desc(changeRequests.updatedAt)
      )
      .limit(1)

    if (found?.providerMetadataJson.forked === true) return { kind: 'forked' as const }

    return { kind: 'resolved' as const, changeRequest: found }
  })

/**
 * Resolves the forge repository and base ref for comparing a Run's current head.
 * Skips missing RepoBindings, plain git remotes (`no_forge`), and forked ChangeRequests.
 */
export const resolveRunDiffTarget = (
  db: Pick<Transaction, 'select'>,
  run: Pick<typeof runs.$inferSelect, 'workspaceId' | 'repoBindingId' | 'branch' | 'baseBranch'>,
  explicitChangeRequestId?: string | null
): Effect.Effect<RunDiffTarget, Error> =>
  Effect.gen(function* () {
    if (run.repoBindingId === null) return { kind: 'skip' as const, reason: 'repo_binding_missing' as const }

    const [repo] = yield* db.select().from(repoBindings).where(eq(repoBindings.id, run.repoBindingId)).limit(1)

    if (repo === undefined) return { kind: 'skip' as const, reason: 'repo_binding_missing' as const }

    const repository = forgeTarget(repo)

    if (repository === undefined) return { kind: 'skip' as const, reason: 'no_forge' as const }

    const resolved = yield* resolveChangeRequestForDiff(db, run, explicitChangeRequestId)

    if (resolved.kind === 'forked') return { kind: 'skip' as const, reason: 'change_request_forked' as const }

    const { changeRequest } = resolved

    const base =
      changeRequest !== undefined
        ? (changeRequest.providerMetadataJson.baseCommitSha ?? changeRequest.targetBranch)
        : (run.baseBranch ?? repo.defaultTargetBranch)

    return { kind: 'ok' as const, repository, base }
  })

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
