import { parseDate } from '@kitman/core/time'
import { sql, type SQLWrapper } from 'drizzle-orm'

// Postgres keeps microseconds, as now() and defaultNow() record them, and a Date keeps milliseconds: a cursor that
// carried toISOString() would skip the rest of its row's instant, such as the rows one statement inserts at now().

const cursorInstantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}$/

const utcCursorInstantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/

// Postgres has no year zero, which a Date accepts.
const isRealInstant = (value: string) => {
  const milliseconds = `${value.slice(0, 23)}Z`
  const date = parseDate(milliseconds)

  return !value.startsWith('0000') && date !== undefined && date.toISOString() === milliseconds
}

/** A timestamp column to the microsecond, as a cursor carries it. */
export const cursorInstantOf = (column: SQLWrapper) => sql<string>`to_char(${column}, 'YYYY-MM-DD"T"HH24:MI:SS.US')`

/** Whether a cursor's instant is one cursorInstantOf wrote: a real one (no 31 February), which Postgres would otherwise refuse as the statement runs. */
export function isCursorInstant(value: string) {
  return cursorInstantPattern.test(value) && isRealInstant(value)
}

/** A timestamptz column as a UTC instant to the microsecond, which the session's time zone cannot make ambiguous. */
export const utcCursorInstantOf = (column: SQLWrapper) =>
  sql<string>`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`

export function isUtcCursorInstant(value: string) {
  return utcCursorInstantPattern.test(value) && isRealInstant(value)
}
