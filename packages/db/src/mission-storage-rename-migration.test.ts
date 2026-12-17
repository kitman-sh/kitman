import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261207051548_mission_storage_rename'

const tables = [
  'missions',
  'mission_members',
  'mission_updates',
  'milestones',
  'tasks',
  'loop_input_defaults',
  'removed_vision_links'
]

const oldTables = [
  'projects',
  'project_members',
  'project_updates',
  'milestones',
  'tasks',
  'loop_input_defaults',
  'removed_vision_links'
]

const rollback = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return yield* fs.readFileString(yield* path.fromFileUrl(new URL(`../rollback/${migration}.sql`, import.meta.url)))
}).pipe(Effect.provide(BunServices.layer))

const storage = (sql: PgClient.PgClient, names: readonly string[]) =>
  Effect.all({
    constraints: sql<{
      readonly name: string
      readonly definition: string
    }>`SELECT conrelid::regclass::text || '.' || conname AS name, pg_get_constraintdef(oid) AS definition
      FROM pg_constraint WHERE conrelid::regclass::text IN ${sql.in(names)} AND contype <> 'n' ORDER BY 1`,
    indexes: sql<{
      readonly name: string
      readonly definition: string
    }>`SELECT tablename || '.' || indexname AS name, indexdef AS definition
      FROM pg_indexes WHERE schemaname = 'public' AND tablename IN ${sql.in(names)} ORDER BY 1`
  })

/** The release trigger value 'project' is persisted data, not a name, and keeps its spelling. */
const releaseTriggerValue = "'project'"

const namesProject = (text: string) => text.replaceAll(releaseTriggerValue, '').includes('project')

const renamed = (text: string) =>
  text
    .split(releaseTriggerValue)
    .map(part => part.replaceAll('project', 'mission'))
    .join(releaseTriggerValue)

