import * as Schema from 'effect/Schema'
import type { TaskDeliveryStatus } from './delivery'
import { MissionId, MissionUpdateId, MilestoneId, TaskId, UserId } from './ids'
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
  promise: Schema.optionalKey(Schema.String),
  /** The Task in the Mission whose completion, once every other Task is closed, completes it. */
  gateTaskId: Schema.optionalKey(TaskId),
  /** The accepted mission Proposal revision that holds its scope, rationale and Team. */
  proposal: Schema.optionalKey(Schema.Struct({ id: Schema.String, revision: Schema.Int })),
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

/** The grant a PM's Update was posted under without approval, and the person who gave it. */
export const AutoPosted = Schema.Struct({ grantId: Schema.String, grantedBy: UserId })

export type AutoPosted = typeof AutoPosted.Type

/** A person's leave for a Mission's PM to post its Updates without approval. */
export class MissionPmPostGrant extends Schema.Class<MissionPmPostGrant>('MissionPmPostGrant')({
  id: Schema.String,
  projectId: MissionId,
  grantedBy: UserId,
  grantedAt: Schema.Date
}) {}

/** How far a delivery grant lets the PM go; each includes those before it. */
export const MissionDeliveryCeiling = Schema.Literals(['merge', 'tag', 'deploy'])

export type MissionDeliveryCeiling = typeof MissionDeliveryCeiling.Type

/** A person's leave for a Mission's PM to deliver its work without asking, up to `ceiling`. */
export class MissionDeliveryGrant extends Schema.Class<MissionDeliveryGrant>('MissionDeliveryGrant')({
  id: Schema.String,
  projectId: MissionId,
  ceiling: MissionDeliveryCeiling,
  /** The Deploy targets it covers; empty unless `ceiling` is `deploy`. */
  deployTargets: Schema.Array(Schema.String),
  grantedBy: UserId,
  grantedAt: Schema.Date,
  expiresAt: Schema.optionalKey(Schema.Date)
}) {}

export const MissionDeliveryGrantActKind = Schema.Literals(['merge', 'tag', 'deploy'])

export const MissionDeliveryGrantActOutcome = Schema.Literals([
  'started',
  'merged',
  'enqueued',
  'evicted',
  'tagged',
  'deployed',
  'published',
  'rolled_back',
  'failed',
  'rollback_failed',
  'export_failed',
  'timed_out',
  'refused'
])

/** A merge, tag or deploy started under a Mission's delivery grant, or refused, and how it ended. */
export class MissionDeliveryGrantAct extends Schema.Class<MissionDeliveryGrantAct>('MissionDeliveryGrantAct')({
  id: Schema.String,
  projectId: MissionId,
  /** Left out when it was refused with no live grant. */
  grantId: Schema.optionalKey(Schema.String),
  /** Who gave that grant. */
  grantedBy: Schema.optionalKey(UserId),
  runId: Schema.optionalKey(Schema.String),
  stepKey: Schema.String,
  act: MissionDeliveryGrantActKind,
  outcome: MissionDeliveryGrantActOutcome,
  repoBindingId: Schema.optionalKey(Schema.String),
  changeRequestId: Schema.optionalKey(Schema.String),
  tag: Schema.optionalKey(Schema.String),
  deployTarget: Schema.optionalKey(Schema.String),
  revision: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  actedAt: Schema.Date,
  updatedAt: Schema.Date
}) {}

