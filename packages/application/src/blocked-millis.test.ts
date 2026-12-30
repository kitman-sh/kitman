import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { blockedMillisDuring, processorMillis } from './pm-runs.test-support'

/** Computes for `millis` of processor time, and lets nothing else run. */
const compute = (millis: number) =>
  Effect.sync(() => {
    const start = processorMillis()

    while (processorMillis() - start < millis);
  })

describe('how long work blocks the main thread', () => {
  it.live('counts what it computes without a break', () =>
    Effect.gen(function* () {
      const { blocked } = yield* blockedMillisDuring(Effect.andThen(Effect.sleep('50 millis'), compute(500)))

      expect(blocked).toBeGreaterThan(400)
    })
  )

  it.live('counts neither short turns nor a wait for a processor', () =>
    Effect.gen(function* () {
      const { blocked } = yield* blockedMillisDuring(
        Effect.gen(function* () {
          yield* Effect.sleep('50 millis')
          yield* Effect.forEach(Array.from({ length: 20 }), () => Effect.andThen(compute(20), Effect.sleep('1 millis')))
          // The thread stands still without computing, as when other processes have every processor.
          yield* Effect.sync(() => Bun.sleepSync(500))
        })
      )

      expect(blocked).toBe(0)
    })
  )
})
