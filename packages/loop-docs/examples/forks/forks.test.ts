import { expect, test } from 'bun:test'
import { testLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import fixWithCodemod from './fix-with-codemod'
import tidy from './tidy'

test('the fork fixes with a codemod and keeps the checks', async () => {
  const run = await Effect.runPromise(
    testLoop(fixWithCodemod, {
      input: { ticket: 'KIT-1' },
      outputs: { 'fixed/codemod': { summary: 'Renamed the flag everywhere.' } }
    })
  )

  expect(run.result).toEqual(
    Exit.succeed({ status: 'fixed', summary: 'Renamed the flag everywhere. Checks passed at head.' })
  )
})

test('the Tidy fork runs the shipped Step with its own words', async () => {
  const run = await Effect.runPromise(
    testLoop(tidy, {
      input: { revision: 'abc', words: 'the API' },
      outputs: { 'tidied/tidy': { improved: false, summary: 'Nothing worth it.', claims: [] } }
    })
  )

  expect(run.agentLaunches[0]?.prompt).toContain('the API, outside the generated code')
})
