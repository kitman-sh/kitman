import { currentDate } from './clock'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import {
  type Actor,
  RecordedActor,
  decideTask,
  evolveTask,
  isPickupState,
  MoveTaskToTeam,
  parseTaskKey,
  TaskCannotStart,
  TaskDelivery,
  TaskWaitingOn,
  MissionId,
  LabelId,
  MilestoneId,
  Priority,
  RelationKind,
  stateCategories,
  stateCanMatch,
  type StateCategory,
  TaskDomain,
  TaskId,
  TaskListTab,
  TaskNotFound,
  TaskQuery,
  TaskRelationId,
  TaskOrigin,
  TaskProjectedStatus,
  TeamId,
  TeamKey,
  TeamNotFound,
  TriageReason,
  UserId,
  WorkflowStateId,
  type Label,
  type Task,
  type TaskChangeCause,
  type TaskError,
  type TaskType,
  type Team
} from '../domain'
import {
  LabelRepository,
  MissionRepository,
  TaskDeliveryRepository,
  TaskRelationRepository,
  TaskRepository,
  TaskStatuses,
  TaskTypeRepository,
  TeamDirectory,
  TeamRepository,
  type MyTasksRelation,
  type TaskStanding
} from './ports'
import { NotificationRepository } from './inbox'
import type { TaskHistory } from './task-history'
import { TaskKeys } from './task-keys'
import { TaskTypeSummary, taskTypeSummary } from './task-types'
import { onDuty, WorkflowStateView, workflowStateView } from './team-queries'

/** A Task as people and agents read it, with its current key, Team and state. */
export const TaskView = Schema.Struct({
  id: TaskId,
  key: Schema.String,
  workspaceId: Schema.String,
  team: Schema.Struct({ id: TeamId, key: TeamKey, name: Schema.String }),
  number: Schema.Int,
  title: Schema.String,
  description: Schema.optionalKey(Schema.String),
  acceptanceCriteria: Schema.Array(Schema.String),
  /** What is true once the Task is done, in one sentence. */
  promise: Schema.optionalKey(Schema.String),
  /** The cases the Task does not handle, when it names any. */
  outOfScope: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Literal repository-relative file paths the ticket that filed this Task planned to change, when it names any. */
  plannedPaths: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Primary work domain for dynamic model selection. */
  domain: Schema.optionalKey(TaskDomain),
  type: TaskTypeSummary,
  state: WorkflowStateView,
  projectedStatus: TaskProjectedStatus,
  priority: Priority,
  assigneeId: Schema.optionalKey(UserId),
  creator: RecordedActor,
  origin: TaskOrigin,
  repoBindingId: Schema.optionalKey(Schema.String),
  parentId: Schema.optionalKey(TaskId),
  labels: Schema.Array(Schema.Struct({ id: LabelId, name: Schema.String, color: Schema.String })),
  projectId: Schema.optionalKey(MissionId),
  milestoneId: Schema.optionalKey(MilestoneId),
  sortKey: Schema.String,
  startedAt: Schema.optionalKey(Schema.String),
  completedAt: Schema.optionalKey(Schema.String),
  canceledAt: Schema.optionalKey(Schema.String),
  triagedAt: Schema.optionalKey(Schema.String),
  /** Why the Task went to Triage when it was made. */
  triageReason: Schema.optionalKey(TriageReason),
  snoozedUntil: Schema.optionalKey(Schema.String),
  snoozedBy: Schema.optionalKey(Schema.String),
  /** The open blockers holding a Task in a pickup state. */
  waitingOn: Schema.optionalKey(TaskWaitingOn),
  /** What a Task in a pickup state needs before agents can start its Run. */
  cannotStart: Schema.optionalKey(TaskCannotStart),
  /** Where its merged changes are: the branch each merged into and the Releases that contain it; absent with none. */
  delivery: Schema.optionalKey(TaskDelivery),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  revision: Schema.Int
})

export type TaskView = typeof TaskView.Type

/** Another Task as a Relation or a parent names it. */
export const TaskSummary = Schema.Struct({
  id: TaskId,
  key: Schema.String,
  title: Schema.String,
  team: Schema.Struct({ id: TeamId, key: TeamKey, name: Schema.String }),
  state: WorkflowStateView
})

