import { describe, expect, it } from '@effect/vitest'
import type { WorkUnit, WorkUnitClaimResult } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { TestClock } from 'effect/testing'
import { claimWatch, type ClaimWatch } from './claim-watch'
import type { ClaimOptions } from './runner-replica'

// SAFETY: a partial WorkUnit fixture; the watch reads only whether a claim was granted one.
const granted: WorkUnitClaimResult = { workUnit: { id: 'work-1' } as WorkUnit }

const advance = (millis: number) => TestClock.testClockWith(clock => clock.adjust(millis))

const io: ClaimOptions = { pool: 'io' }

const compute: ClaimOptions = { pool: 'compute' }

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
const unanswered = (claims: ClaimWatch, minutes: number, options: ClaimOptions = io) =>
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
      yield* Effect.forkChild(claims.watch(io, Effect.never))
      yield* advance(50_000)

      expect(yield* codes).toEqual([])

      yield* advance(20_000)

      expect(yield* codes).toEqual(['claims_stalled'])

      yield* claims.watch(io, Effect.succeed(granted))

      expect(yield* codes).toEqual([])
    }).pipe(Effect.provide(TestClock.layer()))
  )

  it.effect('reports claims unanswered after a granted one, though no new work was signalled', () =>
    Effect.gen(function* () {
      const { claims, signal, codes } = watched()
      yield* signal
      yield* claims.watch(io, Effect.succeed(granted))
      yield* claims.watch(io, Effect.succeed(granted))
      yield* unanswered(claims, 3)

      expect(yield* codes).toEqual(['claims_stalled'])
    }).pipe(Effect.provide(TestClock.layer()))
  )

  it.effect('reports nothing while claims keep being granted', () =>
    Effect.gen(function* () {
      const { claims, signal, codes } = watched()
      yield* signal

      for (let minute = 0; minute < 10; minute++) {
        yield* claims.watch(io, Effect.succeed(granted))
        yield* advance(60_000)
      }

      expect(yield* codes).toEqual([])
    }).pipe(Effect.provide(TestClock.layer()))
  )

  it.effect('reports unanswered compute claims beside io claims that find none', () =>
    Effect.gen(function* () {
      const { claims, signal, codes } = watched()
      yield* signal

      for (let minute = 0; minute < 3; minute++) {
        yield* claims.watch(io, Effect.succeed({}))
        yield* claims.watch({ ...compute, heldOnly: true }, Effect.succeed({}))
        yield* unanswered(claims, 1, compute)
      }

      expect(yield* codes).toEqual(['claims_stalled'])

      yield* claims.watch(compute, Effect.succeed({}))

      expect(yield* codes).toEqual([])
    }).pipe(Effect.provide(TestClock.layer()))
  )

  it.effect('reports unanswered compute claims beside claims for shipping work alone that find none', () =>
    Effect.gen(function* () {
      const { claims, signal, codes } = watched()
      yield* signal

      for (let minute = 0; minute < 3; minute++) {
        yield* claims.watch({ ...compute, shippingOnly: true }, Effect.succeed({}))
        yield* unanswered(claims, 1, compute)
      }

      expect(yield* codes).toEqual(['claims_stalled'])
    }).pipe(Effect.provide(TestClock.layer()))
  )

  it.effect(
    'reports unanswered claims for a slot beside resolve or deploy claims that find none, and the other way round',
    () =>
      Effect.gen(function* () {
        const resolve: ClaimOptions = { pool: 'io', resolveOnly: true }
        const deploy: ClaimOptions = { pool: 'io', deployOnly: true }
        const unnamedDeploy: ClaimOptions = { pool: 'io', unnamedDeployOnly: true }

        for (const [stuck, answered] of [
          [io, resolve],
          [resolve, io],
          [io, deploy],
          [deploy, io],
          [io, unnamedDeploy],
          [unnamedDeploy, io],
          [deploy, unnamedDeploy],
          [unnamedDeploy, deploy]
        ] as const) {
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

  it.effect('reports nothing for compute work no claim asks for, as while every permit is held', () =>
    Effect.gen(function* () {
      const { claims, signal, codes } = watched()
      yield* signal

      for (let minute = 0; minute < 10; minute++) {
        yield* claims.watch(io, Effect.succeed({}))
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
        yield* claims.watch(io, Effect.succeed({}))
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
        yield* claims.watch(io, Effect.succeed({ replicaFull: true }))
        yield* advance(60_000)
      }

      const problems = yield* claims.problems

      expect(problems.map(problem => problem.code)).toEqual(['claims_stalled'])
      expect(problems[0]?.message).toContain('counted every slot of this Runner as taken')

      yield* claims.watch(io, Effect.succeed({}))

      expect(yield* codes).toEqual([])
    }).pipe(Effect.provide(TestClock.layer()))
  )

  it.effect('stops reporting once no slot looks for work', () =>
    Effect.gen(function* () {
      const { claims, signal, codes } = watched()
      yield* signal

      for (let minute = 0; minute < 4; minute++) {
        yield* claims.watch(io, Effect.fail('unreachable')).pipe(Effect.ignore)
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
      yield* claims.watch(io, Effect.succeed({}))
      yield* signal
      yield* unanswered(claims, 2)
      yield* claims.watch(io, Effect.succeed({}))
      yield* unanswered(claims, 10)

      expect(yield* codes).toEqual([])
    }).pipe(Effect.provide(TestClock.layer()))
  )
})
