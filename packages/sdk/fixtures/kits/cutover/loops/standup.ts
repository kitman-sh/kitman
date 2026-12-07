import { defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

export default defineLoop({
  id: 'standup',
  title: 'Standup',
  input: Schema.Struct({ projectId: Schema.String }),
  output: Schema.Struct({ by: Schema.String }),
  agents: {},
  checkout: 'none',
  capabilities: [],
  run: input => Effect.succeed({ by: input.projectId })
})
