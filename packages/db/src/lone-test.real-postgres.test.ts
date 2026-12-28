import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Random from 'effect/Random'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const root = fileURLToPath(new URL('../../..', import.meta.url))

/** An empty database on the test server, as a Runner gives a check, dropped with the scope. */
const emptyDatabaseUrl = Effect.gen(function* () {
  const admin = yield* Effect.acquireRelease(
    Effect.promise(() => {
      const client = new pg.Client({ connectionString: testPostgresUrl })

      return client.connect().then(() => client)
    }),
    client => Effect.promise(() => client.end())
  )

  const name = `kitman_lone_test_${process.pid}_${yield* Random.nextIntBetween(0, 1_000_000)}`

  yield* Effect.acquireRelease(
    Effect.promise(() => admin.query(`CREATE DATABASE "${name}"`)),
    () => Effect.promise(() => admin.query(`DROP DATABASE "${name}" WITH (FORCE)`))
  )

  const url = new URL(testPostgresUrl ?? '')
  url.pathname = `/${name}`

  return url.toString()
})

contract('one real-Postgres test run alone, as a reproducing check runs it (KIT-1613)', () => {
  it.live(
    'finds an empty database migrated',
    () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

        const handle = yield* spawner.spawn(
          ChildProcess.make(
            'bun',
            [
              'run',
              'test:vitest',
              'packages/db/src/work-signal.real-postgres.test.ts',
              '-t',
              'signal an agent Step Work Unit claimable when it arrives'
            ],
            {
              cwd: root,
              // Its report must not replace this run's own.
              env: { POSTGRES_URL: yield* emptyDatabaseUrl, KITMAN_RUN_FILES_DIR: '', NO_COLOR: '1' },
              extendEnv: true
            }
          )
        )

        const [output, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(handle.all)), handle.exitCode],
          { concurrency: 'unbounded' }
        )

        expect(output).toMatch(/Tests\s+1 passed/u)
        expect(exitCode).toBe(0)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    300_000
  )
})
