import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261208120000_event_sequence'

/** An Event recorded before Events had sequences. */
const recorded = (id: string, workspace: string, receivedAt: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const digest = id.padEnd(64, '0')

    yield* sql`INSERT INTO events (id, workspace_id, source_kind, event_type, source_json, auth_json, correlation_json,
        occurred_at, received_at, ordering_json, payload_schema_json, payload_json, payload_digest, dedupe_scope,
        dedupe_key_digest, dedupe_basis, created_at)
      VALUES (${id}, ${workspace}, 'domain', 'task.state_changed', '{}', '{}', '{}', ${receivedAt}, ${receivedAt}, '{}', '{}',
        '{}', ${digest}, 'test', ${digest}, 'transaction_event', ${receivedAt})`
  })

contract('the event_sequence migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect('numbers recorded Events per Workspace in received order, and keeps Events append-only', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* recorded('b1', 'ws-b', '2026-12-01T00:00:00Z')
        yield* recorded('a2', 'ws-a', '2026-12-02T00:00:00Z')
        yield* recorded('a1', 'ws-a', '2026-12-01T00:00:00Z')

        yield* (yield* Migrations).apply(migration)

        expect(yield* sql`SELECT id, sequence::int AS sequence FROM events ORDER BY id`).toEqual([
          { id: 'a1', sequence: 1 },
          { id: 'a2', sequence: 2 },
          { id: 'b1', sequence: 1 }
        ])
        expect(yield* sql`SELECT workspace_id, last::int AS last FROM event_sequences ORDER BY workspace_id`).toEqual([
          { workspace_id: 'ws-a', last: 2 },
          { workspace_id: 'ws-b', last: 1 }
        ])

        expect(
          yield* sql`SELECT tgenabled FROM pg_trigger WHERE tgname = 'trigger_occurrences_immutable_trg' AND tgrelid = 'events'::regclass`
        ).toEqual([{ tgenabled: 'O' }])
      })
    )
  })
})
