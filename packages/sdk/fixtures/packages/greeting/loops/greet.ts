import { defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Activity } from 'effect/workflow'
import { shout } from 'shout'

export default defineLoop({
  id: 'greet',
  title: 'Greet',
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.Struct({ greeting: Schema.String, mode: Schema.String }),
  agents: { writer: 'writer' },
  checkout: 'none',
  capabilities: [],
  run: ({ name }) =>
    Effect.map(
      Activity.make({ name: 'shout', success: Schema.String, execute: Effect.sync(() => shout(`hello ${name}`)) }),
      // oxlint-disable-next-line effecttsgo/process-env -- The fixture tests Bun's substitution of this exact expression.
      greeting => ({ greeting, mode: process.env.NODE_ENV ?? 'unset' })
    ),
  checks: [{ name: 'greets', script: { input: { name: 'ada' } } }]
})
