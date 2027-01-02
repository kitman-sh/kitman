import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import { dockerCheckPostgres } from '@kitman/agent-runtime/check-postgres'
import { checkPostgresUrl } from '@kitman/agent-runtime/check-postgres-container'
import { scratchDatabase } from '@kitman/db/migration-test-support'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TasksLive } from '@kitman/tasks/infrastructure'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { loopPageReads, recordingKitmanDb, seedLoopRunsBenchmark } from './loop-runs-benchmark.test-support'
import { ProgramRunStoreLive } from './program-run.store'
import { RunOperations, RunOperationsLive } from './run-operations'

const warmupRounds = 20

const timedRounds = 60

const Metrics = Schema.fromJsonString(
  Schema.Struct({
    recent_ms: Schema.Finite,
    recent_queries: Schema.Finite,
    week_ms: Schema.Finite,
    typical_ms: Schema.Finite
  })
)

const median = (values: readonly number[]) => {
  const sorted = values.toSorted((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)

  return ((sorted[middle] ?? 0) + (sorted[sorted.length - 1 - middle] ?? 0)) / 2
}

/** Seeds a fresh database and prints the medians of the Loop page's three reads as its last line. */
const measured = Effect.suspend(() => {
  let statements = 0

  const database = Layer.merge(
    recordingKitmanDb(() => {
      statements++
    }),
    TasksLive
  ).pipe(Layer.provide(scratchDatabase('loop-runs')))

  const layer = Layer.provideMerge(RunOperationsLive, Layer.provideMerge(ProgramRunStoreLive, database))

  return Effect.gen(function* () {
    yield* seedLoopRunsBenchmark
    const operations = yield* RunOperations

    const timed = (name: keyof typeof loopPageReads) =>
      Effect.gen(function* () {
        const before = statements
        const startedAt = performance.now()
        yield* operations.list(loopPageReads[name])

        return { ms: performance.now() - startedAt, queries: statements - before }
      })

    // One round reads all three, so a slow spell on the machine falls on each of them.
    const round = Effect.all({ recent: timed('recent'), week: timed('week'), typical: timed('typical') })

    yield* Effect.replicateEffect(round, warmupRounds, { discard: true })
    const rounds = yield* Effect.replicateEffect(round, timedRounds)

    yield* Console.log(
      yield* Schema.encodeEffect(Metrics)({
        recent_ms: median(rounds.map(({ recent }) => recent.ms)),
        recent_queries: Math.max(...rounds.map(({ recent }) => recent.queries)),
        week_ms: median(rounds.map(({ week }) => week.ms)),
        typical_ms: median(rounds.map(({ typical }) => typical.ms))
      })
    )
  }).pipe(Effect.provideService(TeamReader, { person: 'ada' }), Effect.provide(layer))
})

/** Runs this file again against a Postgres of its own, as the test database's URL is read when its module loads. */
const inOwnPostgres = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const postgres = yield* dockerCheckPostgres('benchmark-loop-runs', String(process.pid))('loop-runs')

  const child = yield* spawner.spawn(
    ChildProcess.make(process.execPath, ['--no-env-file', import.meta.path], {
      env: { POSTGRES_URL: checkPostgresUrl(postgres, '127.0.0.1', postgres.hostPort) },
      extendEnv: true,
      stdout: 'inherit',
      stderr: 'inherit'
    })
  )

  const exitCode = yield* child.exitCode

  if (exitCode !== 0) return yield* Effect.die(`The benchmark exited with ${exitCode}`)
})

BunRuntime.runMain(
  (testPostgresUrl === undefined ? inOwnPostgres : measured).pipe(Effect.scoped, Effect.provide(BunServices.layer))
)