/** A person's word on how a Project is going; the latest one is the Project's health. */
export class MissionUpdate extends Schema.Class<MissionUpdate>('ProjectUpdate')({
  id: MissionUpdateId,
  projectId: MissionId,
  /** Who approved it, or for an auto-posted Update, who allowed auto-post. */
  authorId: UserId,
  drafter: Drafter,
  /** Set when it posted without approval under the Mission's auto-post grant. */
  autoPosted: Schema.optionalKey(AutoPosted),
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

/** Only the Mission's lead or a Workspace admin who can see it lets its PM post Updates without approval, in person. */
export class AutoPostNotAllowed extends Schema.TaggedError<AutoPostNotAllowed>()('AutoPostNotAllowed', {
  projectId: Schema.String
}) {
  override get message() {
    return "Only the Mission's lead or a Workspace admin who can see it lets its PM post Updates without approval"
  }
}

/** Only the Mission's lead or a Workspace admin who can see it gives, changes or ends its delivery grant, in person. */
export class DeliveryGrantNotAllowed extends Schema.TaggedError<DeliveryGrantNotAllowed>()('DeliveryGrantNotAllowed', {
  projectId: Schema.String
}) {
  override get message() {
    return "Only the Mission's lead or a Workspace admin who can see it gives, changes or ends its delivery grant"
  }
}

const invalidDeliveryGrantMessages = {
  mission_ended: 'A completed or canceled Mission takes no delivery grant',
  deploy_targets_missing: 'A delivery grant up to deploy names at least one Deploy target',
  deploy_targets_not_allowed: 'Only a delivery grant up to deploy names Deploy targets',
  expiry_not_future: 'A delivery grant expires later than now'
} as const

export class InvalidDeliveryGrant extends Schema.TaggedError<InvalidDeliveryGrant>()('InvalidDeliveryGrant', {
  projectId: Schema.String,
  reason: Schema.Literals([
    'mission_ended',
    'deploy_targets_missing',
    'deploy_targets_not_allowed',
    'expiry_not_future'
  ])
}) {
  override get message() {
    return invalidDeliveryGrantMessages[this.reason]
  }
}

export const missionEnded = (status: MissionStatus) => status === 'completed' || status === 'canceled'

/** The reason recorded on a delivery grant Kitman revokes as its Mission completes or is canceled. */
export const missionEndedReason = 'The Mission ended'

/** The Deploy targets named, trimmed, each once, less blank ones. */
export const namedDeployTargets = (targets: readonly string[]) => {
  const named = new Set(targets.map(target => target.trim()))

  named.delete('')

  return [...named]
}

/** Whether the unrevoked grant still allows anything on a Mission of this status. */
export const isLiveDeliveryGrant = (grant: MissionDeliveryGrant, status: MissionStatus, now: Date) =>
  !missionEnded(status) && (grant.expiresAt === undefined || grant.expiresAt > now)

/** Why the grant cannot be given on a Mission of this status, if it cannot. */
export const deliveryGrantProblem = (
  grant: Pick<MissionDeliveryGrant, 'ceiling' | 'deployTargets'> & { readonly expiresAt?: Date | undefined },
  status: MissionStatus,
  now: Date
): InvalidDeliveryGrant['reason'] | undefined => {
  if (missionEnded(status)) return 'mission_ended'

  if (grant.ceiling === 'deploy' && grant.deployTargets.length === 0) return 'deploy_targets_missing'

  if (grant.ceiling !== 'deploy' && grant.deployTargets.length > 0) return 'deploy_targets_not_allowed'

  if (grant.expiresAt !== undefined && grant.expiresAt <= now) return 'expiry_not_future'

  return undefined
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

export class GateTaskNotInMission extends Schema.TaggedError<GateTaskNotInMission>()('GateTaskNotInMission', {
  taskId: Schema.String,
  missionId: Schema.String,
  missionName: Schema.String
}) {
  override get message() {
    return `The gate Task must be a Task in the Mission ${this.missionName}`
  }
}

export class GateTaskNotAllowed extends Schema.TaggedError<GateTaskNotAllowed>()('GateTaskNotAllowed', {
  missionId: Schema.String
}) {
  override get message() {
    return "Only the Mission's lead or a Workspace admin can change its Promise or gate Task"
  }
}

/** A gated Mission set completed by hand before its done-when holds. */
export class MissionNotDone extends Schema.TaggedError<MissionNotDone>()('MissionNotDone', {
  missionId: Schema.String,
  /** The gate Task's workflow state; left out when it is not in the Mission or not visible to the caller. */
  gateState: Schema.optionalKey(Schema.String),
  /** How many Tasks the caller can see, other than the gate, are not yet closed. */
  notClosed: Schema.Int
}) {
  override get message() {
    const gate =
      this.gateState === undefined
        ? 'its gate Task is missing or not visible to you'
        : `its gate Task is ${this.gateState}`

    const open = this.notClosed === 1 ? '1 Task is' : `${this.notClosed} Tasks are`

    return `The Mission is not done: ${gate}, and ${open} not yet closed`
  }
}

/** A gated Mission completes only from active. */
export class MissionNotActive extends Schema.TaggedError<MissionNotActive>()('MissionNotActive', {
  missionId: Schema.String,
  status: Schema.String
}) {
  override get message() {
    return `A Mission with a gate Task is completed only while active, and this one is ${this.status}`
  }
}

export class LeadTransferNotAllowed extends Schema.TaggedError<LeadTransferNotAllowed>()('LeadTransferNotAllowed', {
  projectId: Schema.String
}) {
  override get message() {
    return "Only the Mission's lead, its Vision's owner or a Workspace admin can change its lead"
  }
}

/** A target date a person's answer moves stays as it is once the date it was asked about, or who may move it, changed. */
export class TargetDateMoveRefused extends Schema.TaggedError<TargetDateMoveRefused>()('TargetDateMoveRefused', {
  projectId: Schema.String,
  cause: Schema.Literals(['target_date_changed', 'not_allowed'])
}) {
  override get message() {
    return this.cause === 'target_date_changed'
      ? 'the target date changed since the PM asked'
      : 'the person this PM acts for no longer leads the Mission, nor administers the Workspace'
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

/** What done-when needs of a Task in the Mission: its state category and, once it merged changes, their delivery status. */
export type MissionTask = {
  readonly id: string
  readonly stateCategory: StateCategory
  readonly delivery?: TaskDeliveryStatus | undefined
}

/** Canceled or duplicate; or completed, having merged nothing or with every change still in a full Release. */
export const taskClosed = (task: MissionTask) =>
  task.stateCategory === 'canceled' ||
  task.stateCategory === 'duplicate' ||
  (task.stateCategory === 'completed' && (task.delivery === undefined || task.delivery === 'released'))

/** Whether a gate Task may start: every other Task of its Mission is closed, as done-when closes it. */
export const gateReady = <T extends MissionTask>(gateTaskId: string | undefined, tasks: readonly T[]) => {
  const notClosed = tasks.filter(task => task.id !== gateTaskId && !taskClosed(task))

  return { ready: notClosed.length === 0, notClosed }
}

/**
 * Whether a Mission with this gate Task is done: the gate is completed and every other Task is closed. A prerelease
 * alone never closes a Task, and a Mission with no gate Task in it is never done.
 */
export const missionDone = <T extends MissionTask>(gateTaskId: string | undefined, tasks: readonly T[]) => {
  const gate = tasks.find(task => task.id === gateTaskId)
  const { ready, notClosed } = gateReady(gateTaskId, tasks)

  return { done: gate?.stateCategory === 'completed' && ready, gate, notClosed }
}

export class GateNotReady extends Schema.TaggedError<GateNotReady>()('GateNotReady', {
  taskId: Schema.String,
  missionId: Schema.String,
  /** How many other Tasks of the Mission are not yet closed by delivery status. */
  notReleased: Schema.Int
}) {
  override get message() {
    const open = this.notReleased === 1 ? '1 Task is' : `${this.notReleased} Tasks are`

    return `The gate Task cannot start until every other Task of its Mission is released: ${open} not yet released`
  }
}

export class GateInMilestone extends Schema.TaggedError<GateInMilestone>()('GateInMilestone', {
  taskId: Schema.String,
  missionId: Schema.String
}) {
  override get message() {
    return "A Mission's gate Task is in no Milestone"
  }
}

/** The gate has left Backlog and Triage, so the Mission is being proved and takes no new work. */
export class GateInProgress extends Schema.TaggedError<GateInProgress>()('GateInProgress', {
  taskId: Schema.String,
  missionId: Schema.String,
  state: Schema.String
}) {
  override get message() {
    return `The Mission's gate Task ${this.taskId} is ${this.state}: move it back to Backlog to add work, which reopens its proof`
  }
}

/** The caller cannot read the Team the Mission's gate is in, so is told neither the gate nor its state. */
export class GateUnreadable extends Schema.TaggedError<GateUnreadable>()('GateUnreadable', {
  missionId: Schema.String
}) {
  override get message() {
    return "The Mission's gate Task is in a Team you cannot read: ask the Mission's lead to add this work to it"
  }
}

export class GateAdoptionRefused extends Schema.TaggedError<GateAdoptionRefused>()('GateAdoptionRefused', {
  taskId: Schema.String,
  missionId: Schema.String,
  reason: Schema.String
}) {
  override get message() {
    return `Task ${this.taskId} cannot become the Mission's gate: ${this.reason}`
  }
}

/** A blocker of the gate that the gate already blocks, directly or through others. */
export class GateCycle extends Schema.TaggedError<GateCycle>()('GateCycle', {
  taskId: Schema.String,
  missionId: Schema.String
}) {
  override get message() {
    return `Task ${this.taskId} cannot block the Mission's gate: the gate already blocks it`
  }
}

export class TeamCannotHoldGate extends Schema.TaggedError<TeamCannotHoldGate>()('TeamCannotHoldGate', {
  teamId: Schema.String
}) {
  override get message() {
    return `Team ${this.teamId} has no Backlog or Triage state to hold the Mission's gate in`
  }
}

export class MissionHasNoPromise extends Schema.TaggedError<MissionHasNoPromise>()('MissionHasNoPromise', {
  missionId: Schema.String
}) {
  override get message() {
    return 'The Mission states no Promise, so it has no gate Task'
  }
}

export class GateStartNotAllowed extends Schema.TaggedError<GateStartNotAllowed>()('GateStartNotAllowed', {
  taskId: Schema.String,
  missionId: Schema.String
}) {
  override get message() {
    return "Only the Mission's lead, its Vision's owner, a Workspace admin or an agent of a Run one of them owns can start its gate Task"
  }
}
