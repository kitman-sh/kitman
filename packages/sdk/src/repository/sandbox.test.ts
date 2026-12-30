import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { EvaluationTime, runInSandbox } from './sandbox'

describe('runInSandbox', () => {
  it.effect('says the time is over also when that ends before the config itself starts', () =>
    Effect.gen(function* () {
      const module = { source: 'export default {}', imports: new Map<string, string>() }

      // The test clock starts in 1970, so the limit has passed when QuickJS first asks.
      const outcome = yield* runInSandbox(new Map([['kitman.config.ts', module]]), 'kitman.config.ts').pipe(
        Effect.provideService(EvaluationTime, { limitMs: 1_000 })
      )

      expect(outcome).toEqual({ refused: 'it did not finish within a second' })
    })
  )
})