contract('Project storage to Mission migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect(
      'moves every Project row and link into the Mission tables and columns, keeping their ids, and rolls back',
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient

          yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
          yield* sql`INSERT INTO users (id, name, email) VALUES ('ada', 'Ada', 'ada@example.test')`
          yield* sql`INSERT INTO teams (id, name, organization_id, created_at, updated_at) VALUES ('eng', 'Engineering', 'acme', now(), now())`
          yield* sql`INSERT INTO task_teams (team_id, workspace_id, key, default_state_id) VALUES ('eng', 'acme', 'ENG', 'eng-backlog')`
          yield* sql`INSERT INTO workflow_states (id, team_id, name, category, position, color) VALUES ('eng-backlog', 'eng', 'Backlog', 'backlog', 0, '#95a2b3')`
          yield* sql`INSERT INTO visions (id, workspace_id, name, status) VALUES ('grow', 'acme', 'Grow', 'active'), ('old', 'acme', 'Old', 'active')`
          yield* sql`INSERT INTO projects (id, workspace_id, name, lead_id, status, visibility, release_trigger, planned_version, vision_id)
          VALUES ('launch', 'acme', '1.0.0 - Launch', 'ada', 'active', 'private', 'project', '1.0.0', 'grow'), ('later', 'acme', 'Later', null, 'planned', 'workspace', null, null, null)`
          yield* sql`INSERT INTO project_members (project_id, user_id) VALUES ('launch', 'ada')`
          yield* sql`INSERT INTO milestones (id, project_id, name, position) VALUES ('alpha', 'launch', 'Alpha', 0)`
          yield* sql`INSERT INTO tasks (id, workspace_id, team_id, number, task_key, title, type_id, state_id, state_category,
            creator_actor_type, creator_actor_id, origin_json, sort_key, project_id, milestone_id)
          VALUES ('login', 'acme', 'eng', 1, 'ENG-1', 'Login', (SELECT id FROM task_types WHERE workspace_id = 'acme' AND is_default),
            'eng-backlog', 'backlog', 'human', 'ada', '{"kind":"manual"}', '1', 'launch', 'alpha')`
          yield* sql`INSERT INTO runs (id, workspace_id, team_id, loop_id, trigger_json, state_json, resource_version, claimable)
          VALUES ('draft-run', 'acme', 'eng', 'project-update', '{"event":"manual"}', '{}', 1, false)`
          yield* sql`INSERT INTO project_updates (id, workspace_id, project_id, author_id, health, note, posted_at, drafted_at, drafted_by_run_id)
          VALUES ('posted', 'acme', 'launch', 'ada', 'on_track', 'Going well', now(), null, null),
                 ('draft', 'acme', 'launch', 'ada', 'at_risk', 'Slipping', null, now(), 'draft-run')`
          yield* sql`INSERT INTO loop_input_defaults (workspace_id, team_id, project_id, loop_slug, when_clause, values_json, changed_by_user_id)
          VALUES ('acme', NULL, 'launch', 'release', NULL, '{"scheme": "mission-version"}', 'ada')`
          yield* sql`INSERT INTO removed_vision_links (project_id, vision_id, linked_at, removed_at)
          VALUES ('launch', 'old', '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z')`

          const before = yield* storage(sql, oldTables)

          yield* (yield* Migrations).apply(migration)

          expect(
            yield* sql`SELECT id, name, lead_id, visibility, release_trigger, planned_version, vision_id FROM missions ORDER BY id`
          ).toEqual([
            {
              id: 'later',
              name: 'Later',
              lead_id: null,
              visibility: 'workspace',
              release_trigger: null,
              planned_version: null,
              vision_id: null
            },
            {
              id: 'launch',
              name: '1.0.0 - Launch',
              lead_id: 'ada',
              visibility: 'private',
              release_trigger: 'project',
              planned_version: '1.0.0',
              vision_id: 'grow'
            }
          ])
          expect(yield* sql`SELECT mission_id, user_id FROM mission_members`).toEqual([
            { mission_id: 'launch', user_id: 'ada' }
          ])
          expect(yield* sql`SELECT id, mission_id FROM milestones`).toEqual([{ id: 'alpha', mission_id: 'launch' }])
          expect(yield* sql`SELECT id, mission_id, milestone_id FROM tasks`).toEqual([
            { id: 'login', mission_id: 'launch', milestone_id: 'alpha' }
          ])
          expect(yield* sql`SELECT id, mission_id, drafted_by_run_id FROM mission_updates ORDER BY id`).toEqual([
            { id: 'draft', mission_id: 'launch', drafted_by_run_id: 'draft-run' },
            { id: 'posted', mission_id: 'launch', drafted_by_run_id: null }
          ])
          expect(yield* sql`SELECT mission_id, loop_slug, values_json FROM loop_input_defaults`).toEqual([
            { mission_id: 'launch', loop_slug: 'release', values_json: { scheme: 'mission-version' } }
          ])
          expect(yield* sql`SELECT mission_id, vision_id FROM removed_vision_links`).toEqual([
            { mission_id: 'launch', vision_id: 'old' }
          ])
          expect(
            yield* sql`SELECT to_regclass('projects') AS projects, to_regclass('project_members') AS members, to_regclass('project_updates') AS updates`
          ).toEqual([{ projects: null, members: null, updates: null }])
          expect(
            yield* sql`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name LIKE '%project%'`
          ).toEqual([])

          const after = yield* storage(sql, tables)

          expect(
            [...after.constraints, ...after.indexes].filter(row => namesProject(row.name + row.definition))
          ).toEqual([])
          expect(after.constraints).toEqual(
            before.constraints
              .map(row => ({ name: renamed(row.name), definition: renamed(row.definition) }))
              .sort((a, b) => a.name.localeCompare(b.name))
          )
          expect(after.indexes).toEqual(
            before.indexes
              .map(row => ({ name: renamed(row.name), definition: renamed(row.definition) }))
              .sort((a, b) => a.name.localeCompare(b.name))
          )

          yield* sql`DELETE FROM missions WHERE id = 'launch'`
          expect(yield* sql`SELECT mission_id, milestone_id FROM tasks`).toEqual([
            { mission_id: null, milestone_id: null }
          ])
          expect(yield* sql`SELECT count(*)::int AS rows FROM mission_updates`).toEqual([{ rows: 0 }])

          yield* sql`CREATE SCHEMA drizzle`
          yield* sql`CREATE TABLE drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint, name text)`
          yield* sql`INSERT INTO drizzle.__drizzle_migrations (hash, name) VALUES ('before', '20261207043458_mission_version'), ('mission', ${migration})`
          const rollbackSql = yield* rollback
          yield* sql.withTransaction(
            Effect.forEach(
              rollbackSql.split('--> statement-breakpoint').filter(statement => statement.trim().length > 0),
              statement => sql.unsafe(statement),
              { discard: true }
            )
          )

          expect(yield* sql`SELECT name FROM drizzle.__drizzle_migrations`).toEqual([
            { name: '20261207043458_mission_version' }
          ])
          expect(yield* sql`SELECT id, vision_id FROM projects`).toEqual([{ id: 'later', vision_id: null }])
          expect(yield* storage(sql, oldTables)).toEqual(before)
        })
    )
  })
})
