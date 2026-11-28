import * as Schema from 'effect/Schema'
import { ProjectId, ProjectUpdateId, MilestoneId, UserId } from './ids'
import { Visibility } from './team'
import type { StateCategory } from './workflow'

export const ProjectName = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(120))

export const MilestoneName = ProjectName

export const ProjectStatus = Schema.Literals(['planned', 'active', 'paused', 'completed', 'canceled'])

export type ProjectStatus = typeof ProjectStatus.Type

/** A Project's health as its latest Update gives it; a Project with no Update has none. */
export const ProjectHealth = Schema.Literals(['on_track', 'at_risk', 'off_track'])

export type ProjectHealth = typeof ProjectHealth.Type

/** A calendar day, `YYYY-MM-DD`. */
export const TargetDate = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/))

export class Milestone extends Schema.Class<Milestone>('Milestone')({
  id: MilestoneId,
  name: MilestoneName,
  position: Schema.Int,
  targetDate: Schema.optionalKey(TargetDate)
}) {}

/** Cross-Team work toward one deliverable, in ordered Milestones. */
export class Project extends Schema.Class<Project>('Project')({
  id: ProjectId,
  workspaceId: Schema.String,
  name: ProjectName,
  description: Schema.optionalKey(Schema.String),
  leadId: Schema.optionalKey(UserId),
  status: ProjectStatus,
  targetDate: Schema.optionalKey(TargetDate),
  milestones: Schema.Array(Milestone),
  visibility: Visibility,
  memberIds: Schema.Array(UserId),
  revision: Schema.Int
}) {}

export const ProjectUpdateNote = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(10_000)
)

/** A person's word on how a Project is going; the latest one is the Project's health. */
export class ProjectUpdate extends Schema.Class<ProjectUpdate>('ProjectUpdate')({
  id: ProjectUpdateId,
  projectId: ProjectId,
  authorId: UserId,
  health: ProjectHealth,
  note: ProjectUpdateNote,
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
export class ProjectUpdateDraft extends Schema.Class<ProjectUpdateDraft>('ProjectUpdateDraft')({
  id: ProjectUpdateId,
  projectId: ProjectId,
  ownerId: UserId,
  health: ProjectHealth,
  note: ProjectUpdateNote,
  writtenFrom: WrittenFrom,
  draftedAt: Schema.Date
}) {}

export class DraftNotFound extends Schema.TaggedError<DraftNotFound>()('DraftNotFound', {
  draftId: Schema.String
}) {
  override get message() {
    return 'Draft not found'
  }
}

/** Newest first; Updates posted at the same moment fall back to their ids, which are time-ordered. */
export const newestFirst = (left: ProjectUpdate, right: ProjectUpdate) =>
  right.postedAt.getTime() - left.postedAt.getTime() || (right.id < left.id ? -1 : right.id > left.id ? 1 : 0)

/** The latest Update's health; none, shown as No update, while there is no Update. */
export const projectHealth = (updates: readonly ProjectUpdate[]): ProjectHealth | undefined =>
  updates.toSorted(newestFirst)[0]?.health

/** Posting an Update is for people: an agent may draft one, never post it. */
export class PeopleOnly extends Schema.TaggedError<PeopleOnly>()('PeopleOnly', { action: Schema.String }) {
  override get message() {
    return 'Only a person can do this'
  }
}

export class ProjectNotFound extends Schema.TaggedError<ProjectNotFound>()('ProjectNotFound', {
  projectId: Schema.String
}) {
  override get message() {
    return 'Project not found'
  }
}

export class MilestoneNotInProject extends Schema.TaggedError<MilestoneNotInProject>()('MilestoneNotInProject', {
  milestoneId: Schema.String,
  projectId: Schema.optionalKey(Schema.String)
}) {
  override get message() {
    return 'The Milestone is not in the Project'
  }
}

export class ProjectChanged extends Schema.TaggedError<ProjectChanged>()('ProjectChanged', {
  projectId: Schema.String
}) {
  override get message() {
    return 'Changed by someone else since you read it'
  }
}

export const Progress = Schema.Struct({ completed: Schema.Int, total: Schema.Int })

export type Progress = typeof Progress.Type

export const ProjectProgress = Schema.Struct({
  overall: Progress,
  milestones: Schema.Array(Schema.Struct({ milestoneId: MilestoneId, ...Progress.fields })),
  teams: Schema.Array(Schema.Struct({ teamId: Schema.String, ...Progress.fields }))
})

export type ProjectProgress = typeof ProjectProgress.Type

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
export const projectProgress = (
  milestoneIds: readonly MilestoneId[],
  tasks: readonly PlannedTask[]
): ProjectProgress => {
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
