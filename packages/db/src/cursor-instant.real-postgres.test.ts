import { describe, expect, it, layer } from '@effect/vitest'
import { sql } from 'drizzle-orm'
import * as PgDrizzle from 'drizzle-orm/effect-postgres'
import * as Effect from 'effect/Effect'
import * as Redacted from 'effect/Redacted'
import { isCursorInstant, isUtcCursorInstant, utcCursorInstantOf } from './cursor-instant'
import { kitmanPgClientLayer } from './pg'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

describe('isUtcCursorInstant', () => {
  it('takes only a real UTC instant to the microsecond that Postgres can read', () => {
    expect(isUtcCursorInstant('2026-11-01T05:30:00.123456Z')).toBe(true)
    expect(isUtcCursorInstant('0001-01-01T00:00:00.000000Z')).toBe(true)
    expect(isUtcCursorInstant('0000-01-01T00:00:00.000000Z')).toBe(false)
    expect(isUtcCursorInstant('2026-02-31T00:00:00.000000Z')).toBe(false)
    expect(isUtcCursorInstant('2026-13-45T99:99:99.000000Z')).toBe(false)
    expect(isCursorInstant('2026-13-45T99:99:99.000000')).toBe(false)
    expect(isUtcCursorInstant('2026-11-01T01:30:00.000000')).toBe(false)
    expect(isUtcCursorInstant('2026-11-01T01:30:00.000Z')).toBe(false)
  })
})

contract('utcCursorInstantOf', () => {
  layer(kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? '') }))(it => {
    it.effect('keeps the two instants of a fall-back hour apart, and each reads back as itself', () =>
      Effect.gen(function* () {
        const db = yield* PgDrizzle.makeWithDefaults()

        const rows = yield* db.transaction(tx =>
          Effect.gen(function* () {
            yield* tx.execute(sql`SET LOCAL TIME ZONE 'America/New_York'`)

            const instants = sql`(VALUES ('2026-11-01T05:30:00.123456Z'::timestamptz), ('2026-11-01T06:30:00.123456Z'::timestamptz)) AS fallback(at)`
            const at = sql`fallback.at`

            const formatted = yield* tx.execute<{ readonly cursor: string }>(
              sql`SELECT ${utcCursorInstantOf(at)} AS cursor FROM ${instants} ORDER BY at`
            )

            return yield* Effect.forEach(formatted.rows, ({ cursor }) =>
              tx
                .execute<{ readonly cursor: string; readonly same: boolean }>(
                  sql`SELECT ${cursor} AS cursor, ${cursor}::timestamptz = ${'2026-11-01T05:30:00.123456Z'}::timestamptz AS same`
                )
                .pipe(Effect.map(result => result.rows[0]))
            )
          })
        )

        expect(rows).toEqual([
          { cursor: '2026-11-01T05:30:00.123456Z', same: true },
          { cursor: '2026-11-01T06:30:00.123456Z', same: false }
        ])
      })
    )
  })
})
