import { expect, test } from 'bun:test'
import { testLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { checked, ChecksFailed, Fixed, fixed, Passed } from './fix'
import fixUntilGreen from './fix-until-green'

test('fixes again while the checks fail', async () => {
  const run = await Effect.runPromise(
    testLoop(fixUntilGreen, {
      input: { ticket: 'KIT-1' },
      steps: {
        fixed: fixed.succeeded(new Fixed({ summary: 'Fixed' })),
        checked: checked.failed(new ChecksFailed({ failed: ['unit-tests'] })),
        'checked#3': checked.succeeded(new Passed({ revision: 'abc' }))
      }
    })
  )

  expect(run.result).toEqual(Exit.succeed({ status: 'fixed', revision: 'abc' }))
  expect(run.visits.map(visit => visit.name)).toEqual([
    'fixed',
    'checked',
    'fixed#2',
    'checked#2',
    'fixed#3',
    'checked#3'
  ])
})
