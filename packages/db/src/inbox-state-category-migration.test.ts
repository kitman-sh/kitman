import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261128172743_inbox_state_category'

contract('Inbox state category migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect('gives each state_changed Notification the category of the state of its name in the Task’s Team', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
        yield* sql`INSERT INTO teams (id, name, organization_id, created_at) VALUES ('kit', 'Kit', 'acme', now())`
        yield* sql`INSERT INTO task_teams (team_id, workspace_id, key, default_state_id, next_task_number) VALUES ('kit', 'acme', 'KIT', 'todo', 2)`
        yield* sql`INSERT INTO workflow_states (id, team_id, name, category, position, color) VALUES
        ('todo', 'kit', 'Todo', 'unstarted', 0, '#000000'),
        ('done', 'kit', 'Done', 'completed', 1, '#000000'),
        ('dropped', 'kit', 'Won’t do', 'canceled', 2, '#000000'),
        ('twice-started', 'kit', 'Twice', 'started', 3, '#000000'),
        ('twice-completed', 'kit', 'Twice', 'completed', 4, '#000000')`
        yield* sql`INSERT INTO tasks (id, workspace_id, team_id, number, task_key, title, type_id, state_id, state_category, creator_actor_type, creator_actor_id, origin_json, sort_key)
        VALUES ('task', 'acme', 'kit', 1, 'KIT-1', 'Ship it',
          (SELECT id FROM task_types WHERE workspace_id = 'acme' ORDER BY position LIMIT 1), 'todo', 'unstarted', 'human', 'ada', ${sql.json({ kind: 'manual' })}, 'a')`

        const notification = (id: string, kind: string, payload: Record<string, string>) =>
          sql`INSERT INTO notifications (id, recipient_user_id, workspace_id, kind, subject_kind, subject_id, cause, payload_json)
          VALUES (${id}, 'ada', 'acme', ${kind}, 'task', 'task', ${id}, ${sql.json(payload)})`

        yield* notification('done', 'state_changed', { taskKey: 'KIT-1', state: 'Done' })
        yield* notification('dropped', 'state_changed', { taskKey: 'KIT-1', state: 'Won’t do' })
        yield* notification('categorised', 'state_changed', {
          taskKey: 'KIT-1',
          state: 'Done',
          stateCategory: 'started'
        })
        yield* notification('renamed', 'state_changed', { taskKey: 'KIT-1', state: 'Shipped' })
        yield* notification('ambiguous', 'state_changed', { taskKey: 'KIT-1', state: 'Twice' })
        yield* notification('commented', 'commented', { taskKey: 'KIT-1', state: 'Done' })

        yield* (yield* Migrations).apply(migration)

        expect(
          yield* sql`SELECT id, payload_json ->> 'stateCategory' AS "stateCategory" FROM notifications ORDER BY id`
        ).toEqual([
          { id: 'ambiguous', stateCategory: null },
          { id: 'categorised', stateCategory: 'started' },
          { id: 'commented', stateCategory: null },
          { id: 'done', stateCategory: 'completed' },
          { id: 'dropped', stateCategory: 'canceled' },
          { id: 'renamed', stateCategory: null }
        ])
      })
    )
  })
})
