import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261121005916_deleted_task_keys'

contract('Deleted Task keys migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect('keeps, under every key its Team had, each number a Team gave a Task that was deleted before', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
        yield* sql`INSERT INTO teams (id, name, organization_id, created_at) VALUES ('kit', 'Kit', 'acme', now()), ('ops', 'Ops', 'acme', now())`
        yield* sql`INSERT INTO task_teams (team_id, workspace_id, key, default_state_id, next_task_number) VALUES
        ('kit', 'acme', 'KIT', 'kit-todo', 5),
        ('ops', 'acme', 'OPS', 'ops-todo', 3)`
        yield* sql`INSERT INTO team_keys (workspace_id, key, team_id, status) VALUES
        ('acme', 'OLD', 'kit', 'previous'),
        ('acme', 'KIT', 'kit', 'current'),
        ('acme', 'OPS', 'ops', 'current')`
        yield* sql`INSERT INTO workflow_states (id, team_id, name, category, position, color) VALUES
        ('kit-todo', 'kit', 'Todo', 'unstarted', 0, '#000000'),
        ('ops-todo', 'ops', 'Todo', 'unstarted', 0, '#000000')`

        const task = (id: string, team: string, number: number, keys: readonly string[]) =>
          Effect.gen(function* () {
            yield* sql`INSERT INTO tasks (id, workspace_id, team_id, number, task_key, title, type_id, state_id, state_category, creator_actor_type, creator_actor_id, origin_json, sort_key)
            VALUES (${id}, 'acme', ${team}, ${number}, ${keys.at(-1)}, ${id},
              (SELECT id FROM task_types WHERE workspace_id = 'acme' ORDER BY position LIMIT 1), ${`${team}-todo`}, 'unstarted', 'human', 'ada', ${sql.json({ kind: 'manual' })}, ${id})`

            for (const key of keys)
              yield* sql`INSERT INTO task_keys (workspace_id, key, task_id, current) VALUES ('acme', ${key}, ${id}, ${key === keys.at(-1)})`
          })

        yield* task('renamed', 'kit', 1, ['OLD-1', 'KIT-1'])
        yield* task('moved', 'ops', 1, ['OLD-3', 'OPS-1'])
        yield* task('later', 'kit', 4, ['KIT-4'])

        yield* (yield* Migrations).apply(migration)

        expect(yield* sql`SELECT key, team_id AS "teamId" FROM deleted_task_keys ORDER BY key`).toEqual([
          { key: 'KIT-2', teamId: 'kit' },
          { key: 'OLD-2', teamId: 'kit' },
          { key: 'OPS-2', teamId: 'ops' }
        ])
      })
    )
  })
})
