import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261027161400_remove_codebase'

contract('Codebase removal migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect(
      'moves what each Codebase owned to the Team owning most of its Tasks, and its repositories to the Workspace',
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient

          yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
          yield* sql`INSERT INTO users (id, name, email) VALUES ('ada', 'Ada', 'ada@example.test')`
          yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at) VALUES ('ada-member', 'acme', 'ada', 'member', now())`
          yield* sql`INSERT INTO teams (id, name, organization_id, created_at) VALUES
          ('eng', 'Engineering', 'acme', '2026-01-01'),
          ('ops', 'Operations', 'acme', '2026-02-01')`
          yield* sql`INSERT INTO task_teams (team_id, workspace_id, key, default_state_id) VALUES
          ('eng', 'acme', 'ENG', 'eng-todo'),
          ('ops', 'acme', 'OPS', 'ops-todo')`
          yield* sql`INSERT INTO workflow_states (id, team_id, name, category, position, color) VALUES
          ('eng-todo', 'eng', 'Todo', 'unstarted', 0, '#000000'),
          ('ops-todo', 'ops', 'Todo', 'unstarted', 0, '#000000')`
          yield* sql`INSERT INTO codebases (id, workspace_id, name, slug) VALUES
          ('api', 'acme', 'API', 'api'),
          ('web', 'acme', 'Web', 'web'),
          ('docs', 'acme', 'Docs', 'docs'),
          ('notes', 'acme', 'Notes', 'notes')`
          yield* sql`INSERT INTO repo_bindings (id, workspace_id, codebase_id, provider, host, owner, name, default_target_branch, created_at) VALUES
          ('api-repo', 'acme', 'api', 'gitlab', 'gitlab.com', 'acme', 'api', 'main', '2026-01-01'),
          ('api-cli', 'acme', 'api', 'gitlab', 'gitlab.com', 'acme', 'cli', 'main', '2026-01-01'),
          ('web-repo', 'acme', 'web', 'gitlab', 'gitlab.com', 'acme', 'web', 'main', '2026-01-01'),
          ('docs-api', 'acme', 'docs', 'gitlab', 'gitlab.com', 'acme', 'api', 'main', '2026-03-01')`
          yield* sql`INSERT INTO approved_verifications (id, workspace_id, codebase_id, repo_binding_id, name, command, approved_by_user_id)
          VALUES ('docs-api-lint', 'acme', 'docs', 'docs-api', 'lint', 'bun run lint', 'ada')`
          yield* sql`INSERT INTO codebase_delivery_settings (codebase_id, workspace_id, default_repo_binding_id) VALUES ('api', 'acme', 'api-repo')`

          const task = (id: string, team: string, number: number, codebase: string) =>
            sql`INSERT INTO tasks (id, workspace_id, team_id, number, task_key, title, type_id, state_id, state_category, creator_actor_type, creator_actor_id, origin_json, sort_key, codebase_id)
            VALUES (${id}, 'acme', ${team}, ${number}, ${`${team.toUpperCase()}-${number}`}, ${id},
              (SELECT id FROM task_types WHERE workspace_id = 'acme' ORDER BY position LIMIT 1), ${`${team}-todo`}, 'unstarted', 'human', 'ada', ${sql.json({ kind: 'manual' })}, ${id}, ${codebase})`

          yield* task('eng-1', 'eng', 1, 'api')
          yield* task('eng-2', 'eng', 2, 'api')
          yield* task('ops-1', 'ops', 1, 'api')
          yield* task('ops-2', 'ops', 2, 'web')
          yield* sql`INSERT INTO task_history (id, task_id, sequence, event, payload_json, actor_type, actor_id, cause_json, occurred_at)
          VALUES ('eng-1-moved', 'eng-1', 1, 'TaskCodebaseSet',
            ${sql.json({ event: 'TaskCodebaseSet', codebaseId: 'api', previousCodebaseId: 'web' })},
            'human', 'ada', '{"kind":"direct"}', now())`
          yield* sql`INSERT INTO kits (id, workspace_id, name, slug, content_markdown) VALUES ('style', 'acme', 'Style', 'style', '# Style')`
          yield* sql`INSERT INTO workspace_kit_assignments (id, workspace_id, kit_id, mode, revision) VALUES ('style-default', 'acme', 'style', 'default', 1)`
          yield* sql`INSERT INTO codebase_kits (id, codebase_id, kit_id, workspace_id, provenance) VALUES ('api-style', 'api', 'style', 'acme', 'explicit')`
          yield* sql`INSERT INTO codebase_kit_policy_overrides (id, workspace_id, codebase_id, workspace_kit_assignment_id, kind, created_by_actor_type, created_by_actor_id)
          VALUES ('api-opt-out', 'acme', 'api', 'style-default', 'opt_out', 'human', 'ada')`
          yield* sql`INSERT INTO secrets (id, workspace_id, codebase_id, name, ciphertext, wrapped_key, key_id, set_by_actor_type, set_by_actor_id, set_at) VALUES
          ('api-token', 'acme', 'api', 'TOKEN', 'old', 'wrapped', 'key-1', 'human', 'ada', '2026-01-01'),
          ('docs-token', 'acme', 'docs', 'TOKEN', 'new', 'wrapped', 'key-1', 'human', 'ada', '2026-02-01')`
          yield* sql`INSERT INTO packages (id, workspace_id, codebase_id, name, layer) VALUES ('api-loops', 'acme', 'api', 'api-loops', 'codebase')`
          yield* sql`INSERT INTO package_bundles (digest, bundle) VALUES ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '\\x00')`
          yield* sql`INSERT INTO package_versions (id, package_id, number, bundle_digest, declarations_json, protocol_version, clean, deployed_by_actor_type, deployed_by_actor_id, deployed_at, status)
          VALUES ('api-loops-1', 'api-loops', 1, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '{}', 1, true, 'human', 'ada', now(), 'current')`
          yield* sql`INSERT INTO agent_hosts (id, status, created_at, updated_at) VALUES ('host', 'active', now(), now())`
          yield* sql`INSERT INTO agents (id, name, host_id, mode, public_key, metadata, created_at, updated_at) VALUES
          ('ci', 'ci', 'host', 'autonomous', '{}', '{}', now(), now()),
          ('laptop', 'laptop', 'host', 'autonomous', '{}', '{}', now(), now())`
          yield* sql`INSERT INTO runners (id, workspace_id, agent_identity_id, scope_kind, scope_codebase_id, name, capabilities_json, created_at, updated_at)
          VALUES ('ci-runner', 'acme', 'ci', 'codebase', 'api', 'CI', '{}', now(), now())`
          yield* sql`INSERT INTO runners (id, workspace_id, agent_identity_id, scope_kind, owner_user_id, codebase_access_mode, name, capabilities_json, created_at, updated_at)
          VALUES ('laptop-runner', 'acme', 'laptop', 'personal', 'ada', 'selected', 'Laptop', '{}', now(), now())`
          yield* sql`INSERT INTO runner_codebase_grants (id, runner_id, workspace_id, codebase_id) VALUES
          ('laptop-api', 'laptop-runner', 'acme', 'api'),
          ('laptop-docs', 'laptop-runner', 'acme', 'docs')`
          yield* sql`INSERT INTO memories (id, workspace_id, scope_type, scope_id, content, created_by_actor_type, created_by_actor_id)
          VALUES ('api-memory', 'acme', 'codebase', 'api', 'Use the outbox', 'human', 'ada')`
          yield* sql`INSERT INTO decisions (id, workspace_id, scope_type, scope_id, title, decision, rationale, approved_by_actor_type, approved_by_actor_id)
          VALUES ('api-decision', 'acme', 'codebase', 'web', 'Ship weekly', 'Ship weekly', 'Smaller changes', 'human', 'ada')`
          yield* sql`INSERT INTO runs (id, workspace_id, codebase_id, loop_id, loop_layer, trigger_json, state_json, resource_version, claimable)
          VALUES ('run-1', 'acme', 'api', 'build', 'codebase', '{"event":"manual"}', '{}', 1, false)`
          yield* sql`INSERT INTO saved_views (id, workspace_id, name, scope_kind, query_json, created_by) VALUES ('api-work', 'acme', 'API work', 'workspace',
          ${sql.json({
            filter: {
              match: 'all',
              conditions: [
                { field: 'codebase', op: 'in', value: ['api', 'none', 'notes'] },
                { field: 'priority', op: 'in', value: ['high'] }
              ]
            },
            grouping: 'codebase',
            ordering: 'manual',
            layout: 'list',
            includeTriage: false
          })}, 'ada')`
          yield* sql`INSERT INTO triage_rules (id, workspace_id, team_id, position, name, match, conditions_json, actions_json) VALUES
          ('to-api', 'acme', 'ops', 0, 'Web work goes to the API', 'all',
            ${sql.json([{ field: 'codebase', codebaseIds: ['web'], none: false, negate: false }])},
            ${sql.json([{ kind: 'setCodebase', codebaseId: 'api' }])}),
          ('notes-only', 'acme', 'ops', 1, 'Notes work', 'all',
            ${sql.json([{ field: 'codebase', codebaseIds: ['notes'], none: false, negate: false }])},
            ${sql.json([{ kind: 'setPriority', priority: 1 }])})`

          yield* (yield* Migrations).apply(migration)

          expect(
            yield* sql`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE '%codebase%'`
          ).toEqual([])
          expect(yield* sql`SELECT id, team_id FROM repo_bindings ORDER BY id`).toEqual([
            { id: 'api-cli', team_id: 'eng' },
            { id: 'api-repo', team_id: 'eng' },
            { id: 'web-repo', team_id: 'ops' }
          ])
          expect(yield* sql`SELECT id, team_id, repo_binding_id FROM approved_verifications`).toEqual([
            { id: 'docs-api-lint', team_id: 'eng', repo_binding_id: 'api-repo' }
          ])
          expect(yield* sql`SELECT team_id, default_repo_binding_id FROM team_delivery_settings`).toEqual([
            { team_id: 'eng', default_repo_binding_id: 'api-repo' }
          ])
          expect(yield* sql`SELECT id, team_id, repo_binding_id FROM tasks ORDER BY id`).toEqual([
            { id: 'eng-1', team_id: 'eng', repo_binding_id: 'api-repo' },
            { id: 'eng-2', team_id: 'eng', repo_binding_id: 'api-repo' },
            { id: 'ops-1', team_id: 'ops', repo_binding_id: 'api-repo' },
            { id: 'ops-2', team_id: 'ops', repo_binding_id: 'web-repo' }
          ])
          expect(yield* sql`SELECT event, payload_json FROM task_history`).toEqual([
            {
              event: 'TaskRepositorySet',
              payload_json: { event: 'TaskRepositorySet', repoBindingId: 'api-repo', previousRepoBindingId: 'web-repo' }
            }
          ])
          expect(yield* sql`SELECT id, team_id, kit_id FROM team_kits`).toEqual([
            { id: 'api-style', team_id: 'eng', kit_id: 'style' }
          ])
          expect(yield* sql`SELECT id, team_id FROM team_kit_policy_overrides`).toEqual([
            { id: 'api-opt-out', team_id: 'eng' }
          ])
          expect(yield* sql`SELECT id, team_id, ciphertext FROM secrets`).toEqual([
            { id: 'docs-token', team_id: 'eng', ciphertext: 'new' }
          ])
          expect(yield* sql`SELECT id, team_id, layer FROM packages`).toEqual([
            { id: 'api-loops', team_id: 'eng', layer: 'team' }
          ])
          expect(yield* sql`SELECT id, package_id FROM package_versions`).toEqual([
            { id: 'api-loops-1', package_id: 'api-loops' }
          ])
          expect(yield* sql`SELECT id, scope_kind, scope_team_id, team_access_mode FROM runners ORDER BY id`).toEqual([
            { id: 'ci-runner', scope_kind: 'team', scope_team_id: 'eng', team_access_mode: null },
            { id: 'laptop-runner', scope_kind: 'personal', scope_team_id: null, team_access_mode: 'selected' }
          ])
          expect(yield* sql`SELECT runner_id, team_id FROM runner_team_grants`).toEqual([
            { runner_id: 'laptop-runner', team_id: 'eng' }
          ])
          expect(yield* sql`SELECT scope_type, scope_id FROM memories`).toEqual([
            { scope_type: 'team', scope_id: 'eng' }
          ])
          expect(yield* sql`SELECT scope_type, scope_id FROM decisions`).toEqual([
            { scope_type: 'team', scope_id: 'ops' }
          ])
          expect(yield* sql`SELECT team_id, loop_layer FROM runs`).toEqual([{ team_id: 'eng', loop_layer: 'team' }])
          expect(yield* sql`SELECT query_json FROM saved_views`).toEqual([
            {
              query_json: {
                filter: {
                  match: 'all',
                  conditions: [
                    { field: 'repository', op: 'in', value: ['api-repo', 'none'] },
                    { field: 'priority', op: 'in', value: ['high'] }
                  ]
                },
                grouping: 'repository',
                ordering: 'manual',
                layout: 'list',
                includeTriage: false
              }
            }
          ])
          expect(
            yield* sql`SELECT id, enabled, conditions_json, actions_json FROM triage_rules ORDER BY position`
          ).toEqual([
            {
              id: 'to-api',
              enabled: true,
              conditions_json: [{ field: 'repository', repoBindingIds: ['web-repo'], none: false, negate: false }],
              actions_json: [{ kind: 'setRepository', repoBindingId: 'api-repo' }]
            },
            {
              id: 'notes-only',
              enabled: false,
              conditions_json: [],
              actions_json: [{ kind: 'setPriority', priority: 1 }]
            }
          ])
        })
    )

    it.effect('keeps enforcing a selected-access grant through the renamed trigger', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        const refused = yield* Effect.flip(
          sql`INSERT INTO runner_team_grants (id, runner_id, workspace_id, team_id) VALUES ('ci-ops', 'ci-runner', 'acme', 'ops')`
        )

        expect(refused).toMatchObject({
          cause: { cause: { message: expect.stringContaining('selected Team access') } }
        })
      })
    )
  })

  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect("merges a Teamless Workspace's Codebase rows into its own Workspace-wide ones, newest first", () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('solo', 'Solo', 'solo', now())`
        yield* sql`INSERT INTO codebases (id, workspace_id, name, slug) VALUES ('app', 'solo', 'App', 'app')`
        yield* sql`INSERT INTO secrets (id, workspace_id, codebase_id, name, ciphertext, wrapped_key, key_id, set_by_actor_type, set_by_actor_id, set_at) VALUES
          ('workspace-token', 'solo', NULL, 'TOKEN', 'old', 'wrapped', 'key-1', 'human', 'ada', '2026-01-01'),
          ('app-token', 'solo', 'app', 'TOKEN', 'new', 'wrapped', 'key-1', 'human', 'ada', '2026-02-01')`

        yield* (yield* Migrations).apply(migration)

        expect(yield* sql`SELECT id, team_id, ciphertext FROM secrets`).toEqual([
          { id: 'app-token', team_id: null, ciphertext: 'new' }
        ])
      })
    )
  })
})
