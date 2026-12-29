import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import pg from 'pg'
import { saveLatestTemplate, scratchDatabaseUrl } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const rowsOf = (url: string | undefined, sql: string, values: readonly unknown[] = []) =>
  Effect.acquireUseRelease(
    Effect.promise(() => {
      const client = new pg.Client({ connectionString: url })

      return client.connect().then(() => client)
    }),
    client => Effect.promise(() => client.query(sql, [...values]).then(result => result.rows)),
    client => Effect.promise(() => client.end())
  )

contract('the template scratch databases are copied from', () => {
  it.live('is saved under one name however many ask for it at once, and gives a migrated database', () =>
    Effect.gen(function* () {
      const names = yield* Effect.all(
        Array.from({ length: 4 }, () => saveLatestTemplate),
        { concurrency: 'unbounded' }
      )

      expect(new Set(names).size).toBe(1)
      expect(yield* rowsOf(testPostgresUrl, 'SELECT datname FROM pg_database WHERE datname = $1', [names[0]])).toEqual([
        { datname: names[0] }
      ])

      const url = yield* scratchDatabaseUrl('template')

      expect(yield* rowsOf(url, `SELECT to_regclass('public.runners')::text AS runners`)).toEqual([
        { runners: 'runners' }
      ])
    }).pipe(Effect.scoped)
  )

  it.live('leaves a released scratch database behind only as trash, and only where a drop waits on the disk', () =>
    Effect.gen(function* () {
      const url = yield* Effect.scoped(scratchDatabaseUrl('released'))
      const database = new URL(url).pathname.slice(1)
      const [setting] = yield* rowsOf(testPostgresUrl, 'SHOW fsync')

      expect(
        yield* rowsOf(testPostgresUrl, 'SELECT datname FROM pg_database WHERE datname LIKE $1', [`%${database}`])
      ).toEqual(setting?.fsync === 'on' ? [{ datname: `kitman_trash_${database}` }] : [])
    })
  )
})
