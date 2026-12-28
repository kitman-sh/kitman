import { events, runJournalActivities, type runs } from '@kitman/db'
import { toDate } from '@kitman/core/time'
import { and, eq, like, lte, max, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from '../program-journal'
import { readUntilBeforeMove } from './catch-up'

type JournaledRead = { readonly name: string; readonly cursor: number; readonly events: number }

/** The journal entries of one `nextEvents` read, and those after its wait was woken, share a key; its parts are one read. */
const readKey = (name: string) => {
  const [, kind = '', step = ''] = /^(next_events(?:_again)?)(?:_more)?\/(.+)$/u.exec(name) ?? []

  return `${kind}/${/_more\//u.test(name) ? step.replace(/\/\d+$/u, '') : step}`
}

/** A Loop names a read `ahead:…` when it looks at Events it deals with only once a later read returns them. */
const readsAhead = (name: string) => /^next_events[^/]*\/ahead:/u.test(name)

/**
 * The cursor before the last read when that one returned Events, as nothing says they were all dealt with; else the last
 * read's own. For a Loop that deals with each read before the next.
 */
export const handledCursor = (journaled: readonly JournaledRead[]) => {
  const reads = journaled.filter(read => !readsAhead(read.name))
  const last = Math.max(...reads.map(read => read.cursor))
  const atLast = reads.filter(read => read.cursor === last)

  if (atLast.length === 0) return undefined

  if (atLast.some(read => read.events === 0)) return last

  const unhandled = new Set(atLast.map(read => readKey(read.name)))
  const before = reads.filter(read => !unhandled.has(readKey(read.name)))

  return before.length === 0 ? undefined : Math.max(...before.map(read => read.cursor))
}

/** The Workspace's last Event recorded by the time a Run moved from another Loop version had read them. */
const movedThrough = (tx: Transaction, run: typeof runs.$inferSelect) =>
  Effect.gen(function* () {
    const readUntil = yield* readUntilBeforeMove(tx, run)

    if (readUntil === undefined) return undefined

    const [recorded] = yield* tx
      .select({ sequence: max(events.sequence) })
      .from(events)
      .where(and(eq(events.workspaceId, run.workspaceId), lte(events.createdAt, toDate(readUntil))))

    return recorded?.sequence ?? undefined
  })

/** The Event sequence up to which the Run dealt with the Events it read; undefined when it read none. */
export const handledThroughOf = (tx: Transaction, run: typeof runs.$inferSelect) =>
  Effect.gen(function* () {
    const batch = sql`${runJournalActivities.exitJson} -> 'value'`

    const reads = yield* tx
      .select({
        name: runJournalActivities.name,
        cursor: sql<number>`(${batch} ->> 'cursor')::float8`,
        events: sql<number>`jsonb_array_length(${batch} -> 'events')`
      })
      .from(runJournalActivities)
      .where(
        and(
          eq(runJournalActivities.runId, run.id),
          like(runJournalActivities.name, 'next\\_events%'),
          sql`${runJournalActivities.exitJson} ->> '_tag' = 'Success'`
        )
      )

    const known = [handledCursor(reads), yield* movedThrough(tx, run)].filter(sequence => sequence !== undefined)

    return known.length === 0 ? undefined : Math.max(...known)
  })
