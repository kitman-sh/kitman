import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import { Actor, RecordedActor, recordedActor } from './actor'
import {
  MissionId,
  LabelId,
  MilestoneId,
  TaskId,
  TaskRelationId,
  TaskTypeId,
  TeamId,
  UserId,
  WorkflowStateId
} from './ids'
import {
  GateInMilestone,
  GateNotReady,
  GateStartNotAllowed,
  type Mission,
  MissionNotFound,
  MilestoneNotInMission
} from './mission'
import { LabelNotFound } from './label'
import { Priority } from './priority'
import { MemberNotInWorkspace, type Team, TeamNotFound } from './team'
import { sortKeyBetween } from './sort-key'
import { formatTaskKey } from './task-key'
import { TaskTypeNotFound } from './task-type'
import { TriageAction, TriageReason, TriageRefused, TriageRuleId, triageReason } from './triage'
import { StateCategory, StateNotInTeam, TaskMilestone, type WorkflowState } from './workflow'

export const TaskTitle = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))

export const TaskDomains = ['frontend', 'design', 'backend', 'devops', 'performance', 'general'] as const

export const TaskDomain = Schema.Literals(TaskDomains)

export type TaskDomain = typeof TaskDomain.Type

export const TaskOrigin = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('manual') }),
  Schema.Struct({
    kind: Schema.Literal('plan_ticket'),
    runId: Schema.String,
    ticketKey: Schema.String,
    /** Plan review passed the ticket, or a person approved it; left out when neither did. */
    planReviewed: Schema.optionalKey(Schema.Boolean)
  }),
  Schema.Struct({ kind: Schema.Literal('launch'), runId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('event'), eventId: Schema.String }),
  /** A Bug Task an alert's investigation made; its repeats find it by fingerprint. */
  Schema.Struct({ kind: Schema.Literal('alert'), fingerprint: Schema.String }),
  /** A follow-up a Run filed for its source Task; one is open at a time per source Task and digest of kind and subject. */
  Schema.Struct({
    kind: Schema.Literal('follow_up'),
    runId: Schema.String,
    sourceTaskId: Schema.String,
    followUpKind: Schema.String,
    digest: Schema.String,
    /** A split-off Task's accepted set: the source Task's criteria it was filed with, never edited. */
    split: Schema.optionalKey(Schema.Struct({ criteria: Schema.Array(Schema.String) }))
  }),
  Schema.Struct({
    kind: Schema.Literal('migrated'),
    previousKeys: Schema.Array(Schema.String),
    formerSourceKind: Schema.String,
    formerSourceUrl: Schema.optionalKey(Schema.String)
  })
])

export type TaskOrigin = typeof TaskOrigin.Type

/** Why a Task changed, beside who changed it. */
export const TaskChangeCause = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('person'), userId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('run'), runId: Schema.String, milestone: Schema.optionalKey(TaskMilestone) }),
  Schema.Struct({ kind: Schema.Literal('change_request'), changeRequestId: Schema.String, milestone: TaskMilestone }),
  Schema.Struct({
    kind: Schema.Literal('release'),
    releaseId: Schema.String,
    /** Its repository (`owner/name`) and tag: named as history is read, to those who may see the Release. */
    release: Schema.optionalKey(Schema.Struct({ repository: Schema.String, tag: Schema.String })),
    milestone: TaskMilestone
  }),
  Schema.Struct({ kind: Schema.Literal('workflow'), teamId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('triage_rule'), ruleId: Schema.String, ruleName: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('triage_responsibility'), teamId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('system') })
])

export type TaskChangeCause = typeof TaskChangeCause.Type

export class Task extends Schema.Class<Task>('Task')({
  id: TaskId,
  workspaceId: Schema.String,
  teamId: TeamId,
  number: Schema.Int,
  key: Schema.String,
  title: TaskTitle,
  description: Schema.optionalKey(Schema.String),
  acceptanceCriteria: Schema.Array(Schema.String),
  /** What is true once the Task is done, in one sentence. */
  promise: Schema.optionalKey(Schema.String),
  /** The cases the Task does not handle. */
  outOfScope: Schema.Array(Schema.String),
  /** Literal repository-relative file paths the ticket that filed this Task planned to change. */
  plannedPaths: Schema.Array(Schema.String),
  /** Primary work domain for dynamic model selection. */
  domain: Schema.optionalKey(TaskDomain),
  typeId: TaskTypeId,
  stateId: WorkflowStateId,
  stateCategory: StateCategory,
  /** When the Task entered `stateCategory`; absent when Kitman does not know. */
  categorySince: Schema.optionalKey(Schema.Date),
  priority: Priority,
  assigneeId: Schema.optionalKey(UserId),
  creator: RecordedActor,
  origin: TaskOrigin,
  repoBindingId: Schema.optionalKey(Schema.String),
  parentId: Schema.optionalKey(TaskId),
  labelIds: Schema.Array(LabelId),
  projectId: Schema.optionalKey(MissionId),
  milestoneId: Schema.optionalKey(MilestoneId),
  sortKey: Schema.String,
  startedAt: Schema.optionalKey(Schema.Date),
  completedAt: Schema.optionalKey(Schema.Date),
  canceledAt: Schema.optionalKey(Schema.Date),
  triagedAt: Schema.optionalKey(Schema.Date),
  /** Why the Task was routed to Triage when it was made. */
  triageReason: Schema.optionalKey(TriageReason),
  snoozedUntil: Schema.optionalKey(Schema.Date),
  snoozedBy: Schema.optionalKey(Schema.String),
  createdAt: Schema.Date,
  updatedAt: Schema.Date,
  revision: Schema.Int
}) {}

