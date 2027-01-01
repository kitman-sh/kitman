import { AsyncResult, Atom } from '@effect/atom-vue'
import type { RunStart, TaskThreadEntryCreate, TaskThreadReactionSet } from '@kitman/core'
import type {
  KitmanClientError,
  KitmanEffectClient,
  MyTaskList,
  TeamTask,
  TeamTaskBatch,
  TeamTaskCreate,
  TeamTaskCreateForLoop,
  TeamTaskEdit,
  TeamTaskList,
  TeamTaskQueryOptions
} from '@kitman-sh/sdk/effect'
import * as Effect from 'effect/Effect'
import type * as Exit from 'effect/Exit'
import * as Reactivity from 'effect/reactivity/Reactivity'
import { missionsKey } from './missions'
import { innerFamily } from './inner-family'
import { kitmanRuntime, taggedWith, withApi } from './kitman-atoms'
import { labelsChange } from './labels'
import { scopeKey } from './live-invalidation'
import { applyBoardMove, withLaterCards, type BoardChange, type BoardMove } from './task-board'
import { readQueryParam, type TaskListTab } from './task-query'

/** A Team view's list: a tab's name, or a query of its own as JSON. */
export type TeamTasksRequest = TaskListTab | (string & {})

const tabs: readonly string[] = ['active', 'backlog', 'all'] satisfies readonly TaskListTab[]

const isTab = (request: TeamTasksRequest): request is TaskListTab => tabs.includes(request)

const requestOptions = (request: TeamTasksRequest): TeamTaskQueryOptions => {
  if (isTab(request)) return { tab: request }

  const query = readQueryParam(request)

  return query === undefined ? { tab: 'active' } : { query }
}

/** The invalidation keys Task reads are tagged with. */
export const taskKeys = {
  task: (ref: string) => `task:${ref}`,
  teamTasks: (teamId: string) => `team:${teamId}:tasks`,
  timeline: (taskId: string) => `task:${taskId}:timeline`,
  mine: (userId: string) => `user:${userId}:tasks`,
  runs: (taskId: string) => `task:${taskId}:runs`,
  tags: (taskId: string) => `task:${taskId}:tags`,
  latestRuns: (workspaceId: string) => `workspace:${workspaceId}:task-runs`,
  triage: (workspaceId: string) => `workspace:${workspaceId}:triage`,
  /** Sent with every Task change, for views that cross Teams and people. */
  anyTask: (workspaceId: string) => `workspace:${workspaceId}:tasks`,
  /** Carried by every Task read, so the live bridge can have the Workspace's Tasks read again. */
  workspace: (workspaceId: string) => scopeKey({ kind: 'workspace', workspaceId })
}

/** A Task's change can move its Project's progress, so Projects are read again too. */
const changesTask = (task: Pick<TeamTask, 'id' | 'team' | 'workspaceId'>) =>
  Reactivity.mutation([
    taskKeys.task(task.id),
    taskKeys.teamTasks(task.team.id),
    taskKeys.timeline(task.id),
    missionsKey(task.workspaceId)
  ])

type Page<T> = { readonly items: readonly T[]; readonly nextCursor?: string }

/** `pages` pages of a list from `cursor` on, each read from the last one's cursor, as one page. */
export function readPages<P extends Page<unknown>, E, R>(
  pages: number,
  read: (cursor: string | undefined) => Effect.Effect<P, E, R>,
  cursor?: string
): Effect.Effect<P, E, R> {
  return Effect.gen(function* () {
    const first = yield* read(cursor)
    const items = [...first.items]
    let next = first.nextCursor

    for (let page = 1; page < pages && next !== undefined; page += 1) {
      const more = yield* read(next)

      items.push(...more.items)
      next = more.nextCursor
    }

    return { ...first, items, nextCursor: next }
  })
}

/** How many pages of a Team's list are loaded; its atom reads them all again together. */
export const teamTasksPagesAtom = Atom.family((_teamId: string) =>
  innerFamily((_request: TeamTasksRequest) => Atom.make(1))
)

