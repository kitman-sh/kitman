import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, migrationNamed, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = await Effect.runPromise(migrationNamed('mission_status_since'))

contract('Mission status since migration', () => {
  layer(databaseBefore(migration))(it => {
    it.effect('gives each Mission the time it entered its status and its work, and none where that is unknown', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
        yield* sql`INSERT INTO teams (id, name, organization_id, created_at) VALUES ('kit', 'Kit', 'acme', now())`
        yield* sql`INSERT INTO task_teams (team_id, workspace_id, key, default_state_id, next_task_number) VALUES ('kit', 'acme', 'KIT', 'todo', 9)`
        yield* sql`INSERT INTO workflow_states (id, team_id, name, category, position, color) VALUES
        ('todo', 'kit', 'Todo', 'unstarted', 0, '#000000'),
        ('done', 'kit', 'Done', 'completed', 1, '#000000')`

        let sequence = 0

        const mission = (id: string, status: string, ...changes: { to: string; at: string }[]) =>
          Effect.gen(function* () {
            yield* sql`INSERT INTO missions (id, workspace_id, name, status, created_at, updated_at)
            VALUES (${id}, 'acme', ${id}, ${status}, '2026-10-01T00:00:00', '2026-10-31T00:00:00')`

            for (const [index, { to, at }] of changes.entries())
              yield* sql`INSERT INTO events (id, workspace_id, source_kind, event_type, source_json, auth_json, correlation_json, occurred_at, received_at, ordering_json, payload_schema_json, payload_json, payload_digest, dedupe_scope, dedupe_key_digest, dedupe_basis, created_at, sequence)
              VALUES (${`${id}-${index}`}, 'acme', 'domain', 'mission.status_changed', '{}', '{}', ${sql.json({ missionId: id })}, ${at}, ${at}, '{}', '{}', ${sql.json({ missionId: id, to })}, ${'a'.repeat(64)}, ${id}, ${String(index).repeat(64)}, 'domain', ${at}, ${++sequence})`
          })

        let number = 0

        const task = (missionId: string | null, state: 'todo' | 'done') =>
          Effect.gen(function* () {
            const id = `task-${++number}`

            yield* sql`INSERT INTO tasks (id, workspace_id, team_id, number, task_key, title, type_id, state_id, state_category, creator_actor_type, creator_actor_id, origin_json, sort_key, mission_id)
            VALUES (${id}, 'acme', 'kit', ${number}, ${`KIT-${number}`}, 'Ship it',
              (SELECT id FROM task_types WHERE workspace_id = 'acme' ORDER BY position LIMIT 1), ${state}, ${state === 'todo' ? 'unstarted' : 'completed'}, 'human', 'ada', ${sql.json({ kind: 'manual' })}, 'a', ${missionId})`

            return id
          })

        yield* mission(
          'active',
          'active',
          { to: 'paused', at: '2026-10-02T10:00:00' },
          { to: 'active', at: '2026-10-03T10:00:00' }
        )
        yield* task('active', 'todo')
        yield* task('active', 'done')
        yield* mission('active-unrecorded', 'active')
        yield* mission('done', 'active', { to: 'active', at: '2026-10-04T10:00:00' })
        yield* task('done', 'done')
        yield* mission('planned', 'planned')
        yield* mission('stale', 'paused', { to: 'active', at: '2026-10-05T10:00:00' })
        yield* mission('left', 'planned')
        const left = yield* task(null, 'todo')
        yield* sql`INSERT INTO task_history (id, task_id, sequence, event, payload_json, actor_type, actor_id, cause_json, occurred_at)
          VALUES ('left-1', ${left}, 1, 'TaskPlanned', ${sql.json({ previousProjectId: 'left' })}, 'human', 'ada', ${sql.json({ kind: 'person', userId: 'ada' })}, '2026-10-06T10:00:00')`

        yield* (yield* Migrations).apply(migration)

        const created = '2026-10-01 00:00:00'

        expect(
          yield* sql`SELECT id, status_since::text AS status, work_kind AS kind, work_since::text AS work FROM missions ORDER BY id`
        ).toEqual([
          { id: 'active', status: '2026-10-03 10:00:00', kind: 'open', work: null },
          { id: 'active-unrecorded', status: null, kind: 'empty', work: created },
          { id: 'done', status: '2026-10-04 10:00:00', kind: null, work: null },
          { id: 'left', status: created, kind: 'empty', work: '2026-10-06 10:00:00' },
          { id: 'planned', status: created, kind: 'empty', work: created },
          { id: 'stale', status: null, kind: 'empty', work: created }
        ])
        expect(yield* sql`SELECT DISTINCT updated_at::text AS updated FROM missions`).toEqual([
          { updated: '2026-10-31 00:00:00' }
        ])
      })
    )
  })
})
