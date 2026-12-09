import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Redacted from 'effect/Redacted'
import { admissionsCommand, admissionsUsage } from './admissions'
import { kitmanPgClientLayer } from './pg'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

// Built only when the contract runs, which needs the URL.
const database = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? '') })

class RolledBack extends Data.TaggedError('RolledBack') {}

/**
 * Runs the test in one transaction it rolls back, so no other test sees its hold; its gate lock holds their admissions
 * back only until then.
 */
const rolledBack = <E>(effect: Effect.Effect<void, E, PgClient.PgClient>) =>
  Effect.flatMap(PgClient.PgClient, client =>
    client
      .withTransaction(Effect.andThen(effect, Effect.fail(new RolledBack())))
      .pipe(Effect.catchTag('RolledBack', () => Effect.void))
  )

/** An Event recorded while held, left undispatched. */
const heldEvent = (id: string) =>
  Effect.gen(function* () {
    const client = yield* PgClient.PgClient
    const digest = 'a'.repeat(64)

    yield* client.unsafe(
      `INSERT INTO events (id, workspace_id, source_kind, event_type, source_json, auth_json, correlation_json,
         occurred_at, received_at, ordering_json, payload_schema_json, payload_json, payload_digest, dedupe_scope,
         dedupe_key_digest, dedupe_basis, created_at, sequence)
       VALUES ($1, 'workspace', 'domain', 'release.due', '{}', '{}', '{}', now(), now(), '{}', '{}', '{}', $2, 'test',
         $2, 'transaction_event', now(), $3)`,
      [id, digest.replace(/^a/, id.slice(-1)), Number(id.slice(-1))]
    )
    yield* client.unsafe('INSERT INTO event_dispatches (event_id, queued_at) VALUES ($1, now())', [id])
  })

contract('ops:admissions', () => {
  layer(database, { timeout: 120_000 })(it => {
    it.effect('holds, reports the hold and the undispatched Events, and releases', () =>
      rolledBack(
        Effect.gen(function* () {
          expect(yield* admissionsCommand(['status'], 'ada')).toEqual(['open', 'undispatched Events: 0'])

          const held = yield* admissionsCommand(['hold', 'cutover to 0.60.0'], 'ada')

          expect(held).toEqual([
            expect.stringMatching(/^held: cutover to 0\.60\.0 \(by ada since .+\)$/),
            'Runs already admitted keep running to settlement, and may still start their Child Runs.'
          ])

          yield* heldEvent(`ops-admissions-1`)
          yield* heldEvent(`ops-admissions-2`)

          expect(yield* admissionsCommand(['status'], 'bob')).toEqual([held[0], 'undispatched Events: 2'])
          expect(yield* admissionsCommand(['hold', 'another'], 'bob')).toEqual([
            'Admissions were already held.',
            held[0]
          ])

          expect(yield* admissionsCommand(['release'], 'ada')).toEqual([
            'open: admissions released',
            'undispatched Events: 2, which the worker dispatches in recording order before admitting new Runs'
          ])
          expect(yield* admissionsCommand(['status'], 'ada')).toEqual(['open', 'undispatched Events: 2'])
          expect(yield* admissionsCommand(['release'], 'ada')).toContain('Admissions were not held.')
        })
      )
    )

    it.effect('refuses a hold without a reason, an unknown command and extra arguments, changing nothing', () =>
      rolledBack(
        Effect.gen(function* () {
          expect((yield* Effect.flip(admissionsCommand(['hold'], 'ada'))).message).toBe(admissionsUsage)
          expect((yield* Effect.flip(admissionsCommand(['drain'], 'ada'))).message).toBe(admissionsUsage)
          expect((yield* Effect.flip(admissionsCommand(['hold', ' '], 'ada'))).message).toBe(admissionsUsage)
          expect((yield* admissionsCommand(['hold', 'cutover'], 'ada'))[0]).toMatch(/^held: cutover /)
          expect((yield* Effect.flip(admissionsCommand(['release', '--help'], 'ada'))).message).toBe(admissionsUsage)
          expect((yield* Effect.flip(admissionsCommand(['status', 'now'], 'ada'))).message).toBe(admissionsUsage)
          expect((yield* admissionsCommand(['status'], 'ada'))[0]).toMatch(/^held: cutover /)
          expect(yield* admissionsCommand(['release'], 'ada')).toContain('open: admissions released')
        })
      )
    )
  })
})
