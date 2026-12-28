import type { Turns } from '@kitman/core/turns'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Semaphore from 'effect/Semaphore'

/** How long work may keep the API from anything else, such as its health check, before it lets that go first. */
const turnMillis = 10

/** Held for a turn: turns of work side by side would otherwise all run before anything else gets to. */
const mainThread = Semaphore.makeUnsafe(1)

/** Runs `work` on the main thread, and lets other requests go first whenever it has held them up for long enough. */
export const takingTurns = <Result>(work: () => Turns<Result>): Effect.Effect<Result> =>
  Effect.gen(function* () {
    const turns = work()

    const turn = Effect.gen(function* () {
      yield* Effect.yieldNow
      const until = (yield* Clock.currentTimeMillis) + turnMillis

      do {
        const { done, value } = turns.next()

        if (done === true) return Option.some(value)
      } while ((yield* Clock.currentTimeMillis) < until)

      return Option.none<Result>()
    })

    while (true) {
      const result = yield* mainThread.withPermits(1)(turn)

      if (Option.isSome(result)) return result.value
    }
  })
