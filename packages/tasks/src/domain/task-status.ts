import * as Schema from 'effect/Schema'
import { stateCategories } from './workflow'

const Text = Schema.String.check(Schema.isMinLength(1))

/** `TaskProjectedStatus` in `@kitman/core`, which the domain may not import, with the actions a Task has. */
export const TaskProjectedStatus = Schema.Struct({
  entity: Schema.Literal('task'),
  kind: Schema.Literals([...stateCategories, 'needs-you']),
  role: Schema.Literals(['live', 'attention', 'warning', 'error', 'success', 'stopped']),
  word: Text,
  reason: Schema.optionalKey(Text),
  /** When the Task entered `kind`; null when Kitman does not know. */
  since: Schema.NullOr(Schema.String),
  action: Schema.optionalKey(
    Schema.Union([Schema.Struct({ kind: Schema.Literal('answer') }), Schema.Struct({ kind: Schema.Literal('retry') })])
  ),
  facts: Schema.Struct({ openQuestions: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) })
})

export type TaskProjectedStatus = typeof TaskProjectedStatus.Type
