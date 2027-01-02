import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import type * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import {
  UserId,
  type Actor,
  type CatalogMeasureKey,
  type CatalogValueSource,
  type MeasureSchedule,
  type MeasureScheduleInvalid,
  type Measure,
  type MeasureId,
  type MeasureValue,
  type Vision,
  type VisionId,
  type VisionNotFound,
  type Mission,
  type MissionNotFound,
  type TaskWaitingOn,
  type TaskDelivery,
  type MissionUpdate,
  type MissionUpdateDraft,
  type MissionDeliveryGrant,
  type MissionDeliveryGrantAct,
  type MissionPmPostGrant,
  type AutoPosted,
  type MissionUpdateId,
  type MissionId,
  type Label,
  type LabelId,
  type TaskMilestone,
  type TaskQuery,
  type PlannedTask,
  type RelationEdge,
  type StateCategory,
  type SavedView,
  type SavedViewId,
  type Task,
  type TaskEvent,
  type TaskId,
  type MissionProjectedStatus,
  type TaskProjectedStatus,
  type TaskRelation,
  type TaskRelationId,
  type TaskTemplate,
  type TaskTemplateId,
  type TaskType,
  type TaskTypeId,
  type Team,
  type TeamId,
  type Visibility,
  type TeamKey,
  type TriageRule,
  type TriageRuleId,
  type WorkflowStateId
} from '../domain'
import type { TaskHistoryEntry } from './task-history'

/** How a person stands to a Task in My tasks: its assignee, its creator, or a follower. */
export const MyTasksRelation = Schema.Literals(['assigned', 'created', 'subscribed'])

export type MyTasksRelation = typeof MyTasksRelation.Type

/** Teams' task management records. Infrastructure failures are defects. */
export class TeamRepository extends Context.Service<
  TeamRepository,
  {
    readonly find: (teamId: TeamId) => Effect.Effect<Option.Option<Team>>
    /** The Team for Kitman's own work, whether or not the fiber's reader can see it. */
    readonly findAsKitman: (teamId: TeamId) => Effect.Effect<Option.Option<Team>>
    /** The Workspace's Teams, the first made first. */
    readonly inWorkspace: (workspaceId: string) => Effect.Effect<readonly Team[]>
    /** Every key any Team in the Workspace has or had, and the reserved ones. */
    readonly takenKeys: (workspaceId: string) => Effect.Effect<ReadonlySet<string>>
    /** How to scope a Task, when the Team's agents must state its scope to create it. */
    readonly requiredScopeGuide: (teamId: TeamId) => Effect.Effect<Option.Option<string>>
    readonly insert: (team: Team) => Effect.Effect<void>
    /** Saves a changed Team and its workflow over the revision before it, keeping `previousKey` when the key changed. */
    readonly update: (team: Team, previousKey: Option.Option<TeamKey>) => Effect.Effect<void>
    /** Moves the Team's triage turn on without a new revision. */
    readonly setTriageIndex: (teamId: TeamId, index: number) => Effect.Effect<void>
    /** Announces, when the transaction commits, that the Team changed. */
    readonly announce: (team: Pick<Team, 'id' | 'workspaceId'>) => Effect.Effect<void>
  }
>()('@kitman/tasks/TeamRepository') {}

/** Teams' Triage Rules. Infrastructure failures are defects. */
export class TriageRuleRepository extends Context.Service<
  TriageRuleRepository,
  {
    /** The Workspace's rules, each Team's in order. */
    readonly inWorkspace: (workspaceId: string) => Effect.Effect<readonly TriageRule[]>
    readonly ofTeam: (teamId: TeamId) => Effect.Effect<readonly TriageRule[]>
    readonly find: (ruleId: TriageRuleId) => Effect.Effect<Option.Option<TriageRule>>
    readonly insert: (rule: TriageRule) => Effect.Effect<void>
    /** Saves the rule as given, its position included. */
    readonly update: (rule: TriageRule) => Effect.Effect<void>
    readonly delete: (ruleId: TriageRuleId) => Effect.Effect<void>
  }
>()('@kitman/tasks/TriageRuleRepository') {}

export const Person = Schema.Struct({
  id: UserId,
  name: Schema.String,
  email: Schema.String,
  image: Schema.optionalKey(Schema.String)
})

export type Person = typeof Person.Type

/** Workspaces' people, and Teams and their members, as the access context keeps them. */
export class TeamDirectory extends Context.Service<
  TeamDirectory,
  {
    readonly members: (workspaceId: string) => Effect.Effect<ReadonlyMap<TeamId, readonly UserId[]>>
    /** One Team's members, none when the Team is not in the Workspace. */
    readonly membersOf: (workspaceId: string, teamId: TeamId) => Effect.Effect<readonly UserId[]>
    /** The Workspace's owners and admins. */
    readonly adminsOf: (workspaceId: string) => Effect.Effect<readonly UserId[]>
    /** The Workspace's members. */
    readonly people: (workspaceId: string) => Effect.Effect<readonly Person[]>
    /** Those of these people who are the Workspace's members. */
    readonly peopleAmong: (workspaceId: string, userIds: readonly UserId[]) => Effect.Effect<readonly Person[]>
    /** Makes a team in the access context and gives its id. */
    readonly create: (input: { readonly workspaceId: string; readonly name: string }) => Effect.Effect<TeamId>
    readonly rename: (teamId: TeamId, name: string) => Effect.Effect<void>
    readonly setVisibility: (teamId: TeamId, visibility: Visibility) => Effect.Effect<void>
    readonly addMember: (teamId: TeamId, userId: UserId) => Effect.Effect<void>
    readonly removeMember: (teamId: TeamId, userId: UserId) => Effect.Effect<void>
    /** The Teams `userId` is in, the one joined first first. */
    readonly teamsOf: (workspaceId: string, userId: UserId) => Effect.Effect<readonly TeamId[]>
  }
>()('@kitman/tasks/TeamDirectory') {}

