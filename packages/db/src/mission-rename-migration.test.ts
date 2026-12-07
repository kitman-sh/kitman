import { PgClient } from '@effect/sql-pg'
import * as Schema from 'effect/Schema'
import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { databaseBefore, Migrations } from './migration-test-support'
import { resolveCutoverConfiguration, resolvePreCutoverConfiguration, seedPreCutover } from './mission-cutover-fixture'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261207104805_mission_rename'

const earlierReason = 'Started before the planned version; start it again'

const rollback = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return yield* fs.readFileString(yield* path.fromFileUrl(new URL(`../rollback/${migration}.sql`, import.meta.url)))
}).pipe(Effect.provide(BunServices.layer))

/** Every value the migration converts, as stored. */
const stored = (sql: PgClient.PgClient) =>
  Effect.all({
    runs: sql`SELECT id, loop_id, granted_capabilities, context_json, input_sources_json, input_json, output_json, not_resumable_reason FROM runs ORDER BY id`,
    defaults: sql`SELECT loop_slug, when_clause, mission_id, team_id FROM loop_input_defaults ORDER BY values_json::text`,
    triggers: sql`SELECT team_id, release_trigger FROM team_delivery_settings ORDER BY team_id`,
    events: sql`SELECT payload_json, correlation_json, source_json, subject_json, ordering_json FROM events ORDER BY id`,
    notifications: sql`SELECT id, subject_kind FROM notifications ORDER BY id`,
    waits: sql`SELECT filter_json, or_json FROM run_event_waits ORDER BY run_id`,
    schedules: sql`SELECT loop_id FROM schedule_versions ORDER BY id`
  })

contract('the Mission rename migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect('converts the pre-cutover seed to Mission names, and its rollback restores every value', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const migrations = yield* Migrations

        yield* seedPreCutover
        yield* sql`UPDATE runs SET status = 'failed' WHERE id = 'cutover-waiting-run'`
        yield* sql`INSERT INTO runs (id, resource_version, claimable, workspace_id, loop_id, status, trigger_json, state_json, not_resumable_reason)
          SELECT 'earlier-marked-run', 1, false, workspace_id, 'release', 'canceled', '{"kind": "manual"}', '{}', ${earlierReason}
          FROM runs WHERE id = 'cutover-waiting-run'`

        const before = yield* stored(sql)
        const resolved = yield* resolvePreCutoverConfiguration

        yield* migrations.apply(migration)

        expect(yield* resolveCutoverConfiguration('mission')).toEqual(resolved)
        expect(
          yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))((yield* stored(sql)).events)
        ).not.toMatch(/project/i)
        expect(yield* sql`SELECT not_resumable_reason FROM runs WHERE id = 'cutover-waiting-run'`).toEqual([
          { not_resumable_reason: 'Started before the Mission rename; start it again' }
        ])
        expect(yield* sql`SELECT not_resumable_reason FROM runs WHERE id = 'earlier-marked-run'`).toEqual([
          { not_resumable_reason: earlierReason }
        ])
        expect(yield* sql`SELECT loop_id, granted_capabilities FROM runs WHERE id = 'cutover-update-run'`).toEqual([
          { loop_id: 'mission-update', granted_capabilities: ['read_mission', 'agent_work', 'draft_update'] }
        ])
        expect(yield* sql`SELECT id, subject_kind FROM notifications ORDER BY id`).toEqual([
          { id: 'cutover-conflict-notice', subject_kind: 'mission' },
          { id: 'cutover-draft-notice', subject_kind: 'mission_update' }
        ])

        yield* sql`CREATE SCHEMA IF NOT EXISTS drizzle`
        yield* sql`CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint, name text)`
        yield* sql`INSERT INTO drizzle.__drizzle_migrations (hash, name) VALUES ('mission', ${migration})`
        yield* migrations.script(yield* rollback)

        expect(yield* sql`SELECT name FROM drizzle.__drizzle_migrations WHERE name = ${migration}`).toEqual([])
        expect(yield* stored(sql)).toEqual(before)
        expect(yield* resolvePreCutoverConfiguration).toEqual(resolved)
      })
    )
  })
})
