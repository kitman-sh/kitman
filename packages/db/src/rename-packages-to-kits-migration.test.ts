import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261030185251_rename_packages_to_kits'

const deployed = 'a'.repeat(64)

const installed = 'b'.repeat(64)

const setup = 'c'.repeat(64)

const renamedTables = {
  packages: 'kits',
  package_bundles: 'kit_bundles',
  package_versions: 'kit_versions',
  package_records: 'kit_records',
  package_resources: 'kit_resources'
}

const renamedColumns = new Map([
  ['package_id', 'kit_id'],
  ['package_version_id', 'kit_version_id'],
  ['package_bundle_digest', 'kit_bundle_digest'],
  ['package_name', 'kit_name']
])

const renamed = (row: JsonObject) =>
  Object.fromEntries(
    Object.entries(row)
      .map(([key, value]): [string, JsonValue] => [renamedColumns.get(key) ?? key, value])
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
  )

contract('renaming Packages to Kits', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect('keeps every deployed version, install, record, resource, Run pin and digest under the Kit tables', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO users (id, name, email) VALUES ('ada', 'Ada', 'ada@example.test')`
        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
        yield* sql`INSERT INTO teams (id, name, organization_id, created_at) VALUES ('platform', 'Platform', 'acme', now())`
        yield* sql`INSERT INTO repo_bindings (id, workspace_id, provider, host, owner, name, default_target_branch)
          VALUES ('repo', 'acme', 'gitlab', 'gitlab.com', 'acme', 'loops', 'main')`

        yield* sql`INSERT INTO packages (id, workspace_id, team_id, name, layer, source, pinned_version) VALUES
          ('deployed', 'acme', 'platform', '@acme/loops', 'team', 'deploy', NULL),
          ('installed', 'acme', NULL, '@acme/research', 'workspace', 'npm', '1.1.0')`
        yield* sql`INSERT INTO package_bundles (digest, bundle) VALUES (${deployed}, '\\x01'), (${installed}, '\\x02'), (${setup}, '\\x03')`
        yield* sql`INSERT INTO package_versions (id, package_id, number, bundle_digest, declarations_json, setup_digests, protocol_version, repository, commit, clean, npm_name, npm_version, deployed_by_actor_type, deployed_by_actor_id, deployed_at, status) VALUES
          ('deployed-1', 'deployed', 1, ${deployed}, '{"loops":[]}', ARRAY[${setup}], 1, 'acme/loops', 'abc', true, NULL, NULL, 'human', 'ada', now(), 'current'),
          ('installed-1', 'installed', 1, ${installed}, '{"loops":[]}', '{}', 1, NULL, NULL, true, '@acme/research', '1.1.0', 'human', 'ada', now(), 'current')`
        yield* sql`INSERT INTO package_records (package_id, kind, key, record_id, deployed_json) VALUES
          ('deployed', 'schedule', 'nightly', 'schedule-1', '{"name":"Nightly"}')`
        yield* sql`INSERT INTO package_resources (package_id, workspace_id, team_id, installed, kind, resource_id, kit) VALUES
          ('deployed', 'acme', 'platform', false, 'loop', 'triage', '@acme/loops'),
          ('installed', 'acme', NULL, true, 'agent', 'researcher', '@acme/research')`
        yield* sql`INSERT INTO runs (id, workspace_id, team_id, loop_id, resource_version, claimable, trigger_json, state_json, package_version_id, package_bundle_digest, kit_pins) VALUES
          ('run-1', 'acme', 'platform', 'triage', 1, false, '{}', '{}', 'deployed-1', ${deployed}, ${sql.json([{ name: '@acme/loops', version: '1.0.0', setup }])})`
        yield* sql`INSERT INTO deploy_bindings (id, workspace_id, repo_binding_id, branch, package_name, layer, created_by_user_id)
          VALUES ('binding', 'acme', 'repo', 'main', '@acme/loops', 'workspace', 'ada')`
        yield* sql`INSERT INTO audit_events (id, workspace_id, actor_type, actor_id, action, entity_type, entity_id) VALUES
          ('audit-1', 'acme', 'human', 'ada', 'package.deployed', 'package', 'deployed'),
          ('audit-2', 'acme', 'human', 'ada', 'package.installed', 'package', 'installed'),
          ('audit-3', 'acme', 'human', 'ada', 'package.removed', 'package', 'gone')`

        const rows = (table: string) =>
          sql<{ readonly row: JsonObject }>`SELECT to_jsonb(t) AS row FROM ${sql(table)} t`.pipe(
            Effect.map(found => found.map(entry => JSON.stringify(renamed(entry.row))).toSorted())
          )

        const kept = ['runs', 'deploy_bindings']
        const before = yield* Effect.forEach([...Object.keys(renamedTables), ...kept], rows)

        expect(before.every(table => table.length > 0)).toBe(true)

        yield* (yield* Migrations).apply(migration)

        expect(yield* Effect.forEach([...Object.values(renamedTables), ...kept], rows)).toEqual(before)
        expect(yield* sql`SELECT action, entity_type AS "entityType" FROM audit_events ORDER BY id`).toEqual([
          { action: 'kit.deployed', entityType: 'kit' },
          { action: 'kit.installed', entityType: 'kit' },
          { action: 'kit.removed', entityType: 'kit' }
        ])
        expect(
          yield* sql`SELECT table_name AS name FROM information_schema.tables
            WHERE table_schema = 'public' AND table_name IN ${sql.in(Object.keys(renamedTables))}`
        ).toEqual([])

        const published = sql<{
          readonly count: number
        }>`SELECT count(*)::int AS count FROM live_events WHERE subject = 'run:run-1'`

        const [{ count } = { count: 0 }] = yield* published

        yield* sql`UPDATE runs SET status = 'running' WHERE id = 'run-1'`
        expect(yield* published).toEqual([{ count: count + 1 }])
      })
    )
  })
})