/** Runs a command's reads and writes in one database transaction. */
export class WorkTransaction extends Context.Service<
  WorkTransaction,
  {
    readonly run: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  }
>()('@kitman/tasks/WorkTransaction') {}

/** Fresh ids from Kitman's id generator. */
export class Ids extends Context.Service<Ids, { readonly next: Effect.Effect<string> }>()('@kitman/tasks/Ids') {}

/** Tasks as task management keeps them. Infrastructure failures are defects. */
export class TaskRepository extends Context.Service<
  TaskRepository,
  {
    readonly find: (taskId: TaskId) => Effect.Effect<Option.Option<Task>>
    readonly findAll: (taskIds: readonly TaskId[]) => Effect.Effect<readonly Task[]>
    /**
     * Locks the Tasks' rows until the transaction ends, in id order so concurrent locks never wait on each other, and
     * reads them as committed by then. It reads for no one: Kitman's own work sees every Team.
     */
    readonly lockAll: (taskIds: readonly TaskId[]) => Effect.Effect<readonly Task[]>
    /** Up to `limit` of the Workspace's Tasks whose key, or any key they had, starts with `text`, or whose title has it. */
    readonly search: (input: {
      readonly workspaceId: string
      readonly text: string
      readonly limit: number
    }) => Effect.Effect<readonly Task[]>
    /** The Task's sub-tasks in any Team, oldest first. */
    readonly subTasks: (parentId: TaskId) => Effect.Effect<readonly Task[]>
    /** Takes the Team's next Task number, or none for an unknown Team; concurrent takers wait for each other. */
    readonly nextNumber: (teamId: TeamId) => Effect.Effect<Option.Option<number>>
    /** The Team's next Task number, without taking it. */
    readonly peekNumber: (teamId: TeamId) => Effect.Effect<number>
    /** Saves a new Task with its key as the current one. */
    readonly insert: (task: Task) => Effect.Effect<void>
    /** The Team `creatorId` most recently made a Task in. */
    readonly lastTeamOf: (workspaceId: string, creatorId: string) => Effect.Effect<Option.Option<TeamId>>
    /** Saves a changed Task over `previousRevision`; false when another change saved first. */
    readonly update: (task: Task, previousRevision: number) => Effect.Effect<boolean>
    /** Saves the Task's new key, keeping the keys it had as previous ones. */
    readonly rekey: (task: Task) => Effect.Effect<void>
    readonly repositoryInWorkspace: (workspaceId: string, repoBindingId: string) => Effect.Effect<boolean>
    /**
     * A page of the Workspace's Tasks, or of `teamIds`' or one state's, matching the query in its order. `person` is
     * who `me` names; `cursor` is the `nextCursor` of the page before.
     */
    readonly query: (input: {
      readonly workspaceId: string
      readonly teamIds?: readonly TeamId[]
      readonly stateId?: WorkflowStateId
      readonly query: TaskQuery
      readonly person?: UserId
      readonly cursor?: string
      readonly limit: number
    }) => Effect.Effect<{
      readonly items: readonly Task[]
      readonly nextCursor?: string
    }>
    /** The first page of each of the Team's states, as `query` would page them one state at a time, in one read. */
    readonly columns: (input: {
      readonly workspaceId: string
      readonly teamId: TeamId
      readonly stateIds: readonly WorkflowStateId[]
      readonly query: TaskQuery
      readonly person?: UserId
      readonly limit: number
    }) => Effect.Effect<ReadonlyMap<WorkflowStateId, { readonly items: readonly Task[]; readonly nextCursor?: string }>>
    /** A page of the Workspace's Tasks with this relation to the person, open ones first, each latest change first. */
    readonly mine: (input: {
      readonly workspaceId: string
      readonly userId: UserId
      readonly relation: MyTasksRelation
      readonly cursor?: string
      readonly limit: number
    }) => Effect.Effect<{
      readonly items: readonly Task[]
      readonly nextCursor?: string
    }>
    /** Up to `limit` of the Teams' Triage Tasks, oldest first; those snoozed past `now` only when asked for. */
    readonly inTriage: (input: {
      readonly teamIds: readonly TeamId[]
      readonly now: Date
      readonly includeSnoozed: boolean
      readonly limit: number
    }) => Effect.Effect<readonly Task[]>
    /** The Task's history, oldest first, naming the Releases the fiber's reader may see. */
    readonly history: (taskId: TaskId) => Effect.Effect<readonly TaskHistoryEntry[]>
    /** The names of the Triage Rules applied to each Task, in the order they applied. */
    readonly appliedTriageRules: (taskIds: readonly TaskId[]) => Effect.Effect<ReadonlyMap<TaskId, readonly string[]>>
    /** The Tasks in the Team's state, locked until the transaction ends. */
    readonly inState: (teamId: TeamId, stateId: WorkflowStateId) => Effect.Effect<readonly Task[]>
    /** The Tasks of the Task Type, locked until the transaction ends. */
    readonly ofType: (typeId: TaskTypeId) => Effect.Effect<readonly Task[]>
    /** The Project's Tasks, locked until the transaction ends. */
    readonly inProject: (projectId: MissionId) => Effect.Effect<readonly Task[]>
    /** The Project's Tasks, oldest first, read without a lock. */
    readonly ofProject: (projectId: MissionId) => Effect.Effect<readonly Task[]>
    /** How many Tasks each of the Team's states has; a state with none is left out. */
    readonly countByState: (teamId: TeamId) => Effect.Effect<ReadonlyMap<string, number>>
    /** How many open Tasks each of the Teams has; a Team with none is left out. */
    readonly countOpenByTeam: (teamIds: readonly TeamId[]) => Effect.Effect<ReadonlyMap<TeamId, number>>
    /** Records that the source gave the Task the milestone; false when it already had. */
    readonly claimMilestone: (input: {
      readonly taskId: TaskId
      readonly milestone: TaskMilestone
      readonly source: MilestoneSource
    }) => Effect.Effect<boolean>
  }
