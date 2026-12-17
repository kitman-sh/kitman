import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import { LiveEventPayload, LiveEventTypes } from '@kitman/core/live'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const settingsChanged = LiveEventTypes.TaskSettingsChanged

const constraintsOf = (sql: PgClient.PgClient, ...tables: string[]) =>
  sql<{
    readonly conname: string
  }>`SELECT conname FROM pg_constraint WHERE conrelid::regclass::text IN ${sql.in(tables)} AND contype <> 'n' ORDER BY conname`.pipe(
    Effect.map(rows => rows.map(row => row.conname))
  )

const migration = '20261206220048_vision_rename'

const rollback = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return yield* fs.readFileString(yield* path.fromFileUrl(new URL(`../rollback/${migration}.sql`, import.meta.url)))
}).pipe(Effect.provide(BunServices.layer))

const restoreProcedure = (rollbackSql: string) => {
  const lines = rollbackSql.split('\n').filter(line => line.startsWith('--'))
  const cleanupAt = lines.findIndex(line => line.startsWith('-- Cleanup'))

  const script = (section: readonly string[]) =>
    section.flatMap(line => (line.startsWith('--   ') ? [line.slice(5)] : [])).join('\n')

  return { snapshot: script(lines.slice(0, cleanupAt)), cleanup: script(lines.slice(cleanupAt)) }
}