export class CreateTask extends Schema.TaggedClass<CreateTask>()('CreateTask', {
  taskId: TaskId,
  workspaceId: Schema.String,
  teamId: TeamId,
  title: TaskTitle,
  description: Schema.optionalKey(Schema.String),
  acceptanceCriteria: Schema.optionalKey(Schema.Array(Schema.String)),
  promise: Schema.optionalKey(Schema.String),
  outOfScope: Schema.optionalKey(Schema.Array(Schema.String)),
  plannedPaths: Schema.optionalKey(Schema.Array(Schema.String)),
  domain: Schema.optionalKey(TaskDomain),
  typeId: TaskTypeId,
  /** The Team's default state when left out. */
  stateId: Schema.optionalKey(WorkflowStateId),
  priority: Schema.optionalKey(Priority),
  assigneeId: Schema.optionalKey(UserId),
  repoBindingId: Schema.optionalKey(Schema.String),
  parentId: Schema.optionalKey(TaskId),
  labelIds: Schema.optionalKey(Schema.Array(LabelId)),
  origin: TaskOrigin,
  actor: Actor,
  /** A person's change when left out. */
  cause: Schema.optionalKey(TaskChangeCause),
  /** Who launched the Run that makes the Task, when a person did. */
  launchedBy: Schema.optionalKey(UserId),
  /** Made in the Triage view, so it goes to Triage. */
  fromTriage: Schema.optionalKey(Schema.Boolean),
  /** Held from pickup: it lands in `stateId` as asked, never routed to Triage or through its rules. */
  held: Schema.optionalKey(Schema.Boolean),
  at: Schema.Date
}) {}

export class TaskCreated extends Schema.TaggedClass<TaskCreated>()('TaskCreated', {
  task: Task,
  actor: Actor,
  cause: TaskChangeCause,
  at: Schema.Date
}) {}

/** What every change to an existing Task carries. */
const change = {
  taskId: TaskId,
  workspaceId: Schema.String,
  actor: Actor,
  /** A person's change when left out. */
  cause: Schema.optionalKey(TaskChangeCause),
  at: Schema.Date
}

export class EditTask extends Schema.TaggedClass<EditTask>()('EditTask', {
  ...change,
  title: Schema.optionalKey(TaskTitle),
  /** An empty description removes it. */
  description: Schema.optionalKey(Schema.String),
  /** The revision the Task was read at; required with a description or Acceptance Criteria. */
  expectedRevision: Schema.optionalKey(Schema.Int),
  acceptanceCriteria: Schema.optionalKey(Schema.Array(Schema.String)),
  /** An empty Promise removes it. */
  promise: Schema.optionalKey(Schema.String),
  outOfScope: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Null removes the domain. */
  domain: Schema.optionalKey(Schema.NullOr(TaskDomain))
}) {}

export class ChangeTaskState extends Schema.TaggedClass<ChangeTaskState>()('ChangeTaskState', {
  ...change,
  stateId: WorkflowStateId
}) {}

export class SetTaskPriority extends Schema.TaggedClass<SetTaskPriority>()('SetTaskPriority', {
  ...change,
  priority: Priority
}) {}

export class AssignTask extends Schema.TaggedClass<AssignTask>()('AssignTask', {
  ...change,
  assigneeId: UserId
}) {}

export class UnassignTask extends Schema.TaggedClass<UnassignTask>()('UnassignTask', change) {}

export class SetTaskRepository extends Schema.TaggedClass<SetTaskRepository>()('SetTaskRepository', {
  ...change,
  /** No Repository when left out. */
  repoBindingId: Schema.optionalKey(Schema.String)
}) {}

export class AddTaskLabels extends Schema.TaggedClass<AddTaskLabels>()('AddTaskLabels', {
  ...change,
  labelIds: Schema.Array(LabelId)
}) {}

export class RemoveTaskLabels extends Schema.TaggedClass<RemoveTaskLabels>()('RemoveTaskLabels', {
  ...change,
  labelIds: Schema.Array(LabelId)
}) {}

export class SetTaskType extends Schema.TaggedClass<SetTaskType>()('SetTaskType', {
  ...change,
  typeId: TaskTypeId
}) {}

/** Puts the Task in a Project and one of its Milestones; leaving out the Project clears both. */
export class PlanTask extends Schema.TaggedClass<PlanTask>()('PlanTask', {
  ...change,
  projectId: Schema.optionalKey(MissionId),
  milestoneId: Schema.optionalKey(MilestoneId)
}) {}

/** Makes the Task a sub-task of another, in any Team; leaving out the parent clears it. */
export class SetTaskParent extends Schema.TaggedClass<SetTaskParent>()('SetTaskParent', {
  ...change,
  parentId: Schema.optionalKey(TaskId)
}) {}

/** Moves the Task between the neighbours its facts name. */
export class ReorderTask extends Schema.TaggedClass<ReorderTask>()('ReorderTask', change) {}

/** Takes a Task out of Triage into a state, the Team's default when left out. */
export class AcceptTask extends Schema.TaggedClass<AcceptTask>()('AcceptTask', {
  ...change,
  stateId: Schema.optionalKey(WorkflowStateId)
}) {}

/** Takes a Task out of Triage into the Team's first canceled state. */
export class DeclineTask extends Schema.TaggedClass<DeclineTask>()('DeclineTask', {
  ...change,
  reason: Schema.optionalKey(Schema.String)
}) {}

