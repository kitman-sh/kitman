import * as Schema from 'effect/Schema'
import { LabelId, TaskTypeId, TeamId } from './ids'
import { LoopReference } from './task-type'

export const TaskTemplateId = Schema.String.pipe(Schema.brand('TaskTemplateId'))

export type TaskTemplateId = typeof TaskTemplateId.Type

export const TaskTemplateName = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(80))

/** What a new Task starts with; applying it copies its fields, so a Task never follows later edits. */
export class TaskTemplate extends Schema.Class<TaskTemplate>('TaskTemplate')({
  id: TaskTemplateId,
  workspaceId: Schema.String,
  /** Offered only in this Team when set. */
  teamId: Schema.optionalKey(TeamId),
  name: TaskTemplateName,
  typeId: Schema.optionalKey(TaskTypeId),
  loop: Schema.optionalKey(LoopReference),
  body: Schema.String,
  acceptanceCriteria: Schema.Array(Schema.String),
  labelIds: Schema.Array(LabelId)
}) {}

export class TaskTemplateNotFound extends Schema.TaggedError<TaskTemplateNotFound>()('TaskTemplateNotFound', {
  templateId: Schema.String
}) {
  override get message() {
    return 'Task template not found'
  }
}