>()('@kitman/tasks/TaskRepository') {}

/** Where the Tasks' merged changes are: the branches they merged into, and the Releases that contain them. */
export class TaskDeliveryRepository extends Context.Service<
  TaskDeliveryRepository,
  {
    /** Each Task with a merged ChangeRequest the reader may see; a Task with none is left out. */
    readonly of: (taskIds: readonly TaskId[]) => Effect.Effect<ReadonlyMap<TaskId, TaskDelivery>>
  }
>()('@kitman/tasks/TaskDeliveryRepository') {}

/** What a Task and its Workflow State say of its status. */
export type TaskStanding = {
  readonly id: string
  readonly state: { readonly name: string; readonly category: StateCategory }
  readonly categorySince?: Date | undefined
  /** The open blockers holding a Task in a pickup state. */
  readonly waitingOn?: TaskWaitingOn | undefined
}

/** The one status every surface shows for a Task (ADR-0144). */
export class TaskStatuses extends Context.Service<
  TaskStatuses,
  {
    /** Reads what the reader may see of these Tasks' Runs, to project each of them with. */
    readonly of: (taskIds: readonly string[]) => Effect.Effect<(task: TaskStanding) => TaskProjectedStatus>
  }
>()('@kitman/tasks/TaskStatuses') {}

/**
 * Task Relations, and the Workspace's Task graph: blocks relations and parents. Reading the graph locks it until the
 * transaction ends, so concurrent changes cannot make a cycle together. Infrastructure failures are defects.
 */
export class TaskRelationRepository extends Context.Service<
  TaskRelationRepository,
  {
    /** The Task's Relations either way round, oldest first. */
    readonly ofTask: (taskId: TaskId) => Effect.Effect<readonly TaskRelation[]>
    readonly find: (relationId: TaskRelationId) => Effect.Effect<Option.Option<TaskRelation>>
    readonly dependantsOf: (taskId: TaskId) => Effect.Effect<readonly TaskId[]>
    /** Those of the Tasks with an open blocker, in any Team. */
    readonly blocked: (taskIds: readonly TaskId[]) => Effect.Effect<ReadonlySet<TaskId>>
    /** What each of the Tasks that has open blockers waits on, as the fiber's reader may see it. */
    readonly waitingOn: (taskIds: readonly TaskId[]) => Effect.Effect<ReadonlyMap<TaskId, TaskWaitingOn>>
    /** The Relations between the two Tasks, and the blocks graph below `relatedTaskId`. */
    readonly around: (edge: {
      readonly workspaceId: string
      readonly taskId: TaskId
      readonly relatedTaskId: TaskId
    }) => Effect.Effect<readonly RelationEdge[]>
    /** The parents above `taskId`, by Task. */
    readonly parentsAbove: (workspaceId: string, taskId: TaskId) => Effect.Effect<ReadonlyMap<TaskId, TaskId>>
    readonly insert: (relation: TaskRelation) => Effect.Effect<void>
    readonly delete: (relationId: TaskRelationId) => Effect.Effect<void>
  }
>()('@kitman/tasks/TaskRelationRepository') {}

/** What reached a milestone: a Run, a ChangeRequest or a Release. */
export type MilestoneSource = { readonly kind: 'run' | 'change_request' | 'release'; readonly id: string }

/** Every key a Task has had, current or previous, unique in its Workspace. */
export class TaskKeyRegistry extends Context.Service<
  TaskKeyRegistry,
  {
    /** The Task a current or previous key names, and its current key. */
    readonly resolve: (
      workspaceId: string,
      key: string
    ) => Effect.Effect<Option.Option<{ readonly taskId: TaskId; readonly key: string }>>
    /** Whether a Task the reader may see, with `key` among its keys or `taskId` as its ID, was deleted. */
    readonly deleted: (
      workspaceId: string,
      ref: { readonly key: string; readonly taskId: string }
    ) => Effect.Effect<boolean>
    /** Gives every Task in the Team a current key under `teamKey`, keeping the keys it had. */
    readonly rekeyTeam: (teamId: TeamId, teamKey: TeamKey) => Effect.Effect<void>
  }
>()('@kitman/tasks/TaskKeyRegistry') {}

/** A person's decision their own agent carried out: through which agent and session, and what the person said. */
export type DecisionThroughAgent = {
  readonly personId: string
  readonly agentId: string
  readonly agentName: string
  readonly sessionId?: string
  readonly words: string
}

/** Where a Task's events go: its history. */
/** A change to record in the Workspace audit log. */
export type AuditEntry = {
  readonly workspaceId: string
  readonly actor: Actor
  readonly action: string
  readonly entity: { readonly type: string; readonly id: string }
  /** Set when a person decided it through their own agent, whom the entry then names in `actor`'s place. */
  readonly through?: DecisionThroughAgent | undefined
  /** What else the entry of a decision made through an agent says. */
  readonly about?: Readonly<Record<string, string>>
}

/** `TaskStateChanged` as `state_changed`, `TeamCreated` as `created`. */
export const auditVerb = (tag: string) =>
  tag
    .replace(/^(Task|Team)(?=[A-Z])/, '')
    .replace(/[A-Z]/g, (letter, index: number) => `${index === 0 ? '' : '_'}${letter.toLowerCase()}`)

/** Writes the Workspace audit log in the transaction of the change it records. */
export class AuditLog extends Context.Service<
  AuditLog,
  { readonly record: (entry: AuditEntry) => Effect.Effect<void> }
>()('@kitman/tasks/AuditLog') {}

export class TaskEventSink extends Context.Service<
  TaskEventSink,
  { readonly publish: (events: readonly TaskEvent[]) => Effect.Effect<void> }
>()('@kitman/tasks/TaskEventSink') {}

/** A Task's event with the id its history entry stores it under. */
export type RecordedTaskEvent = { readonly id: string; readonly event: TaskEvent }