/** Moves the Task to another Team: a new key there, and the nearest state to the one it is in. */
export class MoveTaskToTeam extends Schema.TaggedClass<MoveTaskToTeam>()('MoveTaskToTeam', {
  ...change,
  teamId: TeamId
}) {}

export class SnoozeTask extends Schema.TaggedClass<SnoozeTask>()('SnoozeTask', { ...change, until: Schema.Date }) {}

export class UnsnoozeTask extends Schema.TaggedClass<UnsnoozeTask>()('UnsnoozeTask', change) {}

export type TaskCommand =
  | CreateTask
  | EditTask
  | ChangeTaskState
  | SetTaskPriority
  | AssignTask
  | UnassignTask
  | SetTaskRepository
  | AddTaskLabels
  | RemoveTaskLabels
  | SetTaskType
  | PlanTask
  | SetTaskParent
  | ReorderTask
  | AcceptTask
  | DeclineTask
  | SnoozeTask
  | UnsnoozeTask
  | MoveTaskToTeam

/** What every event about an existing Task carries: the Task as the change left it. */
const changed = {
  task: Task,
  actor: Actor,
  cause: TaskChangeCause,
  at: Schema.Date
}

export class TaskEdited extends Schema.TaggedClass<TaskEdited>()('TaskEdited', {
  ...changed,
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  /** The description this edit replaced, with a new description. */
  previousDescription: Schema.optionalKey(Schema.String),
  acceptanceCriteria: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Empty when the Promise was removed. */
  promise: Schema.optionalKey(Schema.String),
  outOfScope: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Null when the domain was removed. */
  domain: Schema.optionalKey(Schema.NullOr(TaskDomain))
}) {}

export class TaskStateChanged extends Schema.TaggedClass<TaskStateChanged>()('TaskStateChanged', {
  ...changed,
  fromStateId: WorkflowStateId,
  fromCategory: StateCategory,
  toStateId: WorkflowStateId,
  /** Why it was declined, when it was. */
  reason: Schema.optionalKey(Schema.String)
}) {}

export class TaskPrioritySet extends Schema.TaggedClass<TaskPrioritySet>()('TaskPrioritySet', {
  ...changed,
  from: Priority,
  to: Priority
}) {}

export class TaskAssigned extends Schema.TaggedClass<TaskAssigned>()('TaskAssigned', {
  ...changed,
  assigneeId: UserId,
  previousAssigneeId: Schema.optionalKey(UserId)
}) {}

export class TaskUnassigned extends Schema.TaggedClass<TaskUnassigned>()('TaskUnassigned', {
  ...changed,
  previousAssigneeId: UserId
}) {}

export class TaskRepositorySet extends Schema.TaggedClass<TaskRepositorySet>()('TaskRepositorySet', {
  ...changed,
  repoBindingId: Schema.optionalKey(Schema.String),
  previousRepoBindingId: Schema.optionalKey(Schema.String)
}) {}

export class TaskLabelsChanged extends Schema.TaggedClass<TaskLabelsChanged>()('TaskLabelsChanged', {
  ...changed,
  added: Schema.Array(LabelId),
  removed: Schema.Array(LabelId)
}) {}

export class TaskTypeChanged extends Schema.TaggedClass<TaskTypeChanged>()('TaskTypeChanged', {
  ...changed,
  typeId: TaskTypeId,
  previousTypeId: TaskTypeId
}) {}

export class TaskPlanned extends Schema.TaggedClass<TaskPlanned>()('TaskPlanned', {
  ...changed,
  projectId: Schema.optionalKey(MissionId),
  milestoneId: Schema.optionalKey(MilestoneId),
  previousProjectId: Schema.optionalKey(MissionId),
  previousMilestoneId: Schema.optionalKey(MilestoneId)
}) {}

export class TaskParentSet extends Schema.TaggedClass<TaskParentSet>()('TaskParentSet', {
  ...changed,
  parentId: Schema.optionalKey(TaskId),
  previousParentId: Schema.optionalKey(TaskId)
}) {}

/** `blocks`: the Task is built before the related one; `duplicate`: the Task duplicates the canonical related one. */
export const RelationKind = Schema.Literals(['blocks', 'related', 'duplicate'])

export type RelationKind = typeof RelationKind.Type

/** What a Relation change records on each of its two Tasks; `inverse` on the related Task's side. */
const relationChanged = {
  ...changed,
  relationId: TaskRelationId,
  kind: RelationKind,
  otherTask: Schema.Struct({ id: TaskId, key: Schema.String }),
  inverse: Schema.Boolean
}

export class TaskRelated extends Schema.TaggedClass<TaskRelated>()('TaskRelated', relationChanged) {}

export class TaskUnrelated extends Schema.TaggedClass<TaskUnrelated>()('TaskUnrelated', relationChanged) {}

export class TaskReordered extends Schema.TaggedClass<TaskReordered>()('TaskReordered', {
  ...changed,
  sortKey: Schema.String
}) {}

export class TaskSnoozed extends Schema.TaggedClass<TaskSnoozed>()('TaskSnoozed', {
  ...changed,
  until: Schema.Date
}) {}

export class TaskUnsnoozed extends Schema.TaggedClass<TaskUnsnoozed>()('TaskUnsnoozed', changed) {}

export class TaskMovedTeam extends Schema.TaggedClass<TaskMovedTeam>()('TaskMovedTeam', {
  ...changed,
  fromTeamId: TeamId,
  fromKey: Schema.String,
  fromStateId: WorkflowStateId,
  fromCategory: StateCategory,
  toStateId: WorkflowStateId
}) {}