export type TaskSummary = typeof TaskSummary.Type

/** One of a Task's Relations; `inverse` when the Task is its related end: blocked by, or duplicated by, `task`. */
export const TaskRelationView = Schema.Struct({
  id: TaskRelationId,
  kind: RelationKind,
  inverse: Schema.Boolean,
  task: TaskSummary
})

export type TaskRelationView = typeof TaskRelationView.Type

/** A Task's parent and its Relations, oldest first. */
export const TaskRelationList = Schema.Struct({
  parent: Schema.optionalKey(TaskSummary),
  items: Schema.Array(TaskRelationView)
})

export type TaskRelationList = typeof TaskRelationList.Type

/** A Task's sub-tasks, and how many of those not canceled or duplicate are completed. */
export const SubTaskList = Schema.Struct({
  items: Schema.Array(TaskView),
  completed: Schema.Int,
  total: Schema.Int
})

export type SubTaskList = typeof SubTaskList.Type

export const TaskSearchQuery = Schema.Struct({
  query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))
})

export const TaskSearchResults = Schema.Struct({ items: Schema.Array(TaskSummary) })

export type TaskSearchResults = typeof TaskSearchResults.Type

/**
 * Triage Tasks oldest first, each with the Triage Rules that applied to it; a snoozed one carries `snoozedUntil`.
 * `onDuty` names who is on triage duty in each listed Team that has a rotation.
 */
export const TriageList = Schema.Struct({
  items: Schema.Array(Schema.Struct({ ...TaskView.fields, appliedRules: Schema.Array(Schema.String) })),
  onDuty: Schema.Array(Schema.Struct({ teamId: TeamId, userId: UserId }))
})

export type TriageList = typeof TriageList.Type

export const TriageListQuery = Schema.Struct({
  /** Every Team of mine when left out. */
  teamId: Schema.optionalKey(TeamId),
  includeSnoozed: Schema.optionalKey(Schema.Literals(['true', 'false']))
})

/** A page of a Team's Tasks in the query's order, with the Team's states the query can show. */
export const TaskList = Schema.Struct({
  states: Schema.Array(WorkflowStateView),
  items: Schema.Array(TaskView),
  nextCursor: Schema.optionalKey(Schema.String)
})

export type TaskList = typeof TaskList.Type

/** A page of a person's Tasks across the Workspace's Teams. */
export const MyTaskList = Schema.Struct({
  items: Schema.Array(TaskView),
  nextCursor: Schema.optionalKey(Schema.String)
})

export type MyTaskList = typeof MyTaskList.Type

/** A page of the Workspace's Tasks matching a query. */
export const TaskPage = MyTaskList

export type TaskPage = MyTaskList

/** A Team's Tasks in columns, one per Workflow State the query can match in category order, each in the query's order. */
export const TaskBoard = Schema.Struct({
  columns: Schema.Array(
    Schema.Struct({
      state: WorkflowStateView,
      items: Schema.Array(TaskView),
      nextCursor: Schema.optionalKey(Schema.String)
    })
  )
})

export type TaskBoard = typeof TaskBoard.Type

/** A Team view's query: a preset tab's, or one of its own, sent as JSON. */
export const TaskListQuery = Schema.Struct({
  tab: Schema.optionalKey(TaskListTab),
  query: Schema.optionalKey(TaskQuery),
  /** One board column's Tasks, to page on from its `nextCursor`. */
  stateId: Schema.optionalKey(WorkflowStateId),
  cursor: Schema.optionalKey(Schema.String),
  limit: Schema.optionalKey(
    Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 200 }))
  )
})

type QueryInput = {
  readonly workspaceId: string
  readonly query: TaskQuery
  /** Who `me` names. */
  readonly person?: UserId
}

/** What moving a Task to a Team would give it: its key and state there, and whether that is Triage. */
export const MovePreview = Schema.Struct({ key: Schema.String, state: WorkflowStateView, triage: Schema.Boolean })

export type MovePreview = typeof MovePreview.Type

const boardColumnSize = 100

const categoryRank = (category: StateCategory) => stateCategories.indexOf(category)

