import * as Schema from 'effect/Schema'

/** A Team's id is its Better Auth team id. */
export const TeamId = Schema.String.pipe(Schema.brand('TeamId'))

export type TeamId = typeof TeamId.Type

export const WorkflowStateId = Schema.String.pipe(Schema.brand('WorkflowStateId'))

export type WorkflowStateId = typeof WorkflowStateId.Type

export const UserId = Schema.String.pipe(Schema.brand('UserId'))

export type UserId = typeof UserId.Type

export const TaskId = Schema.String.pipe(Schema.brand('TaskId'))

export type TaskId = typeof TaskId.Type

export const LabelId = Schema.String.pipe(Schema.brand('LabelId'))

export type LabelId = typeof LabelId.Type

export const ProjectId = Schema.String.pipe(Schema.brand('ProjectId'))

export type ProjectId = typeof ProjectId.Type

export const InitiativeId = Schema.String.pipe(Schema.brand('InitiativeId'))

export type InitiativeId = typeof InitiativeId.Type

export const ProjectUpdateId = Schema.String.pipe(Schema.brand('ProjectUpdateId'))

export type ProjectUpdateId = typeof ProjectUpdateId.Type

export const MilestoneId = Schema.String.pipe(Schema.brand('MilestoneId'))

export type MilestoneId = typeof MilestoneId.Type

export const TaskTypeId = Schema.String.pipe(Schema.brand('TaskTypeId'))

export type TaskTypeId = typeof TaskTypeId.Type

export const TaskRelationId = Schema.String.pipe(Schema.brand('TaskRelationId'))

export type TaskRelationId = typeof TaskRelationId.Type
