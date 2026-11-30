import { defineLoop, step } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

export const green = step('green', { payload: {}, run: () => Effect.void })

export default defineLoop({
  id: 'shared',
  title: 'Shared 1.1.0',
  input: Schema.Struct({}),
  output: Schema.Struct({ by: Schema.String }),
  agents: {},
  checkout: 'none',
  capabilities: [],
  run: () => Effect.succeed({ by: 'Shared 1.1.0' })
})
