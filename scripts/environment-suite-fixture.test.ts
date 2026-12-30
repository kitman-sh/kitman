// Stands in for the environment suite in test-environments.test.ts, which alone runs it.
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import { expect, it } from 'vitest'

const ending = Effect.runSync(Config.String('FIXTURE_CASE'))

const workers = Effect.runSync(Config.String('VITEST_MAX_WORKERS').pipe(Config.withDefault('')))

/** What Vitest was to be given as its workers, when the case says so. */
const workersMeant = Effect.runSync(Config.String('FIXTURE_WORKERS').pipe(Config.withDefault(workers)))

it('passes', () => {
  expect(ending).not.toBe('')
  expect(workers).toBe(workersMeant)
})

it.skipIf(ending === 'skips')('ends as it is told', () => {
  expect(ending).toBe('passes')
})
