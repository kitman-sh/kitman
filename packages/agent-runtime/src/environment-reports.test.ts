import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import type { ReportedUnclaimedEnvironment } from '@kitman/core'
import { toIso } from '@kitman/core/time'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import * as Scope from 'effect/Scope'
import { TestClock } from 'effect/testing'
import { makeEnvironmentReports } from './environment-reports'

class KitmanAway extends Data.TaggedError('KitmanAway')<{ readonly message: string }> {}

const preparation = { kind: 'preparation', repoBindingId: 'repo-1' } as const

const minute = 60_000

/** A machine whose Runner may be started more than once, with the Kitman and the Engine a test sets. */
const machine = Effect.gen(function* () {
  const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'kitman-reports-' })
  const taken: ReportedUnclaimedEnvironment[] = []
  const kitman = { isAway: false, asked: 0 }
  const engine = { runs: new Set<string>() }

  const start = (isAlone: () => boolean = () => true) =>
    makeEnvironmentReports({
      directory,
      isAlone,
      running: Effect.sync(() => [...engine.runs]),
      report: reported =>
        Effect.suspend(() => {
          kitman.asked += 1

          if (kitman.isAway) return Effect.fail(new KitmanAway({ message: 'it is away' }))
          taken.push(reported)

          return Effect.void
        })
    })

  /** Moves the test clock on until `done`: what is kept goes through real files. */
  const until = (done: () => boolean) =>
    TestClock.adjust('1 second').pipe(
      Effect.andThen(TestClock.withLive(Effect.sleep('5 millis'))),
      Effect.andThen(Effect.sync(done)),
      Effect.repeat({ until: isDone => isDone, schedule: Schedule.recurs(1000) })
    )

  return { directory, start, taken, kitman, engine, until, states: () => taken.map(({ state }) => state) }
})

const onMachine = <A, E>(
  test: (
    here: Effect.Success<typeof machine>
  ) => Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope | BunServices.BunServices>
) => Effect.flatMap(machine, test).pipe(Effect.scoped, Effect.provide(BunServices.layer))

describe('What a Runner reports of an Environment without a claim', () => {
  it.effect('is when it was wanted, started and ended, under one id', () =>
    onMachine(({ start, taken, until }) =>
      Effect.gen(function* () {
        const reports = yield* start()
        const work = { kind: 'after_merge', repoBindingId: 'repo-1', workUnitId: 'step-1' } as const
        yield* TestClock.setTime(minute)

        yield* Effect.gen(function* () {
          const wanted = yield* reports.want(work)
          yield* TestClock.setTime(2 * minute)
          yield* wanted.started('vm-1')
          yield* TestClock.setTime(3 * minute)
        }).pipe(Effect.scoped)
        yield* until(() => taken.length === 3)

        const id = taken[0]?.id
        expect(taken).toEqual([
          { ...work, id, state: 'wanted', at: toIso(minute) },
          { ...work, id, state: 'started', environment: 'vm-1', at: toIso(2 * minute) },
          { ...work, id, state: 'ended', at: toIso(3 * minute) }
        ])
      })
    )
  )

  it.effect('is that it ended when it was given up while it was wanted, and once', () =>
    onMachine(({ start, states, until }) =>
      Effect.gen(function* () {
        const reports = yield* start()

        yield* Effect.scoped(Effect.flatMap(reports.want(preparation), wanted => wanted.ended))
        yield* until(() => states().length >= 2)
        yield* TestClock.adjust('1 minute')

        expect(states()).toEqual(['wanted', 'ended'])
      })
    )
  )

  it.effect('reaches Kitman once it answers again, each state once, in order and with its own time', () =>
    onMachine(({ start, taken, kitman, until }) =>
      Effect.gen(function* () {
        const reports = yield* start()
        kitman.isAway = true
        yield* TestClock.setTime(minute)

        yield* Effect.scoped(
          Effect.gen(function* () {
            const wanted = yield* reports.want(preparation)
            yield* TestClock.setTime(2 * minute)
            yield* wanted.started('vm-1')
            yield* TestClock.setTime(3 * minute)
          })
        )
        yield* until(() => kitman.asked >= 2)
        expect(taken).toEqual([])

        kitman.isAway = false
        yield* until(() => taken.length >= 3)
        yield* TestClock.adjust('1 minute')

        expect(taken.map(({ state, at }) => [state, at])).toEqual([
          ['wanted', toIso(minute)],
          ['started', toIso(2 * minute)],
          ['ended', toIso(3 * minute)]
        ])
      })
    )
  )

  it.effect('is sent by the next process when Kitman was away until this one stopped', () =>
    onMachine(({ start, states, kitman, until, directory }) =>
      Effect.gen(function* () {
        kitman.isAway = true
        const first = yield* Scope.make()
        const reports = yield* Scope.provide(start(), first)
        yield* Effect.scoped(reports.want(preparation))
        yield* until(() => kitman.asked >= 1)
        yield* Scope.close(first, Exit.void)

        kitman.isAway = false
        yield* start()
        yield* until(() => states().length >= 2)

        expect(states()).toEqual(['wanted', 'ended'])
        expect(yield* (yield* FileSystem.FileSystem).readDirectory(directory)).toHaveLength(1)
      })
    )
  )

  it.effect('is that it ended, once it is gone, when the process that made it was killed', () =>
    onMachine(({ start, taken, engine, until }) =>
      Effect.gen(function* () {
        // Its scopes stay open: a killed process ends nothing.
        const killed = yield* start()
        yield* killed.want(preparation)
        const running = yield* killed.want(preparation)
        engine.runs.add('vm-1')
        yield* running.started('vm-1')
        yield* until(() => taken.length === 3)
        const [waiting, started] = taken.map(({ id }) => id)

        yield* start()
        yield* until(() => taken.length === 4)
        // The one that never started has no Environment that could be there still.
        expect(taken[3]).toMatchObject({ id: waiting, state: 'ended' })
        yield* TestClock.adjust('1 minute')
        expect(taken).toHaveLength(4)

        engine.runs.delete('vm-1')
        yield* until(() => taken.length === 5)
        expect(taken[4]).toMatchObject({ id: started, state: 'ended' })
      })
    )
  )

  it.effect("leaves another process's to it for as long as that one runs", () =>
    onMachine(({ start, states, until }) =>
      Effect.gen(function* () {
        let isAlone = false
        const older = yield* start(() => false)
        yield* older.want(preparation)
        yield* until(() => states().length === 1)

        yield* start(() => isAlone)
        yield* TestClock.adjust('5 minutes')
        yield* TestClock.withLive(Effect.sleep('20 millis'))
        expect(states()).toEqual(['wanted'])

        isAlone = true
        yield* until(() => states().length === 2)
        expect(states()).toEqual(['wanted', 'ended'])
      })
    )
  )

  it.effect('is dropped once Kitman would no longer keep it', () =>
    onMachine(({ start, taken, kitman, until }) =>
      Effect.gen(function* () {
        kitman.isAway = true
        yield* Effect.scoped(Effect.flatMap(start(), ({ want }) => want(preparation)))
        yield* TestClock.adjust('31 days')
        kitman.isAway = false
        const reports = yield* start()
        yield* Effect.scoped(reports.want({ ...preparation, repoBindingId: 'repo-2' }))
        yield* until(() => taken.length === 2)

        expect(taken.map(({ repoBindingId }) => repoBindingId)).toEqual(['repo-2', 'repo-2'])
      })
    )
  )
})
