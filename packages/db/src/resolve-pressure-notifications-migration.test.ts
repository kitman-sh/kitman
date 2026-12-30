import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, migrationNamed, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = await Effect.runPromise(migrationNamed('approval_question_decisions'))

contract('the resolve_pressure_notifications migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect('resolves the open Notifications of host pressure, and leaves every other as it was', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        const notified = (id: string, kind: string, cause: string, resolvedAt: string | null = null) =>
          sql`INSERT INTO notifications (id, recipient_user_id, workspace_id, kind, subject_kind, subject_id, cause, payload_json, resolved_at)
            VALUES (${id}, 'ada', 'acme', ${kind}, ${kind === 'runner_problem' ? 'runner' : 'run'}, 'subject', ${cause}, '{}', ${resolvedAt}::timestamp)`

        yield* notified('cpu', 'runner_problem', 'host_overloaded:2026-12-20T08:00:00.000Z')
        yield* notified('memory', 'runner_problem', 'memory_pressure:2026-12-20T08:00:00.000Z')
        yield* notified('memory-resolved', 'runner_problem', 'memory_pressure:2026-12-01T08:00:00.000Z', '2026-12-02')
        yield* notified('sandbox', 'runner_problem', 'sandbox_missing:2026-12-20T08:00:00.000Z')
        yield* notified('work-waiting', 'runner_problem', 'work_waiting:host_overloaded')
        yield* notified('run-failed', 'run_failed', 'host_overloaded:2')

        yield* (yield* Migrations).apply(migration)

        expect(
          yield* sql`SELECT id, resolved_at IS NOT NULL AS resolved FROM notifications ORDER BY id COLLATE "C"`
        ).toEqual([
          { id: 'cpu', resolved: true },
          { id: 'memory', resolved: true },
          { id: 'memory-resolved', resolved: true },
          { id: 'run-failed', resolved: false },
          { id: 'sandbox', resolved: false },
          { id: 'work-waiting', resolved: false }
        ])
        expect(
          yield* sql`SELECT to_char(resolved_at, 'YYYY-MM-DD') AS at FROM notifications WHERE id = 'memory-resolved'`
        ).toEqual([{ at: '2026-12-02' }])
      })
    )
  })
})
