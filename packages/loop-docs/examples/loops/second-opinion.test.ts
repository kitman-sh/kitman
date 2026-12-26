// #region test
import { expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { testLoop } from '@kitman-sh/sdk/loop'
import secondOpinion from './second-opinion'

test('merges when you say so', async () => {
  const run = await Effect.runPromise(
    testLoop(secondOpinion, {
      input: { ticket: 'ENG-142' },
      outputs: {
        fix: { summary: 'Guarded the empty list.' },
        review: { approve: true, why: 'Small, and tested.' }
      },
      answers: { approve: 'Merge' }
    })
  )

  expect(run.result).toEqual(Exit.succeed({ merge: true, summary: 'Guarded the empty list.' }))
})
// #endregion
