import { agent, defineKit, defineLoop } from '@kitman-sh/sdk/loop'
import * as Schema from 'effect/Schema'

const fixer = agent('fixer')

const fix = defineLoop({
  id: 'fix',
  title: 'Fix',
  input: Schema.Struct({}),
  output: Schema.String,
  agents: { implementer: 'implementer' },
  checkout: 'none',
  capabilities: ['agent_work'],
  run: () => fixer('fix', { prompt: 'Fix it.', output: Schema.String })
})

export default defineKit({ loops: [fix] })