/** A Team's Tasks for a tab or query, showing pending row changes until they land. */
export const teamTasksAtom = Atom.family((workspaceId: string) =>
  innerFamily((teamId: string) =>
    innerFamily((request: TeamTasksRequest) =>
      Atom.optimistic(
        kitmanRuntime
          .atom(get =>
            readPages(get(teamTasksPagesAtom(teamId)(request)), cursor =>
              withApi(api =>
                api.listTeamTasks(workspaceId, teamId, {
                  ...requestOptions(request),
                  ...(cursor === undefined ? undefined : { cursor })
                })
              )
            )
          )
          .pipe(taggedWith([taskKeys.teamTasks(teamId), taskKeys.workspace(workspaceId)]))
      )
    )
  )
)

/** How many pages of each board column, by state, are loaded; one not named has its first. */
export const teamBoardPagesAtom = Atom.family((_teamId: string) =>
  innerFamily((_request: TeamTasksRequest) => Atom.make<ReadonlyMap<string, number>>(new Map()))
)

/** A Team's board for a tab or query, with each column's loaded pages, showing pending moves until they land. */
export const teamBoardAtom = Atom.family((workspaceId: string) =>
  innerFamily((teamId: string) =>
    innerFamily((request: TeamTasksRequest) =>
      Atom.optimistic(
        kitmanRuntime
          .atom(get =>
            Effect.gen(function* () {
              const pages = get(teamBoardPagesAtom(teamId)(request))
              const board = yield* withApi(api => api.getTeamTaskBoard(workspaceId, teamId, requestOptions(request)))

              const later = yield* Effect.forEach(
                board.columns.flatMap(({ state, nextCursor }) => {
                  const more = (pages.get(state.id) ?? 1) - 1

                  return more > 0 && nextCursor !== undefined ? [{ stateId: state.id, more, nextCursor }] : []
                }),
                ({ stateId, more, nextCursor }) =>
                  Effect.map(
                    readPages(
                      more,
                      cursor =>
                        withApi(api =>
                          api.listTeamTasks(workspaceId, teamId, {
                            ...requestOptions(request),
                            stateId,
                            ...(cursor === undefined ? undefined : { cursor })
                          })
                        ),
                      nextCursor
                    ),
                    page => [stateId, page] as const
                  ),
                { concurrency: 'unbounded' }
              )

              return withLaterCards(board, new Map(later))
            })
          )
          .pipe(taggedWith([taskKeys.teamTasks(teamId), taskKeys.workspace(workspaceId)]))
      )
    )
  )
)

/** A Task by its id or any key it has had, tagged with its id once read, showing pending changes until they land. */
export const taskAtom = Atom.family((workspaceId: string) =>
  innerFamily((ref: string) =>
    Atom.optimistic(
      kitmanRuntime
        .atom(withApi(api => api.getTeamTask(workspaceId, ref)))
        .pipe(
          taggedWith([taskKeys.task(ref), taskKeys.workspace(workspaceId)], (task: TeamTask) => [
            taskKeys.task(task.id)
          ])
        )
    )
  )
)

export const taskTimelineAtom = Atom.family((workspaceId: string) =>
  innerFamily((taskId: string) =>
    kitmanRuntime
      .atom(
        withApi(api =>
          Effect.all({
            history: api.getTeamTaskHistory(workspaceId, taskId),
            thread: api.listTaskThreadEntries(taskId, { limit: 100 })
          })
        )
      )
      .pipe(taggedWith([taskKeys.timeline(taskId), taskKeys.task(taskId), taskKeys.workspace(workspaceId)]))
  )
)

export type MyTasksRelation = 'assigned' | 'created' | 'subscribed'

const myTasksRequest = {
  assigned: (api: KitmanEffectClient, workspaceId: string, cursor?: string) =>
    api.listMyAssignedTasks(workspaceId, cursor === undefined ? {} : { cursor }),
  created: (api: KitmanEffectClient, workspaceId: string, cursor?: string) =>
    api.listMyCreatedTasks(workspaceId, cursor === undefined ? {} : { cursor }),
  subscribed: (api: KitmanEffectClient, workspaceId: string, cursor?: string) =>
    api.listMySubscribedTasks(workspaceId, cursor === undefined ? {} : { cursor })
} satisfies Record<
  MyTasksRelation,
  (api: KitmanEffectClient, workspaceId: string, cursor?: string) => Effect.Effect<MyTaskList, KitmanClientError>
