import { defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

export default defineLoop({
  id: 'digest',
  title: 'Digest',
  input: Schema.Struct({}),
  output: Schema.Struct({ by: Schema.String }),
  agents: {},
  checkout: 'none',
  capabilities: [],
  offers: [{ id: 'update', title: 'Post an update', loop: 'project-update' }],
  run: () => Effect.succeed({ by: 'Digest' })
})
