import * as Schema from 'effect/Schema'
import { InitiativeId, UserId } from './ids'
import { Progress, ProjectName, ProjectStatus, TargetDate, type ProjectHealth } from './project'
import { Visibility } from './team'

/** A goal that groups Projects; a Task reaches one only through its Project. */
export class Initiative extends Schema.Class<Initiative>('Initiative')({
  id: InitiativeId,
  workspaceId: Schema.String,
  name: ProjectName,
  description: Schema.optionalKey(Schema.String),
  ownerId: Schema.optionalKey(UserId),
  status: ProjectStatus,
  targetDate: Schema.optionalKey(TargetDate),
  visibility: Visibility,
  memberIds: Schema.Array(UserId),
  revision: Schema.Int
}) {}

export class InitiativeNotFound extends Schema.TaggedError<InitiativeNotFound>()('InitiativeNotFound', {
  initiativeId: Schema.String
}) {
  override get message() {
    return 'Initiative not found'
  }
}

export class InitiativeChanged extends Schema.TaggedError<InitiativeChanged>()('InitiativeChanged', {
  initiativeId: Schema.String
}) {
  override get message() {
    return 'Changed by someone else since you read it'
  }
}

/** How many Projects are in each health; `no_update` counts those with none. */
export const HealthCounts = Schema.Struct({
  off_track: Schema.Int,
  at_risk: Schema.Int,
  on_track: Schema.Int,
  no_update: Schema.Int
})

export type HealthCounts = typeof HealthCounts.Type

export const InitiativeRollup = Schema.Struct({ progress: Progress, health: HealthCounts })

export type InitiativeRollup = typeof InitiativeRollup.Type

/** What the rollup needs of each Project an Initiative groups. */
export type GroupedProject = { readonly progress: Progress; readonly health?: ProjectHealth | undefined }

/** Completed over all Tasks of the Projects, so each weighs by its Task count; an Initiative has no health of its own. */
export const initiativeRollup = (projects: readonly GroupedProject[]): InitiativeRollup => ({
  progress: {
    completed: projects.reduce((sum, project) => sum + project.progress.completed, 0),
    total: projects.reduce((sum, project) => sum + project.progress.total, 0)
  },
  health: {
    off_track: projects.filter(project => project.health === 'off_track').length,
    at_risk: projects.filter(project => project.health === 'at_risk').length,
    on_track: projects.filter(project => project.health === 'on_track').length,
    no_update: projects.filter(project => project.health === undefined).length
  }
})