/** A Triage Rule matched the Task and changed it with `actions`, each recorded beside it. */
export class TriageRuleApplied extends Schema.TaggedClass<TriageRuleApplied>()('TriageRuleApplied', {
  ...changed,
  ruleId: TriageRuleId,
  ruleName: Schema.String,
  teamId: TeamId,
  actions: Schema.Array(TriageAction)
}) {}

export const TaskEvent = Schema.Union([
  TaskCreated,
  TaskEdited,
  TaskStateChanged,
  TaskPrioritySet,
  TaskAssigned,
  TaskUnassigned,
  TaskRepositorySet,
  TaskLabelsChanged,
  TaskTypeChanged,
  TaskPlanned,
  TaskParentSet,
  TaskReordered,
  TaskRelated,
  TaskUnrelated,
  TaskSnoozed,
  TaskUnsnoozed,
  TaskMovedTeam,
  TriageRuleApplied
])

export type TaskEvent = typeof TaskEvent.Type

/** `deleted` says the key was given to a Task that is gone, rather than never given. */
export class TaskNotFound extends Schema.TaggedError<TaskNotFound>()('TaskNotFound', {
  taskId: Schema.String,
  deleted: Schema.optional(Schema.Boolean)
}) {
  override get message() {
    return 'Task not found'
  }
}

export class TaskChanged extends Schema.TaggedError<TaskChanged>()('TaskChanged', {
  taskId: Schema.String,
  revision: Schema.Int
}) {
  override get message() {
    return 'Changed by someone else since you read it'
  }
}

export class RepositoryNotFound extends Schema.TaggedError<RepositoryNotFound>()('RepositoryNotFound', {
  repoBindingId: Schema.String
}) {
  override get message() {
    return 'Repository not found'
  }
}

export class ParentCycle extends Schema.TaggedError<ParentCycle>()('ParentCycle', {
  taskId: Schema.String,
  parentId: Schema.String
}) {
  override get message() {
    return 'A Task cannot be under itself'
  }
}

/** Refuses `parentId` for the Task when the Task is it or among its ancestors, which `parentOf` walks up to. */
export const parentRefusal = (taskId: TaskId, parentId: TaskId, parentOf: ReadonlyMap<TaskId, TaskId>) => {
  const seen = new Set<TaskId>()

  for (let ancestor: TaskId | undefined = parentId; ancestor !== undefined; ancestor = parentOf.get(ancestor)) {
    if (ancestor === taskId || seen.has(ancestor)) return new ParentCycle({ taskId, parentId })
    seen.add(ancestor)
  }

  return undefined
}

/** An agent's new Task leaves out what its Team makes agents state; `guide` says how to scope one. */
export class TaskScopeMissing extends Schema.TaggedError<TaskScopeMissing>()('TaskScopeMissing', {
  teamId: Schema.String,
  missing: Schema.Array(Schema.Literal('promise')),
  guide: Schema.String
}) {
  override get message() {
    const fields = this.missing.map(field => `\`${field}\``).join(', ')

    return `This Team's agents must state a Task's scope: ${fields} is missing. Create the Task again with it, scoped as the guide says.`
  }
}

/** Whether an agent writes the new Task itself, and without a Promise. */
export const lacksStatedScope = (task: {
  readonly origin: TaskOrigin
  readonly actor: Actor
  readonly promise?: string
}) => task.actor.type === 'agent' && task.origin.kind === 'manual' && (task.promise ?? '').trim() === ''

export type TaskError =
  | StateNotInTeam
  | TaskChanged
  | MemberNotInWorkspace
  | RepositoryNotFound
  | LabelNotFound
  | TaskTypeNotFound
  | MissionNotFound
  | MilestoneNotInMission
  | GateNotReady
  | GateInMilestone
  | GateStartNotAllowed
  | ParentCycle
  | TriageRefused
  | TeamNotFound

/** One Task of a batch was refused, so the batch changed nothing. */
export class TaskBatchFailed extends Schema.TaggedError<TaskBatchFailed>()('TaskBatchFailed', {
  taskId: Schema.String,
  key: Schema.optionalKey(Schema.String),
  error: Schema.Union([
    TaskNotFound,
    StateNotInTeam,
    TaskChanged,
    MemberNotInWorkspace,
    RepositoryNotFound,
    LabelNotFound,
    TaskTypeNotFound,
    MissionNotFound,
    MilestoneNotInMission,
    GateNotReady,
    GateInMilestone,
    GateStartNotAllowed,
    ParentCycle,
    TriageRefused,
    TeamNotFound
  ])
}) {
  override get message() {
    return `${this.key ?? this.taskId}: ${this.error.message}`
  }
}

/** What deciding needs that the Task itself does not hold. */
export type TaskFacts = {
  readonly team: Team
  /** The Team's members, when the Task is new. */
  readonly teamMembers?: ReadonlySet<string>
  /** The Task's number in its Team, when it is new. */
  readonly number: number
  /** The Workspace's members, when the command assigns someone. */
  readonly workspaceMembers?: ReadonlySet<string>
  /** Whether the Repository the command names is in the Workspace. */
  readonly repositoryExists?: boolean
  /** The Workspace's Labels, when the command adds some. */
  readonly workspaceLabels?: ReadonlySet<string>
  /** The Workspace's Task Types, when the command gives the Task one. */
  readonly workspaceTypes?: ReadonlySet<string>
  /** The Workspace's Project the command plans the Task into. */
  readonly project?: Mission
  /** The parents above the new parent, by Task, when the command sets one. */
  readonly parentOf?: ReadonlyMap<TaskId, TaskId>
  /** The sort keys of the Tasks a reordered Task goes between. */
  readonly after?: string
  readonly before?: string
  /** The Team a move takes the Task to, its members, and the Task's number there. */
  readonly destination?: {
    readonly team: Team
    readonly members: ReadonlySet<string>
    readonly number: number
  }
}

