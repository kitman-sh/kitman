import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import { TaskTypeId } from './ids'

/** The launch Outcomes a Task Type may give its Tasks. */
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

export const TaskTypeName = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(60))

export const TaskTypeColor = Schema.String.check(Schema.isPattern(/^#[0-9a-f]{6}$/))

/** A Loop's id, resolved to its deployed version when a Run starts (ADR-0044, ADR-0058). */
export const LoopReference = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(200))

/** A kind of work in a Workspace: it gives its Tasks their Outcome and decides what "Start run" starts. */
export class TaskType extends Schema.Class<TaskType>('TaskType')({
  id: TaskTypeId,
  workspaceId: Schema.String,
  name: TaskTypeName,
  color: TaskTypeColor,
  outcome: Schema.optionalKey(TaskOutcome),
  defaultLoop: Schema.optionalKey(LoopReference),
  position: Schema.Int,
  isDefault: Schema.Boolean
}) {}

export class TaskTypeNotFound extends Schema.TaggedError<TaskTypeNotFound>()('TaskTypeNotFound', {
  typeId: Schema.String
}) {
  override get message() {
    return 'Task Type not found'
  }
}

export class TaskTypeNameTaken extends Schema.TaggedError<TaskTypeNameTaken>()('TaskTypeNameTaken', {
  typeName: Schema.String
}) {
  override get message() {
    return 'Another Task Type has this name'
  }
}

export class TaskTypeReplacementInvalid extends Schema.TaggedError<TaskTypeReplacementInvalid>()(
  'TaskTypeReplacementInvalid',
  { typeId: Schema.String }
) {
  override get message() {
    return 'A Task Type cannot replace itself'
  }
}

export class TaskTypeIsDefault extends Schema.TaggedError<TaskTypeIsDefault>()('TaskTypeIsDefault', {
  typeId: Schema.String
}) {
  override get message() {
    return 'Make another Task Type the default before removing this one'
  }
}

export const asDefault = (type: TaskType, isDefault: boolean) => {
  const { isDefault: _, ...rest } = type

  return new TaskType({ ...rest, isDefault })
}

/** Whether another of the Workspace's Task Types has `name`, ignoring case. */
export const taskTypeNameTaken = (types: readonly TaskType[], name: string, typeId?: TaskTypeId) =>
  types.some(type => type.id !== typeId && type.name.toLowerCase() === name.toLowerCase())

/** The removed Type and its replacement; the default Type is never removed. */
export const removeTaskType = (
  types: readonly TaskType[],
  typeId: TaskTypeId,
  replacementId: TaskTypeId
): Result.Result<
  { readonly removed: TaskType; readonly replacement: TaskType },
  TaskTypeNotFound | TaskTypeReplacementInvalid | TaskTypeIsDefault
> => {
  const removed = types.find(type => type.id === typeId)
  const replacement = types.find(type => type.id === replacementId)

  if (removed === undefined) return Result.fail(new TaskTypeNotFound({ typeId }))

  if (replacementId === typeId) return Result.fail(new TaskTypeReplacementInvalid({ typeId }))

  if (replacement === undefined) return Result.fail(new TaskTypeNotFound({ typeId: replacementId }))

  if (removed.isDefault) return Result.fail(new TaskTypeIsDefault({ typeId }))

  return Result.succeed({ removed, replacement })
}

/** The first of `types` with the Outcome, else the default; `types` are in list order. */
export const taskTypeFor = (types: readonly TaskType[], outcome: TaskOutcome | undefined) =>
  (outcome === undefined ? undefined : types.find(type => type.outcome === outcome)) ??
  types.find(type => type.isDefault)
