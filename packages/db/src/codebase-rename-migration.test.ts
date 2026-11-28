import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261027160100_call_projects_codebases'

contract('Codebase rename migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect('reads every row of a Project back under its Codebase name, with the same ids and links', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
        yield* sql`INSERT INTO users (id, name, email) VALUES ('ada', 'Ada', 'ada@example.test')`
        yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at) VALUES ('ada-member', 'acme', 'ada', 'member', now())`
        yield* sql`INSERT INTO projects (id, workspace_id, name, slug) VALUES ('api', 'acme', 'API', 'api')`
        yield* sql`INSERT INTO kits (id, workspace_id, name, slug, content_markdown) VALUES ('style', 'acme', 'Style', 'style', '# Style')`
        yield* sql`INSERT INTO workspace_kit_assignments (id, workspace_id, kit_id, mode, revision) VALUES ('style-default', 'acme', 'style', 'default', 1)`
        yield* sql`INSERT INTO project_kits (id, project_id, kit_id, workspace_id, provenance) VALUES ('api-style', 'api', 'style', 'acme', 'explicit')`
        yield* sql`INSERT INTO project_kit_policy_overrides (id, workspace_id, project_id, workspace_kit_assignment_id, kind, created_by_actor_type, created_by_actor_id)
          VALUES ('api-opt-out', 'acme', 'api', 'style-default', 'opt_out', 'human', 'ada')`
        yield* sql`INSERT INTO repo_bindings (id, workspace_id, project_id, provider, host, owner, name, default_target_branch)
          VALUES ('api-repo', 'acme', 'api', 'gitlab', 'gitlab.com', 'acme', 'api', 'main')`
        yield* sql`INSERT INTO project_delivery_settings (project_id, workspace_id, default_repo_binding_id) VALUES ('api', 'acme', 'api-repo')`
        yield* sql`INSERT INTO secrets (id, workspace_id, project_id, name, ciphertext, wrapped_key, key_id, set_by_actor_type, set_by_actor_id, set_at)
          VALUES ('api-token', 'acme', 'api', 'TOKEN', 'cipher', 'wrapped', 'key-1', 'human', 'ada', now())`
        yield* sql`INSERT INTO packages (id, workspace_id, project_id, name, layer) VALUES ('api-loops', 'acme', 'api', 'api-loops', 'project')`
        yield* sql`INSERT INTO agent_hosts (id, status, created_at, updated_at) VALUES ('host', 'active', now(), now())`
        yield* sql`INSERT INTO agents (id, name, host_id, mode, public_key, metadata, created_at, updated_at) VALUES
          ('ci', 'ci', 'host', 'autonomous', '{}', '{}', now(), now()),
          ('laptop', 'laptop', 'host', 'autonomous', '{}', '{}', now(), now())`
        yield* sql`INSERT INTO runners (id, workspace_id, agent_identity_id, scope_kind, scope_project_id, name, capabilities_json, created_at, updated_at)
          VALUES ('ci-runner', 'acme', 'ci', 'project', 'api', 'CI', '{}', now(), now())`
        yield* sql`INSERT INTO runners (id, workspace_id, agent_identity_id, scope_kind, owner_user_id, project_access_mode, name, capabilities_json, created_at, updated_at)
          VALUES ('laptop-runner', 'acme', 'laptop', 'personal', 'ada', 'selected', 'Laptop', '{}', now(), now())`
        yield* sql`INSERT INTO runner_project_grants (id, runner_id, workspace_id, project_id) VALUES ('laptop-api', 'laptop-runner', 'acme', 'api')`
        yield* sql`INSERT INTO runs (id, workspace_id, project_id, loop_id, trigger_json, state_json, resource_version, claimable)
          VALUES ('run-1', 'acme', 'api', 'build', '{"event":"manual"}', '{}', 1, false)`
        yield* sql`INSERT INTO saved_views (id, workspace_id, name, scope_kind, query_json, created_by) VALUES ('api-work', 'acme', 'API work', 'workspace',
          ${sql.json({
            filter: {
              match: 'all',
              conditions: [
                { field: 'project', op: 'in', value: ['api', 'none'] },
                { field: 'priority', op: 'in', value: ['high'] }
              ]
            },
            grouping: 'project',
            ordering: 'manual',
            layout: 'list',
            includeTriage: false
          })}, 'ada')`

        yield* (yield* Migrations).apply(migration)

        expect(yield* sql`SELECT id, workspace_id, slug FROM codebases`).toEqual([
          { id: 'api', workspace_id: 'acme', slug: 'api' }
        ])
        expect(yield* sql`SELECT id, codebase_id, kit_id FROM codebase_kits`).toEqual([
          { id: 'api-style', codebase_id: 'api', kit_id: 'style' }
        ])
        expect(
          yield* sql`SELECT id, codebase_id, workspace_kit_assignment_id FROM codebase_kit_policy_overrides`
        ).toEqual([{ id: 'api-opt-out', codebase_id: 'api', workspace_kit_assignment_id: 'style-default' }])
        expect(yield* sql`SELECT codebase_id, default_repo_binding_id FROM codebase_delivery_settings`).toEqual([
          { codebase_id: 'api', default_repo_binding_id: 'api-repo' }
        ])
        expect(yield* sql`SELECT id, codebase_id FROM repo_bindings`).toEqual([{ id: 'api-repo', codebase_id: 'api' }])
        expect(yield* sql`SELECT id, codebase_id FROM secrets`).toEqual([{ id: 'api-token', codebase_id: 'api' }])
        expect(yield* sql`SELECT id, codebase_id, layer FROM packages`).toEqual([
          { id: 'api-loops', codebase_id: 'api', layer: 'codebase' }
        ])
        expect(
          yield* sql`SELECT id, scope_kind, scope_codebase_id, codebase_access_mode FROM runners ORDER BY id`
        ).toEqual([
          { id: 'ci-runner', scope_kind: 'codebase', scope_codebase_id: 'api', codebase_access_mode: null },
          { id: 'laptop-runner', scope_kind: 'personal', scope_codebase_id: null, codebase_access_mode: 'selected' }
        ])
        expect(yield* sql`SELECT id, runner_id, codebase_id FROM runner_codebase_grants`).toEqual([
          { id: 'laptop-api', runner_id: 'laptop-runner', codebase_id: 'api' }
        ])
        expect(yield* sql`SELECT id, codebase_id FROM runs`).toEqual([{ id: 'run-1', codebase_id: 'api' }])
        expect(yield* sql`SELECT query_json FROM saved_views`).toEqual([
          {
            query_json: {
              filter: {
                match: 'all',
                conditions: [
                  { field: 'codebase', op: 'in', value: ['api', 'none'] },
                  { field: 'priority', op: 'in', value: ['high'] }
                ]
              },
              grouping: 'codebase',
              ordering: 'manual',
              layout: 'list',
              includeTriage: false
            }
          }
        ])
      })
    )

    it.effect('keeps enforcing a selected-access grant through the renamed trigger', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        const refused = yield* Effect.flip(
          sql`INSERT INTO runner_codebase_grants (id, runner_id, workspace_id, codebase_id) VALUES ('ci-api', 'ci-runner', 'acme', 'api')`
        )

        expect(refused).toMatchObject({
          cause: { cause: { message: expect.stringContaining('selected Codebase access') } }
        })
      })
    )
  })
})
