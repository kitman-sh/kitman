import { currentDate } from './clock'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import {
  AcceptTask,
  AddTaskLabels,
  LoopReference,
  AssignTask,
  ChangeTaskState,
  CreateTask,
  decideTask,
  DeclineTask,
  EditTask,
  evolveTask,
  GateInMilestone,
  GateNotReady,
  GateStartNotAllowed,
  isParkedByPm,
  isPickupState,
  MissionId,
  defaultLabelColor,
  Label,
  LabelId,
  lacksStatedScope,
  MilestoneId,
  MoveTaskToTeam,
  PlanTask,
  parkedByPmLabel,
  Priority,
  relate,
  RelateTasks,
  RelationKind,
  RemoveTaskLabels,
  ReorderTask,
  SetTaskPriority,
  SetTaskParent,
  SetTaskRepository,
  SetTaskType,
  SnoozeTask,
  TaskBatchFailed,
  TaskChanged,
  TaskDomain,
  TaskId,
  TaskNotFound,
  TaskRelation,
  TaskRelationId,
  TaskRelationNotFound,
  TaskScopeMissing,
  TaskTitle,
  TaskTypeId,
  TeamId,
  TeamNotFound,
  triageIntake,
  triageTurn,
  UnassignTask,
  UnsnoozeTask,
  unrelate,
  UnrelateTasks,
  UserId,
  WorkflowStateId,
  type Actor,
  recordedActor,
  type RelationError,
  type Task,
  type TriageAction,
  type TaskChangeCause,
  type TaskError,
  type TaskEvent,
  type TaskFacts,
  type TaskOrigin,
  type TaskOutcome,
  taskTypeFor,
  type Team
} from '../domain'
import {
  Ids,
  MissionCompletion,
  MissionRepository,
  LabelRepository,
  TaskEventSink,
  TaskRelationRepository,
  TaskRepository,
  TaskTypeRepository,
  TeamDirectory,
  TeamRepository,
  TriageRuleRepository,
  WorkTransaction
} from './ports'
import { lockReleased, madePickup, taskPickup, taskRelease } from './task-pickup'

export const TaskCreate = Schema.Struct({
  teamId: TeamId,
  title: TaskTitle,
  description: Schema.optionalKey(Schema.String),
  acceptanceCriteria: Schema.optionalKey(Schema.Array(Schema.String)),
  /** What is true once the Task is done, in one sentence. */
  promise: Schema.optionalKey(Schema.String),
  /** The cases the Task does not handle. */
  outOfScope: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Primary work domain for dynamic model selection. */
  domain: Schema.optionalKey(TaskDomain),
  /** The Team's default state when left out. */
  stateId: Schema.optionalKey(WorkflowStateId),
  priority: Schema.optionalKey(Priority),
  assigneeId: Schema.optionalKey(UserId),
  repoBindingId: Schema.optionalKey(Schema.String),
  parentId: Schema.optionalKey(TaskId),
  labelIds: Schema.optionalKey(Schema.Array(LabelId)),
  /** The Workspace's default Task Type when left out. */
  typeId: Schema.optionalKey(TaskTypeId),
  projectId: Schema.optionalKey(MissionId),
  /** Made in the Triage view, so it goes to Triage. */
  fromTriage: Schema.optionalKey(Schema.Boolean)
})

/** A new Task, handed to `loop` as soon as it exists. */
export const TaskCreateForLoop = Schema.Struct({
  ...TaskCreate.fields,
  loop: LoopReference,
  /** As on `RunStart`. */
  overrideBlockers: Schema.optionalKey(Schema.Boolean)
})

/** A request to edit a Task's text; a description or Acceptance Criteria carry the revision they were read at, any edit with a stale one is refused, and an empty description or Promise removes it. */
export const TaskEdit = Schema.Struct({
  title: Schema.optionalKey(TaskTitle),
  description: Schema.optionalKey(Schema.String),
  expectedRevision: Schema.optionalKey(Schema.Int),
  acceptanceCriteria: Schema.optionalKey(Schema.Array(Schema.String)),
  promise: Schema.optionalKey(Schema.String),
  outOfScope: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Null removes the domain. */
  domain: Schema.optionalKey(Schema.NullOr(TaskDomain))
}).check(
  Schema.makeFilter(
    edit =>
      (edit.description === undefined && edit.acceptanceCriteria === undefined) ||
      edit.expectedRevision !== undefined || {
        path: ['expectedRevision'],
        issue: 'required with a description or Acceptance Criteria: read the Task and pass its revision'
      },
    {
      toJsonSchema: () => ({
        dependentRequired: { description: ['expectedRevision'], acceptanceCriteria: ['expectedRevision'] }
      })
    }
  )
)

export const TaskStateChange = Schema.Struct({ stateId: WorkflowStateId })

export const TaskPriorityChange = Schema.Struct({ priority: Priority })

export const TaskAssignment = Schema.Struct({ assigneeId: UserId })

/** No Repository when `repoBindingId` is left out. */
export const TaskRepositoryChange = Schema.Struct({
  repoBindingId: Schema.optionalKey(Schema.String)
})

export const TaskLabelsChange = Schema.Struct({ labelIds: Schema.Array(LabelId) })

export const TaskTypeChange = Schema.Struct({ typeId: TaskTypeId })

/** Gives each of the Tasks the Task Type. */
export const TasksTypeChange = Schema.Struct({
  taskIds: Schema.Array(TaskId).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  typeId: TaskTypeId
})

/** Leaving out the Project takes the Task out of any; a Milestone needs its Project. */
export const TaskPlan = Schema.Struct({
  projectId: Schema.optionalKey(MissionId),
  milestoneId: Schema.optionalKey(MilestoneId)
})

