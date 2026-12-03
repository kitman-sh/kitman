import { ask, defineKit, defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

const review = defineLoop({
  id: 'review',
  title: 'Review',
  input: Schema.Struct({}),
  output: Schema.Boolean,
  agents: {},
  checkout: 'none',
  capabilities: ['ask'],
  run: () =>
    Effect.gen(function* () {
      const answer = yield* ask('review', {
        prompt: 'Approve it?',
        freeText: true,
        recommended: 'Approve',
        recommendationReason: 'It reads right.'
      })

      return answer.text.trim().toLowerCase() === 'approve'
    })
})

export default defineKit({ loops: [review] })
