import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261108001859_finish_what_is_started_first'

contract('Claim rank migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect(
      "ranks a new Run's first Work Unit behind work of a Run in progress, and one finishing a ChangeRequest between",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient

          yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
          yield* sql`INSERT INTO runs (id, workspace_id, loop_id, trigger_json, state_json, input_json, resource_version, claimable, parent_run_id, parent_deferred_name)
        VALUES
        ('new', 'acme', 'build', '{"event":"manual"}', '{}', '{"taskId":"t"}', 1, false, NULL, NULL),
        ('shepherd', 'acme', 'shepherd', '{"event":"manual"}', '{}', '{"changeRequestId":"cr"}', 1, false, NULL, NULL),
        ('going', 'acme', 'build', '{"event":"manual"}', '{}', '{}', 1, false, NULL, NULL),
        ('started', 'acme', 'build', '{"event":"manual"}', '{}', '{}', 1, false, NULL, NULL),
        ('child', 'acme', 'review', '{"event":"manual"}', '{}', '{}', 1, false, 'going', 'review')`
          yield* sql`INSERT INTO work_units (id, workspace_id, run_id, kind, status, lease_attempt) VALUES
        ('of-new', 'acme', 'new', 'orchestration', 'active', 0),
        ('of-shepherd', 'acme', 'shepherd', 'orchestration', 'active', 0),
        ('going-step', 'acme', 'going', 'agent_step', 'completed', 1),
        ('of-going', 'acme', 'going', 'orchestration', 'active', 0),
        ('of-started', 'acme', 'started', 'orchestration', 'active', 1),
        ('of-child', 'acme', 'child', 'orchestration', 'active', 0)`

          yield* (yield* Migrations).apply(migration)

          expect(yield* sql`SELECT id, claim_rank AS rank FROM work_units ORDER BY id`).toEqual([
            { id: 'going-step', rank: 0 },
            { id: 'of-child', rank: 0 },
            { id: 'of-going', rank: 0 },
            { id: 'of-new', rank: 2 },
            { id: 'of-shepherd', rank: 1 },
            { id: 'of-started', rank: 0 }
          ])
        })
    )
  })
})