export class TaskQueries extends Context.Service<
  TaskQueries,
  {
    /** The view of a Task already in hand, such as the one a command just wrote. */
    readonly present: (task: Task) => Effect.Effect<TaskView>
    /** The views of the Workspace's Tasks already in hand, in the order given; one not in the Workspace is left out. */
    readonly presentAll: (input: {
      readonly workspaceId: string
      readonly tasks: readonly Task[]
    }) => Effect.Effect<readonly TaskView[]>
    /** The Task an id, or any key it has had, names. */
    readonly get: (input: {
      readonly workspaceId: string
      readonly ref: string
    }) => Effect.Effect<TaskView, TaskNotFound>
    /** The id of the Task an id, or any key it has had, names; a ref no key matches is taken as the id, unchecked. */
    readonly resolve: (input: {
      readonly workspaceId: string
      readonly ref: string
    }) => Effect.Effect<TaskId, TaskNotFound>
    /** The Workspace's Tasks with these ids, in the order given; an id it has no Task for is left out. */
    readonly getAll: (input: {
      readonly workspaceId: string
      readonly taskIds: readonly TaskId[]
    }) => Effect.Effect<readonly TaskView[]>
    /** The projected status of each of the Workspace's Tasks with these ids the reader may see, by its id. */
    readonly projectedStatuses: (input: {
      readonly workspaceId: string
      readonly taskIds: readonly TaskId[]
    }) => Effect.Effect<ReadonlyMap<string, TaskProjectedStatus>>
    readonly list: (
      input: QueryInput & {
        readonly teamId: TeamId
        readonly stateId?: WorkflowStateId
        readonly cursor?: string
        readonly limit?: number
      }
    ) => Effect.Effect<TaskList, TeamNotFound>
    readonly board: (input: QueryInput & { readonly teamId: TeamId }) => Effect.Effect<TaskBoard, TeamNotFound>
    /** The Workspace's Tasks matching the query, across its Teams. */
    readonly query: (
      input: QueryInput & { readonly cursor?: string; readonly limit?: number }
    ) => Effect.Effect<TaskPage>
    readonly history: (input: {
      readonly workspaceId: string
      readonly taskId: TaskId
    }) => Effect.Effect<TaskHistory, TaskNotFound>
    readonly relations: (input: {
      readonly workspaceId: string
      readonly taskId: TaskId
    }) => Effect.Effect<TaskRelationList, TaskNotFound>
    readonly subTasks: (input: {
      readonly workspaceId: string
      readonly taskId: TaskId
    }) => Effect.Effect<SubTaskList, TaskNotFound>
    /** The Workspace's Tasks a picker offers for `query`: by any key's start, or by the title, latest change first. */
    readonly search: (input: {
      readonly workspaceId: string
      readonly query: string
    }) => Effect.Effect<TaskSearchResults>
    /** The Triage of one Team, or of every Team the person is in. */
    readonly triage: (input: {
      readonly workspaceId: string
      readonly person?: UserId
      readonly teamId?: TeamId
      readonly includeSnoozed?: boolean
    }) => Effect.Effect<TriageList, TeamNotFound>
    /** What `actor` moving the Task to the Team would give it, as the move decides it now. */
    readonly previewMove: (input: {
      readonly workspaceId: string
      readonly taskId: TaskId
      readonly teamId: TeamId
      readonly actor: Actor
      readonly cause?: TaskChangeCause
    }) => Effect.Effect<MovePreview, TaskNotFound | TaskError>
    /** My tasks: those assigned to the person, those they made, or those they follow. */
    readonly mine: (input: {
      readonly workspaceId: string
      readonly userId: UserId
      readonly relation: MyTasksRelation
      readonly cursor?: string
      readonly limit?: number
    }) => Effect.Effect<MyTaskList>
  }
>()('@kitman/tasks/TaskQueries') {}

const iso = (date: Date | undefined) => (date === undefined ? undefined : date.toISOString())

const stateView = (team: Team, task: Task) => {
  const state = team.states.find(candidate => candidate.id === task.stateId)

  return state === undefined
    ? {
        id: task.stateId,
        name: task.stateCategory,
        category: task.stateCategory,
        position: 0,
        color: '#94a3b8',
        agentPickup: false
      }
    : workflowStateView(state)
}

