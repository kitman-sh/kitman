import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261130073747_loop_roles'

contract('Loop roles migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect('gives the review role to the Runs of Loop review, and none to the others', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO runs (id, workspace_id, loop_id, trigger_json, state_json, resource_version, claimable)
        VALUES
        ('review', 'acme', 'review', '{"event":"manual"}', '{}', 1, false),
        ('build', 'acme', 'build', '{"event":"manual"}', '{}', 1, false),
        ('second-opinion', 'acme', 'second-opinion', '{"event":"manual"}', '{}', 1, false)`

        yield* (yield* Migrations).apply(migration)

        expect(yield* sql`SELECT id, role FROM runs ORDER BY id`).toEqual([
          { id: 'build', role: null },
          { id: 'review', role: 'review' },
          { id: 'second-opinion', role: null }
        ])
      })
    )
  })
})
