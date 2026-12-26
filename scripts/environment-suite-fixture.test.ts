// Stands in for the environment suite in test-environments.test.ts, which alone runs it.
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import { expect, it } from 'vitest'

const ending = Effect.runSync(Config.String('FIXTURE_CASE'))

it('passes', () => {
  expect(ending).not.toBe('')
})

it.skipIf(ending === 'skips')('ends as it is told', () => {
  expect(ending).toBe('passes')
})