/** The Task's Labels by name; `labels` holds at least the Workspace's Labels the Task has. */
const labelsOf = (task: Task, labels: ReadonlyMap<string, Label>) =>
  task.labelIds
    .flatMap(labelId => {
      const label = labels.get(labelId)

      return label === undefined ? [] : [{ id: label.id, name: label.name, color: label.color }]
    })
    .toSorted((left, right) => left.name.localeCompare(right.name))

/** What a Task view names beside the Task: its Workspace's Labels and Task Types by id, and the Projects it hides. */
export type TaskViewNames = {
  readonly labels: ReadonlyMap<string, Label>
  readonly types: ReadonlyMap<string, TaskType>
  readonly hiddenProjects: ReadonlySet<string>
}

const typeOf = (task: Task, types: ReadonlyMap<string, TaskType>) => {
  const type = types.get(task.typeId)

  return type === undefined ? { id: task.typeId, name: 'Unknown', color: '#95a2b3' } : taskTypeSummary(type)
}

/** What Tasks' views show beside the Tasks themselves, by Task. */
export type TaskViewFacts = {
  /** The open blockers of the Tasks that have some. */
  readonly waiting: ReadonlyMap<TaskId, TaskWaitingOn>
  /** What Tasks' Runs still need; left out by a list that does not show why a Task has not started. */
  readonly cannotStart?: ReadonlyMap<TaskId, TaskCannotStart>
  readonly deliveries: ReadonlyMap<TaskId, TaskDelivery>
  readonly statusOf: (task: TaskStanding) => TaskProjectedStatus
}

/** Reads the facts every Task view shows. */
export const taskViewFacts = Effect.gen(function* () {
  const relations = yield* TaskRelationRepository
  const deliveries = yield* TaskDeliveryRepository
  const statuses = yield* TaskStatuses

  return (taskIds: readonly TaskId[]) =>
    Effect.all(
      { waiting: relations.waitingOn(taskIds), deliveries: deliveries.of(taskIds), statusOf: statuses.of(taskIds) },
      { concurrency: 'unbounded' }
    )
})

/** What a Task's status is projected from; only a Task in a pickup state waits on its blockers. */
const standingOf = (team: Team, task: Task, waiting: TaskViewFacts['waiting']): TaskStanding => ({
  id: task.id,
  state: stateView(team, task),
  categorySince: task.categorySince,
  waitingOn: isPickupState(team, task.stateId) ? waiting.get(task.id) : undefined
})

export const taskView = (team: Team, task: Task, names: TaskViewNames, facts: TaskViewFacts): TaskView => {
  const state = stateView(team, task)
  const standing = standingOf(team, task, facts.waiting)
  const { waitingOn } = standing
  const delivery = facts.deliveries.get(task.id)
  const pickedUp = isPickupState(team, task.stateId)
  const cannotStart = pickedUp ? facts.cannotStart?.get(task.id) : undefined
  const startedAt = iso(task.startedAt)
  const completedAt = iso(task.completedAt)
  const canceledAt = iso(task.canceledAt)
  const triagedAt = iso(task.triagedAt)
  const snoozedUntil = iso(task.snoozedUntil)
  const planned = task.projectId !== undefined && !names.hiddenProjects.has(task.projectId)

  return {
    id: task.id,
    key: task.key,
    workspaceId: task.workspaceId,
    team: { id: team.id, key: team.key, name: team.name },
    number: task.number,
    title: task.title,
    ...(task.description === undefined ? undefined : { description: task.description }),
    acceptanceCriteria: task.acceptanceCriteria,
    ...(task.promise === undefined ? undefined : { promise: task.promise }),
    ...(task.outOfScope.length === 0 ? undefined : { outOfScope: task.outOfScope }),
    ...(task.plannedPaths.length === 0 ? undefined : { plannedPaths: task.plannedPaths }),
    ...(task.domain === undefined ? undefined : { domain: task.domain }),
    type: typeOf(task, names.types),
    state,
    projectedStatus: facts.statusOf(standing),
    priority: task.priority,
    ...(task.assigneeId === undefined ? undefined : { assigneeId: task.assigneeId }),
    creator: task.creator,
    origin: task.origin,
    ...(task.repoBindingId === undefined ? undefined : { repoBindingId: task.repoBindingId }),
    ...(task.parentId === undefined ? undefined : { parentId: task.parentId }),
    labels: labelsOf(task, names.labels),
    ...(planned ? { projectId: task.projectId } : undefined),
    ...(planned && task.milestoneId !== undefined ? { milestoneId: task.milestoneId } : undefined),
    sortKey: task.sortKey,
    ...(startedAt === undefined ? undefined : { startedAt }),
    ...(completedAt === undefined ? undefined : { completedAt }),
    ...(canceledAt === undefined ? undefined : { canceledAt }),
    ...(triagedAt === undefined ? undefined : { triagedAt }),
    ...(task.triageReason === undefined ? undefined : { triageReason: task.triageReason }),
    ...(snoozedUntil === undefined ? undefined : { snoozedUntil }),
    ...(task.snoozedBy === undefined ? undefined : { snoozedBy: task.snoozedBy }),
    ...(waitingOn === undefined || facts.cannotStart === undefined ? undefined : { waitingOn }),
    ...(cannotStart === undefined ? undefined : { cannotStart }),
    ...(delivery === undefined ? undefined : { delivery }),
    createdAt: task.createdAt.toISOString(),
    updatedAt: task.updatedAt.toISOString(),
    revision: task.revision
  }
}

