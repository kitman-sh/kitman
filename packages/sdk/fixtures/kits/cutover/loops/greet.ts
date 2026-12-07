import { defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

export default defineLoop({
  id: 'greet',
  title: 'Greet',
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.Struct({ by: Schema.String }),
  agents: {},
  checkout: 'none',
  capabilities: [],
  run: input => Effect.succeed({ by: `Hello ${input.name}` })
})
