import { ask, defineKit, defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

const asker = defineLoop({
  id: 'asker',
  title: 'Asker',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  agents: {},
  checkout: 'none',
  capabilities: ['ask'],
  run: () =>
    Effect.gen(function* () {
      yield* ask('q', {
        prompt: 'First?',
        freeText: true,
        informationOnly: true,
        recommendationReason: 'Only you know.'
      })
      yield* ask('q', {
        prompt: 'Again?',
        freeText: true,
        informationOnly: true,
        recommendationReason: 'Only you know.'
      })

      return {}
    }),
  checks: [{ name: 'asks', script: { input: {}, answers: { q: 'yes' } } }]
})

export default defineKit({ loops: [asker] })
