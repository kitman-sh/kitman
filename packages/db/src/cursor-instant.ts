import { toDate } from '@kitman/core/time'
import { sql, type SQLWrapper } from 'drizzle-orm'

// Postgres keeps microseconds, as now() and defaultNow() record them, and a Date keeps milliseconds: a cursor that
// carried toISOString() would skip the rest of its row's instant, such as the rows one statement inserts at now().

const cursorInstantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}$/

/** A timestamp column to the microsecond, as a cursor carries it. */
export const cursorInstantOf = (column: SQLWrapper) => sql<string>`to_char(${column}, 'YYYY-MM-DD"T"HH24:MI:SS.US')`

/** Whether a cursor's instant is one cursorInstantOf wrote: a real one (no 31 February), which Postgres would otherwise refuse as the statement runs. */
export function isCursorInstant(value: string) {
  if (!cursorInstantPattern.test(value)) return false
  const milliseconds = `${value.slice(0, 23)}Z`
  const date = toDate(milliseconds)

  return !Number.isNaN(date.getTime()) && date.toISOString() === milliseconds
}