/** Relates the Task to another: it blocks it, is related to it, or duplicates it. */
export const TaskRelationAdd = Schema.Struct({ kind: RelationKind, relatedTaskId: TaskId })

export const TaskDuplicateMark = Schema.Struct({ canonicalTaskId: TaskId })

/** The Team's default state when `stateId` is left out. */
export const TriageAccept = Schema.Struct({ stateId: Schema.optionalKey(WorkflowStateId) })

export const TriageDecline = Schema.Struct({
  reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2000)))
})

export const TriageSnooze = Schema.Struct({ until: Schema.DateFromString })

/** No parent when `parentId` is left out. */
export const TaskParentChange = Schema.Struct({ parentId: Schema.optionalKey(TaskId) })

export const TaskTeamMove = Schema.Struct({ teamId: TeamId })

/**
 * One command for every Task of a batch; `assign` without an assignee unassigns, `setRepository` without one clears it,
 * and `setMission` without one takes the Task out of its Mission.
 */
export const TaskBatchCommand = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('changeState'), stateId: WorkflowStateId }),
  Schema.Struct({ kind: Schema.Literal('setPriority'), priority: Priority }),
  Schema.Struct({ kind: Schema.Literal('setType'), typeId: TaskTypeId }),
  Schema.Struct({ kind: Schema.Literal('assign'), assigneeId: Schema.optionalKey(UserId) }),
  Schema.Struct({ kind: Schema.Literal('addLabels'), labelIds: Schema.Array(LabelId) }),
  Schema.Struct({ kind: Schema.Literal('removeLabels'), labelIds: Schema.Array(LabelId) }),
  Schema.Struct({ kind: Schema.Literal('setRepository'), repoBindingId: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ kind: Schema.Literal('moveToTeam'), teamId: TeamId }),
  Schema.Struct({ kind: Schema.Literal('setMission'), missionId: Schema.optionalKey(MissionId) })
])

export type TaskBatchCommand = typeof TaskBatchCommand.Type

export const TaskBatch = Schema.Struct({
  taskIds: Schema.Array(TaskId).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  command: TaskBatchCommand
})

/** Puts the Task between two Tasks of its Team; either may be left out at an end of the list. */
export const TaskReorder = Schema.Struct({
  afterTaskId: Schema.optionalKey(TaskId),
  beforeTaskId: Schema.optionalKey(TaskId)
})

type NewTask = {
  readonly workspaceId: string
  readonly teamId: TeamId
  readonly title: string
  readonly description?: string
  readonly acceptanceCriteria?: readonly string[]
  readonly promise?: string
  readonly outOfScope?: readonly string[]
  readonly plannedPaths?: readonly string[]
  readonly domain?: TaskDomain
  /** The Team's default state when left out. */
  readonly stateId?: WorkflowStateId
  readonly priority?: Priority
  readonly assigneeId?: UserId
  readonly repoBindingId?: string
  readonly parentId?: TaskId
  readonly labelIds?: readonly LabelId[]
  /** The first Type with `outcome`, else the Workspace's default, when left out. */
  readonly typeId?: TaskTypeId
  readonly projectId?: MissionId
  readonly outcome?: TaskOutcome
  readonly origin: TaskOrigin
  readonly actor: Actor
  /** A person's change when left out. */
  readonly cause?: TaskChangeCause
  /** Who launched the Run that makes the Task, when a person did. */
  readonly launchedBy?: UserId
  readonly fromTriage?: boolean
  /** Held from pickup: it lands in `stateId` as asked, never routed to Triage or through its rules. */
  readonly held?: boolean
  /** Made for a Run its caller starts, or picks up with `pickUpMade`, so neither creation nor Triage intake starts one. */
  readonly launching?: boolean
}

/** Who changes which Task, and why. */
type Change = {
  readonly workspaceId: string
  readonly taskId: TaskId
  readonly actor: Actor
  /** A person's change when left out. */
  readonly cause?: TaskChangeCause
}

type ChangeError = TaskNotFound | TaskError

/** The causes of Kitman's own progress on a Run's work. */
const progressCauses: ReadonlySet<TaskChangeCause['kind']> = new Set(['run', 'change_request', 'release'])

