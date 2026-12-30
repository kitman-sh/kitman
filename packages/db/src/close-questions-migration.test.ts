import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, migrationNamed, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = await Effect.runPromise(migrationNamed('close_questions_no_longer_needed'))

contract('Closing Questions as no_longer_needed', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect('renames stored cancelled Questions to no_longer_needed with run_ended and checks closed_because', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO runs (id, workspace_id, loop_id, resource_version, status, claimable, trigger_json, state_json, input_json, created_at, updated_at)
        VALUES ('run-1', 'acme', 'build', 1, 'canceled', false, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, now(), now())`

        yield* sql`INSERT INTO questions (id, workspace_id, run_id, step_key, wait_id, prompt, responder_policy_json, status, created_at, updated_at) VALUES
        ('q-cancelled', 'acme', 'run-1', 'confirm', 'wait-cancelled', 'Proceed?', '{"eligibleMemberIds":[],"allowWorkspaceAdmins":true}'::jsonb, 'cancelled', now(), now()),
        ('q-open', 'acme', 'run-1', 'pick', 'wait-open', 'Which?', '{"eligibleMemberIds":[],"allowWorkspaceAdmins":true}'::jsonb, 'open', now(), now()),
        ('q-answered', 'acme', 'run-1', 'ship', 'wait-answered', 'Ship?', '{"eligibleMemberIds":[],"allowWorkspaceAdmins":true}'::jsonb, 'answered', now(), now())`

        yield* (yield* Migrations).apply(migration)

        expect(yield* sql`SELECT id, status, closed_because FROM questions ORDER BY id`).toEqual([
          { id: 'q-answered', status: 'answered', closed_because: null },
          { id: 'q-cancelled', status: 'no_longer_needed', closed_because: 'run_ended' },
          { id: 'q-open', status: 'open', closed_because: null }
        ])

        yield* sql`INSERT INTO questions (id, workspace_id, run_id, step_key, wait_id, prompt, responder_policy_json, status, closed_because, created_at, updated_at) VALUES
        ('q-replaced', 'acme', 'run-1', 'r', 'wait-replaced', 'R?', '{"eligibleMemberIds":[],"allowWorkspaceAdmins":true}'::jsonb, 'no_longer_needed', 'run_replaced', now(), now()),
        ('q-withdrawn', 'acme', 'run-1', 'w', 'wait-withdrawn', 'W?', '{"eligibleMemberIds":[],"allowWorkspaceAdmins":true}'::jsonb, 'no_longer_needed', 'withdrawn', now(), now())`

        const oldStatus = yield* Effect.flip(
          sql`INSERT INTO questions (id, workspace_id, run_id, step_key, wait_id, prompt, responder_policy_json, status, created_at, updated_at)
          VALUES ('q-old', 'acme', 'run-1', 'old', 'wait-old', 'Old?', '{"eligibleMemberIds":[],"allowWorkspaceAdmins":true}'::jsonb, 'cancelled', now(), now())`
        )

        expect(oldStatus).toMatchObject({ cause: { cause: { constraint: 'questions_status_check' } } })

        const missingReason = yield* Effect.flip(
          sql`INSERT INTO questions (id, workspace_id, run_id, step_key, wait_id, prompt, responder_policy_json, status, created_at, updated_at)
          VALUES ('q-missing', 'acme', 'run-1', 'm', 'wait-missing', 'M?', '{"eligibleMemberIds":[],"allowWorkspaceAdmins":true}'::jsonb, 'no_longer_needed', now(), now())`
        )

        expect(missingReason).toMatchObject({ cause: { cause: { constraint: 'questions_closed_because_check' } } })

        const strayReason = yield* Effect.flip(
          sql`INSERT INTO questions (id, workspace_id, run_id, step_key, wait_id, prompt, responder_policy_json, status, closed_because, created_at, updated_at)
          VALUES ('q-stray', 'acme', 'run-1', 's', 'wait-stray', 'S?', '{"eligibleMemberIds":[],"allowWorkspaceAdmins":true}'::jsonb, 'open', 'withdrawn', now(), now())`
        )

        expect(strayReason).toMatchObject({ cause: { cause: { constraint: 'questions_closed_because_check' } } })
      })
    )
  })
})
