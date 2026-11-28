import { defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

export default defineLoop({
  id: 'triage',
  title: 'Triage by npm-research-kit',
  input: Schema.Struct({}),
  output: Schema.Struct({ by: Schema.String }),
  agents: {},
  checkout: 'none',
  capabilities: [],
  run: () => Effect.succeed({ by: 'Triage by npm-research-kit' })
})