/** New Tasks follow creation order; reordering puts fractional keys between them. */
const sortKeyFor = (number: number) => number.toString().padStart(10, '0')

const unknownLabel = (labelIds: readonly LabelId[], facts: TaskFacts) => {
  const missing = labelIds.find(labelId => !(facts.workspaceLabels?.has(labelId) ?? false))

  return missing === undefined ? undefined : new LabelNotFound({ labelId: missing })
}

/** The person a new Task is made by or for: who acted, unless the cause names someone, or who launched its Run. */
const personOf = (command: CreateTask) => {
  if (command.cause === undefined) return command.actor.type === 'human' ? command.actor.id : undefined

  return command.cause.kind === 'person' ? command.cause.userId : command.launchedBy
}

const settled = new Set<StateCategory>(['completed', 'canceled', 'duplicate'])

const firstState = (team: Team, category: StateCategory) =>
  team.states
    .filter(candidate => candidate.category === category)
    .toSorted((left, right) => left.position - right.position)[0]

const create = (command: CreateTask, facts: TaskFacts) => {
  const stateId = command.stateId ?? facts.team.defaultStateId
  const asked = facts.team.states.find(candidate => candidate.id === stateId)

  if (asked === undefined) return Result.fail(new StateNotInTeam({ stateId, teamId: facts.team.id }))

  const person = personOf(command)

  const reason =
    settled.has(asked.category) || command.held === true
      ? undefined
      : triageReason(facts.team, {
          origin: command.origin,
          ...(person === undefined ? undefined : { person }),
          members: facts.teamMembers ?? new Set(),
          ...(command.fromTriage === undefined ? undefined : { fromTriage: command.fromTriage })
        })

  const state =
    reason === undefined ? asked : (facts.team.states.find(candidate => candidate.category === 'triage') ?? asked)

  if (command.assigneeId !== undefined && !(facts.workspaceMembers?.has(command.assigneeId) ?? false))
    return Result.fail(new MemberNotInWorkspace({ userId: command.assigneeId }))

  if (command.repoBindingId !== undefined && facts.repositoryExists !== true)
    return Result.fail(new RepositoryNotFound({ repoBindingId: command.repoBindingId }))

  const labelIds = [...new Set(command.labelIds ?? [])]
  const missingLabel = unknownLabel(labelIds, facts)

  if (missingLabel !== undefined) return Result.fail(missingLabel)

  if (!(facts.workspaceTypes?.has(command.typeId) ?? false))
    return Result.fail(new TaskTypeNotFound({ typeId: command.typeId }))

  const promise = command.promise?.trim()

  const task = new Task({
    id: command.taskId,
    workspaceId: command.workspaceId,
    teamId: facts.team.id,
    number: facts.number,
    key: formatTaskKey(facts.team.key, facts.number),
    title: command.title,
    ...(command.description === undefined ? undefined : { description: command.description }),
    acceptanceCriteria: command.acceptanceCriteria ?? [],
    ...(promise === undefined || promise === '' ? undefined : { promise }),
    outOfScope: command.outOfScope ?? [],
    plannedPaths: command.plannedPaths ?? [],
    ...(command.domain === undefined ? undefined : { domain: command.domain }),
    typeId: command.typeId,
    stateId: state.id,
    stateCategory: state.category,
    categorySince: command.at,
    priority: command.priority ?? 'none',
    ...(command.assigneeId === undefined ? undefined : { assigneeId: command.assigneeId }),
    creator: recordedActor(command.actor),
    origin: command.origin,
    ...(command.repoBindingId === undefined ? undefined : { repoBindingId: command.repoBindingId }),
    ...(command.parentId === undefined ? undefined : { parentId: command.parentId }),
    labelIds,
    sortKey: sortKeyFor(facts.number),
    ...(reason === undefined ? undefined : { triageReason: reason }),
    ...(state.category === 'started' ? { startedAt: command.at } : undefined),
    ...(state.category === 'completed' ? { completedAt: command.at } : undefined),
    ...(state.category === 'canceled' || state.category === 'duplicate' ? { canceledAt: command.at } : undefined),
    createdAt: command.at,
    updatedAt: command.at,
    revision: 1
  })

  return Result.succeed([
    new TaskCreated({
      task,
      actor: command.actor,
      cause: command.cause ?? { kind: 'person', userId: command.actor.id },
      at: command.at
    })
  ])
}

type ChangeCommand = Exclude<TaskCommand, CreateTask>

/** The Task with `fields` changed, one revision on. */
const revise = (state: Task, command: ChangeCommand, fields: Partial<Task>) => {
  const { ...current } = state

  return new Task({ ...current, ...fields, updatedAt: command.at, revision: state.revision + 1 })
}

const without = <K extends keyof Task>(task: Task, key: K) => {
  const { [key]: _, ...rest } = task

  return rest
}

const eventFields = (command: ChangeCommand, task: Task) => ({
  task,
  actor: command.actor,
  cause: command.cause ?? { kind: 'person' as const, userId: command.actor.id },
  at: command.at
})

const sameList = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((entry, index) => entry === right[index])

const changedList = (next: readonly string[] | undefined, current: readonly string[]) =>
  next === undefined || sameList(next, current) ? undefined : next

