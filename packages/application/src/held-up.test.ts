import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { heldUpDuring, heldUpLimit, processorMillis, referenceMillis } from './pm-runs.test-support'

/** Computes for `millis` of processor time, and lets nothing else run. */
const compute = (millis: number) =>
  Effect.sync(() => {
    const start = processorMillis()

    while (processorMillis() - start < millis);
  })

describe('how long work holds up the main thread in one go', () => {
  it.live('is over the limit for four times what it allows, also as the speed of the machine changes', () =>
    Effect.gen(function* () {
      const { heldUp } = yield* heldUpDuring(
        Effect.andThen(Effect.sleep('50 millis'), compute(4 * heldUpLimit * referenceMillis()))
      )

      expect(heldUp).toBeGreaterThan(heldUpLimit)
    })
  )

  it.live('adds up neither turns nor a wait for a processor', () =>
    Effect.gen(function* () {
      const turn = referenceMillis()

      const { heldUp } = yield* heldUpDuring(
        Effect.gen(function* () {
          yield* Effect.sleep('50 millis')
          yield* Effect.forEach(Array.from({ length: 20 }), () =>
            Effect.andThen(compute(turn), Effect.sleep('1 millis'))
          )
          // The thread stands still without computing, as when other processes have every processor.
          yield* Effect.sync(() => Bun.sleepSync(20 * turn))
        })
      )

      expect(heldUp).toBeLessThan(heldUpLimit)
    })
  )
})