>

/** How many pages of one of the person's My tasks lists are loaded. */
export const myTasksPagesAtom = Atom.family((_workspaceId: string) =>
  innerFamily((_relation: MyTasksRelation) => Atom.make(1))
)

/** One of the person's My tasks lists, showing pending row changes until they land. */
export const myTasksAtom = Atom.family((workspaceId: string) =>
  innerFamily((userId: string) =>
    innerFamily((relation: MyTasksRelation) =>
      Atom.optimistic(
        kitmanRuntime
          .atom(get =>
            readPages(get(myTasksPagesAtom(workspaceId)(relation)), cursor =>
              withApi(api => myTasksRequest[relation](api, workspaceId, cursor))
            )
          )
          .pipe(
            taggedWith([
              relation === 'subscribed' ? taskKeys.anyTask(workspaceId) : taskKeys.mine(userId),
              taskKeys.workspace(workspaceId)
            ])
          )
      )
    )
  )
)

type State = TeamTaskList['states'][number]

/** One change to a Task, as the Task page and Team view make it. */
export type TaskChange =
  | { readonly kind: 'edit'; readonly edit: TeamTaskEdit }
  | { readonly kind: 'state'; readonly state: State }
  | { readonly kind: 'priority'; readonly priority: TeamTask['priority'] }
  | { readonly kind: 'assignee'; readonly assigneeId?: string }
  | { readonly kind: 'repository'; readonly repoBindingId?: string }
  | { readonly kind: 'labels'; readonly labels: TeamTask['labels'] }
  | { readonly kind: 'type'; readonly type: TeamTask['type'] }
  | { readonly kind: 'plan'; readonly projectId?: string; readonly milestoneId?: string }

/** The Task as it will be once `change` lands. */
export const applyTaskChange = (task: TeamTask, change: TaskChange): TeamTask => {
  switch (change.kind) {
    case 'edit': {
      const { expectedRevision: _, description, promise, domain, ...edit } = change.edit
      const { description: __, ...undescribed } = task
      const described = description === undefined ? task : description === '' ? undescribed : { ...task, description }
      const { promise: ___, ...unpromised } = described
      const promised = promise === undefined ? described : promise === '' ? unpromised : { ...described, promise }
      const { domain: ____, ...undomained } = promised

      return {
        ...(domain === undefined ? promised : domain === null ? undomained : { ...promised, domain }),
        ...edit
      }
    }

    case 'state':
      return { ...task, state: change.state }
    case 'priority':
      return { ...task, priority: change.priority }
    case 'assignee': {
      const { assigneeId: _, ...rest } = task

      return change.assigneeId === undefined ? rest : { ...rest, assigneeId: change.assigneeId }
    }

    case 'repository': {
      const { repoBindingId: _, ...rest } = task

      return change.repoBindingId === undefined ? rest : { ...rest, repoBindingId: change.repoBindingId }
    }

    case 'labels':
      return { ...task, labels: change.labels }
    case 'type':
      return { ...task, type: change.type }
    case 'plan': {
      const { projectId: _, milestoneId: __, ...rest } = task

      return {
        ...rest,
        ...(change.projectId === undefined ? undefined : { projectId: change.projectId }),
        ...(change.milestoneId === undefined ? undefined : { milestoneId: change.milestoneId })
      }
    }
  }
}

const sendLabels = (api: KitmanEffectClient, task: TeamTask, labels: TeamTask['labels']) =>
  Effect.gen(function* () {
    const { add, remove } = labelsChange(task.labels, labels)
    let changed = task

    if (add.length > 0) changed = yield* api.addTeamTaskLabels(task.workspaceId, task.id, { labelIds: add })

    if (remove.length > 0) changed = yield* api.removeTeamTaskLabels(task.workspaceId, task.id, { labelIds: remove })

    return changed
  })

