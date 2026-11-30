import { defineKit, defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { greena } from './steps/a'
import { greenb } from './steps/b'

const both = defineLoop({
  id: 'both',
  title: 'Both',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  agents: {},
  checkout: 'none',
  capabilities: [],
  run: () => Effect.as(Effect.andThen(greena({}), greenb({})), {})
})

export default defineKit({ loops: [both] })