/**
 * Admits a Task's events as Kitman Events in the transaction that records them, so Loops start from them. Without
 * orchestration it admits nothing.
 */
export const TaskEventAdmission = Context.Reference<{
  readonly admit: (events: readonly RecordedTaskEvent[]) => Effect.Effect<void>
}>('@kitman/tasks/TaskEventAdmission', { defaultValue: () => ({ admit: () => Effect.void }) })

/** Who completed a Mission: Kitman or an agent acting for no one, or the person who set it completed. */
export type MissionCompletedBy = { readonly kind: 'auto' } | { readonly kind: 'person'; readonly userId: UserId }

export type MissionCompleted = {
  readonly workspaceId: string
  readonly missionId: MissionId
  readonly visionId?: VisionId | undefined
  readonly by: MissionCompletedBy
  readonly revision: number
  readonly at: Date
}

/** A Mission's gate Task became ready: every other Task of the Mission is closed by delivery status. */
export type MissionGateReady = {
  readonly workspaceId: string
  readonly missionId: MissionId
  readonly missionName: string
  readonly gateTaskId: TaskId
  readonly visionId?: VisionId | undefined
  /** Who is told: the Mission's lead, else its Vision's owner; nobody when it has neither. */
  readonly addressee?: UserId | undefined
  readonly at: Date
}

/** One of a Mission's fields changed, from one value to another; none is a value left unset. */
export type MissionFieldChanged = {
  readonly workspaceId: string
  readonly missionId: MissionId
  readonly from?: string | undefined
  readonly to?: string | undefined
  /** Unique per change of the Mission, such as its new revision. */
  readonly occurrence: string
  readonly at: Date
}

/**
 * Records `mission.completed` in the transaction that completes the Mission, so Loops start from it, and the Mission's
 * other changes a PM drives on. Without orchestration it records nothing.
 */
export const MissionEvents = Context.Reference<{
  readonly completed: (event: MissionCompleted) => Effect.Effect<void>
  /** Records `mission.gate_ready` and tells the addressee, once per transition to ready. */
  readonly gateReady: (event: MissionGateReady) => Effect.Effect<void>
  readonly statusChanged: (event: MissionFieldChanged) => Effect.Effect<void>
  readonly leadChanged: (event: MissionFieldChanged) => Effect.Effect<void>
  readonly targetDateChanged: (event: MissionFieldChanged) => Effect.Effect<void>
  /** The Vision it serves changed, from and to a Vision's id. */
  readonly visionChanged: (event: MissionFieldChanged) => Effect.Effect<void>
}>('@kitman/tasks/MissionEvents', {
  defaultValue: () => ({
    completed: () => Effect.void,
    gateReady: () => Effect.void,
    statusChanged: () => Effect.void,
    leadChanged: () => Effect.void,
    targetDateChanged: () => Effect.void,
    visionChanged: () => Effect.void
  })
})

/** The gate Task's Mission and whether the gate may start. */
export type GateStanding = {
  readonly missionId: MissionId
  readonly ready: boolean
  /** The other Tasks of the Mission not yet closed by delivery status, whoever can see them. */
  readonly notReleased: readonly TaskId[]
}

/** Whether a Mission's done-when holds, and if not, what holds it open, whoever can see it. */
export type MissionStanding = {
  readonly done: boolean
  readonly gate?: { readonly taskId: TaskId; readonly state: string } | undefined
  readonly notClosed: readonly TaskId[]
}

/** What changed the Tasks of the Missions it settles, for when their work entered its kind. */
export type MissionTaskChange = {
  /** When the Tasks changed; now when left out. */
  readonly at?: Date | undefined
  /** A merge or a Release changed, so a done-when that now holds did from the Release or closing it waited for. */
  readonly delivered?: boolean | undefined
}

/** Whether this fiber's reader may complete Missions: everyone who may change one, unless its caller refuses them. */
export const MayCompleteMissions = Context.Reference<boolean>('@kitman/tasks/MayCompleteMissions', {
  defaultValue: () => true
})

/** The one status every surface shows for a Mission (ADR-0117). */
export class MissionStatuses extends Context.Service<
  MissionStatuses,
  {
    /** Reads what these Missions' statuses follow from, whoever can see their Tasks, to project each of them with. */
    readonly of: (missions: readonly Mission[]) => Effect.Effect<(mission: Mission) => MissionProjectedStatus>
  }
>()('@kitman/tasks/MissionStatuses') {}

/** Completes Missions, once each, in the caller's transaction. */
export class MissionCompletion extends Context.Service<
  MissionCompletion,
  {
    /**
     * Takes the Workspace's completion lock until commit. Every evaluation, and every change that can make a
     * done-when hold, takes it before reading or writing a Mission, so whichever commits second sees the other.
     */
    readonly lock: (workspaceId: string) => Effect.Effect<void>
    /** Its done-when as it stands, or with `gateTaskId` as its gate; never done without a gate Task in the Mission. */
    readonly standing: (missionId: MissionId, gateTaskId?: TaskId) => Effect.Effect<MissionStanding>
    /**
     * Sets it completed in one conditional update, from active or, for a Mission without a gate Task, from any open
     * status, and records one `mission.completed` when that changed its row; whether it did.
     */
    readonly complete: (
      missionId: MissionId,
      input: { readonly from: 'active' | 'open'; readonly by: MissionCompletedBy }
    ) => Effect.Effect<boolean>
    /**
     * Clears each Mission's gate that left it, records when its work became empty, open or done and each gate that
     * became ready, then completes each that is active, has a gate Task and whose done-when holds.
     */
    readonly settle: (missionIds: readonly MissionId[], change?: MissionTaskChange) => Effect.Effect<void>
    /** The Mission this Task gates and whether it is ready; none when it gates no Mission. */
    readonly gateOf: (taskId: TaskId) => Effect.Effect<GateStanding | undefined>
    /** Settles the Missions these Tasks are in. */
    readonly settleTasks: (taskIds: readonly string[], change?: MissionTaskChange) => Effect.Effect<void>
  }
