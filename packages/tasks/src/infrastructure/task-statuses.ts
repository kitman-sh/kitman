import { projectTaskStatus, type TaskStatusInput } from '@kitman/core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { TaskStatuses } from '../application'

/** What a Task's Runs say of its status. */
export type TaskRunFacts = Pick<TaskStatusInput, 'run' | 'leftNeedsYouAt'>

/** Reads what these Tasks' Runs say of their status, by Task id. Without orchestration no Task has a Run. */
export const TaskRuns = Context.Reference<{
  readonly of: (taskIds: readonly string[]) => Effect.Effect<ReadonlyMap<string, TaskRunFacts>>
}>('@kitman/tasks/TaskRuns', { defaultValue: () => ({ of: () => Effect.succeed(new Map()) }) })

export const TaskStatusesLive = Layer.effect(
  TaskStatuses,
  Effect.map(TaskRuns, runs =>
    TaskStatuses.of({
      of: taskIds =>
        Effect.map(
          runs.of(taskIds),
          known => task =>
            projectTaskStatus({
              ...known.get(task.id),
              state: task.state,
              categorySince: task.categorySince?.toISOString() ?? null,
              waitingOn: task.waitingOn
            })
        )
    })
  )
)
