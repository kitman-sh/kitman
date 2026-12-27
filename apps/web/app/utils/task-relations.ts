import { Atom } from '@effect/atom-vue'
import type { TeamTask, TeamTaskRelationAdd } from '@kitman-sh/sdk/effect'
import * as Effect from 'effect/Effect'
import * as Reactivity from 'effect/reactivity/Reactivity'
import { innerFamily } from './inner-family'
import { kitmanRuntime, withApi } from './kitman-atoms'
import { taskKeys } from './task-atoms'

const subTasksKey = (taskId: string) => `task:${taskId}:sub-tasks`

/** What a change to Relations between Tasks makes stale on each of them. */
const changesTasks = (...taskIds: readonly string[]) =>
  Reactivity.mutation(taskIds.flatMap(taskId => [taskKeys.task(taskId), taskKeys.timeline(taskId)]))

/** A Task's parent and Relations; either Task's live change reads them again. */
export const taskRelationsAtom = Atom.family((workspaceId: string) =>
  innerFamily((taskId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.listTeamTaskRelations(workspaceId, taskId)))
      .pipe(Atom.withReactivity([taskKeys.task(taskId), taskKeys.workspace(workspaceId)]))
  )
)

/** A Task's sub-tasks; a sub-task's live change reads them again. */
export const subTasksAtom = Atom.family((workspaceId: string) =>
  innerFamily((taskId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.listTeamTaskSubTasks(workspaceId, taskId)))
      .pipe(Atom.withReactivity([subTasksKey(taskId), taskKeys.task(taskId), taskKeys.workspace(workspaceId)]))
  )
)

/** Tasks a picker offers for what was typed; none before anything is. */
export const taskSearchAtom = Atom.family((workspaceId: string) =>
  innerFamily((query: string) =>
    kitmanRuntime.atom(
      query.length === 0 ? Effect.succeed({ items: [] }) : withApi(api => api.searchTeamTasks(workspaceId, query))
    )
  )
)

export const relateTaskAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly taskId: string; readonly relation: TeamTaskRelationAdd }) =>
    withApi(api => api.addTeamTaskRelation(input.workspaceId, input.taskId, input.relation)).pipe(
      changesTasks(input.taskId, input.relation.relatedTaskId)
    )
)

export const unrelateTaskAtom = kitmanRuntime.fn(
  (input: {
    readonly workspaceId: string
    readonly taskId: string
    readonly relationId: string
    readonly otherTaskId: string
  }) =>
    withApi(api => api.removeTeamTaskRelation(input.workspaceId, input.taskId, input.relationId)).pipe(
      changesTasks(input.taskId, input.otherTaskId)
    )
)

export const markDuplicateAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly task: TeamTask; readonly canonicalTaskId: string }) =>
    withApi(api =>
      api.markTeamTaskDuplicate(input.workspaceId, input.task.id, { canonicalTaskId: input.canonicalTaskId })
    ).pipe(
      changesTasks(input.task.id, input.canonicalTaskId),
      Reactivity.mutation([taskKeys.teamTasks(input.task.team.id)])
    )
)

export const setParentAtom = kitmanRuntime.fn(
  (input: {
    readonly workspaceId: string
    readonly taskId: string
    readonly parentId?: string
    readonly previousParentId?: string
  }) =>
    withApi(api =>
      api.setTeamTaskParent(
        input.workspaceId,
        input.taskId,
        input.parentId === undefined ? {} : { parentId: input.parentId }
      )
    ).pipe(
      changesTasks(input.taskId),
      Reactivity.mutation(
        [input.parentId, input.previousParentId].flatMap(parentId =>
          parentId === undefined ? [] : [subTasksKey(parentId)]
        )
      )
    )
)

/** Makes a sub-task in the parent's Team. */
export const createSubTaskAtom = kitmanRuntime.fn(
  (input: { readonly workspaceId: string; readonly parent: TeamTask; readonly title: string }) =>
    withApi(api =>
      api.createTeamTask(input.workspaceId, {
        teamId: input.parent.team.id,
        title: input.title,
        parentId: input.parent.id
      })
    ).pipe(Reactivity.mutation([subTasksKey(input.parent.id), taskKeys.teamTasks(input.parent.team.id)]))
)
