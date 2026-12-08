import * as Schema from 'effect/Schema'
import { MissionId, MissionUpdateId, MilestoneId, UserId } from './ids'
import { Visibility } from './team'
import type { StateCategory } from './workflow'

export const MissionName = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(120))

export const MilestoneName = MissionName

export const MissionStatus = Schema.Literals(['planned', 'active', 'paused', 'completed', 'canceled'])

export type MissionStatus = typeof MissionStatus.Type

/** A Project's health as its latest Update gives it; a Project with no Update has none. */
export const MissionHealth = Schema.Literals(['on_track', 'at_risk', 'off_track'])

export type MissionHealth = typeof MissionHealth.Type

/** A full semver version with an optional leading `v`, such as `0.14.0`, that a Project's Releases cut. */
export const isPlannedVersion = (value: string) => /^v?\d+\.\d+\.\d+$/u.test(value)

export const PlannedVersion = Schema.String.check(Schema.makeFilter((value: string) => isPlannedVersion(value)))

/** A calendar day, `YYYY-MM-DD`. */
export const TargetDate = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/))

export class Milestone extends Schema.Class<Milestone>('Milestone')({
  id: MilestoneId,
  name: MilestoneName,
  position: Schema.Int,
  targetDate: Schema.optionalKey(TargetDate)
}) {}

/** Cross-Team work toward one deliverable, in ordered Milestones. */
export class Mission extends Schema.Class<Mission>('Project')({
  id: MissionId,
  workspaceId: Schema.String,
  name: MissionName,
  description: Schema.optionalKey(Schema.String),
  leadId: Schema.optionalKey(UserId),
  status: MissionStatus,
  targetDate: Schema.optionalKey(TargetDate),
  /** The version its Releases cut under the mission-version Version Scheme. */
  plannedVersion: Schema.optionalKey(PlannedVersion),
  milestones: Schema.Array(Milestone),
  visibility: Visibility,
  memberIds: Schema.Array(UserId),
  revision: Schema.Int
}) {}

export const MissionUpdateNote = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(10_000)
)

/** Who drafted an Update: a person, or an agent and the Run it drafted in. */
export const Drafter = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('person'), userId: UserId }),
  Schema.Struct({ kind: Schema.Literal('agent'), agent: Schema.String, runId: Schema.optionalKey(Schema.String) })
])

export type Drafter = typeof Drafter.Type

/** A person's word on how a Project is going; the latest one is the Project's health. */
export class MissionUpdate extends Schema.Class<MissionUpdate>('ProjectUpdate')({
  id: MissionUpdateId,
  projectId: MissionId,
  authorId: UserId,
  drafter: Drafter,
  health: MissionHealth,
  note: MissionUpdateNote,
  postedAt: Schema.Date
}) {}

/** What a draft was written from: how many Runs and Task changes, since the Update before it. */
export const WrittenFrom = Schema.Struct({
  runs: Schema.Int,
  taskChanges: Schema.Int,
  since: Schema.optionalKey(Schema.String)
})

export type WrittenFrom = typeof WrittenFrom.Type

/** An Update an agent wrote for its owner, who alone may post or discard it; it sets no health until posted. */
export class MissionUpdateDraft extends Schema.Class<MissionUpdateDraft>('ProjectUpdateDraft')({
  id: MissionUpdateId,
  projectId: MissionId,
  /** The person it waits for, who may approve, edit or discard it. */
  addresseeId: UserId,
  drafter: Drafter,
  draftKey: Schema.String,
  health: MissionHealth,
  note: MissionUpdateNote,
  writtenFrom: WrittenFrom,
  draftedAt: Schema.Date
}) {}

export class NoDraftRecipient extends Schema.TaggedError<NoDraftRecipient>()('NoDraftRecipient', {
  projectId: Schema.String
}) {
  override get message() {
    return "Nobody who could approve this draft can see its Mission: not its lead, its Vision's owner or the Run's Delivery Owner"
  }
}

export class DraftNotFound extends Schema.TaggedError<DraftNotFound>()('DraftNotFound', {
  draftId: Schema.String
}) {
  override get message() {
    return 'Draft not found'
  }
}