const edit = (state: Task, command: EditTask) => {
  if (
    (command.description !== undefined ||
      command.acceptanceCriteria !== undefined ||
      command.expectedRevision !== undefined) &&
    command.expectedRevision !== state.revision
  )
    return Result.fail(new TaskChanged({ taskId: state.id, revision: state.revision }))

  const title = command.title === undefined || command.title === state.title ? undefined : command.title

  const description =
    command.description === undefined || command.description === (state.description ?? '')
      ? undefined
      : command.description

  const acceptanceCriteria = changedList(command.acceptanceCriteria, state.acceptanceCriteria)

  const requestedPromise = command.promise?.trim()
  const promise = requestedPromise === (state.promise ?? '') ? undefined : requestedPromise

  const outOfScope = changedList(command.outOfScope, state.outOfScope)

  const domain =
    command.domain === undefined ||
    (command.domain === null && state.domain === undefined) ||
    command.domain === state.domain
      ? undefined
      : command.domain

  if (
    title === undefined &&
    description === undefined &&
    acceptanceCriteria === undefined &&
    promise === undefined &&
    outOfScope === undefined &&
    domain === undefined
  )
    return Result.succeed([])

  const described = description === '' ? without(state, 'description') : state
  const promised = promise === '' ? without(new Task(described), 'promise') : described
  const base = domain === null ? without(new Task(promised), 'domain') : promised

  const task = revise(new Task(base), command, {
    ...(title === undefined ? undefined : { title }),
    ...(description === undefined || description === '' ? undefined : { description }),
    ...(acceptanceCriteria === undefined ? undefined : { acceptanceCriteria }),
    ...(promise === undefined || promise === '' ? undefined : { promise }),
    ...(outOfScope === undefined ? undefined : { outOfScope }),
    ...(domain === undefined || domain === null ? undefined : { domain })
  })

  return Result.succeed([
    new TaskEdited({
      ...eventFields(command, task),
      ...(title === undefined ? undefined : { title }),
      ...(description === undefined ? undefined : { description }),
      ...(description === undefined || state.description === undefined
        ? undefined
        : { previousDescription: state.description }),
      ...(acceptanceCriteria === undefined ? undefined : { acceptanceCriteria }),
      ...(promise === undefined ? undefined : { promise }),
      ...(outOfScope === undefined ? undefined : { outOfScope }),
      ...(domain === undefined ? undefined : { domain })
    })
  ])
}

const changeState = (
  state: Task,
  command: ChangeTaskState | AcceptTask | DeclineTask,
  facts: TaskFacts,
  stateId: WorkflowStateId,
  reason?: string
) => {
  const next = facts.team.states.find(candidate => candidate.id === stateId)

  if (next === undefined) return Result.fail(new StateNotInTeam({ stateId, teamId: state.teamId }))

  if (next.id === state.stateId) return Result.succeed([])

  return Result.succeed([
    new TaskStateChanged({
      ...eventFields(command, enter(state, command, next)),
      fromStateId: state.stateId,
      fromCategory: state.stateCategory,
      toStateId: next.id,
      ...(reason === undefined ? undefined : { reason })
    })
  ])
}

/** The Task in `next`, with the lifecycle timestamps entering it sets; `fields` change beside it. */
const enter = (state: Task, command: ChangeCommand, next: WorkflowState, fields: Partial<Task> = {}) => {
  const dropped = next.category === 'canceled' || next.category === 'duplicate'
  const leftTriage = state.stateCategory === 'triage' && next.category !== 'triage'
  const kept = without(without(state, 'completedAt'), 'canceledAt')

  return revise(new Task(leftTriage ? unsnoozed(new Task(kept)) : kept), command, {
    ...fields,
    stateId: next.id,
    stateCategory: next.category,
    ...(next.category === state.stateCategory ? undefined : { categorySince: command.at }),
    ...(next.category === 'started' && state.startedAt === undefined ? { startedAt: command.at } : undefined),
    ...(next.category === 'completed' ? { completedAt: command.at } : undefined),
    ...(dropped ? { canceledAt: command.at } : undefined),
    ...(leftTriage ? { triagedAt: command.at } : undefined)
  })
}

/**
 * Takes the Task to the destination Team's first state of its category, else its default state, or to its Triage when
 * Triage routing says so for the person moving an open Task.
 */
const moveToTeam = (state: Task, command: MoveTaskToTeam, facts: TaskFacts) => {
  const { destination } = facts

  if (command.teamId === state.teamId) return Result.succeed([])

  if (destination?.team.id !== command.teamId) return Result.fail(new TeamNotFound({ teamId: command.teamId }))

  const { team, members, number } = destination

  const person =
    command.cause?.kind === 'person'
      ? command.cause.userId
      : command.actor.type === 'human'
        ? command.actor.id
        : undefined

  const reason = settled.has(state.stateCategory)
    ? undefined
    : triageReason(team, { origin: { kind: 'manual' }, ...(person === undefined ? undefined : { person }), members })

  const nearest = firstState(team, state.stateCategory)

  const next =
    (reason === undefined ? undefined : firstState(team, 'triage')) ??
    nearest ??
    team.states.find(candidate => candidate.id === team.defaultStateId)

  if (next === undefined) return Result.fail(new StateNotInTeam({ stateId: team.defaultStateId, teamId: team.id }))

  const moved = {
    teamId: team.id,
    number,
    key: formatTaskKey(team.key, number),
    sortKey: sortKeyFor(number),
    ...(reason === undefined || next.category !== 'triage' || state.stateCategory === 'triage'
      ? undefined
      : { triageReason: reason })
  }

  const task =
    next.category === state.stateCategory
      ? revise(state, command, { ...moved, stateId: next.id })
      : enter(state, command, next, moved)

  return Result.succeed([
    new TaskMovedTeam({
      ...eventFields(command, task),
      fromTeamId: state.teamId,
      fromKey: state.key,
      fromStateId: state.stateId,
      fromCategory: state.stateCategory,
      toStateId: next.id
    })
  ])
}

