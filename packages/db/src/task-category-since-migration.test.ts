import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, migrationNamed, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = await Effect.runPromise(migrationNamed('approval_question_decisions'))

contract('Task category since migration', () => {
  layer(databaseBefore(migration))(it => {
    it.effect('gives each Task the time of its latest move between categories, and none where that is unknown', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
        yield* sql`INSERT INTO teams (id, name, organization_id, created_at) VALUES ('kit', 'Kit', 'acme', now())`
        yield* sql`INSERT INTO task_teams (team_id, workspace_id, key, default_state_id, next_task_number) VALUES ('kit', 'acme', 'KIT', 'todo', 9)`
        yield* sql`INSERT INTO workflow_states (id, team_id, name, category, position, color) VALUES
        ('todo', 'kit', 'Todo', 'unstarted', 0, '#000000'),
        ('doing', 'kit', 'Doing', 'started', 1, '#000000'),
        ('review', 'kit', 'Review', 'started', 2, '#000000')`

        let number = 0

        const task = (id: string, ...moves: { event?: string; payload: Record<string, string> }[]) =>
          Effect.gen(function* () {
            number += 1
            yield* sql`INSERT INTO tasks (id, workspace_id, team_id, number, task_key, title, type_id, state_id, state_category, creator_actor_type, creator_actor_id, origin_json, sort_key, updated_at)
            VALUES (${id}, 'acme', 'kit', ${number}, ${`KIT-${number}`}, 'Ship it',
              (SELECT id FROM task_types WHERE workspace_id = 'acme' ORDER BY position LIMIT 1), 'review', 'started', 'human', 'ada', ${sql.json({ kind: 'manual' })}, 'a', '2026-10-31T00:00:00')`

            for (const [index, { event = 'TaskStateChanged', payload }] of moves.entries())
              yield* sql`INSERT INTO task_history (id, task_id, sequence, event, payload_json, actor_type, actor_id, cause_json, occurred_at)
              VALUES (${`${id}-${index}`}, ${id}, ${index + 1}, ${event}, ${sql.json(payload)}, 'human', 'ada', ${sql.json({ kind: 'person', userId: 'ada' })}, ${`2026-10-0${index + 1}T10:00:00`})`
          })

        const started = {
          payload: { fromStateId: 'todo', fromCategory: 'unstarted', toStateId: 'doing', toCategory: 'started' }
        }

        const reviewed = {
          payload: { fromStateId: 'doing', fromCategory: 'started', toStateId: 'review', toCategory: 'started' }
        }

        yield* task('moved-within', started, reviewed)
        yield* task('restarted', started, { payload: { fromCategory: 'started', toCategory: 'unstarted' } }, started)
        yield* task(
          'before-categories',
          { payload: { fromStateId: 'todo', toStateId: 'doing' } },
          { payload: { fromStateId: 'doing', toStateId: 'review' } }
        )
        yield* task('moved-team', started, { ...started, event: 'TaskMovedTeam' })
        yield* task('moved-from-a-deleted-state', started, { payload: { fromStateId: 'deleted', toStateId: 'review' } })
        yield* task('never-moved', { event: 'TaskCreated', payload: { stateId: 'review' } })
        yield* task('only-within', reviewed)

        yield* (yield* Migrations).apply(migration)

        expect(yield* sql`SELECT id, category_since::text AS since FROM tasks ORDER BY id`).toEqual([
          { id: 'before-categories', since: '2026-10-01 10:00:00' },
          { id: 'moved-from-a-deleted-state', since: null },
          { id: 'moved-team', since: '2026-10-02 10:00:00' },
          { id: 'moved-within', since: '2026-10-01 10:00:00' },
          { id: 'never-moved', since: null },
          { id: 'only-within', since: null },
          { id: 'restarted', since: '2026-10-03 10:00:00' }
        ])
        expect(yield* sql`SELECT DISTINCT updated_at::text AS updated FROM tasks`).toEqual([
          { updated: '2026-10-31 00:00:00' }
        ])
      })
    )
  })
})