export class TaskCommands extends Context.Service<
  TaskCommands,
  {
    /**
     * Makes a Task in its Team, numbered and keyed there, with a TaskCreated history entry; its parent is in any Team.
     * It goes to the Team's Triage when Triage routing says so.
     */
    readonly create: (input: NewTask) => Effect.Effect<Task, ChangeError | TaskScopeMissing>
    readonly edit: (input: Change & typeof TaskEdit.Type) => Effect.Effect<Task, ChangeError>
    readonly changeState: (input: Change & typeof TaskStateChange.Type) => Effect.Effect<Task, ChangeError>
    readonly setPriority: (input: Change & typeof TaskPriorityChange.Type) => Effect.Effect<Task, ChangeError>
    /** Assigns any Workspace member. */
    readonly assign: (input: Change & typeof TaskAssignment.Type) => Effect.Effect<Task, ChangeError>
    readonly unassign: (input: Change) => Effect.Effect<Task, ChangeError>
    /** Puts the Task in any Repository of the Workspace, or none. */
    readonly setRepository: (input: Change & typeof TaskRepositoryChange.Type) => Effect.Effect<Task, ChangeError>
    /** Adds the Workspace's Labels. */
    readonly addLabels: (input: Change & typeof TaskLabelsChange.Type) => Effect.Effect<Task, ChangeError>
    readonly removeLabels: (input: Change & typeof TaskLabelsChange.Type) => Effect.Effect<Task, ChangeError>
    /**
     * Moves the Task to a Backlog state with the Workspace's "Parked by PM" Label, made when missing. Whatever later moves
     * the Task out of Backlog takes the Label off with it.
     */
    readonly park: (input: Change & typeof TaskStateChange.Type) => Effect.Effect<Task, ChangeError>
    readonly setType: (input: Change & typeof TaskTypeChange.Type) => Effect.Effect<Task, ChangeError>
    /** Sets the Type of every Task, or of none when one is refused. */
    readonly setTypes: (
      input: Omit<Change, 'taskId'> & typeof TasksTypeChange.Type
    ) => Effect.Effect<readonly Task[], ChangeError>
    /** Puts the Task in one of the Workspace's Projects and one of its Milestones, or none. */
    readonly plan: (input: Change & typeof TaskPlan.Type) => Effect.Effect<Task, ChangeError>
    readonly reorder: (input: Change & typeof TaskReorder.Type) => Effect.Effect<Task, ChangeError>
    /** Makes the Task a sub-task of any Task in the Workspace, or of none. */
    readonly setParent: (input: Change & typeof TaskParentChange.Type) => Effect.Effect<Task, ChangeError>
    /** Relates two Tasks in any Teams, recording it on both. */
    readonly addRelation: (
      input: Change & typeof TaskRelationAdd.Type
    ) => Effect.Effect<TaskRelation, TaskNotFound | RelationError>
    /** Picks up Tasks made with `launching` that sit in a pickup state, for a caller that related them first. */
    readonly pickUpMade: (input: { readonly taskIds: readonly TaskId[]; readonly actor: Actor }) => Effect.Effect<void>
    /** Removes one of the Task's Relations, recording it on both Tasks. */
    readonly removeRelation: (
      input: Change & { readonly relationId: TaskRelationId }
    ) => Effect.Effect<void, TaskNotFound | TaskRelationNotFound>
    /** Relates the Task as a duplicate of the canonical one and moves it to its Team's duplicate state. */
    readonly markDuplicate: (
      input: Change & typeof TaskDuplicateMark.Type
    ) => Effect.Effect<Task, ChangeError | RelationError>
    /** Takes a Triage Task into a state, the Team's default when left out. */
    readonly accept: (input: Change & typeof TriageAccept.Type) => Effect.Effect<Task, ChangeError>
    /** Takes a Triage Task into the Team's first canceled state, recording the reason. */
    readonly decline: (input: Change & typeof TriageDecline.Type) => Effect.Effect<Task, ChangeError>
    readonly snooze: (input: Change & typeof TriageSnooze.Type) => Effect.Effect<Task, ChangeError>
    /** Ends the Task's snooze; nothing when it has none. */
    readonly unsnooze: (input: Change) => Effect.Effect<Task, ChangeError>
    /** Moves the Task to another Team of the Workspace, under a new key there; its old keys keep naming it. */
    readonly moveToTeam: (input: Change & typeof TaskTeamMove.Type) => Effect.Effect<Task, ChangeError>
    /** Applies the command to every Task, or to none when one is refused. */
    readonly batch: (
      input: Omit<Change, 'taskId'> & typeof TaskBatch.Type
    ) => Effect.Effect<readonly Task[], TaskBatchFailed>
    /**
     * The Team a new Task from `person` goes to: the `requested` Team, else the Team they last made a Task in, else
     * the first Team they joined, else the Workspace's first Team.
     */
    readonly chooseTeam: (input: {
      readonly workspaceId: string
      readonly requested?: TeamId
      readonly person?: UserId
    }) => Effect.Effect<TeamId, TeamNotFound>
  }
>()('@kitman/tasks/TaskCommands') {}

