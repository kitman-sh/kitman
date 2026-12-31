import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { toDate } from '@kitman/core/time'
import * as Effect from 'effect/Effect'
import { databaseBefore, migrationNamed, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = await Effect.runPromise(migrationNamed('embedding_parent_delete_triggers'))

contract('the embedding_parent_delete_triggers migration', () => {
  layer(databaseBefore(migration))(it => {
    it.effect(
      'deletes context_embeddings and embedding_sources when their parent row is deleted, cascades Team and Workspace deletion, and keeps the fence trigger',
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const now = toDate('2026-12-31T16:18:00.000Z')

          yield* (yield* Migrations).apply(migration)

          const parentIndexes = yield* sql<{ readonly indexname: string }>`
            SELECT indexname
            FROM pg_indexes
            WHERE schemaname = current_schema()
              AND indexname IN ('context_embeddings_parent_idx', 'embedding_sources_parent_idx')
            ORDER BY indexname
          `

          expect(parentIndexes.map(row => row.indexname)).toEqual([
            'context_embeddings_parent_idx',
            'embedding_sources_parent_idx'
          ])

          yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('ws-1', 'WS 1', 'ws-1', ${now})`
          yield* sql`INSERT INTO teams (id, organization_id, name, created_at) VALUES ('team-1', 'ws-1', 'Team 1', ${now}), ('team-2', 'ws-1', 'Team 2', ${now})`
          yield* sql`
            INSERT INTO task_teams (team_id, workspace_id, key, default_state_id)
            VALUES ('team-1', 'ws-1', 'ONE', 'state-1')
          `

          const [defaultType] = yield* sql<{ readonly id: string }>`
            SELECT id FROM task_types WHERE workspace_id = 'ws-1' AND is_default = true LIMIT 1
          `

          if (!defaultType) throw new Error('Expected default task_type for ws-1')

          const defaultTypeId = defaultType.id

          yield* sql`
            INSERT INTO workflow_states (id, team_id, name, category, position, color, created_at, updated_at)
            VALUES ('state-1', 'team-1', 'Open', 'unstarted', 0, '#94a3b8', ${now}, ${now})
          `
          yield* sql`
            INSERT INTO embedders (id, workspace_id, space_key, model, revision, dimensions, state, created_by, created_at, updated_at)
            VALUES ('emb-1', 'ws-1', ${'a'.repeat(64)}, 'test-model', 'rev-1', 3, 'active', 'user-1', ${now}, ${now})
          `

          // Seed parent rows across all 5 trigger tables.
          yield* sql`
            INSERT INTO tasks (
              id, workspace_id, team_id, number, task_key, title, type_id, state_id, state_category,
              creator_actor_type, creator_actor_id, origin_json, sort_key, created_at, updated_at
            ) VALUES (
              'shared-id', 'ws-1', 'team-1', 1, 'ONE-1', 'Task 1', ${defaultTypeId}, 'state-1', 'unstarted',
              'human', 'user-1', '{"kind":"manual"}'::jsonb, '001', ${now}, ${now}
            )
          `
          yield* sql`
            INSERT INTO memories (
              id, workspace_id, scope_type, scope_id, content, status, confidence,
              created_by_actor_type, created_by_actor_id, created_at, updated_at
            ) VALUES (
              'shared-id', 'ws-1', 'team', 'team-1', 'Memory 1', 'accepted', 'high',
              'human', 'user-1', ${now}, ${now}
            )
          `
          yield* sql`
            INSERT INTO decisions (
              id, workspace_id, scope_type, scope_id, title, status, decision, rationale,
              approved_by_actor_type, approved_by_actor_id, created_at, updated_at
            ) VALUES (
              'shared-id', 'ws-1', 'team', 'team-1', 'Decision 1', 'active', 'Do it', 'Because',
              'human', 'user-1', ${now}, ${now}
            )
          `
          yield* sql`
            INSERT INTO runs (
              id, workspace_id, loop_id, status, trigger_json, state_json, input_json,
              resource_version, claimable, created_at, updated_at
            ) VALUES
              ('run-direct', 'ws-1', 'loop-1', 'completed', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, false, ${now}, ${now}),
              ('run-cascade', 'ws-1', 'loop-1', 'completed', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, false, ${now}, ${now})
          `
          yield* sql`
            INSERT INTO run_artifacts (id, workspace_id, run_id, root_run_id, step, kind, title, text)
            VALUES
              ('art-direct', 'ws-1', 'run-direct', 'run-direct', 'review', 'review_findings', 'Findings', 'Two findings'),
              ('art-cascade', 'ws-1', 'run-cascade', 'run-cascade', 'review', 'review_findings', 'Cascade findings', 'One finding')
          `
          yield* sql`
            INSERT INTO kitman_feedback (id, submission_id, kind, payload, sender_type, sender_id, status, created_at)
            VALUES ('shared-id', 'sub-1', 'bug', '{}'::jsonb, 'person', 'user-1', 'received', ${now})
          `

          const seedVector = (
            id: string,
            ownerTeamId: string | null,
            sourceType: string,
            sourceId: string,
            parentType: string,
            parentId: string
          ) =>
            Effect.andThen(
              sql`
                INSERT INTO context_embeddings (
                  id, workspace_id, owner_team_id, embedder_id, source_type, source_id,
                  parent_type, parent_id, slice_kind, slice_id, content_hash, slicer_version,
                  embedding, created_at, updated_at
                ) VALUES (
                  ${id}, 'ws-1', ${ownerTeamId}, 'emb-1', ${sourceType}, ${sourceId},
                  ${parentType}, ${parentId}, 'body', 's0', 'hash', '1',
                  '[1,0,0]'::halfvec, ${now}, ${now}
                )
              `,
              sql`
                INSERT INTO embedding_sources (
                  workspace_id, embedder_id, source_type, source_id, parent_type, parent_id,
                  owner_team_id, status, generation, enqueued_at
                ) VALUES (
                  'ws-1', 'emb-1', ${sourceType}, ${sourceId}, ${parentType}, ${parentId},
                  ${ownerTeamId}, 'active', 1, ${now}
                )
              `
            )

          // Same parent_id ('shared-id') across multiple parent_types proves triggers match both columns.
          yield* seedVector('v-task', 'team-1', 'task', 'shared-id', 'task', 'shared-id')
          yield* seedVector('v-memory', 'team-1', 'memory', 'shared-id', 'memory', 'shared-id')
          yield* seedVector('v-decision', 'team-1', 'decision', 'shared-id', 'decision', 'shared-id')
          yield* seedVector('v-feedback', null, 'kitman_feedback', 'shared-id', 'kitman_feedback', 'shared-id')
          yield* seedVector('v-finding-1', 'team-1', 'review_finding', 'f-1', 'run_artifact', 'art-direct')
          yield* seedVector('v-finding-2', 'team-1', 'review_finding', 'f-2', 'run_artifact', 'art-direct')
          yield* seedVector('v-finding-cascade', 'team-1', 'review_finding', 'f-3', 'run_artifact', 'art-cascade')
          // Unrelated row with a different parent_id under the same parent_type stays untouched.
          yield* seedVector('v-task-other', 'team-2', 'task', 'other-task', 'task', 'other-task')

          const remaining = () =>
            Effect.all({
              embeddings: sql<{ readonly id: string }>`
                SELECT id FROM context_embeddings ORDER BY id
              `.pipe(Effect.map(rows => rows.map(row => row.id))),
              sources: sql<{ readonly source_type: string; readonly source_id: string }>`
                SELECT source_type, source_id FROM embedding_sources ORDER BY source_type, source_id
              `
            })

          // Deleting a Task removes only ('task', 'shared-id').
          yield* sql`DELETE FROM tasks WHERE id = 'shared-id'`
          expect(yield* remaining()).toEqual({
            embeddings: [
              'v-decision',
              'v-feedback',
              'v-finding-1',
              'v-finding-2',
              'v-finding-cascade',
              'v-memory',
              'v-task-other'
            ],
            sources: [
              { source_type: 'decision', source_id: 'shared-id' },
              { source_type: 'kitman_feedback', source_id: 'shared-id' },
              { source_type: 'memory', source_id: 'shared-id' },
              { source_type: 'review_finding', source_id: 'f-1' },
              { source_type: 'review_finding', source_id: 'f-2' },
              { source_type: 'review_finding', source_id: 'f-3' },
              { source_type: 'task', source_id: 'other-task' }
            ]
          })

          // Deleting a Memory removes only ('memory', 'shared-id').
          yield* sql`DELETE FROM memories WHERE id = 'shared-id'`
          expect((yield* remaining()).embeddings).not.toContain('v-memory')
          expect((yield* remaining()).embeddings).toContain('v-decision')

          // Deleting a Decision removes only ('decision', 'shared-id').
          yield* sql`DELETE FROM decisions WHERE id = 'shared-id'`
          expect((yield* remaining()).embeddings).not.toContain('v-decision')
          expect((yield* remaining()).embeddings).toContain('v-feedback')

          // Deleting a findings run_artifact removes every review_finding it held.
          yield* sql`DELETE FROM run_artifacts WHERE id = 'art-direct'`
          expect((yield* remaining()).embeddings).toEqual(['v-feedback', 'v-finding-cascade', 'v-task-other'])

          // Deleting a Run cascades through run_artifacts and fires the trigger.
          yield* sql`DELETE FROM runs WHERE id = 'run-cascade'`
          expect((yield* remaining()).embeddings).toEqual(['v-feedback', 'v-task-other'])

          // Deleting kitman_feedback removes only ('kitman_feedback', 'shared-id').
          yield* sql`DELETE FROM kitman_feedback WHERE id = 'shared-id'`
          expect(yield* remaining()).toEqual({
            embeddings: ['v-task-other'],
            sources: [{ source_type: 'task', source_id: 'other-task' }]
          })

          // Team deletion cascades through owner_team_id on both tables while keeping Workspace-owned rows.
          yield* seedVector('v-ws-owned', null, 'memory', 'ws-mem', 'memory', 'ws-mem')
          yield* sql`DELETE FROM teams WHERE id = 'team-2'`
          expect(yield* remaining()).toEqual({
            embeddings: ['v-ws-owned'],
            sources: [{ source_type: 'memory', source_id: 'ws-mem' }]
          })

          // Workspace erasure removes every embedding table row and keeps context_embeddings fenced.
          yield* sql`
            INSERT INTO embedding_usage (workspace_id, embedder_id, day, purpose, requests, input_tokens, unreported_requests)
            VALUES ('ws-1', 'emb-1', '2026-12-31', 'index', 1, 10, 0)
          `
          yield* sql`
            INSERT INTO workspace_embedder_selection (workspace_id, embedder_id, saved_by, saved_at)
            VALUES ('ws-1', 'emb-1', 'user-1', ${now})
          `
          yield* sql`
            INSERT INTO workspace_embedder_spaces (workspace_id, space_key, model, revision, dimensions, first_seen_at, last_seen_at)
            VALUES ('ws-1', ${'a'.repeat(64)}, 'test-model', 'rev-1', 3, ${now}, ${now})
          `
          yield* sql`
            INSERT INTO embedding_turns (workspace_id, last_claimed_at)
            VALUES ('ws-1', ${now})
          `
          yield* sql`
            INSERT INTO agent_hosts (id, name, status, created_at, updated_at)
            VALUES ('host-1', 'Host 1', 'active', ${now}, ${now})
          `
          yield* sql`
            INSERT INTO agents (id, name, host_id, public_key, metadata, created_at, updated_at)
            VALUES ('agent-1', 'Agent 1', 'host-1', 'pk-1', '{}', ${now}, ${now})
          `
          yield* sql`
            INSERT INTO runners (id, workspace_id, agent_identity_id, team_access_mode, name, capabilities_json)
            VALUES ('runner-1', 'ws-1', 'agent-1', 'all', 'Runner 1', '{}'::jsonb)
          `
          yield* sql`
            INSERT INTO runner_replicas (id, workspace_id, runner_id, name, capacity_json, cache_hints_json, telemetry_json)
            VALUES ('replica-1', 'ws-1', 'runner-1', 'Replica 1', '{}'::jsonb, '[]'::jsonb, '{}'::jsonb)
          `
          yield* sql`
            INSERT INTO runner_embedder_reports (
              id, replica_id, workspace_id, space_key, model, revision, dimensions, max_inputs,
              route_kind, route_host, status, reported_at
            ) VALUES (
              'rep-1', 'replica-1', 'ws-1', ${'a'.repeat(64)}, 'test-model', 'rev-1', 3, 16,
              'runner_host', 'localhost', 'available', ${now}
            )
          `

          yield* sql`DELETE FROM organizations WHERE id = 'ws-1'`

          const counts = yield* sql<{ readonly table_name: string; readonly count: number }>`
            SELECT 'embedders' AS table_name, count(*)::int AS count FROM embedders WHERE workspace_id = 'ws-1'
            UNION ALL SELECT 'context_embeddings', count(*)::int FROM context_embeddings WHERE workspace_id = 'ws-1'
            UNION ALL SELECT 'embedding_sources', count(*)::int FROM embedding_sources WHERE workspace_id = 'ws-1'
            UNION ALL SELECT 'embedding_usage', count(*)::int FROM embedding_usage WHERE workspace_id = 'ws-1'
            UNION ALL SELECT 'workspace_embedder_selection', count(*)::int FROM workspace_embedder_selection WHERE workspace_id = 'ws-1'
            UNION ALL SELECT 'workspace_embedder_spaces', count(*)::int FROM workspace_embedder_spaces WHERE workspace_id = 'ws-1'
            UNION ALL SELECT 'runner_embedder_reports', count(*)::int FROM runner_embedder_reports WHERE workspace_id = 'ws-1'
            UNION ALL SELECT 'embedding_turns', count(*)::int FROM embedding_turns WHERE workspace_id = 'ws-1'
            ORDER BY table_name
          `

          expect(counts.every(row => row.count === 0)).toBe(true)

          const fence = yield* sql<{ readonly tgname: string; readonly tgenabled: string }>`
            SELECT t.tgname, t.tgenabled
            FROM pg_trigger t
            JOIN pg_proc p ON p.oid = t.tgfoid
            WHERE t.tgrelid = 'context_embeddings'::regclass
              AND p.proname = 'kitman_fence_erased_workspace'
              AND t.tgparentid = 0
          `

          expect(fence).toEqual([{ tgname: 'context_embeddings_workspace_fence', tgenabled: 'O' }])
        })
    )
  })
})
