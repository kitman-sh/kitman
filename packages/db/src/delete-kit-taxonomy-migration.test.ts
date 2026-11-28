import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261020203000_delete_kit_taxonomy'

contract('Kit taxonomy deletion migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect(
      'deletes the taxonomy Kits and every row referencing them, keeps other Kits and drops only pins nobody touched since the seed',
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient

          for (const [kitId, sourceId, versionId, workspaceId] of [
            ['taxonomy-kit-kitman', 'taxonomy-source-kitman', 'taxonomy-version-kitman-1', null],
            ['kit-other', 'source-other', 'version-other', 'workspace-1'],
            ['kit-engineering-1', 'source-engineering-1', 'version-engineering-1', 'workspace-1']
          ] as const) {
            yield* sql`INSERT INTO kits (id, workspace_id, name, slug, content_markdown, created_at, updated_at)
            VALUES (${kitId}, 'workspace-1', ${kitId}, ${kitId}, '', now(), now())`
            yield* sql`INSERT INTO kit_sources (id, workspace_id, name, slug, summary, publisher_json, visibility, license_expression, source_type, provenance_json, created_at, updated_at)
            VALUES (${sourceId}, ${workspaceId}, ${sourceId}, ${sourceId}, '', ${sql.json({})}, ${workspaceId === null ? 'public' : 'workspace'}, 'MIT', 'hosted', ${sql.json({ sourceType: 'hosted' })}, now(), now())`
            yield* sql`INSERT INTO kit_versions (id, kit_source_id, version, provenance_json, content_kit_id, created_at, updated_at)
            VALUES (${versionId}, ${sourceId}, '1', ${sql.json({})}, ${kitId}, now(), now())`
            yield* sql`INSERT INTO kit_installations (id, kit_source_id, kit_version_id, scope_type, scope_id, pinned, created_at, updated_at)
            VALUES (${`installation-${kitId.replace('kit-', '')}`}, ${sourceId}, ${versionId}, 'workspace', 'workspace-1', true, now(), now())`
            yield* sql`INSERT INTO kit_activations (id, kit_installation_id, kit_source_id, kit_version_id, scope_type, scope_id, activation_type, active_through, created_at, updated_at)
            VALUES (${`activation-${kitId}`}, ${`installation-${kitId.replace('kit-', '')}`}, ${sourceId}, ${versionId}, 'workspace', 'workspace-1', 'workspace_default', 'Workspace default', now(), now())`
            yield* sql`INSERT INTO workspace_kit_assignments (id, workspace_id, kit_id, created_at, updated_at)
            VALUES (${`assignment-${kitId}`}, 'workspace-1', ${kitId}, now(), now())`
          }

          yield* sql`INSERT INTO kit_sources (id, workspace_id, name, slug, summary, publisher_json, visibility, license_expression, source_type, provenance_json, lifecycle_status, created_at, updated_at)
          VALUES ('source-engineering-2', 'workspace-1', 'deprecated', 'deprecated', '', ${sql.json({})}, 'workspace', 'MIT', 'hosted', ${sql.json({ sourceType: 'hosted' })}, 'deprecated', now(), now())`
          yield* sql`INSERT INTO kit_versions (id, kit_source_id, version, provenance_json, content_kit_id, created_at, updated_at)
          VALUES ('version-engineering-2', 'source-engineering-2', '1', ${sql.json({})}, 'kit-engineering-1', now(), now())`

          for (const [id, sourceId, versionId, scopeType, scopeId, enabled, touchedLater] of [
            [
              'installation-engineering-2',
              'source-engineering-2',
              'version-engineering-2',
              'workspace',
              'workspace-1',
              false,
              true
            ],
            [
              'installation-engineering-3',
              'source-engineering-1',
              'version-engineering-1',
              'workspace',
              'workspace-2',
              true,
              true
            ],
            [
              'installation-project-pin',
              'source-engineering-1',
              'version-engineering-1',
              'project',
              'project-1',
              true,
              false
            ]
          ] as const)
            yield* sql`INSERT INTO kit_installations (id, kit_source_id, kit_version_id, scope_type, scope_id, pinned, enabled, created_at, updated_at)
            VALUES (${id}, ${sourceId}, ${versionId}, ${scopeType}, ${scopeId}, true, ${enabled}, now(), now() + ${touchedLater ? '1 hour' : '0 hours'}::interval)`

          yield* (yield* Migrations).apply(migration)

          const ids = (table: string) =>
            sql<{ readonly id: string }>`SELECT id FROM ${sql(table)} ORDER BY id`.pipe(
              Effect.map(rows => rows.map(row => row.id))
            )

          expect({
            kits: yield* ids('kits'),
            sources: yield* ids('kit_sources'),
            versions: yield* ids('kit_versions'),
            installations: yield* sql<{ readonly id: string; readonly pinned: boolean }>`
            SELECT id, pinned FROM kit_installations ORDER BY id`,
            activations: yield* ids('kit_activations'),
            assignments: yield* ids('workspace_kit_assignments')
          }).toEqual({
            kits: ['kit-engineering-1', 'kit-other'],
            sources: ['source-engineering-1', 'source-engineering-2', 'source-other'],
            versions: ['version-engineering-1', 'version-engineering-2', 'version-other'],
            installations: [
              { id: 'installation-engineering-1', pinned: false },
              { id: 'installation-engineering-2', pinned: true },
              { id: 'installation-engineering-3', pinned: true },
              { id: 'installation-other', pinned: true },
              { id: 'installation-project-pin', pinned: true }
            ],
            activations: ['activation-kit-engineering-1', 'activation-kit-other'],
            assignments: ['assignment-kit-engineering-1', 'assignment-kit-other']
          })
        })
    )
  })
})
