import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261209113502_event_wait_kind'

contract('telling nextEvents reads apart from waitFor waits', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect('marks only waits under a next_events/ name as reads, whatever Event or filter a waitFor names', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const migrations = yield* Migrations

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
        yield* sql`INSERT INTO runs (id, workspace_id, loop_id, trigger_json, state_json, resource_version, claimable, created_at)
          VALUES ('run', 'acme', 'pm', '{"event":"manual"}', '{}', 1, false, now())`

        for (const [deferredName, filter] of [
          ['next_events/events', { types: ['task.state_changed'], correlate: {}, after: 3 }],
          ['wait_for/custom', { types: ['task.state_changed'] }]
        ] as const)
          yield* sql`INSERT INTO run_event_waits (run_id, deferred_name, step, event_type, filter_json, started_at, timeout_at)
            VALUES ('run', ${deferredName}, 'step', 'events.next', ${sql.json(filter)}, now(), now() + interval '1 day')`

        yield* migrations.apply(migration)

        expect(
          yield* sql<{
            readonly deferredName: string
            readonly kind: string
          }>`SELECT deferred_name AS "deferredName", kind FROM run_event_waits ORDER BY deferred_name`
        ).toEqual([
          { deferredName: 'next_events/events', kind: 'next_events' },
          { deferredName: 'wait_for/custom', kind: 'event' }
        ])
      })
    )
  })
})