contract('Initiative to Vision migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect(
      'moves Initiatives, their members and links into Visions, keeping each Project the earliest-linked one, and rolls back',
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient

          yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
          yield* sql`INSERT INTO users (id, name, email) VALUES ('ada', 'Ada', 'ada@example.test')`
          yield* sql`INSERT INTO initiatives (id, workspace_id, name, description, owner_id, status, target_date, visibility, revision)
          VALUES ('grow', 'acme', 'Grow', 'More users', 'ada', 'active', '2026-12-01', 'private', 3),
                 ('keep', 'acme', 'Keep', null, null, 'planned', null, 'workspace', 1),
                 ('zeal', 'acme', 'Zeal', null, null, 'planned', null, 'workspace', 1)`
          yield* sql`INSERT INTO initiative_members (initiative_id, user_id) VALUES ('grow', 'ada')`
          yield* sql`INSERT INTO projects (id, workspace_id, name, description, status)
          VALUES ('launch', 'acme', 'Launch', 'Ship it', 'active'), ('solo', 'acme', 'Solo', null, 'planned'), ('none', 'acme', 'None', null, 'planned')`
          yield* sql`INSERT INTO initiative_projects (initiative_id, project_id, created_at)
          VALUES ('keep', 'launch', '2026-01-02T00:00:00Z'), ('grow', 'launch', '2026-01-01T00:00:00Z'),
                 ('zeal', 'launch', '2026-01-03T00:00:00Z'), ('zeal', 'solo', '2026-01-01T00:00:00Z'),
                 ('keep', 'solo', '2026-01-01T00:00:00Z')`
          yield* sql`INSERT INTO audit_events (id, workspace_id, actor_type, actor_id, action, entity_type, entity_id)
          VALUES ('grow-created', 'acme', 'human', 'ada', 'initiative.created', 'initiative', 'grow')`
          yield* sql`INSERT INTO live_events (id, workspace_id, type, source, subject, data_json, invalidation_keys)
          VALUES ('grow-changed', 'acme', ${settingsChanged}, '/workspaces/acme/initiatives', 'workspace:acme:initiatives',
                  '{"kind": "task_settings", "operation": "updated", "resource": "initiatives", "workspaceId": "acme"}',
                  '["workspace:acme:initiatives", "workspace:acme:projects"]'),
                 ('update-posted', 'acme', ${settingsChanged}, '/workspaces/acme/projects', 'workspace:acme:projects',
                  '{"kind": "task_settings", "operation": "updated", "resource": "projects", "workspaceId": "acme"}',
                  '["workspace:acme:projects", "workspace:acme:initiatives"]')`

          const cursorBefore =
            yield* sql`SELECT id, commit_position::text AS position FROM live_events ORDER BY commit_position`

          yield* (yield* Migrations).apply(migration)

          expect(
            yield* sql`SELECT id, workspace_id, name, description, owner_id, status, target_date, visibility, revision FROM visions ORDER BY id`
          ).toEqual([
            {
              id: 'grow',
              workspace_id: 'acme',
              name: 'Grow',
              description: 'More users',
              owner_id: 'ada',
              status: 'active',
              target_date: '2026-12-01',
              visibility: 'private',
              revision: 3
            },
            expect.objectContaining({ id: 'keep', name: 'Keep' }),
            expect.objectContaining({ id: 'zeal', name: 'Zeal' })
          ])
          expect(yield* sql`SELECT vision_id, user_id FROM vision_members`).toEqual([
            { vision_id: 'grow', user_id: 'ada' }
          ])
          expect(yield* sql`SELECT id, description, vision_id FROM projects ORDER BY id`).toEqual([
            { id: 'launch', description: 'Ship it', vision_id: 'grow' },
            { id: 'none', description: null, vision_id: null },
            { id: 'solo', description: null, vision_id: 'keep' }
          ])
          expect(
            yield* sql`SELECT project_id, vision_id, to_char(linked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS linked_at,
            removed_at > linked_at AS removed_later FROM removed_vision_links ORDER BY project_id, vision_id`
          ).toEqual([
            { project_id: 'launch', vision_id: 'keep', linked_at: '2026-01-02 00:00', removed_later: true },
            { project_id: 'launch', vision_id: 'zeal', linked_at: '2026-01-03 00:00', removed_later: true },
            { project_id: 'solo', vision_id: 'zeal', linked_at: '2026-01-01 00:00', removed_later: true }
          ])
          expect(yield* sql`SELECT action, entity_type, entity_id FROM audit_events`).toEqual([
            { action: 'vision.created', entity_type: 'vision', entity_id: 'grow' }
          ])
          expect(
            yield* sql`SELECT to_regclass('initiatives') AS initiatives, to_regclass('initiative_projects') AS links`
          ).toEqual([{ initiatives: null, links: null }])
          expect(yield* constraintsOf(sql, 'visions', 'vision_members')).toEqual([
            'vision_members_pkey',
            'vision_members_user_id_users_id_fkey',
            'vision_members_vision_id_visions_id_fkey',
            'visions_name_check',
            'visions_owner_id_users_id_fkey',
            'visions_pkey',
            'visions_status_check',
            'visions_workspace_id_organizations_id_fkey'
          ])

          const replayed = yield* sql<{
            readonly id: string
            readonly position: string
            readonly source: string
            readonly subject: string
            readonly data_json: unknown
            readonly invalidation_keys: unknown
          }>`SELECT id, commit_position::text AS position, source, subject, data_json, invalidation_keys FROM live_events ORDER BY commit_position`

          expect(replayed.map(({ id, position }) => ({ id, position }))).toEqual(cursorBefore)
          expect(
            replayed.map(event => ({
              source: event.source,
              subject: event.subject,
              data_json: event.data_json,
              invalidation_keys: event.invalidation_keys
            }))
          ).toEqual([
            {
              source: '/workspaces/acme/visions',
              subject: 'workspace:acme:visions',
              data_json: { kind: 'task_settings', operation: 'updated', resource: 'visions', workspaceId: 'acme' },
              invalidation_keys: ['workspace:acme:visions', 'workspace:acme:projects']
            },
            {
              source: '/workspaces/acme/projects',
              subject: 'workspace:acme:projects',
              data_json: { kind: 'task_settings', operation: 'updated', resource: 'projects', workspaceId: 'acme' },
              invalidation_keys: ['workspace:acme:projects', 'workspace:acme:visions']
            }
          ])

          yield* Effect.forEach(replayed, event => Schema.decodeUnknownEffect(LiveEventPayload)(event.data_json))

          yield* sql`DELETE FROM visions WHERE id = 'grow'`

          expect(yield* sql`SELECT vision_id FROM projects WHERE id = 'launch'`).toEqual([{ vision_id: null }])
          expect(yield* sql`SELECT count(*)::int AS links FROM removed_vision_links`).toEqual([{ links: 3 }])

          // An ordinary link to a Vision the Project has a removed link to keeps that removed link.
          yield* sql`UPDATE projects SET vision_id = 'zeal' WHERE id = 'solo'`

          const removedBefore = yield* sql`SELECT * FROM removed_vision_links ORDER BY project_id, vision_id`
          const rollbackSql = yield* rollback
          const procedure = restoreProcedure(rollbackSql)

          expect(procedure.snapshot).toMatch(/^BEGIN;\n[\s\S]*\nCOMMIT;$/)
          expect(procedure.cleanup).toMatch(/^BEGIN;\n[\s\S]*\nCOMMIT;$/)
          yield* sql`CREATE SCHEMA drizzle`
          yield* sql`CREATE TABLE drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint, name text)`
          yield* sql`INSERT INTO drizzle.__drizzle_migrations (hash, name) VALUES ('before', '20261206193755_kitman_feedback'), ('vision', ${migration})`
          yield* (yield* Migrations).script(procedure.snapshot)
          yield* sql.withTransaction(
            Effect.forEach(
              rollbackSql.split('--> statement-breakpoint').filter(statement => statement.trim().length > 0),
              statement => sql.unsafe(statement),
              { discard: true }
            )
          )

          expect(yield* sql`SELECT name FROM drizzle.__drizzle_migrations`).toEqual([
            { name: '20261206193755_kitman_feedback' }
          ])
          expect(
            yield* sql`SELECT initiative_id, project_id FROM initiative_projects ORDER BY project_id, initiative_id`
          ).toEqual([
            { initiative_id: 'keep', project_id: 'launch' },
            { initiative_id: 'zeal', project_id: 'launch' },
            { initiative_id: 'zeal', project_id: 'solo' }
          ])
          expect(yield* sql`SELECT initiative_id FROM initiative_members`).toEqual([])
          expect(yield* sql`SELECT action, entity_type FROM audit_events`).toEqual([
            { action: 'initiative.created', entity_type: 'initiative' }
          ])
          expect(
            yield* sql`SELECT to_regclass('visions') AS visions, to_regclass('removed_vision_links') AS links`
          ).toEqual([{ visions: null, links: null }])
          expect(
            yield* sql`SELECT column_name FROM information_schema.columns WHERE table_name = 'projects' AND column_name = 'vision_id'`
          ).toEqual([])
          expect(yield* constraintsOf(sql, 'initiatives', 'initiative_members', 'initiative_projects')).toEqual([
            'initiative_members_initiative_id_initiatives_id_fkey',
            'initiative_members_pkey',
            'initiative_members_user_id_users_id_fkey',
            'initiative_projects_initiative_id_initiatives_id_fkey',
            'initiative_projects_pkey',
            'initiative_projects_project_id_projects_id_fkey',
            'initiatives_name_check',
            'initiatives_owner_id_users_id_fkey',
            'initiatives_pkey',
            'initiatives_status_check',
            'initiatives_workspace_id_organizations_id_fkey'
          ])
          expect(
            yield* sql`SELECT data_json ->> 'resource' AS resource, subject, invalidation_keys FROM live_events ORDER BY commit_position`
          ).toEqual([
            {
              resource: 'initiatives',
              subject: 'workspace:acme:initiatives',
              invalidation_keys: ['workspace:acme:initiatives', 'workspace:acme:projects']
            },
            {
              resource: 'projects',
              subject: 'workspace:acme:projects',
              invalidation_keys: ['workspace:acme:projects', 'workspace:acme:initiatives']
            }
          ])

          yield* (yield* Migrations).apply(migration)

          expect(yield* sql`SELECT id, vision_id FROM projects ORDER BY id`).toEqual([
            { id: 'launch', vision_id: 'keep' },
            { id: 'none', vision_id: null },
            { id: 'solo', vision_id: 'zeal' }
          ])
          const reapplied = yield* sql`SELECT * FROM removed_vision_links`

          expect(reapplied).toEqual([expect.objectContaining({ project_id: 'launch', vision_id: 'zeal' })])
          expect(reapplied[0]?.removed_at).not.toEqual(
            removedBefore.find(link => link.vision_id === 'zeal' && link.project_id === 'launch')?.removed_at
          )

          // A cleanup that fails partway keeps the snapshot and changes nothing.
          yield* sql`ALTER TABLE removed_vision_links ADD CONSTRAINT refuse_restore CHECK (linked_at > '2027-01-01') NOT VALID`
          yield* Effect.flip((yield* Migrations).script(procedure.cleanup))
          expect(
            yield* sql`SELECT to_regclass('kept_removed_links')::text AS removed, to_regclass('kept_unassigned')::text AS unassigned`
          ).toEqual([{ removed: 'kept_removed_links', unassigned: 'kept_unassigned' }])
          expect(yield* sql`SELECT id, vision_id FROM projects WHERE id = 'launch'`).toEqual([
            { id: 'launch', vision_id: 'keep' }
          ])
          expect(yield* sql`SELECT * FROM removed_vision_links`).toEqual(reapplied)
          yield* sql`ALTER TABLE removed_vision_links DROP CONSTRAINT refuse_restore`

          yield* (yield* Migrations).script(procedure.cleanup)

          expect(yield* sql`SELECT id, vision_id FROM projects ORDER BY id`).toEqual([
            { id: 'launch', vision_id: null },
            { id: 'none', vision_id: null },
            { id: 'solo', vision_id: 'zeal' }
          ])
          expect(yield* sql`SELECT * FROM removed_vision_links ORDER BY project_id, vision_id`).toEqual(removedBefore)
          expect(removedBefore.map(({ project_id, vision_id }) => ({ project_id, vision_id }))).toEqual([
            { project_id: 'launch', vision_id: 'keep' },
            { project_id: 'launch', vision_id: 'zeal' },
            { project_id: 'solo', vision_id: 'zeal' }
          ])
          expect(
            yield* sql`SELECT to_regclass('kept_removed_links') AS removed, to_regclass('kept_unassigned') AS unassigned`
          ).toEqual([{ removed: null, unassigned: null }])
        })
    )
  })
})
