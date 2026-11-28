import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261014120000_remove_linear_connection'

contract('Linear Connection removal migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it =>
    it.effect('deletes Linear Connections with their settings and leaves their Tasks and other Connections alone', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
        yield* sql`INSERT INTO teams (id, name, organization_id, created_at, updated_at)
          VALUES ('team', 'Team', 'acme', now(), now())`
        yield* sql`INSERT INTO projects (id, workspace_id, team_id, name, slug, source_type, default_status_mapping_json, created_at, updated_at)
          VALUES ('web', 'acme', 'team', 'Web', 'web', 'manual', '{}', now(), now())`
        yield* sql`INSERT INTO integrations (id, workspace_id, provider, connection_key, settings_json) VALUES
          ('linear', 'acme', 'linear', 'eng', '{"projectId": "web", "states": {"merged": "Done"}}'),
          ('gitlab', 'acme', 'gitlab', 'default', '{}')`
        yield* sql`INSERT INTO tasks (id, workspace_id, project_id, title, work_source_kind, work_source_connection_id, work_source_external_id, work_source_key, created_at, updated_at)
          VALUES ('task', 'acme', 'web', 'Cache the session lookup', 'tracker', 'linear', 'issue-7', 'ENG-7', now(), now())`

        const tasksNow = sql<{ readonly id: string; readonly title: string }>`SELECT id, title FROM tasks`
        const before = yield* tasksNow

        yield* (yield* Migrations).apply(migration)

        expect(yield* sql<{ readonly id: string }>`SELECT id FROM integrations ORDER BY id`).toEqual([{ id: 'gitlab' }])
        expect(yield* tasksNow).toEqual(before)
      })
    )
  )
})
