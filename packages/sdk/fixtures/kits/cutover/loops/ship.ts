import { defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

export default defineLoop({
  id: 'ship',
  title: 'Ship',
  input: Schema.Struct({ scheme: Schema.optionalKey(Schema.Literals(['semver', 'project-name'])) }),
  output: Schema.Struct({ by: Schema.String }),
  agents: {},
  checkout: 'none',
  capabilities: [],
  run: input => Effect.succeed({ by: input.scheme ?? 'semver' })
})
