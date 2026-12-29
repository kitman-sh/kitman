import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Schedule from 'effect/Schedule'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import pg from 'pg'
import { dropTrashWhileRunning } from './migration-test-global-setup'
import { scratchDatabaseUrl } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

/** How many databases on the test server have `name` in theirs, as a scratch database keeps its own in the trash. */
const databasesNamed = (name: string) =>
  Effect.acquireUseRelease(
    Effect.promise(() => {
      const client = new pg.Client({ connectionString: testPostgresUrl })

      return client.connect().then(() => client)
    }),
    client =>
      Effect.promise(() => client.query('SELECT datname FROM pg_database WHERE position($1 in datname) > 0', [name])),
    client => Effect.promise(() => client.end())
  ).pipe(Effect.map(result => result.rows.length))

contract('scratch databases that tests are done with (KIT-1664)', () => {
  it.live(
    'are dropped while the run that made them goes on',
    () =>
      Effect.gen(function* () {
        const name = yield* Effect.scoped(
          Effect.gen(function* () {
            const database = new URL(yield* scratchDatabaseUrl('trash')).pathname.slice(1)

            expect(yield* databasesNamed(database)).toBe(1)

            return database
          })
        )

        // Only this run's own dropper can take it away: no other run starts on a check's Postgres.
        const left = yield* databasesNamed(name).pipe(
          Effect.repeat({ schedule: Schedule.spaced('250 millis'), while: count => count > 0 }),
          Effect.timeout('50 seconds')
        )

        expect(left).toBe(0)
      }),
    60_000
  )

  it.live(
    'are no longer looked for once the run has ended',
    () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const ended = yield* spawner.spawn(ChildProcess.make('true', []))
        yield* ended.exitCode

        yield* dropTrashWhileRunning(ended.pid).pipe(Effect.timeout('50 seconds'))
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )
})
