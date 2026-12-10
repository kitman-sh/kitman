import * as Schema from 'effect/Schema'

/** One split-off Task's share of the Task's acceptance criteria; one Kitman may not name has no id or key. */
export const TaskSplitEntry = Schema.Struct({
  criteria: Schema.Array(Schema.String),
  taskId: Schema.optionalKey(Schema.String),
  taskKey: Schema.optionalKey(Schema.String)
})

export type TaskSplitEntry = typeof TaskSplitEntry.Type

export const taskSplitField = Schema.optional(Schema.Array(TaskSplitEntry)).annotate({
  description:
    "The Task's acceptance criteria that moved to a split-off Task, by Task; Kitman sets it when the Run starts, and leaves it out for a Task whose Team the Workspace cannot see."
})

export const taskSplitAskedField = Schema.optional(Schema.Array(Schema.String)).annotate({
  description:
    "The Task's acceptance criteria a split Question named that no Task took, which no answer puts out of scope; Kitman sets it when the Run starts."
})

/** The refusals of `splitOff` that file nothing and leave the Build to go on. */
export const splitRefusals: ReadonlySet<string> = new Set([
  'split_not_approved',
  'split_not_eligible',
  'split_criteria_unknown',
  'split_takes_all',
  'split_overlaps',
  'split_no_state'
])

/** Each moved criterion, by its trimmed text, with the Task that took it. */
export const movedCriteria = (entries: readonly TaskSplitEntry[]) =>
  new Map(entries.flatMap(({ criteria, ...task }) => criteria.map(criterion => [criterion.trim(), task] as const)))

/** Where a moved criterion went, as its ChangeRequest line says it. */
export const splitOffTo = (task: Omit<TaskSplitEntry, 'criteria'> | undefined) =>
  task?.taskKey === undefined ? 'another Task' : task.taskKey
