import { ask, defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { gate } from './gate'

const refuse = (): void => {
  throw new Error('run was called')
}

/** Its `run` throws as soon as it is called, so an outline can come only from reading it. */
export default defineLoop({
  id: 'thrower',
  title: 'Thrower',
  input: Schema.Struct({}),
  output: Schema.Struct({ status: Schema.Literals(['approved', 'rejected']) }),
  agents: {},
  checkout: 'none',
  capabilities: ['ask', 'verify'],
  run: () => {
    refuse()

    return Effect.gen(function* () {
      yield* gate('gate')

      const answer = yield* ask('approve', {
        prompt: 'Approve?',
        options: ['Approve', 'Reject'],
        recommended: 'Approve',
        recommendationReason: 'It passed.'
      })

      return { status: answer === 'Approve' ? 'approved' : 'rejected' } as const
    })
  }
})
