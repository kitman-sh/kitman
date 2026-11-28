import { describe, expect, it } from 'vitest'
import { testLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { hello } from './hello.fixture'

describe('hello', () => {
  it('greets, asks, naps and answers with the mood', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const result = yield* testLoop(hello, { input: { name: 'Ada', napSeconds: 0.01 }, answers: { mood: 'good' } })

        expect(result.result).toEqual(Exit.succeed({ greeting: 'Hello, Ada', mood: 'good' }))
        expect(result.activities).toEqual(['greet', 'ask/mood'])
        expect(result.steps).toEqual([{ name: 'mood', kind: 'ask', status: 'succeeded', result: 'good' }])
      })
    ))
})
