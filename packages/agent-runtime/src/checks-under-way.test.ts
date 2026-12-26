import { describe, expect, it } from '@effect/vitest'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import { TestClock } from 'effect/testing'
import { checksRunningOf, makeChecksUnderWay, preparing } from './checks-under-way'

const minutes = (count: number) => TestClock.testClockWith(clock => clock.adjust(count * 60_000))

describe('checks under way', () => {
  it.effect('counts a Work Unit’s check processes until each ends, however it ends', () =>
    Effect.gen(function* () {
      const checks = makeChecksUnderWay()
      const firstEnds = yield* Deferred.make<void>()

      yield* checks.watching('work-1')(
        Effect.gen(function* () {
          const first = yield* Effect.forkChild(checks.running(Deferred.await(firstEnds)), { startImmediately: true })
          const second = yield* Effect.forkChild(checks.running(Effect.never), { startImmediately: true })

          expect(yield* checks.state('work-1')).toBe('running')
          expect(yield* checks.state('work-2')).toBe('unwatched')

          yield* Deferred.succeed(firstEnds, undefined)
          yield* Fiber.join(first)
          expect(yield* checks.state('work-1')).toBe('running')

          yield* Fiber.interrupt(second)
          expect(yield* checks.state('work-1')).toBe('idle')

          yield* Effect.exit(checks.running(Effect.fail('exited 1')))
          expect(yield* checks.state('work-1')).toBe('idle')
        })
      )

      expect(yield* checks.state('work-1')).toBe('unwatched')
    }).pipe(Effect.provide(TestClock.layer()))
  )

  it.effect(
    'takes a Work Unit as stalled once it runs no check for longer than the idle limit, before or after one',
    () =>
      Effect.gen(function* () {
        const checks = makeChecksUnderWay({ idleLimit: '5 minutes' })
        const checkEnds = yield* Deferred.make<void>()

        const execution = yield* Effect.forkChild(
          checks
            .watching('work-1')(Effect.andThen(checks.running(Deferred.await(checkEnds)), Effect.never))
            .pipe(Effect.delay('4 minutes')),
          { startImmediately: true }
        )

        yield* Effect.forkChild(checks.watching('work-2')(Effect.never), { startImmediately: true })

        yield* minutes(5)
        expect(yield* checks.state('work-1')).toBe('running')
        expect(yield* checks.state('work-2')).toBe('idle')

        // Hung before its first check.
        yield* minutes(1)
        expect(yield* checks.state('work-2')).toBe('stalled')

        // Hung after its last check, however long the check itself ran.
        yield* minutes(30)
        expect(yield* checks.state('work-1')).toBe('running')
        yield* Deferred.succeed(checkEnds, undefined)
        yield* minutes(5)
        expect(yield* checks.state('work-1')).toBe('idle')
        yield* minutes(1)
        expect(yield* checks.state('work-1')).toBe('stalled')

        yield* Fiber.interrupt(execution)
      }).pipe(Effect.provide(TestClock.layer()))
  )

  it.effect('never takes preparing that outlasts the idle limit as stalled, and starts the idle time at its end', () =>
    Effect.gen(function* () {
      const checks = makeChecksUnderWay({ idleLimit: '5 minutes' })
      const pulled = yield* Deferred.make<void>()

      const execution = yield* Effect.forkChild(
        checks.watching('work-1')(Effect.andThen(preparing(Deferred.await(pulled)), Effect.never)),
        { startImmediately: true }
      )

      yield* minutes(25)
      expect(yield* checks.state('work-1')).toBe('preparing')

      yield* Deferred.succeed(pulled, undefined)
      yield* minutes(5)
      expect(yield* checks.state('work-1')).toBe('idle')
      yield* minutes(1)
      expect(yield* checks.state('work-1')).toBe('stalled')

      yield* Fiber.interrupt(execution)

      // Outside a watched attempt, as in an agent Step, preparing just runs.
      expect(yield* preparing(Effect.succeed('cloned'))).toBe('cloned')
      expect(yield* checks.running(Effect.succeed('ran'))).toBe('ran')
    }).pipe(Effect.provide(TestClock.layer()))
  )

  it.effect('keeps the attempt that replaced an abandoned one whole while the abandoned one unwinds', () =>
    Effect.gen(function* () {
      const checks = makeChecksUnderWay({ idleLimit: '5 minutes' })
      const abandonedCheckEnds = yield* Deferred.make<void>()
      const abandonedEnds = yield* Deferred.make<void>()

      const abandoned = yield* Effect.forkChild(
        checks.watching('work-1')(
          Effect.andThen(checks.running(Deferred.await(abandonedCheckEnds)), Deferred.await(abandonedEnds))
        ),
        { startImmediately: true }
      )

      const replacing = yield* Effect.forkChild(checks.watching('work-1')(checks.running(Effect.never)), {
        startImmediately: true
      })

      expect(yield* checks.state('work-1')).toBe('running')

      // The abandoned attempt's check ends: the replacing attempt's still runs.
      yield* Deferred.succeed(abandonedCheckEnds, undefined)
      yield* minutes(6)
      expect(yield* checks.state('work-1')).toBe('running')

      // The abandoned attempt returns: the replacing attempt is still watched.
      yield* Deferred.succeed(abandonedEnds, undefined)
      yield* Fiber.join(abandoned)
      expect(yield* checks.state('work-1')).toBe('running')

      yield* Fiber.interrupt(replacing)
      expect(yield* checks.state('work-1')).toBe('unwatched')
    }).pipe(Effect.provide(TestClock.layer()))
  )

  it.effect(
    'reads afresh on each ask whether a running check has its process, and an unwatched Work Unit as running',
    () =>
      Effect.gen(function* () {
        const checks = makeChecksUnderWay({ idleLimit: '5 minutes' })
        let processes = true
        let asked = 0

        const checksRunning = checksRunningOf(checks, () => {
          asked += 1

          return Effect.succeed(processes)
        })

        const probe = checksRunning('work-1')
        expect(yield* probe).toBe(true)
        expect(asked).toBe(0)

        yield* Effect.forkChild(checks.watching('work-1')(checks.running(Effect.never)), {
          startImmediately: true
        })

        expect(yield* probe).toBe(true)
        processes = false
        expect(yield* probe).toBe(false)
        expect(asked).toBe(2)
      }).pipe(Effect.provide(TestClock.layer()))
  )

  it.effect('takes a preparing Work Unit as running without asking for its processes', () =>
    Effect.gen(function* () {
      const checks = makeChecksUnderWay({ idleLimit: '5 minutes' })
      let asked = 0

      const checksRunning = checksRunningOf(checks, () => {
        asked += 1

        return Effect.succeed(false)
      })

      yield* Effect.forkChild(checks.watching('work-1')(preparing(Effect.never)), { startImmediately: true })
      yield* minutes(30)

      expect(yield* checksRunning('work-1')).toBe(true)
      expect(asked).toBe(0)
    }).pipe(Effect.provide(TestClock.layer()))
  )
})