const send = (api: KitmanEffectClient, task: TeamTask, change: TaskChange) => {
  switch (change.kind) {
    case 'edit':
      return api.editTeamTask(task.workspaceId, task.id, change.edit)
    case 'state':
      return api.changeTeamTaskState(task.workspaceId, task.id, { stateId: change.state.id })
    case 'priority':
      return api.setTeamTaskPriority(task.workspaceId, task.id, { priority: change.priority })
    case 'assignee':
      return change.assigneeId === undefined
        ? api.unassignTeamTask(task.workspaceId, task.id)
        : api.assignTeamTask(task.workspaceId, task.id, { assigneeId: change.assigneeId })
    case 'repository':
      return api.setTeamTaskRepository(
        task.workspaceId,
        task.id,
        change.repoBindingId === undefined ? {} : { repoBindingId: change.repoBindingId }
      )
    case 'labels':
      return sendLabels(api, task, change.labels)
    case 'type':
      return api.setTeamTaskType(task.workspaceId, task.id, { typeId: change.type.id })
    case 'plan': {
      const { kind: _, ...plan } = change

      return api.planTeamTask(task.workspaceId, task.id, plan)
    }
  }
}

export type TaskUpdate = { readonly task: TeamTask; readonly change: TaskChange }

/** A change worked out from the Task as it is when the change is written; undefined writes nothing. */
export type TaskChangeFrom = (task: TeamTask) => TaskChange | undefined

/** Undefined when there was no Task to change. */
export type TaskChangeOutcome = Exit.Exit<TeamTask, KitmanClientError> | undefined

/** Shows the change on `taskAtom(workspaceId)(ref)` at once and drops it if it fails. */
export const changeTaskAtom = Atom.family((workspaceId: string) =>
  innerFamily((ref: string) =>
    Atom.optimisticFn(taskAtom(workspaceId)(ref), {
      reducer: (current, update: TaskUpdate) => AsyncResult.map(current, task => applyTaskChange(task, update.change)),
      fn: kitmanRuntime.fn((update: TaskUpdate) =>
        withApi(api => send(api, update.task, update.change)).pipe(changesTask(update.task))
      )
    })
  )
)

/** Changes a Task from a list, where no Task page is open. */
export const changeListedTaskAtom = kitmanRuntime.fn((update: TaskUpdate) =>
  withApi(api => send(api, update.task, update.change)).pipe(changesTask(update.task))
)

type TaskPage = { readonly items: readonly TeamTask[] }

/** Shows a row's change in `list` at once and drops it if it fails; the list is then read again. */
export const changeInList = <P extends TaskPage>(
  list: Atom.Writable<
    AsyncResult.AsyncResult<P, KitmanClientError>,
    Atom.Atom<AsyncResult.AsyncResult<AsyncResult.AsyncResult<P, KitmanClientError>, unknown>>
  >
) =>
  Atom.optimisticFn(list, {
    reducer: (current, update: TaskUpdate) =>
      AsyncResult.map(current, page => ({
        ...page,
        items: page.items.map(item => (item.id === update.task.id ? applyTaskChange(item, update.change) : item))
      })),
    fn: changeListedTaskAtom
  })

export const changeTeamTasksAtom = Atom.family((workspaceId: string) =>
  innerFamily((teamId: string) =>
    innerFamily((request: TeamTasksRequest) => changeInList(teamTasksAtom(workspaceId)(teamId)(request)))
  )
)

export type BoardUpdate = { readonly move: BoardMove; readonly change: BoardChange }

const sendBoardChange = (api: KitmanEffectClient, { task, state, reorder }: BoardChange) =>
  Effect.gen(function* () {
    let changed = task

    if (state !== undefined) changed = yield* send(api, task, { kind: 'state', state })

    if (reorder !== undefined) changed = yield* api.reorderTeamTask(task.workspaceId, task.id, reorder)

    return changed
  })

/** Shows a card's move on the board at once and drops it if the API refuses it; the board is then read again. */
export const moveOnBoardAtom = Atom.family((workspaceId: string) =>
  innerFamily((teamId: string) =>
    innerFamily((request: TeamTasksRequest) =>
      Atom.optimisticFn(teamBoardAtom(workspaceId)(teamId)(request), {
        reducer: (current, update: BoardUpdate) =>
          AsyncResult.map(current, board => applyBoardMove(board, update.move)),
        fn: kitmanRuntime.fn((update: BoardUpdate) =>
          withApi(api => sendBoardChange(api, update.change)).pipe(changesTask(update.change.task))
        )
      })
    )
  )
)

