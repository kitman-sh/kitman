import { expect, test } from 'bun:test'
import { testLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import ship from './ship'

test('waits when the person answers first', async () => {
  const run = await Effect.runPromise(
    testLoop(ship, {
      input: { tag: '1.2.0', changeRequestId: 'cr-1' },
      first: { gate: 'answered' },
      answers: { ship: 'Wait' }
    })
  )

  expect(run.result).toEqual(Exit.succeed({ status: 'waiting' }))
  expect(run.stopped.map(stopped => stopped.step)).toEqual(['approved'])
})
