import type { RunDisplayState } from '@kitman/core'
import { questions, runs, workUnits } from '@kitman/db'
import { and, asc, inArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'

// Through the table, so the id stays qualified where drizzle writes a lone table's columns bare.
const runId = sql`${runs}.id`

/**
 * The `runs` row's program has been claimed, and its latest claim was not released, lost or taken away before the
 * program let go of it; one that failed must be claimed again once its Run is resumed.
 */
export const programClaimed = sql<boolean>`coalesce((select claimed_unit.status in ('suspended', 'completed') or (claimed_unit.status = 'active' and claimed_unit.lease_id is not null) from ${workUnits} as claimed_unit where claimed_unit.run_id = ${runId} and claimed_unit.kind = 'orchestration' and claimed_unit.lease_attempt > 0 order by claimed_unit.created_at desc, claimed_unit.id desc limit 1), false)`

/**
 * The display kind of the `runs` row's own state, as `runDisplay` reads it without the Runs below it and whether a
 * Runner is live. A completed one is `succeeded`, whatever it left open: its time is the same.
 */
export const ownDisplayKind = sql<RunDisplayState>`case
  when ${runs}.status = 'completed' then 'succeeded'
  when ${runs}.status = 'canceled' then 'stopped'
  when ${runs}.status in ('failed', 'expired') then 'failed'
  when ${runs}.paused_at is not null then 'paused'
  when exists (select 1 from ${questions} as own_question where own_question.run_id = ${runId} and own_question.status = 'open' and own_question.network_host is null) then 'needs_you'
  when ${runs}.status = 'pending' or (${runs}.status = 'running' and not ${programClaimed}) then 'queued'
  else 'running'
end`

/** The `runs` row shows running while its program holds no lease and a Child Run of it runs, so whether they are queued decides its display. */
const waitsOnChildren = sql`${runs}.display_since_kind = 'running'
  and not exists (select 1 from ${workUnits} as leased_unit where leased_unit.run_id = ${runId} and leased_unit.kind = 'orchestration' and leased_unit.status = 'active' and leased_unit.lease_id is not null)
  and exists (select 1 from ${runs} as child_run where child_run.parent_run_id = ${runId} and child_run.status = 'running')`

/** Locks these Runs in one order, before the Work Units and Questions a transaction changes for several of them. */
export const lockRuns = (tx: Transaction, runIds: readonly string[]) =>
  tx
    .select({ id: runs.id })
    .from(runs)
    .where(inArray(runs.id, [...runIds]))
    .orderBy(asc(runs.id))
    .for('no key update')

/**
 * Records when these Runs entered the display kind their own state now has; one whose kind is as before keeps its time.
 * Every transaction that changes what `ownDisplayKind` reads, or lets go of a program's lease, calls it after its last such
 * write.
 */
export const recordRunDisplays = (tx: Transaction, runIds: readonly string[], now: Date) =>
  runIds.length === 0
    ? Effect.void
    : Effect.gen(function* () {
        // First and in a statement of its own, so the update sees what a transaction it waited for committed.
        yield* lockRuns(tx, runIds)
        yield* tx
          .update(runs)
          .set({
            // With no kind before, whether this write changed it is unknown.
            displaySince: sql`case when ${runs}.display_since_kind is null then null else ${now.toISOString()}::timestamp end`,
            displaySinceKind: ownDisplayKind,
            updatedAt: sql`${runs.updatedAt}`
          })
          .where(and(inArray(runs.id, [...runIds]), sql`${runs}.display_since_kind is distinct from ${ownDisplayKind}`))
        yield* tx
          .update(runs)
          .set({ waitedOnChildrenAt: now, updatedAt: sql`${runs.updatedAt}` })
          .where(and(inArray(runs.id, [...runIds]), waitsOnChildren))
      })
