import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { toDate } from '@kitman/core/time'
import * as Effect from 'effect/Effect'
import { databaseBefore, migrationNamed, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = await Effect.runPromise(migrationNamed('context_embeddings_halfvec_store'))

contract('the context_embeddings_halfvec_store migration', () => {
  layer(databaseBefore(migration))(it => {
    it.effect(
      'deletes old rows, migrates context_embeddings to untyped halfvec, keeps the erasure fence trigger, and creates embedding_sources and embedding_usage',
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const now = toDate('2026-12-30T00:00:00.000Z')
          const zeroVector = `[${Array.from({ length: 1536 }, () => 0).join(',')}]`

          yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('ws-1', 'WS 1', 'ws-1', ${now})`
          yield* sql`INSERT INTO teams (id, organization_id, name, created_at) VALUES ('team-1', 'ws-1', 'Team 1', ${now})`

          // Seed an old-format row that must be deleted by the migration.
          yield* sql`
            INSERT INTO context_embeddings (
              id, workspace_id, team_id, source_type, source_id, source_version,
              slice_kind, slice_id, status, visibility, content_text, content_hash,
              embedding_model, embedding_version, embedding, metadata_json, created_at, updated_at
            ) VALUES (
              'old-row-1', 'ws-1', 'team-1', 'memory', 'mem-1', 'v1',
              'body', 's0', 'active', 'team', 'old secret text', 'hash-old',
              'legacy-model', 'v1', ${zeroVector}::vector(1536), '{}'::jsonb, ${now}, ${now}
            )
          `

          yield* (yield* Migrations).apply(migration)

          // Old row was deleted.
          expect(yield* sql`SELECT count(*)::int AS count FROM context_embeddings`).toEqual([{ count: 0 }])

          // Exact columns on context_embeddings: dropped old ones, renamed team_id -> owner_team_id, added new ones.
          const columns = yield* sql<{
            readonly column_name: string
            readonly udt_name: string
            readonly data_type: string
          }>`
            SELECT column_name, udt_name, data_type
            FROM information_schema.columns
            WHERE table_schema = current_schema() AND table_name = 'context_embeddings'
            ORDER BY column_name
          `

          expect(columns.map(column => column.column_name)).toEqual([
            'content_hash',
            'created_at',
            'embedder_id',
            'embedding',
            'id',
            'owner_team_id',
            'parent_id',
            'parent_type',
            'slice_id',
            'slice_kind',
            'slicer_version',
            'source_id',
            'source_type',
            'updated_at',
            'workspace_id'
          ])

          // Embedding column is untyped halfvec with NO dimensions (atttypmod = -1).
          const typmod = yield* sql<{ readonly type_name: string; readonly atttypmod: number }>`
            SELECT format_type(a.atttypid, a.atttypmod) AS type_name, a.atttypmod
            FROM pg_attribute a
            WHERE a.attrelid = 'context_embeddings'::regclass AND a.attname = 'embedding'
          `

          expect(typmod).toEqual([{ type_name: 'halfvec', atttypmod: -1 }])

          // Old indexes were dropped; only pkey + new unique + workspace_source index remain.
          const indexes = yield* sql<{ readonly indexname: string }>`
            SELECT indexname
            FROM pg_indexes
            WHERE schemaname = current_schema() AND tablename = 'context_embeddings'
            ORDER BY indexname
          `

          expect(indexes.map(index => index.indexname)).toEqual([
            'context_embeddings_embedder_source_slice_uidx',
            'context_embeddings_pkey',
            'context_embeddings_workspace_source_idx'
          ])

          // Workspace erasure fence trigger MUST still be attached and enabled.
          const fence = yield* sql<{ readonly tgname: string; readonly tgenabled: string }>`
            SELECT t.tgname, t.tgenabled
            FROM pg_trigger t
            JOIN pg_proc p ON p.oid = t.tgfoid
            WHERE t.tgrelid = 'context_embeddings'::regclass
              AND p.proname = 'kitman_fence_erased_workspace'
              AND t.tgparentid = 0
          `

          expect(fence).toEqual([{ tgname: 'context_embeddings_workspace_fence', tgenabled: 'O' }])

          // owner_team_id FK to teams ON DELETE CASCADE is kept; old task FKs are gone.
          const fks = yield* sql<{ readonly conname: string; readonly def: string }>`
            SELECT c.conname, pg_get_constraintdef(c.oid) AS def
            FROM pg_constraint c
            WHERE c.conrelid = 'context_embeddings'::regclass AND c.contype = 'f'
            ORDER BY c.conname
          `

          expect(fks).toEqual([
            {
              conname: 'context_embeddings_embedder_id_embedders_id_fkey',
              def: 'FOREIGN KEY (embedder_id) REFERENCES embedders(id) ON DELETE CASCADE'
            },
            {
              conname: 'context_embeddings_team_id_teams_id_fkey',
              def: 'FOREIGN KEY (owner_team_id) REFERENCES teams(id) ON DELETE CASCADE'
            }
          ])

          // Insert a new-format row with embedder_id, parent key, slicer_version, and a halfvec.
          yield* sql`
            INSERT INTO embedders (id, workspace_id, space_key, model, revision, dimensions, state, created_by, created_at, updated_at)
            VALUES ('emb-1', 'ws-1', ${'a'.repeat(64)}, 'test-model', 'rev-1', 3, 'active', 'user-1', ${now}, ${now})
          `

          yield* sql`
            INSERT INTO context_embeddings (
              id, workspace_id, owner_team_id, embedder_id, source_type, source_id,
              parent_type, parent_id, slice_kind, slice_id, content_hash, slicer_version,
              embedding, created_at, updated_at
            ) VALUES (
              'new-row-1', 'ws-1', 'team-1', 'emb-1', 'review_finding', 'finding-1',
              'run_artifact', 'artifact-1', 'body', 's0', 'hash-new', 'slicer-v1',
              '[1,0.5,-0.25]'::halfvec, ${now}, ${now}
            )
          `

          expect(
            yield* sql`
              SELECT id, embedder_id, owner_team_id, parent_type, parent_id, slicer_version, embedding::text AS embedding
              FROM context_embeddings
            `
          ).toEqual([
            {
              id: 'new-row-1',
              embedder_id: 'emb-1',
              owner_team_id: 'team-1',
              parent_type: 'run_artifact',
              parent_id: 'artifact-1',
              slicer_version: 'slicer-v1',
              embedding: '[1,0.5,-0.25]'
            }
          ])

          // embedding_sources and embedding_usage tables exist with expected PKs, FKs, indexes, column types, and checks.
          const extraPks = yield* sql<{ readonly table_name: string; readonly conname: string; readonly def: string }>`
            SELECT rel.relname AS table_name, c.conname, pg_get_constraintdef(c.oid) AS def
            FROM pg_constraint c
            JOIN pg_class rel ON rel.oid = c.conrelid
            WHERE rel.relname IN ('embedding_sources', 'embedding_usage')
              AND rel.relnamespace = current_schema()::regnamespace
              AND c.contype = 'p'
            ORDER BY rel.relname, c.conname
          `

          expect(extraPks).toEqual([
            {
              table_name: 'embedding_sources',
              conname: 'embedding_sources_pkey',
              def: 'PRIMARY KEY (embedder_id, source_type, source_id)'
            },
            {
              table_name: 'embedding_usage',
              conname: 'embedding_usage_pkey',
              def: 'PRIMARY KEY (embedder_id, day, purpose)'
            }
          ])

          const extraFks = yield* sql<{ readonly table_name: string; readonly conname: string; readonly def: string }>`
            SELECT rel.relname AS table_name, c.conname, pg_get_constraintdef(c.oid) AS def
            FROM pg_constraint c
            JOIN pg_class rel ON rel.oid = c.conrelid
            WHERE rel.relname IN ('embedding_sources', 'embedding_usage')
              AND rel.relnamespace = current_schema()::regnamespace
              AND c.contype = 'f'
            ORDER BY rel.relname, c.conname
          `

          expect(extraFks).toEqual([
            {
              table_name: 'embedding_sources',
              conname: 'embedding_sources_embedder_id_embedders_id_fkey',
              def: 'FOREIGN KEY (embedder_id) REFERENCES embedders(id) ON DELETE CASCADE'
            },
            {
              table_name: 'embedding_sources',
              conname: 'embedding_sources_owner_team_id_teams_id_fkey',
              def: 'FOREIGN KEY (owner_team_id) REFERENCES teams(id) ON DELETE CASCADE'
            },
            {
              table_name: 'embedding_sources',
              conname: 'embedding_sources_workspace_id_organizations_id_fkey',
              def: 'FOREIGN KEY (workspace_id) REFERENCES organizations(id) ON DELETE CASCADE'
            },
            {
              table_name: 'embedding_usage',
              conname: 'embedding_usage_embedder_id_embedders_id_fkey',
              def: 'FOREIGN KEY (embedder_id) REFERENCES embedders(id) ON DELETE CASCADE'
            },
            {
              table_name: 'embedding_usage',
              conname: 'embedding_usage_workspace_id_organizations_id_fkey',
              def: 'FOREIGN KEY (workspace_id) REFERENCES organizations(id) ON DELETE CASCADE'
            }
          ])

          const extraIndexes = yield* sql<{ readonly tablename: string; readonly indexname: string }>`
            SELECT tablename, indexname
            FROM pg_indexes
            WHERE schemaname = current_schema()
              AND tablename IN ('embedding_sources', 'embedding_usage')
            ORDER BY tablename, indexname
          `

          expect(extraIndexes).toEqual([
            { tablename: 'embedding_sources', indexname: 'embedding_sources_embedder_status_idx' },
            { tablename: 'embedding_sources', indexname: 'embedding_sources_pkey' },
            { tablename: 'embedding_sources', indexname: 'embedding_sources_workspace_source_idx' },
            { tablename: 'embedding_usage', indexname: 'embedding_usage_pkey' },
            { tablename: 'embedding_usage', indexname: 'embedding_usage_workspace_day_idx' }
          ])

          const generationCol = yield* sql<{ readonly data_type: string; readonly udt_name: string }>`
            SELECT data_type, udt_name
            FROM information_schema.columns
            WHERE table_schema = current_schema()
              AND table_name = 'embedding_sources'
              AND column_name = 'generation'
          `

          expect(generationCol).toEqual([{ data_type: 'bigint', udt_name: 'int8' }])

          yield* sql`
            INSERT INTO embedding_sources (
              workspace_id, embedder_id, source_type, source_id, parent_type, parent_id,
              owner_team_id, status, generation, content_hash, error, enqueued_at, embedded_at, lease_work_unit_id
            ) VALUES (
              'ws-1', 'emb-1', 'review_finding', 'finding-1', 'run_artifact', 'artifact-1',
              'team-1', 'pending', 1, NULL, NULL, ${now}, NULL, NULL
            )
          `

          yield* sql`
            INSERT INTO embedding_usage (
              workspace_id, embedder_id, day, purpose, requests, input_tokens, unreported_requests
            ) VALUES (
              'ws-1', 'emb-1', '2026-12-30', 'index', 2, 120, 0
            )
          `

          const invalidStatus = yield* Effect.exit(
            sql`
              INSERT INTO embedding_sources (
                workspace_id, embedder_id, source_type, source_id, parent_type, parent_id,
                owner_team_id, status, generation
              ) VALUES (
                'ws-1', 'emb-1', 'task', 'task-bad', 'task', 'task-bad', NULL, 'unknown', 1
              )
            `
          )

          expect(invalidStatus._tag).toBe('Failure')

          const invalidPurpose = yield* Effect.exit(
            sql`
              INSERT INTO embedding_usage (
                workspace_id, embedder_id, day, purpose, requests, input_tokens, unreported_requests
              ) VALUES (
                'ws-1', 'emb-1', '2026-12-30', 'other', 1, 10, 0
              )
            `
          )

          expect(invalidPurpose._tag).toBe('Failure')
        })
    )
  })
})
