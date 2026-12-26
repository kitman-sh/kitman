import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const digest = 'a'.repeat(64)

const migration = '20261224114033_conductor_rename'

contract('the Conductor rename migration', () => {
  layer(databaseBefore(migration))(it => {
    it.effect('renames Shepherd wherever a Loop is named, but not on a Run still replaying its bundle', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const reason = 'Started as Shepherd, which is Conductor now; start it again'

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
        yield* sql`INSERT INTO teams (id, name, organization_id, created_at) VALUES ('core', 'Core', 'acme', now())`
        yield* sql`INSERT INTO loop_input_defaults (workspace_id, team_id, loop_slug, values_json, changed_by_user_id)
          VALUES ('acme', 'core', 'shepherd', '{"merge": true}', 'ada'), ('acme', 'core', 'build', '{}', 'ada')`
        yield* sql`INSERT INTO team_when_clauses (team_id, workspace_id, loop_slug, event_type, "on", changed_by_user_id)
          VALUES ('core', 'acme', 'shepherd', 'change_request.opened', true, 'ada')`
        yield* sql`INSERT INTO schedule_versions (id, schedule_id, workspace_id, team_id, loop_id, version, status, timezone, rule_json,
            misfire_policy, overlap_policy, max_catch_up, definition_digest, created_by_actor_type, created_by_actor_id, created_at, published_at)
          VALUES ('nightly-1', 'nightly', 'acme', 'core', 'shepherd', 1, 'published', 'UTC',
            '{"kind": "cron", "expression": "0 9 * * 1"}', 'skip', 'skip', 0, ${digest}, 'human', 'ada', now(), now())`
        yield* sql`INSERT INTO events (id, workspace_id, team_id, source_kind, event_type, source_json, auth_json, subject_json, correlation_json,
            occurred_at, received_at, ordering_json, payload_schema_json, payload_json, payload_digest, dedupe_scope, dedupe_key_digest, dedupe_basis, sequence, created_at)
          VALUES ('event', 'acme', 'core', 'domain', 'change_request.pipeline', '{"kind":"domain"}', '{}', '{}', '{}', now(), now(), '{}', '{}', '{}',
            ${digest}, 'change_request.pipeline', ${digest}, 'payload', 1, now())`
        yield* sql`INSERT INTO event_loop_starts (event_id, workspace_id, loop_slug, rejection) VALUES ('event', 'acme', 'shepherd', 'off')`
        yield* sql`INSERT INTO task_types (id, workspace_id, name, color, default_loop, position) VALUES ('type', 'acme', 'Land', 'blue', 'shepherd', 0)`
        yield* sql`INSERT INTO task_templates (id, workspace_id, name, loop) VALUES ('template', 'acme', 'Land', 'shepherd')`
        yield* sql`INSERT INTO runs (id, workspace_id, loop_id, status, purpose, trigger_json, state_json, resource_version, claimable)
          VALUES
          ('done', 'acme', 'shepherd', 'completed', 'pm:shepherd', '{"kind":"manual"}', '{}', 1, false),
          ('failed', 'acme', 'shepherd', 'failed', 'pm:shepherd-again', '{"kind":"manual"}', '{}', 1, false),
          ('going', 'acme', 'shepherd', 'running', 'pm:shepherd', '{"kind":"manual"}', '{}', 1, false),
          ('other', 'acme', 'build', 'failed', 'pm:retry', '{"kind":"manual"}', '{}', 1, false)`

        yield* (yield* Migrations).apply(migration)

        expect(yield* sql`SELECT loop_slug, values_json FROM loop_input_defaults ORDER BY loop_slug`).toEqual([
          { loop_slug: 'build', values_json: {} },
          { loop_slug: 'conductor', values_json: { merge: true } }
        ])
        expect(yield* sql`SELECT loop_slug FROM team_when_clauses`).toEqual([{ loop_slug: 'conductor' }])
        expect(yield* sql`SELECT loop_id FROM schedule_versions`).toEqual([{ loop_id: 'conductor' }])
        expect(yield* sql`SELECT loop_slug FROM event_loop_starts`).toEqual([{ loop_slug: 'conductor' }])
        expect(yield* sql`SELECT default_loop FROM task_types WHERE id = 'type'`).toEqual([
          { default_loop: 'conductor' }
        ])
        expect(yield* sql`SELECT loop FROM task_templates`).toEqual([{ loop: 'conductor' }])
        expect(yield* sql`SELECT id, loop_id, purpose, not_resumable_reason FROM runs ORDER BY id`).toEqual([
          { id: 'done', loop_id: 'conductor', purpose: 'pm:conductor', not_resumable_reason: null },
          { id: 'failed', loop_id: 'conductor', purpose: 'pm:conductor-again', not_resumable_reason: reason },
          { id: 'going', loop_id: 'shepherd', purpose: 'pm:shepherd', not_resumable_reason: null },
          { id: 'other', loop_id: 'build', purpose: 'pm:retry', not_resumable_reason: null }
        ])
      })
    )
  })
})
