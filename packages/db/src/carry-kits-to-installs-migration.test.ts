import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261029232007_carry_kits_to_installs'

const oldTables = ['kits', 'kit_sources', 'kit_versions', 'kit_installations', 'team_kits', 'user_agent_preferences']

contract('carrying old Kits over as installs', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect(
      'installs shipped, Team, npm and personal Kits for whom the old rows record, and names authored Kits for export',
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient

          for (const user of ['owner', 'member', 'toggler'])
            yield* sql`INSERT INTO users (id, name, email) VALUES (${user}, ${user}, ${`${user}@example.test`})`

          for (const workspace of ['acme', 'opted-out'])
            yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspace}, ${workspace}, ${workspace}, now())`

          for (const [id, workspace, user] of [
            ['owner-acme', 'acme', 'owner'],
            ['member-acme', 'acme', 'member'],
            ['toggler-acme', 'acme', 'toggler'],
            ['owner-opted-out', 'opted-out', 'owner']
          ] as const)
            yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at) VALUES (${id}, ${workspace}, ${user}, 'member', now())`

          yield* sql`INSERT INTO teams (id, name, organization_id, created_at) VALUES ('platform', 'Platform', 'acme', now())`

          const kit = (id: string, workspace: string, slug: string) =>
            sql`INSERT INTO kits (id, workspace_id, name, slug, content_markdown, created_at, updated_at)
            VALUES (${id}, ${workspace}, ${slug}, ${slug}, 'Context.', now(), now())`

          const source = (id: string, workspace: string | null, slug: string, provenance: Record<string, string>) =>
            sql`INSERT INTO kit_sources (id, workspace_id, name, slug, summary, publisher_json, visibility, license_expression, source_type, provenance_json, created_at, updated_at)
            VALUES (${id}, ${workspace}, ${slug}, ${slug}, '', ${sql.json({})}, ${workspace === null ? 'public' : 'workspace'}, 'MIT', ${provenance.sourceType ?? ''}, ${sql.json(provenance)}, now(), now())`

          const version = (id: string, sourceId: string, kitId: string) =>
            sql`INSERT INTO kit_versions (id, kit_source_id, version, provenance_json, content_kit_id, created_at, updated_at)
            VALUES (${id}, ${sourceId}, '1', ${sql.json({})}, ${kitId}, now(), now())`

          const installation = (
            id: string,
            sourceId: string,
            versionId: string,
            scope: readonly [string, string],
            enabled: boolean,
            by: readonly [string, string] | undefined
          ) =>
            sql`INSERT INTO kit_installations (id, kit_source_id, kit_version_id, scope_type, scope_id, pinned, enabled, installed_by_actor_type, installed_by_actor_id, created_at, updated_at)
            VALUES (${id}, ${sourceId}, ${versionId}, ${scope[0]}, ${scope[1]}, true, ${enabled}, ${by?.[0] ?? null}, ${by?.[1] ?? null}, now(), now())`

          for (const [workspace, slug, enabled, by] of [
            ['acme', 'ponytail', true, ['human', 'owner']],
            ['acme', 'matt-pocock-process', true, undefined],
            ['acme', 'kitman', true, ['human', 'owner']],
            ['opted-out', 'ponytail', false, ['human', 'owner']],
            ['opted-out', 'stripe', true, ['delegated_agent', 'owner-agent']]
          ] as const) {
            yield* kit(`kit-engineering-${workspace}-${slug}`, workspace, slug)
            yield* source(`source-engineering-${workspace}-${slug}`, workspace, `engineering-${slug}`, {
              sourceType: 'hosted',
              path: `engineering/${slug}`
            })
            yield* version(
              `version-engineering-${workspace}-${slug}`,
              `source-engineering-${workspace}-${slug}`,
              `kit-engineering-${workspace}-${slug}`
            )
            yield* installation(
              `installation-engineering-${workspace}-${slug}`,
              `source-engineering-${workspace}-${slug}`,
              `version-engineering-${workspace}-${slug}`,
              ['workspace', workspace],
              enabled,
              by
            )
          }

          yield* kit('kit-npm', 'acme', 'acme-kit')
          yield* source('source-npm', null, 'acme-kit', {
            sourceType: 'package',
            packageName: '@acme/kit',
            version: '1.0.0'
          })
          yield* version('version-npm', 'source-npm', 'kit-npm')
          yield* installation('installation-npm-team', 'source-npm', 'version-npm', ['team', 'platform'], true, [
            'human',
            'member'
          ])
          yield* installation('installation-npm-user', 'source-npm', 'version-npm', ['user', 'toggler'], true, [
            'human',
            'toggler'
          ])

          yield* kit('kit-git', 'acme', 'git-kit')
          yield* source('source-git', 'acme', 'git-kit', {
            sourceType: 'git',
            repositoryUrl: 'https://example.test/kit.git',
            ref: 'main'
          })
          yield* version('version-git', 'source-git', 'kit-git')
          yield* installation('installation-git', 'source-git', 'version-git', ['workspace', 'acme'], true, [
            'human',
            'owner'
          ])

          yield* kit('kit-authored', 'acme', 'house-style')

          for (const [id, kitId] of [
            ['attached-matt', 'kit-engineering-acme-matt-pocock-process'],
            ['attached-npm', 'kit-npm'],
            ['attached-authored', 'kit-authored']
          ] as const)
            yield* sql`INSERT INTO team_kits (id, workspace_id, team_id, kit_id, provenance, created_at)
            VALUES (${id}, 'acme', 'platform', ${kitId}, 'explicit', now())`

          yield* sql`INSERT INTO workspace_kit_assignments (id, workspace_id, kit_id, created_at, updated_at)
          VALUES ('assignment-ponytail', 'acme', 'kit-engineering-acme-ponytail', now(), now())`
          yield* sql`INSERT INTO team_kits (id, workspace_id, team_id, kit_id, provenance, workspace_kit_assignment_id, policy_revision, created_at)
          VALUES ('policy-ponytail', 'acme', 'platform', 'kit-engineering-acme-ponytail', 'workspace_default', 'assignment-ponytail', 1, now())`

          yield* sql`INSERT INTO user_agent_preferences (user_id, per_harness_kit_activations_json) VALUES ('toggler', ${sql.json(
            [
              { harness: 'claude-code', kitId: 'kit-engineering-acme-ponytail', enabled: true },
              { harness: 'codex', kitId: 'kit-engineering-acme-ponytail', enabled: true },
              { harness: 'codex', kitId: 'kit-engineering-acme-matt-pocock-process', enabled: false },
              { harness: 'codex', kitId: 'kit-authored', enabled: true }
            ]
          )})`

          const snapshot = Effect.forEach(oldTables, table =>
            sql<{ readonly row: unknown }>`SELECT to_jsonb(t) AS row FROM ${sql(table)} t ORDER BY 1`.pipe(
              Effect.map(rows => rows.map(entry => entry.row))
            )
          )

          const before = yield* snapshot
          const report = yield* (yield* Migrations).apply(migration)

          const installs = yield* sql<{
            readonly layer: string
            readonly workspaceId: string
            readonly teamId: string | null
            readonly userId: string | null
            readonly name: string
            readonly carriedForUserId: string | null
          }>`SELECT layer, workspace_id AS "workspaceId", team_id AS "teamId", user_id AS "userId", name,
            carried_for_user_id AS "carriedForUserId" FROM packages
          WHERE source = 'npm' AND pinned_version IS NULL ORDER BY workspace_id, layer, team_id, user_id, name`

          expect(installs).toEqual([
            {
              layer: 'personal',
              workspaceId: 'acme',
              teamId: null,
              userId: 'toggler',
              name: '@acme/kit',
              carriedForUserId: 'toggler'
            },
            {
              layer: 'personal',
              workspaceId: 'acme',
              teamId: null,
              userId: 'toggler',
              name: '@kitman-sh/ponytail',
              carriedForUserId: 'toggler'
            },
            {
              layer: 'team',
              workspaceId: 'acme',
              teamId: 'platform',
              userId: null,
              name: '@acme/kit',
              carriedForUserId: 'member'
            },
            {
              layer: 'team',
              workspaceId: 'acme',
              teamId: 'platform',
              userId: null,
              name: '@kitman-sh/matt-pocock-process',
              carriedForUserId: null
            },
            {
              layer: 'workspace',
              workspaceId: 'acme',
              teamId: null,
              userId: null,
              name: '@kitman-sh/matt-pocock-process',
              carriedForUserId: null
            },
            {
              layer: 'workspace',
              workspaceId: 'acme',
              teamId: null,
              userId: null,
              name: '@kitman-sh/ponytail',
              carriedForUserId: 'owner'
            },
            {
              layer: 'workspace',
              workspaceId: 'opted-out',
              teamId: null,
              userId: null,
              name: '@kitman-sh/stripe',
              carriedForUserId: null
            }
          ])
          expect(report).toEqual([
            'Carried 3 Workspace, 2 Team and 2 personal Kit installs',
            'Kit git-kit in Workspace acme was not carried; export it with: kitman kit export git-kit --out <dir>',
            'Kit house-style in Workspace acme was not carried; export it with: kitman kit export house-style --out <dir>'
          ])
          expect(yield* snapshot).toEqual(before)
        })
    )
  })
})