export const changeMyTasksAtom = Atom.family((workspaceId: string) =>
  innerFamily((userId: string) =>
    innerFamily((relation: MyTasksRelation) => changeInList(myTasksAtom(workspaceId)(userId)(relation)))
  )
)

export const createTaskAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly task: TeamTaskCreate }) =>
    withApi(api => api.createTeamTask(input.workspaceId, input.task)).pipe(
      Reactivity.mutation([taskKeys.teamTasks(input.task.teamId), taskKeys.triage(input.workspaceId)])
    )
)

/** Creates the Task and hands it to `loop`; a refused start still leaves the Task. */
export const createTaskForLoopAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly task: TeamTaskCreateForLoop }) =>
    withApi(api => api.createTeamTaskForLoop(input.workspaceId, input.task)).pipe(
      Reactivity.mutation([
        taskKeys.teamTasks(input.task.teamId),
        taskKeys.triage(input.workspaceId),
        taskKeys.latestRuns(input.workspaceId)
      ])
    )
)

export const commentOnTaskAtom = kitmanRuntime.fn(
  (input: { readonly taskId: string; readonly comment: TaskThreadEntryCreate }) =>
    withApi(api => api.createTaskThreadEntry(input.taskId, input.comment)).pipe(
      Reactivity.mutation([taskKeys.timeline(input.taskId)])
    )
)

export const reactToEntryAtom = kitmanRuntime.fn(
  (input: {
    readonly workspaceId: string
    readonly taskId: string
    readonly entryId: string
    readonly reaction: TaskThreadReactionSet
  }) =>
    withApi(api => api.reactToTaskThreadEntry(input.workspaceId, input.taskId, input.entryId, input.reaction)).pipe(
      Reactivity.mutation([taskKeys.timeline(input.taskId)])
    )
)

/** The Workspace's repositories, any of which a Task's work may be in. */
export const repositoriesAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.atom(
    withApi(api =>
      Effect.map(api.listRepoBindings(workspaceId), ({ items }) => ({
        items: items.map(binding => ({ id: binding.id, name: `${binding.owner}/${binding.name}` }))
      }))
    )
  )
)

/** A Task's Runs, newest first; the Runs panel reads them again when the live channel reports a change to one. */
export const taskRunsAtom = Atom.family((workspaceId: string) =>
  innerFamily((taskId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.listTaskRuns(workspaceId, taskId)))
      .pipe(taggedWith([taskKeys.runs(taskId), taskKeys.workspace(workspaceId)]))
  )
)

/** The Loop title of each comma-separated Run the reader may read, by Run id; a Run it may not read is missing. */
export const runTitlesAtom = Atom.family((runIds: string) => {
  const ids = runIds === '' ? [] : runIds.split(',')

  return kitmanRuntime
    .atom(
      withApi(api =>
        Effect.forEach(
          ids,
          runId =>
            api.showRun(runId).pipe(
              Effect.map(shown => [[runId, shown.header.loopTitle] as const]),
              Effect.orElseSucceed(() => [])
            ),
          { concurrency: 'unbounded' }
        )
      ).pipe(Effect.map(read => new Map(read.flat())))
    )
    .pipe(taggedWith(ids.map(runId => `run:${runId}`)))
})

/** The latest Run of each listed Task, by the Tasks' ids joined with commas; no Tasks need no request. */
export const latestTaskRunsAtom = Atom.family((workspaceId: string) =>
  innerFamily((taskIds: string) =>
    kitmanRuntime
      .atom(
        taskIds === ''
          ? Effect.succeed({ items: [] })
          : withApi(api => api.listLatestTaskRuns(workspaceId, taskIds.split(',')))
      )
      .pipe(taggedWith([taskKeys.latestRuns(workspaceId), taskKeys.workspace(workspaceId)]))
  )
)

/** The Loops a Run for a Task in `teamId`, or in none when it is empty, can start. */
export const taskLoopsAtom = Atom.family((workspaceId: string) =>
  innerFamily((teamId: string) =>
    kitmanRuntime.atom(withApi(api => api.listProgramLoops(workspaceId, teamId === '' ? {} : { teamId })))
  )
)

