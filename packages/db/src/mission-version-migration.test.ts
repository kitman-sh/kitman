import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { resolveInputDefaults } from '@kitman/core/input-defaults'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { databaseBefore, Migrations } from './migration-test-support'
import { missionCutoverCheck } from './mission-cutover'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261207043458_mission_version'

const seedWorkspace = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient

  yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
  yield* sql`INSERT INTO users (id, name, email) VALUES ('ada', 'Ada', 'ada@example.test')`
  yield* sql`INSERT INTO teams (id, name, organization_id, created_at, updated_at) VALUES ('eng', 'Engineering', 'acme', now(), now())`
})

contract('Mission version migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect('moves the version project-name read into planned_version and converts every project-name default', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* seedWorkspace
        yield* sql`INSERT INTO projects (id, workspace_id, name, status) VALUES
          ('bare', 'acme', '0.11.0', 'active'),
          ('bare-v', 'acme', 'v0.11.0', 'active'),
          ('titled', 'acme', '0.12.0 Builds that finish', 'active'),
          ('colon', 'acme', '0.12.1: Builds that finish', 'active'),
          ('dash', 'acme', 'v0.13.0 - Loop stability', 'active'),
          ('en-dash', 'acme', '0.14.0 – Talk to PM', 'active'),
          ('candidate', 'acme', '0.11.0-rc.1', 'active'),
          ('short', 'acme', '0.11', 'active'),
          ('later', 'acme', 'Release 0.11.0', 'active'),
          ('plain', 'acme', 'Onboarding', 'active')`
        yield* sql`INSERT INTO loop_input_defaults (workspace_id, team_id, project_id, loop_slug, when_clause, values_json, changed_by_user_id) VALUES
          ('acme', NULL, NULL, 'release', NULL, '{"scheme": "project-name"}', 'ada'),
          ('acme', 'eng', NULL, 'release', NULL, '{"scheme": "project-name", "deploy": false}', 'ada'),
          ('acme', NULL, 'titled', 'release', NULL, '{"scheme": "calver"}', 'ada'),
          ('acme', NULL, 'dash', 'release', 'release.due', '{"scheme": "project-name"}', 'ada'),
          ('acme', NULL, NULL, 'custom', NULL, '{"project-name": "kept", "schemes": ["project-name", "calver"]}', 'ada')`

        yield* (yield* Migrations).apply(migration)

        expect(yield* sql`SELECT id, name, planned_version FROM projects ORDER BY id`).toEqual([
          { id: 'bare', name: 'Unnamed Mission', planned_version: '0.11.0' },
          { id: 'bare-v', name: 'Unnamed Mission', planned_version: 'v0.11.0' },
          { id: 'candidate', name: '0.11.0-rc.1', planned_version: null },
          { id: 'colon', name: 'Builds that finish', planned_version: '0.12.1' },
          { id: 'dash', name: 'Loop stability', planned_version: 'v0.13.0' },
          { id: 'en-dash', name: 'Talk to PM', planned_version: '0.14.0' },
          { id: 'later', name: 'Release 0.11.0', planned_version: null },
          { id: 'plain', name: 'Onboarding', planned_version: null },
          { id: 'short', name: '0.11', planned_version: null },
          { id: 'titled', name: 'Builds that finish', planned_version: '0.12.0' }
        ])

        const defaults = yield* sql<{
          readonly team_id: string | null
          readonly project_id: string | null
          readonly when_clause: string | null
          readonly values_json: { readonly [field: string]: string | boolean }
        }>`SELECT team_id, project_id, when_clause, values_json FROM loop_input_defaults WHERE loop_slug = 'release' ORDER BY team_id NULLS FIRST, project_id NULLS FIRST`

        expect(defaults.map(row => row.values_json)).toEqual([
          { scheme: 'mission-version' },
          { scheme: 'mission-version' },
          { scheme: 'calver' },
          { scheme: 'mission-version', deploy: false }
        ])

        const layerOf = (row: (typeof defaults)[number]) =>
          row.project_id !== null ? 'mission' : row.team_id !== null ? 'team' : 'workspace'

        const resolvedFor = (project: string, when?: string) =>
          resolveInputDefaults({
            schema: { type: 'object', properties: { scheme: { type: 'string' } } },
            own: {},
            when,
            defaults: defaults
              .filter(row => row.project_id === null || row.project_id === project)
              .map(row => ({
                layer: layerOf(row),
                values: row.values_json,
                ...(row.when_clause === null ? undefined : { when: row.when_clause })
              }))
          }).input.scheme

        expect(resolvedFor('titled')).toBe('calver')
        expect(resolvedFor('dash', 'release.due')).toBe('mission-version')
        expect(resolvedFor('plain')).toBe('mission-version')

        expect(yield* sql`SELECT values_json FROM loop_input_defaults WHERE loop_slug = 'custom'`).toEqual([
          { values_json: { 'project-name': 'kept', schemes: ['mission-version', 'calver'] } }
        ])
      })
    )
  })

  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect('refuses to run while an unsettled Run names project-name, and leaves a settled one not resumable', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* seedWorkspace
        yield* sql`INSERT INTO kit_bundles (digest, bundle) VALUES (encode(sha256(convert_to('release', 'UTF8')), 'hex'), convert_to('release', 'UTF8'))`
        yield* sql`INSERT INTO kits (id, workspace_id, name, layer, source) VALUES ('release-kit', 'acme', 'release-kit', 'workspace', 'deploy')`
        yield* sql`INSERT INTO kit_versions (id, kit_id, number, bundle_digest, declarations_json, protocol_version, clean,
            deployed_by_actor_type, deployed_by_actor_id, deployed_for_user_id, deployed_at, status)
          VALUES ('release-version', 'release-kit', 1, encode(sha256(convert_to('release', 'UTF8')), 'hex'), '{"loops": [
            {"id": "release", "input": {"type": "object", "properties": {"scheme": {"type": "string", "default": "project-name"}}}},
            {"id": "pick", "input": {"type": "object", "properties": {"scheme": {"enum": ["project-name", "calver"]}}}}
          ]}'::jsonb, 1, true, 'user', 'ada', 'ada', now(), 'current')`
        yield* sql`INSERT INTO runs (id, workspace_id, loop_id, status, paused_at, trigger_json, state_json, kit_version_id, input_json, input_sources_json, resource_version, claimable)
        VALUES
          ('paused-release', 'acme', 'release', 'blocked', now(), '{"event":"manual"}', '{}', NULL, '{"scheme": "project-name"}', '[{"field": "scheme", "layer": "project"}]', 1, false),
          ('defaulted-release', 'acme', 'release', 'running', NULL, '{"event":"manual"}', '{}', 'release-version', '{"scheme": "project-name"}', '[{"field": "scheme", "layer": "schema"}]', 1, false),
          ('overridden-release', 'acme', 'release', 'blocked', now(), '{"event":"manual"}', '{}', 'release-version', '{"scheme": "calver"}', '[{"field": "scheme", "layer": "team"}]', 1, false),
          ('picked', 'acme', 'pick', 'pending', NULL, '{"event":"manual"}', '{}', 'release-version', '{"scheme": "calver"}', '[{"field": "scheme", "layer": "workspace"}]', 1, false),
          ('old-release', 'acme', 'release', 'failed', NULL, '{"event":"manual"}', '{}', NULL, '{"scheme": "project-name"}', '[{"field": "scheme", "layer": "team"}]', 1, false),
          ('old-defaulted-release', 'acme', 'release', 'expired', NULL, '{"event":"manual"}', '{}', 'release-version', '{}', '[{"field": "scheme", "layer": "schema"}]', 1, false),
          ('calver-release', 'acme', 'release', 'failed', NULL, '{"event":"manual"}', '{}', 'release-version', '{"scheme": "calver"}', '[{"field": "scheme", "layer": "project"}]', 1, false)`

        const listed = (yield* missionCutoverCheck(['--scope', 'version'])).lines
        const refused = yield* Effect.exit((yield* Migrations).apply(migration))
        const refusal = Exit.isFailure(refused) ? Cause.pretty(refused.cause) : 'applied'

        expect(refusal).toContain('defaulted-release (running), paused-release (blocked, paused)')

        // It blocks on exactly the unsettled Runs the cutover check lists.
        for (const id of ['paused-release', 'defaulted-release', 'overridden-release', 'picked'])
          expect(refusal.includes(`${id} (`)).toBe(listed.some(line => line.startsWith(`  ${id} `)))

        yield* sql`UPDATE runs SET status = 'canceled', paused_at = NULL WHERE id IN ('paused-release', 'defaulted-release')`
        yield* (yield* Migrations).apply(migration)

        const reason = 'Started before the planned version; start it again'

        expect(yield* sql`SELECT id, not_resumable_reason FROM runs ORDER BY id`).toEqual([
          { id: 'calver-release', not_resumable_reason: null },
          { id: 'defaulted-release', not_resumable_reason: reason },
          { id: 'old-defaulted-release', not_resumable_reason: reason },
          { id: 'old-release', not_resumable_reason: reason },
          { id: 'overridden-release', not_resumable_reason: null },
          { id: 'paused-release', not_resumable_reason: reason },
          { id: 'picked', not_resumable_reason: null }
        ])
      })
    )
  })
})
