import * as Schema from 'effect/Schema'

/** What a Task's work is, as its Task Type and a Loop's `outcome` say. */
export const TaskOutcome = Schema.Literals([
  'feature',
  'bug',
  'refactor',
  'investigation',
  'docs',
  'migration',
  'performance'
])

export type TaskOutcome = typeof TaskOutcome.Type
