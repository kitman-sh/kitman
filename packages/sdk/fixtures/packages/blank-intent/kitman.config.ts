import { defineKit, defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

const release = defineLoop({
  id: 'release',
  title: 'Release',
  intent: { goal: ' ' },
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  agents: {},
  checkout: 'none',
  run: () => Effect.succeed({})
})

export default defineKit({ loops: [release] })
