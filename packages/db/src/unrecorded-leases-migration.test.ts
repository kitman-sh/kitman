import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, migrationNamed, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = await Effect.runPromise(migrationNamed('unrecorded_leases'))

contract('Unrecorded leases migration', () => {
  layer(databaseBefore(migration))(it => {
    it.effect('frees the merge turns kept by Runs whose program died, and no other claim', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
        yield* sql`INSERT INTO runs (id, workspace_id, loop_id, trigger_json, state_json, resource_version, claimable)
          VALUES ('run', 'acme', 'conductor', '{"event":"manual"}', '{}', 1, false)`
        yield* sql`INSERT INTO resource_claims (workspace_id, resource, run_id, claimed_at, kept_at, kept_reason) VALUES
          ('acme', 'merge:repo:kept', 'run', now(), now(), 'It crashed'),
          ('acme', 'merge:repo:held', 'run', now(), NULL, NULL),
          ('acme', 'deploy:repo:kept', 'run', now(), now(), 'It crashed')`

        yield* (yield* Migrations).apply(migration)

        expect(yield* sql`SELECT resource FROM resource_claims ORDER BY resource`).toEqual([
          { resource: 'deploy:repo:kept' },
          { resource: 'merge:repo:held' }
        ])
      })
    )
  })
})
