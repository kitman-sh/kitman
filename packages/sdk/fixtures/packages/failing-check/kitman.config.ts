import { defineKit, defineLoop, StepFailed } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

const broken = defineLoop({
  id: 'broken',
  title: 'Broken',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  agents: {},
  checkout: 'none',
  capabilities: [],
  run: () => Effect.fail(new StepFailed({ step: 'work', reason: 'it always breaks' })),
  checks: [{ name: 'runs', script: { input: {} } }]
})

export default defineKit({ loops: [broken] })
