import * as PgTypes from '@effect/sql-pg/PgTypes'
import * as DateTime from 'effect/DateTime'
import * as Result from 'effect/Result'
import { describe, expect, test } from 'vitest'
import {
  defaultPgAcquireTimeoutMs,
  defaultPgIdleInTransactionSessionTimeoutMs,
  defaultPgLockTimeoutMs,
  defaultPgStatementTimeoutMs,
  kitmanPgStartupParameters,
  kitmanPgTypes
} from './pg'

describe('kitmanPgStartupParameters', () => {
  test('exports a bounded default pool acquire timeout', () => {
    expect(defaultPgAcquireTimeoutMs).toBe(5_000)
  })

  test('applies safe production timeout defaults with jit off and allows overrides', () => {
    expect(kitmanPgStartupParameters()).toEqual({
      jit: 'off',
      statement_timeout: String(defaultPgStatementTimeoutMs),
      lock_timeout: String(defaultPgLockTimeoutMs),
      idle_in_transaction_session_timeout: String(defaultPgIdleInTransactionSessionTimeoutMs)
    })

    expect(
      kitmanPgStartupParameters({
        statementTimeoutMs: 60_000,
        lockTimeoutMs: 0,
        idleInTransactionSessionTimeoutMs: 45_000,
        startupParameters: { application_name: 'custom' }
      })
    ).toEqual({
      jit: 'off',
      statement_timeout: '60000',
      lock_timeout: '0',
      idle_in_transaction_session_timeout: '45000',
      application_name: 'custom'
    })
  })
})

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