>()('@kitman/tasks/MissionCompletion') {}

/** A measure's newest value moved toward or away from its target, as `vision.measure_moved` carries it. */
export type MeasureMoved = {
  readonly workspaceId: string
  readonly visionId: VisionId
  readonly measureId: MeasureId
  readonly valueId: string
  readonly previousValueId: string
  /** Its values were computed from the catalog, from sources their readers must still see. */
  readonly computed: boolean
  readonly previous: number
  readonly value: number
  readonly target: number
  readonly moved: 'toward' | 'away'
  readonly onTarget: boolean
  readonly recordedAt: Date
}

/** One of a Vision's fields changed, from one value to another; none is a value left unset. */
export type VisionFieldChanged = {
  readonly workspaceId: string
  readonly visionId: VisionId
  readonly from?: string | undefined
  readonly to?: string | undefined
  /** Unique per change of the Vision, such as its new revision. */
  readonly occurrence: string
  readonly at: Date
}

/** Records Vision Events as Kitman Events in the transaction of the change. Without orchestration it records nothing. */
export const VisionEventAdmission = Context.Reference<{
  readonly measureMoved: (event: MeasureMoved) => Effect.Effect<void>
  readonly statusChanged: (event: VisionFieldChanged) => Effect.Effect<void>
  readonly ownerChanged: (event: VisionFieldChanged) => Effect.Effect<void>
}>('@kitman/tasks/VisionEventAdmission', {
  defaultValue: () => ({
    measureMoved: () => Effect.void,
    statusChanged: () => Effect.void,
    ownerChanged: () => Effect.void
  })
})

/** A fact or Schedule fire; its key identifies the values it records. */
export type CatalogTrigger = {
  readonly key: string
  readonly at: Date
  readonly measures: readonly CatalogMeasureKey[]
  /**
   * The population reads what it changed as it was at an earlier time. Otherwise a Schedule fire before it and handled
   * after it records nothing, as it cannot read the population of its fire.
   */
  readonly readAsOf?: boolean
}

/** Who could see a Mission, Team or Vision before a change to it. */
export type CatalogAudience = { readonly visibility: Visibility; readonly memberIds: readonly string[] }

/**
 * What changed, read where it contributes to a Vision's catalog population: a fact counts for a Vision only through what
 * every reader of the Vision can see, and a change of who sees what only where it changes that.
 */
export type CatalogScope =
  /** Its readers changed from `before`, or the reader `left` it; none: its auto window started. */
  | {
      readonly kind: 'vision'
      readonly visionId: string
      readonly before?: CatalogAudience | { readonly left: string }
    }
  /** The Task in its Mission and Team, or the ones given; a Build's end also needs the Build seen as it ended. */
  | {
      readonly kind: 'task'
      readonly taskId: string
      readonly missionId?: string
      readonly teamId?: string
      readonly build?: { readonly runId: string; readonly teamId: string | null }
    }
  /** The Task's releases, in the Missions they record, with its Team or the one given. */
  | { readonly kind: 'released'; readonly taskId: string; readonly teamId?: string }
  /** The task_releases row, in the Mission it records. */
  | { readonly kind: 'release'; readonly rowId: string }
  /** The Mission in its Vision, or in the one given, which it joined or left. */
  | {
      readonly kind: 'mission'
      readonly missionId: string
      readonly visionId?: string
      readonly before?: CatalogAudience
    }
  | { readonly kind: 'team'; readonly teamId: string; readonly before: CatalogAudience }
  | { readonly kind: 'taskType'; readonly typeId: string }

/** Why a catalog measure never had a value; `overdue` when Kitman should have recorded one, with why. */
export type CatalogAwait =
  | { readonly reason: 'no_change' }
  | { readonly reason: 'awaiting_schedule' }
  | { readonly reason: 'overdue'; readonly overdueReason: string }

/**
 * Recomputes the catalog measures a trigger names that Kitman records when their data or population changes. It reads
 * the Visions the scopes reach when called, so call it before a change that removes what it reads, and records each
 * value that differs from the measure's newest just before the transaction commits.
 */
export class CatalogMeasures extends Context.Service<
  CatalogMeasures,
  {
    readonly recompute: (scopes: readonly CatalogScope[], trigger: CatalogTrigger) => Effect.Effect<void>
    /** Records the catalog measure recorded on the Schedule, as at its fire, while `versionId` is its current version. */
    readonly recordScheduled: (input: {
      readonly scheduleId: string
      readonly versionId: string
      readonly fireKey: string
      readonly at: Date
    }) => Effect.Effect<void>
    /** Why each catalog measure of the Vision that never had a value has none, by its id. */
    readonly awaited: (visionId: string) => Effect.Effect<ReadonlyMap<string, CatalogAwait>>
  }
>()('@kitman/tasks/CatalogMeasures') {}

/**
 * Keeps a catalog measure's recording Schedule as a Kitman Schedule, in the caller's transaction, and gives its id; none
 * turns `scheduleId` off. Without orchestration it keeps nothing.
 */
export const MeasureSchedules = Context.Reference<{
  readonly set: (input: {
    readonly workspaceId: string
    readonly measureId: MeasureId
    readonly scheduleId: string | undefined
    readonly schedule: MeasureSchedule | undefined
    readonly actor: Actor
  }) => Effect.Effect<string, MeasureScheduleInvalid>
}>('@kitman/tasks/MeasureSchedules', {
  defaultValue: () => ({
    set: ({ measureId, scheduleId }) => Effect.succeed(scheduleId ?? `measure-schedule:${measureId}`)
  })
})

export type MeasuredVision = {
  readonly id: VisionId
  readonly ownerId?: UserId
  readonly visibility: Visibility
  readonly activatedAt?: Date
}

export type OrderedMeasureValue = MeasureValue & { readonly id: string; readonly sequence: number }