export const previewTaskRunAtom = kitmanRuntime.fn((launch: RunStart) => withApi(api => api.previewRunStart(launch)))

const changesRuns = (launch: { readonly workspaceId: string; readonly taskId: string }) =>
  Reactivity.mutation([taskKeys.runs(launch.taskId), taskKeys.latestRuns(launch.workspaceId)])

export const startTaskRunAtom = kitmanRuntime.fn((launch: RunStart & { readonly task: string }) =>
  withApi(api => api.startRun(launch)).pipe(changesRuns({ workspaceId: launch.workspaceId, taskId: launch.task }))
)

/** A Run from words, which may file a Task for them. */
export const startRunAtom = kitmanRuntime.fn((launch: RunStart) =>
  withApi(api => api.startRun(launch)).pipe(
    Reactivity.mutation([taskKeys.anyTask(launch.workspaceId), taskKeys.latestRuns(launch.workspaceId)])
  )
)

export const assignTaskLoopAtom = kitmanRuntime.fn(
  (input: {
    readonly workspaceId: string
    readonly taskId: string
    readonly loop: string
    readonly overrideBlockers?: boolean
  }) =>
    withApi(api =>
      api.assignTaskLoop(input.workspaceId, input.taskId, {
        loop: input.loop,
        ...(input.overrideBlockers === undefined ? undefined : { overrideBlockers: input.overrideBlockers })
      })
    ).pipe(changesRuns(input))
)

/** Takes the agent off a Task: the Run's own Stop. */
export const stopTaskAgentAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly taskId: string; readonly runId: string }) =>
    withApi(api => api.stopRun(input.runId, crypto.randomUUID())).pipe(changesRuns(input))
)

export const answerTaskQuestionAtom = kitmanRuntime.fn(
  (input: {
    readonly workspaceId: string
    readonly taskId: string
    readonly runId: string
    readonly question: string
    readonly value: string
    readonly idempotencyKey: string
  }) =>
    withApi(api =>
      api.answerRun(input.runId, { value: input.value, question: input.question, idempotencyKey: input.idempotencyKey })
    ).pipe(changesRuns(input))
)

export const previewTaskMoveAtom = kitmanRuntime.fn((input: { readonly task: TeamTask; readonly teamId: string }) =>
  withApi(api => api.previewTeamTaskMove(input.task.workspaceId, input.task.id, { teamId: input.teamId }))
)

/** Moving or batching can change any Task read, its Team's lists and Triage, so every Task read is read again. */
const changesWorkspaceTasks = (workspaceId: string) =>
  Reactivity.mutation([taskKeys.workspace(workspaceId), taskKeys.triage(workspaceId), missionsKey(workspaceId)])

export const moveTaskAtom = kitmanRuntime.fn((input: { readonly task: TeamTask; readonly teamId: string }) =>
  withApi(api => api.moveTeamTask(input.task.workspaceId, input.task.id, { teamId: input.teamId })).pipe(
    changesWorkspaceTasks(input.task.workspaceId)
  )
)

export const batchTasksAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly batch: TeamTaskBatch }) =>
    withApi(api => api.batchTeamTasks(input.workspaceId, input.batch)).pipe(changesWorkspaceTasks(input.workspaceId))
)

export const taskTagsAtom = Atom.family((workspaceId: string) =>
  innerFamily((taskId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.taskClassifierTags(workspaceId, taskId)))
      .pipe(taggedWith([taskKeys.tags(taskId), taskKeys.task(taskId), taskKeys.workspace(workspaceId)]))
  )
)

export const correctTaskTagsAtom = kitmanRuntime.fn(
  (input: {
    readonly workspaceId: string
    readonly taskId: string
    readonly classifier: string
    readonly tags: readonly string[] | null
  }) =>
    withApi(api =>
      api.correctTaskClassifierTags(input.workspaceId, input.taskId, {
        classifier: input.classifier,
        tags: input.tags === null ? null : [...input.tags]
      })
    ).pipe(Reactivity.mutation([taskKeys.tags(input.taskId)]))
)