const unsnoozed = (task: Task) => new Task(without(without(task, 'snoozedUntil'), 'snoozedBy'))

const inTriage = (state: Task) =>
  state.stateCategory === 'triage' ? undefined : new TriageRefused({ reason: 'The Task is not in Triage' })

const accept = (state: Task, command: AcceptTask, facts: TaskFacts) => {
  const refusal = inTriage(state)

  if (refusal !== undefined) return Result.fail(refusal)

  const stateId = command.stateId ?? facts.team.defaultStateId

  if (facts.team.states.some(candidate => candidate.id === stateId && candidate.category === 'triage'))
    return Result.fail(new TriageRefused({ reason: 'A Task is accepted out of Triage' }))

  return changeState(state, command, facts, stateId)
}

const decline = (state: Task, command: DeclineTask, facts: TaskFacts) => {
  const refusal = inTriage(state)

  if (refusal !== undefined) return Result.fail(refusal)

  const canceled = facts.team.states
    .filter(candidate => candidate.category === 'canceled')
    .toSorted((left, right) => left.position - right.position)[0]

  if (canceled === undefined)
    return Result.fail(new TriageRefused({ reason: 'The Team has no canceled state to decline into' }))

  return changeState(state, command, facts, canceled.id, command.reason?.trim() || undefined)
}

const snooze = (state: Task, command: SnoozeTask) => {
  const refusal = inTriage(state)

  if (refusal !== undefined) return Result.fail(refusal)

  if (!(command.until > command.at)) return Result.fail(new TriageRefused({ reason: 'A snooze ends later than now' }))

  return Result.succeed([
    new TaskSnoozed({
      ...eventFields(command, revise(state, command, { snoozedUntil: command.until, snoozedBy: command.actor.id })),
      until: command.until
    })
  ])
}

const unsnooze = (state: Task, command: ChangeCommand) =>
  state.snoozedUntil === undefined
    ? []
    : [new TaskUnsnoozed(eventFields(command, revise(unsnoozed(state), command, {})))]

/** New activity on a snoozed Task ends its snooze in the same revision. */
const wake = (state: Task, command: ChangeCommand, events: readonly TaskEvent[]): readonly TaskEvent[] => {
  const last = events.at(-1)

  if (last === undefined || state.snoozedUntil === undefined) return events

  return [...events, new TaskUnsnoozed(eventFields(command, unsnoozed(last.task)))]
}

const setPriority = (state: Task, command: SetTaskPriority) =>
  Result.succeed(
    command.priority === state.priority
      ? []
      : [
          new TaskPrioritySet({
            ...eventFields(command, revise(state, command, { priority: command.priority })),
            from: state.priority,
            to: command.priority
          })
        ]
  )

const assign = (state: Task, command: AssignTask, facts: TaskFacts) => {
  if (!(facts.workspaceMembers?.has(command.assigneeId) ?? false))
    return Result.fail(new MemberNotInWorkspace({ userId: command.assigneeId }))

  if (command.assigneeId === state.assigneeId) return Result.succeed([])

  return Result.succeed([
    new TaskAssigned({
      ...eventFields(command, revise(state, command, { assigneeId: command.assigneeId })),
      assigneeId: command.assigneeId,
      ...(state.assigneeId === undefined ? undefined : { previousAssigneeId: state.assigneeId })
    })
  ])
}

const unassign = (state: Task, command: UnassignTask) =>
  Result.succeed(
    state.assigneeId === undefined
      ? []
      : [
          new TaskUnassigned({
            ...eventFields(command, revise(new Task(without(state, 'assigneeId')), command, {})),
            previousAssigneeId: state.assigneeId
          })
        ]
  )

const setRepository = (state: Task, command: SetTaskRepository, facts: TaskFacts) => {
  if (command.repoBindingId !== undefined && facts.repositoryExists !== true)
    return Result.fail(new RepositoryNotFound({ repoBindingId: command.repoBindingId }))

  if (command.repoBindingId === state.repoBindingId) return Result.succeed([])

  const task = revise(
    new Task(without(state, 'repoBindingId')),
    command,
    command.repoBindingId === undefined ? {} : { repoBindingId: command.repoBindingId }
  )

  return Result.succeed([
    new TaskRepositorySet({
      ...eventFields(command, task),
      ...(command.repoBindingId === undefined ? undefined : { repoBindingId: command.repoBindingId }),
      ...(state.repoBindingId === undefined ? undefined : { previousRepoBindingId: state.repoBindingId })
    })
  ])
}

const labelsChanged = (state: Task, command: AddTaskLabels | RemoveTaskLabels, labelIds: readonly LabelId[]) => {
  const added = labelIds.filter(labelId => !state.labelIds.includes(labelId))
  const removed = state.labelIds.filter(labelId => !labelIds.includes(labelId))

  return added.length === 0 && removed.length === 0
    ? []
    : [new TaskLabelsChanged({ ...eventFields(command, revise(state, command, { labelIds })), added, removed })]
}

