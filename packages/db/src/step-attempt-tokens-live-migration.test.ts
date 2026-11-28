import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261126092652_step_attempt_tokens_live'

const bundle = 'a'.repeat(64)

type Seeded = {
  readonly id: string
  readonly retryOf?: string
  readonly input?: number
  readonly lease?: string
  /** The last lease of the attempt's Work Unit. */
  readonly fence: string
}

contract('Step attempt tokens migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect(
      'clears only the retries that hold just a copy, and reports a claim, late tokens, a late model and a started Harness live',
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient

          yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
          yield* sql`INSERT INTO teams (id, organization_id, name, created_at) VALUES ('web', 'acme', 'Web', now())`
          yield* sql`INSERT INTO kit_bundles (digest, bundle) VALUES (${bundle}, '')`
          yield* sql`INSERT INTO runs (id, workspace_id, team_id, loop_id, trigger_json, state_json, resource_version, claimable, kit_bundle_digest)
          VALUES ('run-1', 'acme', 'web', 'build', '{"event":"manual"}', '{}', 1, false, ${bundle})`

          const seed = ({ id, retryOf, input, lease, fence }: Seeded) =>
            Effect.gen(function* () {
              yield* sql`INSERT INTO step_attempts
              (id, workspace_id, team_id, run_id, step_key, sequence, required, attempt, deferred_name, retry_of_attempt_id,
               status, input_manifest_json, execution_json, tokens_reported, input_tokens, output_tokens, cached_tokens,
               tokens_lease)
              VALUES (${id}, 'acme', 'web', 'run-1', ${id}, 0, true, 1, ${`step/${id}`}, ${retryOf ?? null}, 'failed', '{}', '{}',
                ${lease === undefined ? null : true}, ${input ?? null}, ${input ?? null},
                ${input ?? null}, ${lease ?? null})`
              yield* sql`INSERT INTO work_units (id, workspace_id, team_id, run_id, kind, status, settled_at, fencing_token)
              VALUES (${id}, 'acme', 'web', 'run-1', 'agent_step', 'failed', now(), ${fence})`
            })

          const seeded: readonly Seeded[] = [
            { id: 'queued-1', input: 100, lease: '9', fence: '9' },
            { id: 'queued-2', retryOf: 'queued-1', input: 100, lease: '9', fence: '9' },
            { id: 'ran-1', input: 100, lease: '9', fence: '9' },
            { id: 'ran-2', retryOf: 'ran-1', input: 130, lease: '10', fence: '10' },
            { id: 'ran-3', retryOf: 'ran-2', input: 135, lease: '11', fence: '11' },
            { id: 'silent-1', input: 100, lease: '1', fence: '1' },
            { id: 'silent-2', retryOf: 'silent-1', input: 100, lease: '1', fence: '2' },
            { id: 'silent-3', retryOf: 'silent-2', input: 107, lease: '3', fence: '3' },
            { id: 'late-1', input: 40, lease: '1', fence: '1' },
            { id: 'late-2', retryOf: 'late-1', input: 60, lease: '2', fence: '2' },
            { id: 'late-3', retryOf: 'late-2', input: 65, lease: '3', fence: '3' },
            { id: 'larger-1', input: 500, lease: '1', fence: '1' },
            { id: 'larger-2', retryOf: 'larger-1', input: 60, lease: '2', fence: '2' },
            { id: 'cleared-1', input: 140, lease: '9', fence: '9' },
            { id: 'cleared-2', retryOf: 'cleared-1', input: 100, lease: '8', fence: '9' },
            { id: 'since-1', input: 100, lease: '1', fence: '1' },
            { id: 'since-2', retryOf: 'since-1', input: 150, lease: '2', fence: '2' },
            { id: 'none-1', input: 100, lease: '1', fence: '1' },
            { id: 'none-2', retryOf: 'none-1', input: 100, lease: '2', fence: '2' },
            { id: 'unreported-1', fence: '1' },
            { id: 'unreported-2', retryOf: 'unreported-1', input: 60, lease: '2', fence: '2' }
          ]

          for (const attempt of seeded) yield* seed(attempt)

          yield* (yield* Migrations).apply(migration)

          const tokens = yield* sql<{ readonly id: string; readonly input: number | null; readonly reported: boolean }>`
          SELECT id, input_tokens::int AS input, tokens_reported IS TRUE AND tokens_lease IS NOT NULL AS reported
          FROM step_attempts`

          expect(
            Object.fromEntries(tokens.map(attempt => [attempt.id, attempt.reported ? attempt.input : null]))
          ).toEqual({
            'queued-1': 100,
            'queued-2': null,
            'ran-1': 100,
            'ran-2': 130,
            'ran-3': 135,
            'silent-1': 100,
            'silent-2': null,
            'silent-3': 107,
            'late-1': 40,
            'late-2': 60,
            'late-3': 65,
            'larger-1': 500,
            'larger-2': 60,
            'cleared-1': 140,
            'cleared-2': null,
            'since-1': 100,
            'since-2': 150,
            'none-1': 100,
            'none-2': 100,
            'unreported-1': null,
            'unreported-2': 60
          })

          const published = <A, E>(change: Effect.Effect<A, E>) =>
            Effect.gen(function* () {
              yield* sql`DELETE FROM live_events`
              yield* change

              return (yield* sql`SELECT type FROM live_events`).map(event => event.type)
            })

          const stepChanged = ['dev.kitman.run.step.changed.v1']

          expect(
            yield* published(sql`UPDATE step_attempts SET started_at = now(), launch_json = '{}' WHERE id = 'queued-2'`)
          ).toEqual(stepChanged)
          expect(
            yield* published(sql`UPDATE step_attempts SET input_tokens = input_tokens + 1 WHERE id = 'ran-1'`)
          ).toEqual(stepChanged)
          expect(
            yield* published(
              sql`UPDATE step_attempts SET launch_json = jsonb_set(launch_json, '{ranModel}', '"glm-5"') WHERE id = 'queued-2'`
            )
          ).toEqual(stepChanged)
          expect(
            yield* published(
              sql`UPDATE step_attempts SET launch_json = launch_json || '{"harnessRan": true}' WHERE id = 'queued-2'`
            )
          ).toEqual(stepChanged)
          expect(
            yield* published(
              sql`UPDATE step_attempts SET launch_json = launch_json || '{"skipped": []}' WHERE id = 'queued-2'`
            )
          ).toEqual([])
          expect(
            yield* published(
              sql`UPDATE step_attempts SET started_at = started_at, updated_at = now() WHERE id = 'ran-1'`
            )
          ).toEqual([])
        })
    )
  })
})