export const TaskCommandsLive = Layer.effect(
  TaskCommands,
  Effect.gen(function* () {
    const teams = yield* TeamRepository
    const directory = yield* TeamDirectory
    const tasks = yield* TaskRepository
    const sink = yield* TaskEventSink
    const transaction = yield* WorkTransaction
    const ids = yield* Ids
    const labels = yield* LabelRepository
    const missions = yield* MissionRepository
    const taskTypes = yield* TaskTypeRepository
    const relations = yield* TaskRelationRepository
    const pickUp = yield* taskPickup
    const lockForRelease = yield* lockReleased
    const release = yield* taskRelease
    const pickUpLater = yield* madePickup
    const triageRules = yield* TriageRuleRepository
    const completion = yield* MissionCompletion

    const now = currentDate

    /** The person an actor is or acts for; an agent of a Run acts for the Run's Delivery Owner. */
    const personBehind = (actor: Actor) =>
      actor.type === 'human'
        ? Effect.succeed<string | undefined>(actor.id)
        : actor.onBehalfOf !== undefined
          ? Effect.succeed<string | undefined>(actor.onBehalfOf)
          : actor.type === 'agent' && actor.id.startsWith('run:')
            ? missions.deliveryOwnerOf(actor.id.slice('run:'.length))
            : Effect.succeed<string | undefined>(undefined)

    /** Whoever may start a ready gate: the Mission's lead, its Vision's owner or an admin; Kitman itself too. */
    const mayStartGate = (actor: Actor, workspaceId: string, missionId: MissionId) =>
      Effect.gen(function* () {
        if (actor.type === 'system') return true

        const person = yield* personBehind(actor)

        if (person === undefined) return false

        const mission = Option.getOrUndefined(yield* missions.find(missionId))

        if (mission?.leadId === person || (yield* missions.visionOwnerOf(missionId)) === person) return true

        return (yield* directory.adminsOf(workspaceId)).includes(UserId.make(person))
      })

    const atWork = (team: Team, task: Task) => isPickupState(team, task.stateId) || task.stateCategory === 'started'

    /**
     * Refuses a gate Task into a Milestone, and from rest into a pickup or started state before it is ready or for
     * someone who may not start it. Kitman's own progress on a Run's work passes: Run admission let it start.
     */
    const refuseGateChange = (
      change: { readonly task: Task; readonly next: Task; readonly from: Team; readonly to: Team },
      by: { readonly actor: Actor; readonly cause?: TaskChangeCause | undefined }
    ) =>
      Effect.gen(function* () {
        const { task, next } = change
        const entersMilestone = next.milestoneId !== undefined && next.milestoneId !== task.milestoneId
        const progress = by.cause !== undefined && progressCauses.has(by.cause.kind)
        const starts = !progress && atWork(change.to, next) && !atWork(change.from, task)

        if (!entersMilestone && !starts) return

        const gate = yield* completion.gateOf(task.id)

        if (gate === undefined) return

        if (entersMilestone) return yield* new GateInMilestone({ taskId: task.id, missionId: gate.missionId })

        if (!gate.ready) {
          const seen = yield* tasks.findAll(gate.notReleased)

          return yield* new GateNotReady({ taskId: task.id, missionId: gate.missionId, notReleased: seen.length })
        }

        if (!(yield* mayStartGate(by.actor, task.workspaceId, gate.missionId)))
          return yield* new GateStartNotAllowed({ taskId: task.id, missionId: gate.missionId })
      })

    /** The facts a change naming people needs: which of them are in the Workspace, not every member. */
    const memberFacts = (workspaceId: string, userIds: readonly UserId[]) =>
      Effect.map(directory.peopleAmong(workspaceId, userIds), found => ({
        workspaceMembers: new Set<string>(found.map(person => person.id))
      }))

    /** The facts a change naming Labels needs: which of them are the Workspace's, not every Label it has. */
    const labelFacts = (workspaceId: string, labelIds: readonly LabelId[]) =>
      Effect.map(labels.among(workspaceId, labelIds), found => ({
        workspaceLabels: new Set<string>(found.map(label => label.id))
      }))

    const workspaceTypes = (workspaceId: string) =>
      Effect.map(taskTypes.inWorkspace(workspaceId), found => new Set<string>(found.map(type => type.id)))

    /** The Type a new Task gets: the one it names, else the first with its Outcome, else the Workspace's default. */
    const typeFor = (workspaceId: string, typeId: TaskTypeId | undefined, outcome: TaskOutcome | undefined) =>
      Effect.flatMap(taskTypes.inWorkspace(workspaceId), found => {
        const chosen = typeId ?? taskTypeFor(found, outcome)?.id

        return chosen === undefined
          ? Effect.die(`Workspace ${workspaceId} has no default Task Type`)
          : Effect.succeed({ typeId: chosen, workspaceTypes: new Set<string>(found.map(type => type.id)) })
      })

    const taskIn = (workspaceId: string, taskId: TaskId) =>
      Effect.flatMap(tasks.find(taskId), found =>
        Option.isSome(found) && found.value.workspaceId === workspaceId
          ? Effect.succeed(found.value)
          : Effect.fail(new TaskNotFound({ taskId }))
      )

    /** Saves what `events` did to the Task it read, records them, and starts agents on Tasks they move to pickup. */
    const record = (
      task: Task,
      events: readonly TaskEvent[],
      teamOf: (teamId: TeamId) => Team | undefined,
      launching = false
    ) =>
      Effect.gen(function* () {
        const next = events.reduce(evolveTask, task)

        if (next === undefined || events.length === 0) return task

        const from = teamOf(task.teamId)
        const to = teamOf(next.teamId)

        if (from !== undefined && to !== undefined)
          yield* refuseGateChange({ task, next, from, to }, { actor: { type: 'system', id: 'triage' } })

        if (!(yield* tasks.update(next, task.revision))) return yield* Effect.die(`Task ${task.id} changed in Triage`)

        if (next.key !== task.key) yield* tasks.rekey(next)

        const eachMove = <A, E, R>(
          step: (from: Team, to: Team, moved: readonly TaskEvent[]) => Effect.Effect<A, E, R>
        ) =>
          Effect.forEach(events, event => {
            const from = teamOf(event._tag === 'TaskMovedTeam' ? event.fromTeamId : event.task.teamId)
            const to = teamOf(event.task.teamId)

            return from === undefined || to === undefined ? Effect.void : step(from, to, [event])
          })

        yield* eachMove(lockForRelease)
        yield* sink.publish(events)

        if (!launching) yield* eachMove(pickUp)

        return next
      })

    /** Gives a Triage Task nobody is assigned to whoever is on its Team's triage duty, and passes the turn on. */
    const takeTurn = (task: Task) =>
      Effect.gen(function* () {
        if (task.stateCategory !== 'triage' || task.assigneeId !== undefined) return task

        const team = Option.getOrUndefined(yield* teams.find(task.teamId))
        const turn = team === undefined ? undefined : triageTurn(team.triageResponsibility)

        if (team === undefined || turn === undefined) return task

        yield* teams.setTriageIndex(team.id, turn.index)
        yield* teams.announce(team)

        const command = new AssignTask({
          taskId: task.id,
          workspaceId: task.workspaceId,
          actor: { type: 'system', id: `triage_responsibility:${team.id}` },
          cause: { kind: 'triage_responsibility', teamId: team.id },
          at: yield* now,
          assigneeId: turn.assignee
        })

        const events = yield* Effect.orDie(
          Effect.fromResult(
            decideTask(task, command, { team, number: task.number, workspaceMembers: new Set([turn.assignee]) })
          )
        )

        return yield* record(task, events, () => team)
      })

    /**
     * Runs the Triage Rules of each Team a Task entering Triage passes through, then gives it to whoever is on triage
     * duty where it lands. The rules run once to learn which Teams they hand it to, so each takes its number in turn.
     */
    const intake = (task: Task, launching = false) =>
      Effect.gen(function* () {
        if (task.stateCategory !== 'triage') return task

        const { workspaceId } = task
        const rules = (yield* triageRules.inWorkspace(workspaceId)).filter(rule => rule.enabled)

        if (rules.length === 0) return yield* takeTurn(task)

        const [workspaceTeams, members] = yield* Effect.all([
          teams.inWorkspace(workspaceId),
          directory.members(workspaceId)
        ])

        const triageTeams = new Map(
          workspaceTeams.map(team => [
            team.id,
            {
              team,
              members: new Set<string>(members.get(team.id)),
              rules: rules.filter(rule => rule.teamId === team.id)
            }
          ])
        )

        // Only what the rules' actions name is checked against the Workspace.
        const namedBy = <A>(pick: (action: TriageAction) => readonly A[]) => [
          ...new Set(rules.flatMap(rule => rule.actions.flatMap(pick)))
        ]

        const named = namedBy(action =>
          action.kind === 'setRepository' && action.repoBindingId !== undefined ? [action.repoBindingId] : []
        )

        const assignees = namedBy(action => (action.kind === 'assign' ? [action.assigneeId] : []))
        const labelIds = namedBy(action => (action.kind === 'addLabels' ? action.labelIds : []))

        const facts = {
          teams: triageTeams,
          ...(yield* memberFacts(workspaceId, assignees)),
          ...(yield* labelFacts(workspaceId, labelIds)),
          workspaceTypes: yield* workspaceTypes(workspaceId),
          repositories: new Set(
            yield* Effect.filter(named, repoBindingId => tasks.repositoryInWorkspace(workspaceId, repoBindingId))
          ),
          at: yield* now
        }

        const handOffs: TeamId[] = []

        triageIntake(task, {
          ...facts,
          number: teamId => {
            handOffs.push(teamId)

            return 0
          }
        })

        const numbers = yield* Effect.forEach(handOffs, teamId =>
          Effect.flatMap(
            tasks.nextNumber(teamId),
            Option.match({ onNone: () => Effect.die(`Team ${teamId} has no task record`), onSome: Effect.succeed })
          )
        )

        const events = triageIntake(task, { ...facts, number: () => numbers.shift() ?? 0 })
        const ruled = yield* record(task, events, teamId => triageTeams.get(teamId)?.team, launching)

        return yield* takeTurn(ruled)
      })

    /** `events`, then the "Parked by PM" Label's removal when they take the Task out of Backlog. */
    const leavingPark = (input: Change, task: Task, events: readonly TaskEvent[], team: Team) =>
      Effect.gen(function* () {
        const next = events.reduce(evolveTask, task)

        if (next === undefined || task.stateCategory !== 'backlog' || next.stateCategory === 'backlog') return events

        const marks = (yield* labels.among(input.workspaceId, next.labelIds)).filter(isParkedByPm)

        if (marks.length === 0) return events

        const command = new RemoveTaskLabels({
          ...changeOf(input, next.updatedAt),
          labelIds: marks.map(label => label.id)
        })

        return [...events, ...(yield* Effect.fromResult(decideTask(next, command, { team, number: next.number })))]
      })

    /** Decides `command` on the Task with what `facts` loads, saves it over the revision it read, and records history. */
    const apply = <E = never>(
      input: Change,
      command: (at: Date) => Exclude<Parameters<typeof decideTask>[1], CreateTask>,
      facts: (task: Task) => Effect.Effect<Partial<TaskFacts>, E> = () => Effect.succeed({})
    ) =>
      transaction.run(
        Effect.gen(function* () {
          const task = yield* taskIn(input.workspaceId, input.taskId)
          const team = Option.getOrUndefined(yield* teams.find(task.teamId))

          if (team === undefined) return yield* Effect.die(`Task ${task.id} has no Team`)

          const decided = { team, number: task.number, ...(yield* facts(task)) }
          const commanded = yield* Effect.fromResult(decideTask(task, command(yield* now), decided))
          const events = yield* leavingPark(input, task, commanded, decided.destination?.team ?? team)

          const next = events.reduce(evolveTask, task)

          if (next === undefined || events.length === 0) return task

          yield* refuseGateChange({ task, next, from: team, to: decided.destination?.team ?? team }, input)

          if (!(yield* tasks.update(next, task.revision)))
            return yield* new TaskChanged({
              taskId: task.id,
              revision: (yield* taskIn(task.workspaceId, task.id)).revision
            })

          if (next.key !== task.key) yield* tasks.rekey(next)

          yield* lockForRelease(team, decided.destination?.team ?? team, events)
          yield* sink.publish(events)
          yield* pickUp(team, decided.destination?.team ?? team, events)

          const enteredTriage = task.stateCategory !== 'triage' || events.some(event => event._tag === 'TaskMovedTeam')

          return enteredTriage ? yield* intake(next) : next
        })
      )

    const planTask = (input: Change & typeof TaskPlan.Type) => {
      const { projectId, milestoneId } = input

      return apply(
        input,
        at =>
          new PlanTask({
            ...changeOf(input, at),
            ...(projectId === undefined ? undefined : { projectId }),
            ...(milestoneId === undefined ? undefined : { milestoneId })
          }),
        () =>
          projectId === undefined
            ? Effect.succeed({})
            : Effect.map(missions.find(projectId), found =>
                Option.isSome(found) && found.value.workspaceId === input.workspaceId ? { project: found.value } : {}
              )
      )
    }

    /** Puts the Task in the Mission, or none; it keeps its Milestone when it is in that Mission already. */
    const setMission = (input: Change & { readonly missionId: MissionId | undefined }) =>
      Effect.flatMap(taskIn(input.workspaceId, input.taskId), task => {
        const { missionId, ...change } = input

        if (missionId === undefined) return planTask(change)

        return planTask({
          ...change,
          projectId: missionId,
          ...(task.projectId === missionId && task.milestoneId !== undefined
            ? { milestoneId: task.milestoneId }
            : undefined)
        })
      })

    const changeOf = (input: Change, at: Date) => ({
      taskId: input.taskId,
      workspaceId: input.workspaceId,
      actor: input.actor,
      ...(input.cause === undefined ? undefined : { cause: input.cause }),
      at
    })

    const setType = (input: Change & typeof TaskTypeChange.Type) =>
      apply(
        input,
        at => new SetTaskType({ ...changeOf(input, at), typeId: input.typeId }),
        () => Effect.map(workspaceTypes(input.workspaceId), found => ({ workspaceTypes: found }))
      )

    const addRelation = (input: Change & typeof TaskRelationAdd.Type) =>
      transaction.run(
        Effect.gen(function* () {
          const task = yield* taskIn(input.workspaceId, input.taskId)
          const related = yield* taskIn(input.workspaceId, input.relatedTaskId)
          const at = yield* now

          const command = new RelateTasks({
            ...changeOf(input, at),
            relationId: TaskRelationId.make(yield* ids.next),
            kind: input.kind,
            relatedTaskId: related.id
          })

          const edges = yield* relations.around({
            workspaceId: input.workspaceId,
            taskId: task.id,
            relatedTaskId: related.id
          })

          const events = yield* Effect.fromResult(relate(task, related, command, edges))

          const relation = new TaskRelation({
            id: command.relationId,
            workspaceId: input.workspaceId,
            kind: input.kind,
            taskId: task.id,
            relatedTaskId: related.id,
            creator: recordedActor(input.actor),
            createdAt: at
          })

          yield* relations.insert(relation)
          yield* sink.publish(events)

          return relation
        })
      )

    const teamIn = (workspaceId: string, teamId: TeamId) =>
      Effect.flatMap(teams.find(teamId), found =>
        Option.isSome(found) && found.value.workspaceId === workspaceId
          ? Effect.succeed(found.value)
          : Effect.fail(new TeamNotFound({ teamId }))
      )

    /**
     * Takes the Team's next number. A Team in another Workspace is refused by the read that follows, and the
     * transaction gives its number back.
     */
    const takeNumber = (teamId: TeamId) =>
      Effect.flatMap(
        tasks.nextNumber(teamId),
        Option.match({ onNone: () => Effect.fail(new TeamNotFound({ teamId })), onSome: Effect.succeed })
      )

    /** Takes the Team's next number, then reads it: taking the number locks it against a concurrent re-key. */
    const destinationOf = (workspaceId: string, teamId: TeamId) =>
      Effect.gen(function* () {
        const number = yield* takeNumber(teamId)
        const team = yield* teamIn(workspaceId, teamId)
        const members = new Set<string>(yield* directory.membersOf(workspaceId, team.id))

        return { destination: { team, members, number } }
      })

    const moveToTeam = (input: Change & typeof TaskTeamMove.Type) =>
      apply(
        input,
        at => new MoveTaskToTeam({ ...changeOf(input, at), teamId: input.teamId }),
        task => (task.teamId === input.teamId ? Effect.succeed({}) : destinationOf(input.workspaceId, input.teamId))
      )

    const service = TaskCommands.of({
      create: Effect.fn('TaskCommands.create')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            if (input.parentId !== undefined) yield* taskIn(input.workspaceId, input.parentId)

            // What the Team's number lock does not guard is read before taking it, so creates in a Team queue less.
            const { teamId: _, typeId: __, outcome: ___, projectId, launching, ...fields } = input
            const { typeId, workspaceTypes: types } = yield* typeFor(input.workspaceId, input.typeId, input.outcome)
            const teamMembers = new Set<string>(yield* directory.membersOf(input.workspaceId, input.teamId))
            const scopeGuide = lacksStatedScope(input) ? yield* teams.requiredScopeGuide(input.teamId) : Option.none()

            const facts = {
              ...(input.assigneeId === undefined
                ? undefined
                : yield* memberFacts(input.workspaceId, [input.assigneeId])),
              ...(input.repoBindingId === undefined
                ? undefined
                : { repositoryExists: yield* tasks.repositoryInWorkspace(input.workspaceId, input.repoBindingId) }),
              ...(input.labelIds === undefined ? undefined : yield* labelFacts(input.workspaceId, input.labelIds))
            }

            const number = yield* takeNumber(input.teamId)
            // Read after taking the number: that locks the Team, so a re-key either finished or waits for this Task.
            const team = yield* teamIn(input.workspaceId, input.teamId)

            if (Option.isSome(scopeGuide))
              return yield* new TaskScopeMissing({ teamId: team.id, missing: ['promise'], guide: scopeGuide.value })

            const command = new CreateTask({
              ...fields,
              teamId: team.id,
              typeId,
              taskId: TaskId.make(yield* ids.next),
              at: yield* now
            })

            const events = yield* Effect.fromResult(
              decideTask(undefined, command, { team, teamMembers, number, workspaceTypes: types, ...facts })
            )

            const task = events.reduce(evolveTask, undefined)

            if (task === undefined) return yield* Effect.die('CreateTask left no Task')

            yield* tasks.insert(task)
            yield* sink.publish(events)

            const created = yield* intake(task, launching === true)

            const planned =
              projectId === undefined
                ? created
                : yield* planTask({
                    workspaceId: input.workspaceId,
                    taskId: created.id,
                    actor: input.actor,
                    ...(input.cause === undefined ? undefined : { cause: input.cause }),
                    projectId
                  })

            // Picked up once in its Project, so its Run delivers where the Task does.
            if (launching !== true) yield* pickUp(team, team, events)

            return planned
          })
        )
      }),
      edit: Effect.fn('TaskCommands.edit')(function* (input) {
        return yield* apply(
          input,
          at =>
            new EditTask({
              ...changeOf(input, at),
              ...(input.title === undefined ? undefined : { title: input.title }),
              ...(input.description === undefined ? undefined : { description: input.description }),
              ...(input.expectedRevision === undefined ? undefined : { expectedRevision: input.expectedRevision }),
              ...(input.acceptanceCriteria === undefined
                ? undefined
                : { acceptanceCriteria: input.acceptanceCriteria }),
              ...(input.promise === undefined ? undefined : { promise: input.promise }),
              ...(input.outOfScope === undefined ? undefined : { outOfScope: input.outOfScope }),
              ...(input.domain === undefined ? undefined : { domain: input.domain })
            })
        )
      }),
      changeState: Effect.fn('TaskCommands.changeState')(function* (input) {
        return yield* apply(
          input,
          at =>
            new ChangeTaskState({
              ...changeOf(input, at),
              stateId: input.stateId
            })
        )
      }),
      setPriority: Effect.fn('TaskCommands.setPriority')(function* (input) {
        return yield* apply(
          input,
          at =>
            new SetTaskPriority({
              ...changeOf(input, at),
              priority: input.priority
            })
        )
      }),
      assign: Effect.fn('TaskCommands.assign')(function* (input) {
        return yield* apply(
          input,
          at =>
            new AssignTask({
              ...changeOf(input, at),
              assigneeId: input.assigneeId
            }),
          () => memberFacts(input.workspaceId, [input.assigneeId])
        )
      }),
      unassign: Effect.fn('TaskCommands.unassign')(function* (input) {
        return yield* apply(input, at => new UnassignTask(changeOf(input, at)))
      }),
      setRepository: Effect.fn('TaskCommands.setRepository')(function* (input) {
        const { repoBindingId } = input

        return yield* apply(
          input,
          at =>
            new SetTaskRepository({
              ...changeOf(input, at),
              ...(repoBindingId === undefined ? undefined : { repoBindingId })
            }),
          () =>
            repoBindingId === undefined
              ? Effect.succeed({})
              : Effect.map(tasks.repositoryInWorkspace(input.workspaceId, repoBindingId), repositoryExists => ({
                  repositoryExists
                }))
        )
      }),
      addLabels: Effect.fn('TaskCommands.addLabels')(function* (input) {
        return yield* apply(
          input,
          at => new AddTaskLabels({ ...changeOf(input, at), labelIds: input.labelIds }),
          () => labelFacts(input.workspaceId, input.labelIds)
        )
      }),
      removeLabels: Effect.fn('TaskCommands.removeLabels')(function* (input) {
        return yield* apply(input, at => new RemoveTaskLabels({ ...changeOf(input, at), labelIds: input.labelIds }))
      }),
      park: Effect.fn('TaskCommands.park')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const parked = yield* labels.ensure(
              new Label({
                id: LabelId.make(yield* ids.next),
                workspaceId: input.workspaceId,
                name: parkedByPmLabel,
                color: defaultLabelColor(parkedByPmLabel)
              })
            )

            yield* apply(input, at => new ChangeTaskState({ ...changeOf(input, at), stateId: input.stateId }))

            return yield* apply(
              input,
              at => new AddTaskLabels({ ...changeOf(input, at), labelIds: [parked.id] }),
              () => labelFacts(input.workspaceId, [parked.id])
            )
          })
        )
      }),
      setType: Effect.fn('TaskCommands.setType')(function* (input) {
        return yield* setType(input)
      }),
      setTypes: Effect.fn('TaskCommands.setTypes')(function* (input) {
        const { taskIds, ...change } = input

        return yield* transaction.run(Effect.forEach(taskIds, taskId => setType({ ...change, taskId })))
      }),
      plan: Effect.fn('TaskCommands.plan')(function* (input) {
        return yield* planTask(input)
      }),
      reorder: Effect.fn('TaskCommands.reorder')(function* (input) {
        const sortKeyOf = (task: Task, taskId: TaskId) =>
          Effect.flatMap(taskIn(input.workspaceId, taskId), found =>
            found.teamId === task.teamId ? Effect.succeed(found.sortKey) : Effect.fail(new TaskNotFound({ taskId }))
          )

        return yield* apply(
          input,
          at => new ReorderTask(changeOf(input, at)),
          task =>
            Effect.gen(function* () {
              return {
                ...(input.afterTaskId === undefined ? undefined : { after: yield* sortKeyOf(task, input.afterTaskId) }),
                ...(input.beforeTaskId === undefined
                  ? undefined
                  : { before: yield* sortKeyOf(task, input.beforeTaskId) })
              }
            })
        )
      }),
      setParent: Effect.fn('TaskCommands.setParent')(function* (input) {
        const { parentId } = input

        return yield* apply(
          input,
          at => new SetTaskParent({ ...changeOf(input, at), ...(parentId === undefined ? undefined : { parentId }) }),
          () =>
            parentId === undefined
              ? Effect.succeed({})
              : Effect.andThen(taskIn(input.workspaceId, parentId), parent =>
                  Effect.map(relations.parentsAbove(input.workspaceId, parent.id), parentOf => ({ parentOf }))
                )
        )
      }),
      addRelation: Effect.fn('TaskCommands.addRelation')(function* (input) {
        return yield* addRelation(input)
      }),
      pickUpMade: Effect.fn('TaskCommands.pickUpMade')(function* (input) {
        return yield* transaction.run(pickUpLater(input.taskIds, input.actor))
      }),
      removeRelation: Effect.fn('TaskCommands.removeRelation')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const relation = Option.getOrUndefined(yield* relations.find(input.relationId))

            if (
              relation === undefined ||
              relation.workspaceId !== input.workspaceId ||
              (relation.taskId !== input.taskId && relation.relatedTaskId !== input.taskId)
            )
              return yield* new TaskRelationNotFound({ relationId: input.relationId })

            const task = yield* taskIn(input.workspaceId, relation.taskId)
            const related = yield* taskIn(input.workspaceId, relation.relatedTaskId)

            const held = relation.kind === 'blocks' && task.stateCategory !== 'completed'

            yield* relations.delete(relation.id)

            if (held) yield* tasks.lockAll([related.id])

            yield* sink.publish(
              unrelate(
                task,
                related,
                new UnrelateTasks({
                  ...changeOf(input, yield* now),
                  taskId: task.id,
                  relationId: relation.id,
                  kind: relation.kind,
                  relatedTaskId: related.id
                })
              )
            )

            if (held) yield* release(task.id, [related.id])
          })
        )
      }),
      markDuplicate: Effect.fn('TaskCommands.markDuplicate')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            yield* addRelation({ ...input, kind: 'duplicate', relatedTaskId: input.canonicalTaskId }).pipe(
              Effect.catchTag('RelationExists', () => Effect.void)
            )

            const task = yield* taskIn(input.workspaceId, input.taskId)
            const team = Option.getOrUndefined(yield* teams.find(task.teamId))
            const duplicate = team?.states.find(state => state.category === 'duplicate')

            if (duplicate === undefined) return yield* Effect.die(`Team ${task.teamId} has no duplicate state`)

            return yield* apply(input, at => new ChangeTaskState({ ...changeOf(input, at), stateId: duplicate.id }))
          })
        )
      }),
      accept: Effect.fn('TaskCommands.accept')(function* (input) {
        const { stateId } = input

        return yield* apply(
          input,
          at => new AcceptTask({ ...changeOf(input, at), ...(stateId === undefined ? undefined : { stateId }) })
        )
      }),
      decline: Effect.fn('TaskCommands.decline')(function* (input) {
        const { reason } = input

        return yield* apply(
          input,
          at => new DeclineTask({ ...changeOf(input, at), ...(reason === undefined ? undefined : { reason }) })
        )
      }),
      snooze: Effect.fn('TaskCommands.snooze')(function* (input) {
        return yield* apply(input, at => new SnoozeTask({ ...changeOf(input, at), until: input.until }))
      }),
      unsnooze: Effect.fn('TaskCommands.unsnooze')(function* (input) {
        // Activity calls this on every Task it touches; one that is not snoozed has nothing to decide.
        const task = yield* taskIn(input.workspaceId, input.taskId)

        if (task.snoozedUntil === undefined) return task

        return yield* apply(input, at => new UnsnoozeTask(changeOf(input, at)))
      }),
      moveToTeam: Effect.fn('TaskCommands.moveToTeam')(function* (input) {
        return yield* moveToTeam(input)
      }),
      batch: Effect.fn('TaskCommands.batch')(function* (input) {
        const { taskIds, command, ...change } = input

        const one = (taskId: TaskId): Effect.Effect<Task, ChangeError> => {
          const each = { ...change, taskId }

          switch (command.kind) {
            case 'changeState':
              return service.changeState({ ...each, stateId: command.stateId })
            case 'setPriority':
              return service.setPriority({ ...each, priority: command.priority })
            case 'setType':
              return setType({ ...each, typeId: command.typeId })
            case 'assign':
              return command.assigneeId === undefined
                ? service.unassign(each)
                : service.assign({ ...each, assigneeId: command.assigneeId })
            case 'addLabels':
              return service.addLabels({ ...each, labelIds: command.labelIds })
            case 'removeLabels':
              return service.removeLabels({ ...each, labelIds: command.labelIds })
            case 'setRepository':
              return service.setRepository({
                ...each,
                ...(command.repoBindingId === undefined ? undefined : { repoBindingId: command.repoBindingId })
              })
            case 'moveToTeam':
              return moveToTeam({ ...each, teamId: command.teamId })
            case 'setMission':
              return setMission({ ...each, missionId: command.missionId })
          }
        }

        return yield* transaction.run(
          Effect.forEach(taskIds, taskId =>
            one(taskId).pipe(
              Effect.catch(error =>
                Effect.flatMap(tasks.find(taskId), found =>
                  Effect.fail(
                    new TaskBatchFailed({
                      taskId,
                      ...(Option.isSome(found) ? { key: found.value.key } : undefined),
                      error
                    })
                  )
                )
              )
            )
          )
        )
      }),
      chooseTeam: Effect.fn('TaskCommands.chooseTeam')(function* (input) {
        if (input.requested !== undefined) return (yield* teamIn(input.workspaceId, input.requested)).id

        if (input.person !== undefined) {
          const last = yield* tasks.lastTeamOf(input.workspaceId, input.person)

          if (Option.isSome(last)) return last.value

          const [joined] = yield* directory.teamsOf(input.workspaceId, input.person)

          if (joined !== undefined) return joined
        }

        const [first] = yield* teams.inWorkspace(input.workspaceId)

        if (first === undefined) return yield* new TeamNotFound({ teamId: '' })

        return first.id
      })
    })

    return service
  })
)