const addLabels = (state: Task, command: AddTaskLabels, facts: TaskFacts) => {
  const missing = unknownLabel(command.labelIds, facts)

  return missing === undefined
    ? Result.succeed(labelsChanged(state, command, [...new Set([...state.labelIds, ...command.labelIds])]))
    : Result.fail(missing)
}

const removeLabels = (state: Task, command: RemoveTaskLabels) =>
  Result.succeed(
    labelsChanged(
      state,
      command,
      state.labelIds.filter(labelId => !command.labelIds.includes(labelId))
    )
  )

const setType = (state: Task, command: SetTaskType, facts: TaskFacts) => {
  if (!(facts.workspaceTypes?.has(command.typeId) ?? false))
    return Result.fail(new TaskTypeNotFound({ typeId: command.typeId }))

  return Result.succeed(
    command.typeId === state.typeId
      ? []
      : [
          new TaskTypeChanged({
            ...eventFields(command, revise(state, command, { typeId: command.typeId })),
            typeId: command.typeId,
            previousTypeId: state.typeId
          })
        ]
  )
}

const plan = (state: Task, command: PlanTask, facts: TaskFacts) => {
  const { projectId, milestoneId } = command

  if (projectId !== undefined && facts.project?.id !== projectId) return Result.fail(new MissionNotFound({ projectId }))

  const inProject =
    projectId !== undefined && facts.project?.milestones.some(milestone => milestone.id === milestoneId) === true

  if (milestoneId !== undefined && !inProject)
    return Result.fail(
      new MilestoneNotInMission({ milestoneId, ...(projectId === undefined ? undefined : { projectId }) })
    )

  if (projectId === state.projectId && milestoneId === state.milestoneId) return Result.succeed([])

  const { projectId: _, milestoneId: __, ...unplanned } = state

  const task = revise(new Task(unplanned), command, {
    ...(projectId === undefined ? undefined : { projectId }),
    ...(milestoneId === undefined ? undefined : { milestoneId })
  })

  return Result.succeed([
    new TaskPlanned({
      ...eventFields(command, task),
      ...(projectId === undefined ? undefined : { projectId }),
      ...(milestoneId === undefined ? undefined : { milestoneId }),
      ...(state.projectId === undefined ? undefined : { previousProjectId: state.projectId }),
      ...(state.milestoneId === undefined ? undefined : { previousMilestoneId: state.milestoneId })
    })
  ])
}

const setParent = (state: Task, command: SetTaskParent, facts: TaskFacts) => {
  const { parentId } = command

  if (parentId !== undefined) {
    const refusal = parentRefusal(state.id, parentId, facts.parentOf ?? new Map())

    if (refusal !== undefined) return Result.fail(refusal)
  }

  if (parentId === state.parentId) return Result.succeed([])

  const task = revise(new Task(without(state, 'parentId')), command, parentId === undefined ? {} : { parentId })

  return Result.succeed([
    new TaskParentSet({
      ...eventFields(command, task),
      ...(parentId === undefined ? undefined : { parentId }),
      ...(state.parentId === undefined ? undefined : { previousParentId: state.parentId })
    })
  ])
}

const reorder = (state: Task, command: ReorderTask, facts: TaskFacts) => {
  const sortKey = sortKeyBetween(facts.after, facts.before)

  return Result.succeed([
    new TaskReordered({
      ...eventFields(command, revise(state, command, { sortKey })),
      sortKey
    })
  ])
}

export function decideTask(
  state: undefined,
  command: CreateTask,
  facts: TaskFacts
): Result.Result<
  readonly TaskEvent[],
  StateNotInTeam | MemberNotInWorkspace | RepositoryNotFound | LabelNotFound | TaskTypeNotFound
>
export function decideTask(
  state: Task | undefined,
  command: TaskCommand,
  facts: TaskFacts
): Result.Result<readonly TaskEvent[], TaskError>
export function decideTask(
  state: Task | undefined,
  command: TaskCommand,
  facts: TaskFacts
): Result.Result<readonly TaskEvent[], TaskError> {
  if (command._tag === 'CreateTask') return state === undefined ? create(command, facts) : Result.succeed([])

  if (state === undefined) return Result.succeed([])

  switch (command._tag) {
    case 'EditTask':
      return Result.map(edit(state, command), events => wake(state, command, events))
    case 'ChangeTaskState':
      return changeState(state, command, facts, command.stateId)
    case 'SetTaskPriority':
      return setPriority(state, command)
    case 'AssignTask':
      return Result.map(assign(state, command, facts), events => wake(state, command, events))
    case 'UnassignTask':
      return Result.map(unassign(state, command), events => wake(state, command, events))
    case 'SetTaskRepository':
      return setRepository(state, command, facts)
    case 'AddTaskLabels':
      return Result.map(addLabels(state, command, facts), events => wake(state, command, events))
    case 'RemoveTaskLabels':
      return Result.map(removeLabels(state, command), events => wake(state, command, events))
    case 'SetTaskType':
      return setType(state, command, facts)
    case 'PlanTask':
      return plan(state, command, facts)
    case 'SetTaskParent':
      return setParent(state, command, facts)
    case 'ReorderTask':
      return reorder(state, command, facts)
    case 'AcceptTask':
      return accept(state, command, facts)
    case 'DeclineTask':
      return decline(state, command, facts)
    case 'SnoozeTask':
      return snooze(state, command)
    case 'UnsnoozeTask':
      return Result.succeed(unsnooze(state, command))
    case 'MoveTaskToTeam':
      return moveToTeam(state, command, facts)
  }
}

export const evolveTask = (_state: Task | undefined, event: TaskEvent): Task | undefined => event.task
