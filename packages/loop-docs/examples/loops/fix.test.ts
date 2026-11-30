// #region test
import { expect, test } from 'bun:test'
import { testLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import fix, { checked, ChecksFailed, Fixed, fixed } from './fix'

test('reports the checks that failed after the fix', async () => {
  const run = await Effect.runPromise(
    testLoop(fix, {
      input: { ticket: 'KIT-1' },
      steps: {
        fixed: fixed.succeeded(new Fixed({ summary: 'Guarded the empty list.' })),
        checked: checked.failed(new ChecksFailed({ failed: ['unit-tests'] }))
      }
    })
  )

  expect(run.result).toEqual(Exit.succeed({ status: 'red', summary: 'Failed: unit-tests' }))
})
// #endregion

test('runs the agent inside a Step that is not scripted', async () => {
  const run = await Effect.runPromise(
    testLoop(fix, {
      input: { ticket: 'KIT-1' },
      outputs: { 'fixed/fix': { fixed: true, summary: 'Guarded the empty list.' } }
    })
  )

  expect(run.result).toEqual(
    Exit.succeed({ status: 'fixed', summary: 'Guarded the empty list. Checks passed at head.' })
  )
})
