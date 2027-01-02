import { runJournalActivities, runJournalClocks, runJournalDeferreds, workUnits } from '@kitman/db'
import { and, eq, gt, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from '../program-journal'

/**
 * Claims in a row with nothing recorded in the Run's journal after which its program makes no progress. More than the
 * crashes, and the leases that run out, after which Kitman fails a Run by itself.
 */
export const maxUnrecordedClaims = 10

type Claimed = Pick<typeof workUnits.$inferSelect, 'unrecordedClaims' | 'unrecordedSince'> & { readonly runId: string }

const recordedAfter = (tx: Pick<Transaction, 'select'>, runId: string, since: Date) => {
  const entryIn = (entries: typeof runJournalActivities | typeof runJournalDeferreds | typeof runJournalClocks) =>
    tx
      .select({ one: sql`1` })
      .from(entries)
      .where(and(eq(entries.runId, runId), gt(entries.createdAt, since)))
      .limit(1)

  return Effect.gen(function* () {
    for (const entries of [runJournalActivities, runJournalDeferreds, runJournalClocks])
      if ((yield* entryIn(entries)).length > 0) return true

    return false
  })
}

/** The count an orchestration Work Unit holds once claimed at `now`: it starts again after a new journal entry. */
export const unrecordedAfterClaim = (tx: Transaction, unit: Claimed, now: Date) =>
  Effect.gen(function* () {
    if (unit.unrecordedSince === null || (yield* recordedAfter(tx, unit.runId, unit.unrecordedSince)))
      return { unrecordedClaims: 1, unrecordedSince: now }

    return { unrecordedClaims: unit.unrecordedClaims + 1, unrecordedSince: unit.unrecordedSince }
  })

/**
 * Since when the Run's program was claimed again and again with nothing recorded; undefined while it makes progress. A
 * program that suspends settles its Work Unit, so one that waits on purpose never counts.
 */
export const stalledSinceIn = (tx: Transaction, runId: string) =>
  Effect.gen(function* () {
    const [unit] = yield* tx
      .select({ claims: workUnits.unrecordedClaims, since: workUnits.unrecordedSince })
      .from(workUnits)
      .where(
        and(eq(workUnits.runId, runId), sql`${workUnits.kind} = 'orchestration'`, sql`${workUnits.status} = 'active'`)
      )
      .limit(1)

    if (unit === undefined || unit.since === null || unit.claims < maxUnrecordedClaims) return undefined

    return (yield* recordedAfter(tx, runId, unit.since)) ? undefined : unit.since
  })
