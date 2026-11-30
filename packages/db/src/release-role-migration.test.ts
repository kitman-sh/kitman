import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261130085745_release_role'

contract('Release role migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect('gives the release role to the Runs of Loop release that have none, and none to the others', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO runs (id, workspace_id, loop_id, role, trigger_json, state_json, resource_version, claimable)
        VALUES
        ('release', 'acme', 'release', NULL, '{"event":"manual"}', '{}', 1, false),
        ('review', 'acme', 'review', 'review', '{"event":"manual"}', '{}', 1, false),
        ('ship', 'acme', 'ship', NULL, '{"event":"manual"}', '{}', 1, false)`

        yield* (yield* Migrations).apply(migration)

        expect(yield* sql`SELECT id, role FROM runs ORDER BY id`).toEqual([
          { id: 'release', role: 'release' },
          { id: 'review', role: 'review' },
          { id: 'ship', role: null }
        ])
      })
    )
  })
})
