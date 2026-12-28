import { describe, expect, it } from '@effect/vitest'
import { inOneGo, type Turns } from '@kitman/core/turns'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import { takingTurns } from './taking-turns'

const turnMillis = 5

const turnsOf = function* (count: number): Turns<string> {
  for (let turn = 0; turn < count; turn += 1) {
    const until = performance.now() + turnMillis

    while (performance.now() < until);
    yield
  }

  return 'done'
}

describe('takingTurns', () => {
  it.live('gives what the work gives, and lets a request that came in meanwhile be answered before it is done', () =>
    Effect.gen(function* () {
      const finished: string[] = []

      const long = takingTurns(() => turnsOf(20)).pipe(Effect.tap(result => Effect.sync(() => finished.push(result))))

      const request = Effect.andThen(
        Effect.yieldNow,
        Effect.sync(() => finished.push('answered'))
      )

      yield* Effect.all([long, request], { concurrency: 'unbounded' })

      expect(finished).toEqual(['answered', 'done'])
    })
  )

  it.live('lets other requests go first between the turns of work side by side', () =>
    Effect.gen(function* () {
      const happened: string[] = []

      const told = (name: string) =>
        takingTurns(function* (): Turns<void> {
          for (let turn = 0; turn < 8; turn += 1) {
            inOneGo(turnsOf(1))
            happened.push(name)
            yield
          }
        })

      const answering = yield* Effect.forkChild(
        Effect.forever(
          Effect.andThen(
            Effect.yieldNow,
            Effect.sync(() => happened.push('answered'))
          )
        )
      )

      yield* Effect.forEach(['a', 'b', 'c'], told, { concurrency: 'unbounded' })
      yield* Fiber.interrupt(answering)

      const between = happened
        .join(' ')
        .split('answered')
        .map(names => new Set(names.split(' ').filter(name => name !== '')).size)

      expect(happened.filter(name => name !== 'answered')).toHaveLength(24)
      expect(Math.max(...between)).toBe(1)
    })
  )
})
