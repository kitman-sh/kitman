import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261104223102_finish_the_oldest_run_first'

contract('Root Run age migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect('gives each Work Unit the age of the Run at the top of its tree', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
        yield* sql`INSERT INTO runs (id, workspace_id, loop_id, trigger_json, state_json, resource_version, claimable, parent_run_id, parent_deferred_name, created_at)
        VALUES
        ('root', 'acme', 'build', '{"event":"manual"}', '{}', 1, false, NULL, NULL, '2026-11-01'),
        ('child', 'acme', 'review', '{"event":"manual"}', '{}', 1, false, 'root', 'review', '2026-11-02'),
        ('grandchild', 'acme', 'review', '{"event":"manual"}', '{}', 1, false, 'child', 'review', '2026-11-03')`
        yield* sql`INSERT INTO work_units (id, workspace_id, run_id, kind, status) VALUES
        ('of-root', 'acme', 'root', 'orchestration', 'active'),
        ('of-child', 'acme', 'child', 'agent_step', 'active'),
        ('of-grandchild', 'acme', 'grandchild', 'verification', 'completed')`

        yield* (yield* Migrations).apply(migration)

        expect(yield* sql`SELECT id, root_run_created_at::date::text AS age FROM work_units ORDER BY id`).toEqual([
          { id: 'of-child', age: '2026-11-01' },
          { id: 'of-grandchild', age: '2026-11-01' },
          { id: 'of-root', age: '2026-11-01' }
        ])
      })
    )
  })
})
