import type { RunFailureRecord } from '@kitman/core/bug-evidence'
import { runJournalActivities, runJournalDeferreds, runs, stepAttempts } from '@kitman/db'
import { and, asc, eq, isNotNull, sql, type SQLWrapper } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'
import { manifestOutline, runManifest } from './loop-catalog'

const failed = (exit: SQLWrapper) => sql`${exit}->>'_tag' = 'Failure'`

export const readRunFailure = (db: Transaction, runId: string) =>
  Effect.gen(function* () {
    const [run] = yield* db.select().from(runs).where(eq(runs.id, runId)).limit(1)

    if (run === undefined) return undefined

    const [manifest, failedEntries, attempts] = yield* Effect.all([
      runManifest(db, run),
      db
        .select({
          name: runJournalDeferreds.name,
          exit: runJournalDeferreds.exitJson,
          at: runJournalDeferreds.createdAt,
          attempt: sql<number>`0`.as('attempt'),
          source: sql<'deferred' | 'activity'>`'deferred'`.as('source')
        })
        .from(runJournalDeferreds)
        .where(and(eq(runJournalDeferreds.runId, runId), failed(runJournalDeferreds.exitJson)))
        .unionAll(
          db
            .select({
              name: runJournalActivities.name,
              exit: runJournalActivities.exitJson,
              at: runJournalActivities.createdAt,
              attempt: runJournalActivities.attempt,
              source: sql<'deferred' | 'activity'>`'activity'`.as('source')
            })
            .from(runJournalActivities)
            .where(and(eq(runJournalActivities.runId, runId), failed(runJournalActivities.exitJson)))
        )
        // By position: created_at, then the Activity attempt.
        .orderBy(sql`3`, sql`4`),
      db
        .select({
          deferredName: stepAttempts.deferredName,
          harness: sql<string | null>`${stepAttempts.launchJson}->>'harness'`,
          startedAt: stepAttempts.startedAt
        })
        .from(stepAttempts)
        .where(and(eq(stepAttempts.runId, runId), isNotNull(stepAttempts.deferredName)))
        .orderBy(asc(stepAttempts.attempt))
    ])

    return {
      run: { id: run.id, workspaceId: run.workspaceId, teamId: run.teamId ?? undefined, status: run.status },
      failedAt: (run.completedAt ?? run.updatedAt).getTime(),
      outline: manifestOutline(manifest),
      failedEntries: failedEntries.map(({ name, exit, source }) => ({ name, exit, source })),
      // A Step's launch names its first choice until a claim records the Harness it launched.
      agentAttempts: attempts.flatMap(({ deferredName, harness, startedAt }) =>
        deferredName === null
          ? []
          : [{ deferredName, ...(startedAt === null || harness === null ? undefined : { launchedHarness: harness }) }]
      )
    } satisfies RunFailureRecord
  })
