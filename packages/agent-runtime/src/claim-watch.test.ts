import { describe, expect, it } from '@effect/vitest'
import type { WorkUnit, WorkUnitClaimResult } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { TestClock } from 'effect/testing'
import { claimWatch, type ClaimWatch } from './claim-watch'
import type { ClaimOptions } from './runner-replica'

// SAFETY: a partial WorkUnit fixture; the watch reads only whether a claim was granted one.
const granted: WorkUnitClaimResult = { workUnit: { id: 'work-1' } as WorkUnit }

const advance = (millis: number) => TestClock.testClockWith(clock => clock.adjust(millis))

/** A watch over a replica whose work signals the test counts, and the codes of its Problems. */
const watched = () => {
  let signalled = 0
  const claims = claimWatch(Effect.sync(() => signalled))

  return {
    claims,
    signal: Effect.sync(() => void (signalled += 1)),
    codes: Effect.map(claims.problems, problems => problems.map(problem => problem.code))
  }
}

/** Asks once a minute for `minutes`, as a slot does while no answer comes. */
const unanswered = (claims: ClaimWatch, minutes: number, options?: ClaimOptions) =>
  Effect.gen(function* () {
    for (let minute = 0; minute < minutes; minute++) {
      yield* Effect.forkChild(claims.watch(options, Effect.never))
      yield* advance(60_000)
    }
  })

describe('claimWatch', () => {
  it.effect('reports stalled claims while signalled work waits and claims stay unanswered, until one is granted', () =>
    Effect.gen(function* () {
      const { claims, signal, codes } = watched()
      yield* signal
      yield* unanswered(claims, 2)
      yield* Effect.forkChild(claims.watch(undefined, Effect.never))
      yield* advance(50_000)

      expect(yield* codes).toEqual([])

      yield* advance(20_000)

      expect(yield* codes).toEqual(['claims_stalled'])

      yield* claims.watch(undefined, Effect.succeed(granted))

      expect(yield* codes).toEqual([])
    }).pipe(Effect.provide(TestClock.layer()))
  )

  it.effect('reports claims unanswered after a granted one, though no new work was signalled', () =>
    Effect.gen(function* () {
      const { claims, signal, codes } = watched()
      yield* signal
      yield* claims.watch(undefined, Effect.succeed(granted))
      yield* claims.watch(undefined, Effect.succeed(granted))
      yield* unanswered(claims, 3)

      expect(yield* codes).toEqual(['claims_stalled'])
    }).pipe(Effect.provide(TestClock.layer()))
  )

  it.effect('reports nothing while claims keep being granted', () =>
    Effect.gen(function* () {
      const { claims, signal, codes } = watched()
      yield* signal

      for (let minute = 0; minute < 10; minute++) {
        yield* claims.watch(undefined, Effect.succeed(granted))
        yield* advance(60_000)
      }

      expect(yield* codes).toEqual([])
    }).pipe(Effect.provide(TestClock.layer()))
  )

  it.effect('reports unanswered claims for Verifications beside claims for other work that find none', () =>
    Effect.gen(function* () {
      const { claims, signal, codes } = watched()
      yield* signal

      for (let minute = 0; minute < 3; minute++) {
        yield* claims.watch({ takesVerifications: false }, Effect.succeed({}))
        yield* claims.watch({ heldOnly: true }, Effect.succeed({}))
        yield* unanswered(claims, 1)
      }

      expect(yield* codes).toEqual(['claims_stalled'])

      yield* claims.watch(undefined, Effect.succeed({}))

      expect(yield* codes).toEqual([])
    }).pipe(Effect.provide(TestClock.layer()))
  )

  it.effect('reports unanswered claims for a slot beside resolve claims that find none, and the other way round', () =>
    Effect.gen(function* () {
      const resolve = { resolveOnly: true, takesVerifications: false, takesAgentSteps: false }

      for (const [stuck, answered] of [
        [undefined, resolve],
        [resolve, undefined]
      ]) {
        const { claims, signal, codes } = watched()
        yield* signal

        for (let minute = 0; minute < 3; minute++) {
          yield* claims.watch(answered, Effect.succeed({}))
          yield* unanswered(claims, 1, stuck)
        }

        expect(yield* codes).toEqual(['claims_stalled'])
      }
    }).pipe(Effect.provide(TestClock.layer()))
  )

  it.effect('reports nothing for a Verification no claim may take, as while every permit is held', () =>
    Effect.gen(function* () {
      const { claims, signal, codes } = watched()
      yield* signal

      for (let minute = 0; minute < 10; minute++) {
        yield* claims.watch({ takesVerifications: false }, Effect.succeed({}))
        yield* advance(60_000)
      }

      expect(yield* codes).toEqual([])
    }).pipe(Effect.provide(TestClock.layer()))
  )

  it.effect('reports nothing while claims are answered with no work, however long', () =>
    Effect.gen(function* () {
      const { claims, signal, codes } = watched()
      yield* signal

      for (let minute = 0; minute < 10; minute++) {
        yield* claims.watch(undefined, Effect.succeed({}))
        yield* advance(60_000)
      }

      expect(yield* codes).toEqual([])
    }).pipe(Effect.provide(TestClock.layer()))
  )

  it.effect('reports nothing for an unanswered claim when no work was signalled', () =>
    Effect.gen(function* () {
      const { claims, codes } = watched()
      yield* unanswered(claims, 10)

      expect(yield* codes).toEqual([])
    }).pipe(Effect.provide(TestClock.layer()))
  )

  it.effect('reports a replica Kitman keeps counting as full, even with each claim answered', () =>
    Effect.gen(function* () {
      const { claims, codes } = watched()

      for (let minute = 0; minute < 4; minute++) {
        yield* claims.watch(undefined, Effect.succeed({ replicaFull: true }))
        yield* advance(60_000)
      }

      const problems = yield* claims.problems

      expect(problems.map(problem => problem.code)).toEqual(['claims_stalled'])
      expect(problems[0]?.message).toContain('counted every slot of this Runner as taken')

      yield* claims.watch(undefined, Effect.succeed({}))

      expect(yield* codes).toEqual([])
    }).pipe(Effect.provide(TestClock.layer()))
  )

  it.effect('stops reporting once no slot looks for work', () =>
    Effect.gen(function* () {
      const { claims, signal, codes } = watched()
      yield* signal

      for (let minute = 0; minute < 4; minute++) {
        yield* claims.watch(undefined, Effect.fail('unreachable')).pipe(Effect.ignore)
        yield* advance(60_000)
      }

      expect(yield* codes).toEqual(['claims_stalled'])

      // Every slot is busy now, or the slot that looked was retired: none asks.
      yield* advance(120_000)

      expect(yield* codes).toEqual([])
    }).pipe(Effect.provide(TestClock.layer()))
  )

  it.effect('takes a signal an answered claim accounted for as no longer waiting', () =>
    Effect.gen(function* () {
      const { claims, signal, codes } = watched()
      yield* signal
      yield* claims.watch(undefined, Effect.succeed({}))
      yield* signal
      yield* unanswered(claims, 2)
      yield* claims.watch(undefined, Effect.succeed({}))
      yield* unanswered(claims, 10)

      expect(yield* codes).toEqual([])
    }).pipe(Effect.provide(TestClock.layer()))
  )
})
