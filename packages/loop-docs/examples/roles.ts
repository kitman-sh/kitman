import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
// #region review-role
import { defineLoop, ReviewRoleInput, ReviewRoleOutput } from '@kitman-sh/sdk/loop'

export default defineLoop({
  id: 'second-opinion',
  title: 'Second opinion',
  role: 'review',
  input: Schema.Struct({ ...ReviewRoleInput.fields, words: Schema.optional(Schema.String) }),
  output: Schema.Struct({ ...ReviewRoleOutput.fields, summary: Schema.String }),
  agents: {},
  checkout: 'read',
  capabilities: [],
  run: () => Effect.succeed({ findings: [], blocking: false, summary: 'Nothing found.' })
})
// #endregion