export type MeasureHistory = {
  readonly latest?: MeasureValue
  readonly values: readonly MeasureValue[]
  /** Whether it was ever given a value, also one not every reader of its Vision may see. */
  readonly hasValues: boolean
}

/** Visions' measures and their values. Infrastructure failures are defects. */
export class MeasureRepository extends Context.Service<
  MeasureRepository,
  {
    /**
     * Holds the Workspace and then the Vision until the transaction ends, so its visibility, members and owner stay as
     * read; none when the TeamReader cannot see it.
     */
    readonly holdVision: (workspaceId: string, visionId: VisionId) => Effect.Effect<Option.Option<MeasuredVision>>
    /** Locks the Vision's measure until the transaction ends and reads it, after `holdVision`. */
    readonly lock: (visionId: VisionId, measureId: MeasureId) => Effect.Effect<Option.Option<Measure>>
    /** The Vision's measures in the order they were added. */
    readonly ofVision: (visionId: VisionId) => Effect.Effect<readonly Measure[]>
    /** Locks the Workspace and then the Vision for its deletion, so a read after it sees its current owner and members. */
    readonly holdForDeletion: (workspaceId: string, visionId: VisionId) => Effect.Effect<void>
    /** False when the Vision already has a measure by that name. */
    readonly insert: (measure: Measure) => Effect.Effect<boolean>
    /** False when the Vision already has another measure by that name. */
    readonly update: (measure: Measure) => Effect.Effect<boolean>
    readonly delete: (measureId: MeasureId) => Effect.Effect<void>
    /** The measure's value kept under `id`. */
    readonly valueOf: (measureId: MeasureId, id: string) => Effect.Effect<Option.Option<MeasureValue>>
    /** The newest value of a measure locked with `lock` that every reader of its Vision may see. */
    readonly newest: (measureId: MeasureId) => Effect.Effect<Option.Option<OrderedMeasureValue>>
    /**
     * Keeps the value as the next recorded of a measure locked with `lock`, and gives where it sorts. A catalog value
     * keeps the Missions and Teams it was computed from.
     */
    readonly addValue: (
      measureId: MeasureId,
      id: string,
      value: MeasureValue,
      sources?: readonly CatalogValueSource[]
    ) => Effect.Effect<OrderedMeasureValue>
    /**
     * Each measure's newest value and its values from `since` on, all of them without it; of a catalog measure, only
     * those every reader of its Vision may see.
     */
    readonly histories: (
      measureIds: readonly MeasureId[],
      since: Date | undefined
    ) => Effect.Effect<ReadonlyMap<MeasureId, MeasureHistory>>
  }
>()('@kitman/tasks/MeasureRepository') {}

/**
 * Why pickup launches: the Task entered a pickup state, its last open blocker finished while it sat in one, or it sits
 * in one with a start that was refused and is tried again.
 */
export type PickupTrigger = 'picked_up' | 'unblocked' | 'retried'

/**
 * Starts the Task Type's default Loop for a Task agents picked up, planned and admitted in the caller's transaction,
 * the same launch as "Start run", and records its Run or why it started none. It decides who owns the Run by
 * `pickupOwner`: a `picked_up` launch records the person behind `actor`, and an `unblocked` or `retried` one starts for that
 * person. A `retried` launch that starts nothing records nothing.
 * It gives what the Run is missing (`owner` when nobody would own it) and who would own it, empty when one started, the
 * Task is held or already has an unsettled Run, and the ChangeRequests to choose between when it cannot tell which.
 * Without orchestration it starts nothing.
 */
export const RunLauncher = Context.Reference<{
  readonly launch: (input: {
    readonly taskId: TaskId
    readonly actor: Actor
    readonly trigger: PickupTrigger
  }) => Effect.Effect<{
    readonly missing: readonly string[]
    readonly choices?: readonly string[]
    /** Why the launch failed, when it was not for something missing. */
    readonly reason?: string
    /** Who would own the Run that could not start, when anyone would. */
    readonly owner?: UserId
  }>
}>('@kitman/tasks/RunLauncher', { defaultValue: () => ({ launch: () => Effect.succeed({ missing: [] }) }) })

/** The Workspace's Labels. Infrastructure failures are defects. */
export class LabelRepository extends Context.Service<
  LabelRepository,
  {
    /** The Workspace's Labels by name. */
    readonly inWorkspace: (workspaceId: string) => Effect.Effect<readonly Label[]>
    /** The Workspace's Labels with these ids; an id it has no Label for is left out. */
    readonly among: (workspaceId: string, labelIds: readonly LabelId[]) => Effect.Effect<readonly Label[]>
    readonly find: (labelId: LabelId) => Effect.Effect<Option.Option<Label>>
    readonly insert: (label: Label) => Effect.Effect<void>
    /** The Workspace's Label of this one's name, ignoring case; `label` itself, now inserted, when it has none. */
    readonly ensure: (label: Label) => Effect.Effect<Label>
    readonly update: (label: Label) => Effect.Effect<void>
    /** Removes the Label and takes it off its Tasks. */
    readonly delete: (labelId: LabelId) => Effect.Effect<void>
  }
>()('@kitman/tasks/LabelRepository') {}