/** Newest first; Updates posted at the same moment fall back to their ids, which are time-ordered. */
export const newestFirst = (left: MissionUpdate, right: MissionUpdate) =>
  right.postedAt.getTime() - left.postedAt.getTime() || (right.id < left.id ? -1 : right.id > left.id ? 1 : 0)

/** The latest Update's health; none, shown as No update, while there is no Update. */
export const missionHealth = (updates: readonly MissionUpdate[]): MissionHealth | undefined =>
  updates.toSorted(newestFirst)[0]?.health

/** Posting an Update is for people: an agent may draft one, never post it. */
export class PeopleOnly extends Schema.TaggedError<PeopleOnly>()('PeopleOnly', { action: Schema.String }) {
  override get message() {
    return 'Only a person can do this'
  }
}

export class MissionNotFound extends Schema.TaggedError<MissionNotFound>()('ProjectNotFound', {
  projectId: Schema.String
}) {
  override get message() {
    return 'Project not found'
  }
}

export class MilestoneNotInMission extends Schema.TaggedError<MilestoneNotInMission>()('MilestoneNotInProject', {
  milestoneId: Schema.String,
  projectId: Schema.optionalKey(Schema.String)
}) {
  override get message() {
    return 'The Milestone is not in the Project'
  }
}

export class InvalidPlannedVersion extends Schema.TaggedError<InvalidPlannedVersion>()('InvalidPlannedVersion', {
  plannedVersion: Schema.String
}) {
  override get message() {
    return `${this.plannedVersion} is not a full semver version such as 0.14.0 or v0.14.0`
  }
}

export class PlannedVersionNotAllowed extends Schema.TaggedError<PlannedVersionNotAllowed>()(
  'PlannedVersionNotAllowed',
  { projectId: Schema.String }
) {
  override get message() {
    return "Only the Project's lead or a Workspace admin can set its planned version"
  }
}

export class LeadTransferNotAllowed extends Schema.TaggedError<LeadTransferNotAllowed>()('LeadTransferNotAllowed', {
  projectId: Schema.String
}) {
  override get message() {
    return "Only the Mission's lead, its Vision's owner or a Workspace admin can change its lead"
  }
}

export class MissionChanged extends Schema.TaggedError<MissionChanged>()('ProjectChanged', {
  projectId: Schema.String
}) {
  override get message() {
    return 'Changed by someone else since you read it'
  }
}

export const Progress = Schema.Struct({ completed: Schema.Int, total: Schema.Int })

export type Progress = typeof Progress.Type

export const MissionProgress = Schema.Struct({
  overall: Progress,
  milestones: Schema.Array(Schema.Struct({ milestoneId: MilestoneId, ...Progress.fields })),
  teams: Schema.Array(Schema.Struct({ teamId: Schema.String, ...Progress.fields }))
})

export type MissionProgress = typeof MissionProgress.Type

/** What progress needs of a Task in the Project. */
export type PlannedTask = {
  readonly teamId: string
  readonly milestoneId?: MilestoneId
  readonly stateCategory: StateCategory
}

const tally = (tasks: readonly PlannedTask[]): Progress => ({
  completed: tasks.filter(task => task.stateCategory === 'completed').length,
  total: tasks.length
})

/** Completed over all Tasks, without canceled and duplicate ones: overall, per Milestone in order and per Team. */
export const missionProgress = (
  milestoneIds: readonly MilestoneId[],
  tasks: readonly PlannedTask[]
): MissionProgress => {
  const counted = tasks.filter(task => task.stateCategory !== 'canceled' && task.stateCategory !== 'duplicate')

  return {
    overall: tally(counted),
    milestones: milestoneIds.map(milestoneId => ({
      milestoneId,
      ...tally(counted.filter(task => task.milestoneId === milestoneId))
    })),
    teams: [...new Set(counted.map(task => task.teamId))]
      .toSorted()
      .map(teamId => ({ teamId, ...tally(counted.filter(task => task.teamId === teamId)) }))
  }
}
