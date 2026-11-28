import * as PgTypes from '@effect/sql-pg/PgTypes'
import * as DateTime from 'effect/DateTime'
import * as Result from 'effect/Result'
import { describe, expect, test } from 'vitest'
import { kitmanPgTypes } from './pg'

describe('kitmanPgTypes', () => {
  test('decodes timestamps as ISO strings and accepts strings or dates when encoding', () => {
    const fromString = PgTypes.encode('2026-10-05T12:34:56.789Z', PgTypes.OID.timestamptz, kitmanPgTypes)

    const fromDate = PgTypes.encode(
      DateTime.toDateUtc(DateTime.makeUnsafe('2026-10-05T12:34:56.789Z')),
      PgTypes.OID.timestamptz,
      kitmanPgTypes
    )

    expect(fromString).toEqual(fromDate)

    const bytes = Result.getOrThrow(fromString)
    expect(PgTypes.decode(bytes, PgTypes.OID.timestamptz, 1, kitmanPgTypes)).toEqual(
      Result.succeed('2026-10-05T12:34:56.789Z')
    )
    expect(PgTypes.decode(bytes, PgTypes.OID.timestamp, 1, kitmanPgTypes)).toEqual(
      Result.succeed('2026-10-05T12:34:56.789Z')
    )
  })
})