/** The Workspace's Projects with their Milestones. Infrastructure failures are defects. */
export class MissionRepository extends Context.Service<
  MissionRepository,
  {
    /** The Workspace's Projects by name. */
    readonly inWorkspace: (workspaceId: string) => Effect.Effect<readonly Mission[]>
    readonly find: (projectId: MissionId) => Effect.Effect<Option.Option<Mission>>
    /** The Workspace's Projects the reader may not see. */
    readonly hiddenIn: (workspaceId: string) => Effect.Effect<ReadonlySet<MissionId>>
    readonly insert: (project: Mission) => Effect.Effect<void>
    /** Saves a changed Project and its Milestones over `previousRevision`; false when another change saved first. */
    readonly update: (project: Mission, previousRevision: number) => Effect.Effect<boolean>
    readonly delete: (projectId: MissionId) => Effect.Effect<void>
    /** Locks the Mission's row until the transaction ends, whoever reads; false when there is no such Mission. */
    readonly lock: (projectId: MissionId) => Effect.Effect<boolean>
    /** Records the Update; the Project's and its Visions' reads are read again. */
    readonly postUpdate: (workspaceId: string, update: MissionUpdate) => Effect.Effect<void>
    readonly updatesOf: (projectId: MissionId) => Effect.Effect<readonly MissionUpdate[]>
    readonly updatesIn: (workspaceId: string) => Effect.Effect<readonly MissionUpdate[]>
    /** False when the Mission already holds an Update under the draft's key. */
    readonly insertDraft: (workspaceId: string, draft: MissionUpdateDraft) => Effect.Effect<boolean>
    readonly findDraft: (draftId: MissionUpdateId) => Effect.Effect<Option.Option<MissionUpdateDraft>>
    /** The Update or draft the drafter wrote under `draftKey`, posted or not. */
    readonly byDraftKey: (
      projectId: MissionId,
      draftKey: string
    ) => Effect.Effect<
      Option.Option<{ readonly draft: MissionUpdateDraft; readonly postedAt?: Date; readonly autoPosted?: AutoPosted }>
    >
    /** The Mission's unposted drafts, oldest first. */
    readonly draftsIn: (projectId: MissionId) => Effect.Effect<readonly MissionUpdateDraft[]>
    readonly draftsOf: (projectId: MissionId, addresseeId: UserId) => Effect.Effect<readonly MissionUpdateDraft[]>
    /** The unposted drafts waiting for this person, in one Workspace or in all of them. */
    readonly draftsAddressedTo: (
      addresseeId: UserId,
      workspaceId?: string
    ) => Effect.Effect<readonly MissionUpdateDraft[]>
    /** False when it was posted or discarded first. */
    readonly readdressDraft: (draftId: MissionUpdateId, addresseeId: UserId) => Effect.Effect<boolean>
    /** The owner of the Vision the Mission serves, whoever reads. */
    readonly visionOwnerOf: (projectId: MissionId) => Effect.Effect<UserId | undefined>
    /** The person the Run acts for. */
    readonly deliveryOwnerOf: (runId: string) => Effect.Effect<UserId | undefined>
    /** Those of these people who are in the Mission's Workspace and may see it. */
    readonly seenBy: (projectId: MissionId, userIds: readonly UserId[]) => Effect.Effect<readonly UserId[]>
    /** Notes on the drafting Run that its draft was discarded because nobody could approve it. */
    readonly noteDraftDropped: (runId: string, draft: MissionUpdateDraft) => Effect.Effect<void>
    /** Posts the draft as `update`; false when it was posted or discarded first. */
    readonly publishDraft: (workspaceId: string, update: MissionUpdate) => Effect.Effect<boolean>
    /** Posts the draft at once as `update`, with no approver; false when the Mission already holds the draft's key. */
    readonly autoPost: (workspaceId: string, draft: MissionUpdateDraft, update: MissionUpdate) => Effect.Effect<boolean>
    /** The PM Runs driving the Mission now: a standalone Mission's PM Run and its pm-mission Child Run. */
    readonly pmRunsOf: (projectId: MissionId) => Effect.Effect<readonly string[]>
    /** The Mission's active auto-post grant, locked against a revoke until the transaction ends. */
    readonly activeAutoPost: (projectId: MissionId) => Effect.Effect<Option.Option<MissionPmPostGrant>>
    /** False when the Mission already has an active grant. */
    readonly grantAutoPost: (workspaceId: string, grant: MissionPmPostGrant) => Effect.Effect<boolean>
    /** Revokes the active grant, by a person or, with none, by Kitman for `reason`; false when there was none. */
    readonly revokeAutoPost: (
      projectId: MissionId,
      revoked: { readonly by?: UserId; readonly reason: string; readonly at: Date }
    ) => Effect.Effect<boolean>
    /** Lapses, by Kitman for `reason`, the active grants of the Missions the person leads; how many it lapsed. */
    readonly lapseAutoPostLedBy: (
      leadId: UserId,
      workspaceId: string | undefined,
      lapsed: { readonly reason: string; readonly at: Date }
    ) => Effect.Effect<number>
    /** The Mission's unrevoked delivery grant, live or expired. */
    readonly unrevokedDeliveryGrant: (projectId: MissionId) => Effect.Effect<Option.Option<MissionDeliveryGrant>>
    /**
     * Whether the Mission has an unrevoked tag/deploy delivery grant that must stay alive after completion for an
     * unreleased completing merge or an unsettled `pm:release` Run shipping one.
     */
    readonly hasPendingCompletingRelease: (projectId: MissionId) => Effect.Effect<boolean>
    /** Records the grant; the Mission must hold no unrevoked one. */
    readonly insertDeliveryGrant: (workspaceId: string, grant: MissionDeliveryGrant) => Effect.Effect<void>
    /** Revokes the unrevoked grant, by a person or, with none, by Kitman for `reason`; false when there was none. */
    readonly revokeDeliveryGrant: (
      projectId: MissionId,
      revoked: { readonly by?: UserId; readonly reason: string; readonly at: Date }
    ) => Effect.Effect<boolean>
    /** Revokes, by Kitman for `reason`, the unrevoked delivery grants of the Missions the person leads. */
    readonly revokeDeliveryGrantsLedBy: (
      leadId: UserId,
      workspaceId: string | undefined,
      revoked: { readonly reason: string; readonly at: Date }
    ) => Effect.Effect<void>
    /** Newest first; an unreadable cursor starts over. */
    readonly deliveryGrantActs: (
      projectId: MissionId,
      page: { readonly limit: number; readonly cursor?: string | undefined }
    ) => Effect.Effect<{ readonly items: readonly MissionDeliveryGrantAct[]; readonly nextCursor?: string }>
    /** False when it was posted or discarded first. */
    readonly discardDraft: (draftId: MissionUpdateId) => Effect.Effect<boolean>
    /** What progress needs of every Task planned into the Workspace's Projects. */
    readonly plannedTasks: (
      workspaceId: string
    ) => Effect.Effect<readonly (PlannedTask & { readonly projectId: MissionId })[]>
  }
