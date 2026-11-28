import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261014120400_runs_without_a_project'

const rows = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient

  return {
    runs: yield* sql`SELECT row_to_json(runs)::text AS row FROM runs ORDER BY id`,
    questions: yield* sql`SELECT row_to_json(questions)::text AS row FROM questions ORDER BY id`
  }
})

contract('Runs without a Project migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect('leaves existing Runs and their Questions as they were, and then admits a Run in no Project', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
        yield* sql`INSERT INTO projects (id, workspace_id, name, slug) VALUES ('web', 'acme', 'Web', 'web')`
        yield* sql`INSERT INTO runs (id, workspace_id, project_id, loop_id, trigger_json, state_json, resource_version, claimable)
          VALUES ('run-1', 'acme', 'web', 'build', '{"event":"manual"}', '{}', 1, false)`
        yield* sql`INSERT INTO questions (id, workspace_id, project_id, run_id, step_key, wait_id, prompt, responder_policy_json)
          VALUES ('question-1', 'acme', 'web', 'run-1', 'scope', 'question-1', 'Which scope?', '{}')`

        const before = yield* rows

        yield* (yield* Migrations).apply(migration)

        expect(yield* rows).toEqual(before)

        yield* sql`INSERT INTO runs (id, workspace_id, loop_id, trigger_json, state_json, resource_version, claimable)
          VALUES ('run-2', 'acme', 'build', '{"event":"manual"}', '{}', 1, false)`

        expect(yield* sql`SELECT project_id FROM runs WHERE id = 'run-2'`).toEqual([{ project_id: null }])
      })
    )
  })
})
