import * as Schema from 'effect/Schema'
import { VisionId, UserId } from './ids'
import { Progress, MissionName, MissionStatus, TargetDate, type MissionHealth } from './mission'
import { Visibility } from './team'

/** A goal that groups Projects; a Task reaches one only through its Project. */
export class Vision extends Schema.Class<Vision>('Vision')({
  id: VisionId,
  workspaceId: Schema.String,
  name: MissionName,
  description: Schema.optionalKey(Schema.String),
  ownerId: Schema.optionalKey(UserId),
  status: MissionStatus,
  targetDate: Schema.optionalKey(TargetDate),
  visibility: Visibility,
  memberIds: Schema.Array(UserId),
  /** When it first became active. */
  activatedAt: Schema.optionalKey(Schema.Date),
  /** When it last became active, where a catalog measure's auto window starts. */
  lastActivatedAt: Schema.optionalKey(Schema.Date),
  revision: Schema.Int
}) {}

export class VisionNotFound extends Schema.TaggedError<VisionNotFound>()('VisionNotFound', {
  visionId: Schema.String
}) {
  override get message() {
    return 'Vision not found'
  }
}

export class VisionDeleteNotAllowed extends Schema.TaggedError<VisionDeleteNotAllowed>()('VisionDeleteNotAllowed', {
  visionId: Schema.String
}) {
  override get message() {
    return "Only the Vision's owner or a Workspace admin, in person, can delete it"
  }
}

export class MissionLinkNotAllowed extends Schema.TaggedError<MissionLinkNotAllowed>()('MissionLinkNotAllowed', {
  projectId: Schema.String
}) {
  override get message() {
    return "Only the Mission's lead, its Vision's owner or a Workspace admin can change the Vision it serves"
  }
}

export class VisionChanged extends Schema.TaggedError<VisionChanged>()('VisionChanged', {
  visionId: Schema.String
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

export const VisionRollup = Schema.Struct({ progress: Progress, health: HealthCounts })

export type VisionRollup = typeof VisionRollup.Type

/** What the rollup needs of each Project a Vision groups. */
export type GroupedMission = { readonly progress: Progress; readonly health?: MissionHealth | undefined }

/** Completed over all Tasks of the Projects, so each weighs by its Task count; a Vision has no health of its own. */
export const visionRollup = (missions: readonly GroupedMission[]): VisionRollup => ({
  progress: {
    completed: missions.reduce((sum, project) => sum + project.progress.completed, 0),
    total: missions.reduce((sum, project) => sum + project.progress.total, 0)
  },
  health: {
    off_track: missions.filter(project => project.health === 'off_track').length,
    at_risk: missions.filter(project => project.health === 'at_risk').length,
    on_track: missions.filter(project => project.health === 'on_track').length,
    no_update: missions.filter(project => project.health === undefined).length
  }
})

export class VisionOwnerNotAllowed extends Schema.TaggedError<VisionOwnerNotAllowed>()('VisionOwnerNotAllowed', {
  visionId: Schema.String
}) {
  override get message() {
    return "Only the Vision's owner or a Workspace admin, in person, can change its owner"
  }
}
