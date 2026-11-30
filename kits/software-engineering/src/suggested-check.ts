import { CheckName } from '@kitman-sh/sdk/loop'
import * as Schema from 'effect/Schema'

export const SuggestedCheck = Schema.Struct({
  name: CheckName,
  command: Schema.String,
  workingDirectory: Schema.optionalKey(Schema.String)
})