>()('@kitman/tasks/ProjectRepository') {}

/** The Workspace's Visions and the Projects they group. Infrastructure failures are defects. */
export class VisionRepository extends Context.Service<
  VisionRepository,
  {
    /** The Workspace's Visions by name. */
    readonly inWorkspace: (workspaceId: string) => Effect.Effect<readonly Vision[]>
    readonly find: (visionId: VisionId) => Effect.Effect<Option.Option<Vision>>
    readonly insert: (vision: Vision) => Effect.Effect<void>
    /** Saves a changed Vision over `previousRevision`; false when another change saved first. */
    readonly update: (vision: Vision, previousRevision: number) => Effect.Effect<boolean>
    /** Deletes the Vision and its links; its Projects stay. */
    readonly delete: (vision: Vision) => Effect.Effect<void>
    /**
     * Replaces the Project's Vision, giving the one replaced; false, changing nothing, when it already was this one.
     * Not found when the reader can no longer see either side.
     */
    readonly link: (
      vision: Vision,
      projectId: MissionId
    ) => Effect.Effect<
      false | { readonly replaced?: { readonly id: VisionId; readonly visibility: Visibility } },
      VisionNotFound | MissionNotFound
    >
    /** False when the Project did not serve the Vision; not found when the reader can no longer see either side. */
    readonly unlink: (vision: Vision, projectId: MissionId) => Effect.Effect<boolean, VisionNotFound | MissionNotFound>
    /**
     * The Project's lead, its own PM Run when it has one, and the Vision it serves with that Vision's owner, whether or
     * not the reader can see that Vision; locked for the transaction as `link` and `unlink` lock it. Not found when the
     * reader can no longer see either side.
     */
    readonly assignment: (
      vision: Vision,
      projectId: MissionId
    ) => Effect.Effect<
      {
        readonly leadId?: UserId
        readonly pmRunId?: string
        readonly served?: { readonly id: VisionId; readonly ownerId?: UserId }
      },
      VisionNotFound | MissionNotFound
    >
    /** The Vision each of the Workspace's Projects serves, among those the reader can see. */
    readonly links: (
      workspaceId: string
    ) => Effect.Effect<readonly { readonly visionId: VisionId; readonly projectId: MissionId }[]>
    /** The Workspace's removed Vision links whose Project and Vision the reader can both see. */
    readonly removedLinks: (workspaceId: string) => Effect.Effect<
      readonly {
        readonly projectId: MissionId
        readonly projectName: string
        readonly visionId: VisionId
        readonly visionName: string
        readonly linkedAt: Date
        readonly removedAt: Date
      }[]
    >
  }
>()('@kitman/tasks/VisionRepository') {}

/** The Workspace's Task Types. Infrastructure failures are defects. */
export class TaskTypeRepository extends Context.Service<
  TaskTypeRepository,
  {
    /** The Workspace's Task Types in list order. */
    readonly inWorkspace: (workspaceId: string) => Effect.Effect<readonly TaskType[]>
    /** How many Tasks each of the Workspace's Types has; a Type with none is left out. */
    readonly taskCounts: (workspaceId: string) => Effect.Effect<ReadonlyMap<string, number>>
    readonly insert: (type: TaskType) => Effect.Effect<void>
    /** Saves the Types as given, the default flag included. */
    readonly update: (types: readonly TaskType[]) => Effect.Effect<void>
    readonly delete: (typeId: TaskTypeId) => Effect.Effect<void>
    /** Tells the Workspace's live views its Task Types changed, when the transaction commits. */
    readonly announce: (workspaceId: string) => Effect.Effect<void>
  }
>()('@kitman/tasks/TaskTypeRepository') {}

/** The Workspace's Task templates. Infrastructure failures are defects. */
export class TaskTemplateRepository extends Context.Service<
  TaskTemplateRepository,
  {
    /** By name; with a Team, the Workspace's templates and that Team's only. */
    readonly inWorkspace: (workspaceId: string, teamId?: TeamId) => Effect.Effect<readonly TaskTemplate[]>
    readonly find: (templateId: TaskTemplateId) => Effect.Effect<Option.Option<TaskTemplate>>
    readonly insert: (template: TaskTemplate) => Effect.Effect<void>
    readonly update: (template: TaskTemplate) => Effect.Effect<void>
    readonly delete: (templateId: TaskTemplateId) => Effect.Effect<void>
  }
>()('@kitman/tasks/TaskTemplateRepository') {}

/** The Workspace's Saved Views. Infrastructure failures are defects. */
export class SavedViewRepository extends Context.Service<
  SavedViewRepository,
  {
    /** The Workspace's Saved Views by name. */
    readonly inWorkspace: (workspaceId: string) => Effect.Effect<readonly SavedView[]>
    readonly find: (viewId: SavedViewId) => Effect.Effect<Option.Option<SavedView>>
    readonly insert: (view: SavedView) => Effect.Effect<void>
    readonly update: (view: SavedView) => Effect.Effect<void>
    readonly delete: (viewId: SavedViewId) => Effect.Effect<void>
    /** When the person starred each of the Workspace's views they starred. */
    readonly starsOf: (input: {
      readonly workspaceId: string
      readonly person: UserId
    }) => Effect.Effect<ReadonlyMap<SavedViewId, Date>>
    /** Starring a starred view keeps its first star. */
    readonly setStar: (input: {
      readonly viewId: SavedViewId
      readonly person: UserId
      readonly starred: boolean
      readonly at: Date
    }) => Effect.Effect<void>
  }
>()('@kitman/tasks/SavedViewRepository') {}
