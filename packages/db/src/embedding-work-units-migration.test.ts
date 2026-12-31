import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { toDate } from '@kitman/core/time'
import * as Effect from 'effect/Effect'
import { databaseBefore, migrationNamed, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = await Effect.runPromise(migrationNamed('embedding_work_units'))

contract('the embedding_work_units migration', () => {
  layer(databaseBefore(migration))(it => {
    it.effect(
      'makes work_units.run_id nullable with CHECK constraints for embedding units and creates embedding_turns',
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const now = toDate('2026-12-31T00:00:00.000Z')

          yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('ws-1', 'WS 1', 'ws-1', ${now})`
          yield* sql`
            INSERT INTO runs (id, workspace_id, loop_id, status, trigger_json, state_json, input_json, resource_version, claimable, created_at, updated_at)
            VALUES ('run-1', 'ws-1', 'loop-1', 'running', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, false, ${now}, ${now})
          `
          yield* sql`
            INSERT INTO work_units (id, workspace_id, run_id, kind, status, created_at, updated_at)
            VALUES ('wu-orch', 'ws-1', 'run-1', 'orchestration', 'active', ${now}, ${now})
          `

          yield* (yield* Migrations).apply(migration)

          // Existing row survives intact.
          expect(yield* sql`SELECT id, run_id, kind FROM work_units WHERE id = 'wu-orch'`).toEqual([
            { id: 'wu-orch', run_id: 'run-1', kind: 'orchestration' }
          ])

          // Valid embedding unit: run_id IS NULL and capacity_slot IS NULL.
          yield* sql`
            INSERT INTO work_units (id, workspace_id, run_id, kind, status, capacity_slot, payload_json, created_at, updated_at)
            VALUES ('wu-emb', 'ws-1', NULL, 'embedding', 'active', NULL, '{"purpose":"index"}'::jsonb, ${now}, ${now})
          `

          // Reject embedding unit with non-null run_id.
          const embWithRun = yield* Effect.exit(sql`
            INSERT INTO work_units (id, workspace_id, run_id, kind, status, created_at, updated_at)
            VALUES ('wu-emb-bad-run', 'ws-1', 'run-1', 'embedding', 'active', ${now}, ${now})
          `)

          expect(embWithRun._tag).toBe('Failure')

          // Reject non-embedding unit with null run_id.
          const orchWithoutRun = yield* Effect.exit(sql`
            INSERT INTO work_units (id, workspace_id, run_id, kind, status, created_at, updated_at)
            VALUES ('wu-orch-bad-run', 'ws-1', NULL, 'orchestration', 'active', ${now}, ${now})
          `)

          expect(orchWithoutRun._tag).toBe('Failure')

          // Reject embedding unit with non-null capacity_slot.
          const embWithSlot = yield* Effect.exit(sql`
            INSERT INTO work_units (id, workspace_id, run_id, kind, status, capacity_slot, created_at, updated_at)
            VALUES ('wu-emb-bad-slot', 'ws-1', NULL, 'embedding', 'active', 'slot-1', ${now}, ${now})
          `)

          expect(embWithSlot._tag).toBe('Failure')

          // embedding_turns table works and cascades on organization deletion.
          yield* sql`
            INSERT INTO embedding_turns (workspace_id, last_claimed_at)
            VALUES ('ws-1', ${now})
          `
          expect(yield* sql`SELECT workspace_id FROM embedding_turns`).toEqual([{ workspace_id: 'ws-1' }])

          // work_units_embedding_idx, embedding_turns_last_claimed_at_idx, and embedding_sources_lease_work_unit_idx exist.
          const indexes = yield* sql<{ readonly indexname: string }>`
            SELECT indexname FROM pg_indexes
            WHERE schemaname = current_schema()
              AND tablename IN ('work_units', 'embedding_turns', 'embedding_sources')
              AND indexname IN (
                'work_units_embedding_idx',
                'embedding_turns_last_claimed_at_idx',
                'embedding_sources_lease_work_unit_idx'
              )
            ORDER BY indexname
          `

          expect(indexes.map(row => row.indexname)).toEqual([
            'embedding_sources_lease_work_unit_idx',
            'embedding_turns_last_claimed_at_idx',
            'work_units_embedding_idx'
          ])

          // Deleting the organization cascades to embedding_turns.
          yield* sql`DELETE FROM organizations WHERE id = 'ws-1'`
          expect(yield* sql`SELECT workspace_id FROM embedding_turns WHERE workspace_id = 'ws-1'`).toEqual([])
        })
    )
  })
})