export const TaskQueriesLive = Layer.effect(
  TaskQueries,
  Effect.gen(function* () {
    const tasks = yield* TaskRepository
    const teams = yield* TeamRepository
    const keys = yield* TaskKeys
    const labelRepository = yield* LabelRepository
    const typeRepository = yield* TaskTypeRepository
    const projectRepository = yield* MissionRepository
    const relationRepository = yield* TaskRelationRepository
    const notificationRepository = yield* NotificationRepository
    const directory = yield* TeamDirectory
    const statuses = yield* TaskStatuses
    const viewFactsOf = yield* taskViewFacts

    /** The view facts with why a Task in a pickup state has not started. */
    const factsOf = (taskIds: readonly TaskId[]) =>
      Effect.map(
        Effect.all([viewFactsOf(taskIds), notificationRepository.cannotStart(taskIds)], { concurrency: 'unbounded' }),
        ([facts, cannotStart]) => ({ ...facts, cannotStart })
      )

    /** The names views show; given the Labels one Task has, only those are read. */
    const namesIn = (workspaceId: string, labelIds?: readonly LabelId[]) =>
      Effect.all(
        {
          labels: Effect.map(
            labelIds === undefined
              ? labelRepository.inWorkspace(workspaceId)
              : labelRepository.among(workspaceId, labelIds),
            found => new Map(found.map(label => [label.id, label]))
          ),
          types: Effect.map(
            typeRepository.inWorkspace(workspaceId),
            found => new Map(found.map(type => [type.id, type]))
          ),
          hiddenProjects: projectRepository.hiddenIn(workspaceId)
        },
        { concurrency: 'unbounded' }
      )

    const teamOf = (task: Task) =>
      Effect.flatMap(teams.find(task.teamId), found =>
        Option.isSome(found) ? Effect.succeed(found.value) : Effect.die(`Task ${task.id} has no Team`)
      )

    const taskIn = (workspaceId: string, taskId: TaskId) =>
      Effect.flatMap(tasks.find(taskId), found =>
        Option.isSome(found) && found.value.workspaceId === workspaceId
          ? Effect.succeed(found.value)
          : Effect.fail(new TaskNotFound({ taskId }))
      )

    /** The Team's states in category then workflow order; Triage's only when the query includes it. */
    const statesShown = (team: Team, query: TaskQuery) =>
      team.states
        .filter(state => query.includeTriage || state.category !== 'triage')
        .toSorted(
          (left, right) => categoryRank(left.category) - categoryRank(right.category) || left.position - right.position
        )

    const teamsIn = (workspaceId: string) =>
      Effect.map(teams.inWorkspace(workspaceId), found => new Map(found.map(team => [team.id, team])))

    /** The views of `found` in the Workspace whose Team is among `teamsById`, in their order. */
    const viewsOf = (
      workspaceId: string,
      found: readonly Task[],
      teamsById: ReadonlyMap<string, Team>,
      names: Effect.Success<ReturnType<typeof namesIn>>
    ) =>
      Effect.map(factsOf(found.map(task => task.id)), facts =>
        found.flatMap(task => {
          const team = teamsById.get(task.teamId)

          return team === undefined || task.workspaceId !== workspaceId ? [] : [taskView(team, task, names, facts)]
        })
      )

    /** The Task as a summary, unless its Team is not among `teamsById`. */
    const summary = (teamsById: ReadonlyMap<string, Team>, task: Task): readonly TaskSummary[] => {
      const team = teamsById.get(task.teamId)

      return team === undefined
        ? []
        : [
            {
              id: task.id,
              key: task.key,
              title: task.title,
              team: { id: team.id, key: team.key, name: team.name },
              state: stateView(team, task)
            }
          ]
    }

    return TaskQueries.of({
      previewMove: Effect.fn('TaskQueries.previewMove')(function* (input) {
        const task = yield* taskIn(input.workspaceId, input.taskId)
        const team = yield* teamOf(task)
        const destination = Option.getOrUndefined(yield* teams.find(input.teamId))

        if (destination === undefined || destination.workspaceId !== input.workspaceId)
          return yield* new TeamNotFound({ teamId: input.teamId })

        const command = new MoveTaskToTeam({
          taskId: task.id,
          workspaceId: input.workspaceId,
          actor: input.actor,
          ...(input.cause === undefined ? undefined : { cause: input.cause }),
          teamId: input.teamId,
          at: yield* currentDate
        })

        const events = yield* Effect.fromResult(
          decideTask(task, command, {
            team,
            number: task.number,
            destination: {
              team: destination,
              members: new Set(yield* directory.membersOf(input.workspaceId, destination.id)),
              number: yield* tasks.peekNumber(destination.id)
            }
          })
        )

        const moved = events.reduce(evolveTask, task) ?? task

        return {
          key: moved.key,
          state: stateView(destination, moved),
          triage: moved.stateCategory === 'triage'
        }
      }),
      present: Effect.fn('TaskQueries.present')(function* (task) {
        const [team, names, facts] = yield* Effect.all(
          [teamOf(task), namesIn(task.workspaceId, task.labelIds), factsOf([task.id])],
          { concurrency: 'unbounded' }
        )

        return taskView(team, task, names, facts)
      }),
      get: Effect.fn('TaskQueries.get')(function* (input) {
        const [task, names] = yield* Effect.all(
          [
            keys.resolve(input.workspaceId, input.ref).pipe(
              Effect.map(found => found.taskId),
              Effect.catchTag('TaskNotFound', missing =>
                missing.deleted === true ? Effect.fail(missing) : Effect.succeed(TaskId.make(input.ref))
              ),
              Effect.flatMap(taskId => taskIn(input.workspaceId, taskId))
            ),
            namesIn(input.workspaceId)
          ],
          { concurrency: 'unbounded' }
        )

        const facts = yield* factsOf([task.id])

        return taskView(yield* teamOf(task), task, names, facts)
      }),
      resolve: Effect.fn('TaskQueries.resolve')(function* (input) {
        if (Option.isNone(parseTaskKey(input.ref.trim().toUpperCase()))) return TaskId.make(input.ref)

        return yield* keys.resolve(input.workspaceId, input.ref).pipe(
          Effect.map(found => found.taskId),
          Effect.catchTag('TaskNotFound', () => Effect.succeed(TaskId.make(input.ref)))
        )
      }),
      presentAll: Effect.fn('TaskQueries.presentAll')(function* (input) {
        const [teamsById, names] = yield* Effect.all([teamsIn(input.workspaceId), namesIn(input.workspaceId)], {
          concurrency: 'unbounded'
        })

        return yield* viewsOf(input.workspaceId, input.tasks, teamsById, names)
      }),
      getAll: Effect.fn('TaskQueries.getAll')(function* (input) {
        const [found, teamsById, names] = yield* Effect.all(
          [tasks.findAll(input.taskIds), teamsIn(input.workspaceId), namesIn(input.workspaceId)],
          { concurrency: 'unbounded' }
        )

        const byId = new Map(found.map(task => [task.id, task]))

        return yield* viewsOf(
          input.workspaceId,
          input.taskIds.flatMap(taskId => byId.get(taskId) ?? []),
          teamsById,
          names
        )
      }),
      projectedStatuses: Effect.fn('TaskQueries.projectedStatuses')(function* (input) {
        if (input.taskIds.length === 0) return new Map()

        const [found, teamsById] = yield* Effect.all([tasks.findAll(input.taskIds), teamsIn(input.workspaceId)], {
          concurrency: 'unbounded'
        })

        const placed = found.flatMap(task => {
          const team = teamsById.get(task.teamId)

          return team === undefined || task.workspaceId !== input.workspaceId ? [] : [{ task, team }]
        })

        const taskIds = placed.map(({ task }) => task.id)

        const [waiting, statusOf] = yield* Effect.all([relationRepository.waitingOn(taskIds), statuses.of(taskIds)], {
          concurrency: 'unbounded'
        })

        return new Map(placed.map(({ task, team }) => [task.id, statusOf(standingOf(team, task, waiting))]))
      }),
      list: Effect.fn('TaskQueries.list')(function* (input) {
        // The page is read with the Team; it is scoped to the Workspace, and dropped when the Team is not in it.
        const [found, names, page] = yield* Effect.all(
          [
            teams.find(input.teamId),
            namesIn(input.workspaceId),
            tasks.query({ ...input, teamIds: [input.teamId], limit: input.limit ?? 100 })
          ],
          { concurrency: 'unbounded' }
        )

        const team = Option.getOrUndefined(found)

        if (team === undefined || team.workspaceId !== input.workspaceId)
          return yield* new TeamNotFound({ teamId: input.teamId })

        const facts = yield* factsOf(page.items.map(task => task.id))

        return {
          states: statesShown(team, input.query).map(workflowStateView),
          items: page.items.map(task => taskView(team, task, names, facts)),
          ...(page.nextCursor === undefined ? undefined : { nextCursor: page.nextCursor })
        }
      }),
      board: Effect.fn('TaskQueries.board')(function* (input) {
        const [found, names] = yield* Effect.all([teams.find(input.teamId), namesIn(input.workspaceId)], {
          concurrency: 'unbounded'
        })

        const team = Option.getOrUndefined(found)

        if (team === undefined || team.workspaceId !== input.workspaceId)
          return yield* new TeamNotFound({ teamId: input.teamId })

        const states = statesShown(team, input.query).filter(state => stateCanMatch(input.query, state))

        const pages = yield* tasks.columns({
          ...input,
          teamId: team.id,
          stateIds: states.map(state => state.id),
          limit: boardColumnSize
        })

        const facts = yield* factsOf([...pages.values()].flatMap(page => page.items.map(task => task.id)))

        const columns = states.map(state => {
          const page = pages.get(state.id)

          return {
            state: workflowStateView(state),
            items: (page?.items ?? []).map(task => taskView(team, task, names, facts)),
            ...(page?.nextCursor === undefined ? undefined : { nextCursor: page.nextCursor })
          }
        })

        return { columns }
      }),
      query: Effect.fn('TaskQueries.query')(function* (input) {
        const [page, teamsById, names] = yield* Effect.all(
          [
            tasks.query({ ...input, limit: input.limit ?? 100 }),
            teamsIn(input.workspaceId),
            namesIn(input.workspaceId)
          ],
          { concurrency: 'unbounded' }
        )

        const facts = yield* factsOf(page.items.map(task => task.id))

        return {
          items: page.items.flatMap(task => {
            const team = teamsById.get(task.teamId)

            return team === undefined ? [] : [taskView(team, task, names, facts)]
          }),
          ...(page.nextCursor === undefined ? undefined : { nextCursor: page.nextCursor })
        }
      }),
      history: Effect.fn('TaskQueries.history')(function* (input) {
        const task = yield* taskIn(input.workspaceId, input.taskId)

        return { items: yield* tasks.history(task.id) }
      }),
      relations: Effect.fn('TaskQueries.relations')(function* (input) {
        const task = yield* taskIn(input.workspaceId, input.taskId)
        const relations = yield* relationRepository.ofTask(task.id)

        const otherOf = (relation: (typeof relations)[number]) =>
          relation.taskId === task.id ? relation.relatedTaskId : relation.taskId

        const others = new Map(
          (yield* tasks.findAll([
            ...relations.map(otherOf),
            ...(task.parentId === undefined ? [] : [task.parentId])
          ])).map(found => [found.id, found])
        )

        const teamsById = yield* teamsIn(input.workspaceId)
        const parentTask = task.parentId === undefined ? undefined : others.get(task.parentId)
        const [parent] = parentTask === undefined ? [] : summary(teamsById, parentTask)

        return {
          ...(parent === undefined ? undefined : { parent }),
          items: relations.flatMap(relation => {
            const other = others.get(otherOf(relation))

            return (other === undefined ? [] : summary(teamsById, other)).map(found => ({
              id: relation.id,
              kind: relation.kind,
              inverse: relation.taskId !== task.id,
              task: found
            }))
          })
        }
      }),
      subTasks: Effect.fn('TaskQueries.subTasks')(function* (input) {
        const task = yield* taskIn(input.workspaceId, input.taskId)

        const [children, teamsById, names] = yield* Effect.all(
          [tasks.subTasks(task.id), teamsIn(input.workspaceId), namesIn(input.workspaceId)],
          { concurrency: 'unbounded' }
        )

        const facts = yield* viewFactsOf(children.map(child => child.id))

        const counted = children.filter(
          child => child.stateCategory !== 'canceled' && child.stateCategory !== 'duplicate'
        )

        return {
          items: children.flatMap(child => {
            const team = teamsById.get(child.teamId)

            return team === undefined ? [] : [taskView(team, child, names, facts)]
          }),
          completed: counted.filter(child => child.stateCategory === 'completed').length,
          total: counted.length
        }
      }),
      search: Effect.fn('TaskQueries.search')(function* (input) {
        const found = yield* tasks.search({ workspaceId: input.workspaceId, text: input.query.trim(), limit: 20 })
        const teamsById = yield* teamsIn(input.workspaceId)

        return { items: found.flatMap(task => summary(teamsById, task)) }
      }),
      triage: Effect.fn('TaskQueries.triage')(function* (input) {
        const teamsById = yield* teamsIn(input.workspaceId)

        if (input.teamId !== undefined && !teamsById.has(input.teamId))
          return yield* new TeamNotFound({ teamId: input.teamId })

        const teamIds =
          input.teamId !== undefined
            ? [input.teamId]
            : input.person === undefined
              ? []
              : yield* directory.teamsOf(input.workspaceId, input.person)

        const found = yield* tasks.inTriage({
          teamIds,
          now: yield* currentDate,
          includeSnoozed: input.includeSnoozed ?? false,
          limit: 500
        })

        const names = yield* namesIn(input.workspaceId)
        const applied = yield* tasks.appliedTriageRules(found.map(task => task.id))
        const facts = yield* viewFactsOf(found.map(task => task.id))

        return {
          items: found.flatMap(task => {
            const team = teamsById.get(task.teamId)

            return team === undefined
              ? []
              : [
                  {
                    ...taskView(team, task, names, facts),
                    appliedRules: applied.get(task.id) ?? []
                  }
                ]
          }),
          onDuty: teamIds.flatMap(teamId => {
            const userId = onDuty(teamsById.get(teamId))

            return userId === undefined ? [] : [{ teamId, userId }]
          })
        }
      }),
      mine: Effect.fn('TaskQueries.mine')(function* (input) {
        const page = yield* tasks.mine({ ...input, limit: input.limit ?? 100 })
        const teamsById = new Map((yield* teams.inWorkspace(input.workspaceId)).map(team => [team.id, team]))
        const names = yield* namesIn(input.workspaceId)
        const facts = yield* viewFactsOf(page.items.map(task => task.id))

        return {
          items: yield* Effect.forEach(page.items, task => {
            const team = teamsById.get(task.teamId)

            return team === undefined
              ? Effect.die(`Task ${task.id} has no Team`)
              : Effect.succeed(taskView(team, task, names, facts))
          }),
          ...(page.nextCursor === undefined ? undefined : { nextCursor: page.nextCursor })
        }
      })
    })
  })
)
