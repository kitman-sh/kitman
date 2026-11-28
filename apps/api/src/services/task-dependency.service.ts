import type { TaskDependencyList, TaskDependencyTaskReference, TaskDependencyView } from '@kitman/core'
import { taskRelations, tasks, workflowStates } from '@kitman/db'
import { and, desc, eq, inArray } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import type { ActorContext } from '../auth/actor-context'
import { NotFoundError } from '../http-error'
import { Db } from '../infra/db'
import { createDbTaskAccessModule } from './task-access'
import { WorkspaceAccessService } from './workspace-access.service'

interface TaskDependencyServiceValue {
  /** The Tasks a Task is built after: its blocks relations read as build order. */
  readonly list: (actor: ActorContext, taskId: string) => Effect.Effect<TaskDependencyList, Error>
}

export class TaskDependencyService extends Context.Service<TaskDependencyService, TaskDependencyServiceValue>()(
  'TaskDependencyService'
) {}

type BlocksRow = typeof taskRelations.$inferSelect

type TaskRow = typeof tasks.$inferSelect & { readonly stateName: string }

function taskReferenceValue(task: TaskRow): TaskDependencyTaskReference {
  return {
    redacted: false,
    taskId: task.id,
    ...(task.teamId === null ? undefined : { teamId: task.teamId }),
    taskKey: task.taskKey,
    title: task.title,
    state: { id: task.stateId, name: task.stateName, category: task.stateCategory }
  }
}

function redactedTaskReference(task: TaskRow): TaskDependencyTaskReference {
  return {
    redacted: true,
    taskId: task.id,
    ...(task.teamId === null ? undefined : { teamId: task.teamId })
  }
}

function toDependencyView(
  row: BlocksRow,
  dependentTask: TaskDependencyTaskReference,
  blockingTask: TaskDependencyTaskReference
): TaskDependencyView {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    dependentTask,
    blockingTask,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.createdAt.toISOString()
  }
}

export const TaskDependencyServiceLive = Layer.effect(
  TaskDependencyService,
  Effect.gen(function* () {
    const db = yield* Db
    const workspaceAccess = yield* WorkspaceAccessService
    const taskAccess = createDbTaskAccessModule(db, workspaceAccess)

    const tasksWithState = () =>
      db
        .select({ task: tasks, stateName: workflowStates.name })
        .from(tasks)
        .innerJoin(workflowStates, eq(workflowStates.id, tasks.stateId))

    return TaskDependencyService.of({
      list: (actor, taskId) =>
        Effect.gen(function* () {
          const { task: dependent } = yield* taskAccess.require(actor, taskId)

          const rows = yield* db
            .select()
            .from(taskRelations)
            .where(and(eq(taskRelations.kind, 'blocks'), eq(taskRelations.relatedTaskId, taskId)))
            .orderBy(desc(taskRelations.createdAt), desc(taskRelations.id))
            .limit(100)

          if (rows.length === 0) return { items: [] }

          // The dependent Task's state is read with its blockers', for the references each item shows.
          const withState = new Map(
            (yield* tasksWithState().where(inArray(tasks.id, [dependent.id, ...rows.map(row => row.taskId)]))).map(
              found => [found.task.id, { ...found.task, stateName: found.stateName }]
            )
          )

          const item = withState.get(dependent.id)

          if (item === undefined) return yield* new NotFoundError('Task not found')

          // Access depends only on the Workspace, so each Workspace is checked once, on any of its Tasks.
          const visibleIn = new Map<string, boolean>([[item.workspaceId, true]])

          for (const task of withState.values())
            if (!visibleIn.has(task.workspaceId))
              visibleIn.set(
                task.workspaceId,
                yield* taskAccess.reference(actor, task, { visible: () => true, redacted: () => false })
              )

          const dependentTask = taskReferenceValue(item)

          return {
            items: yield* Effect.forEach(rows, row => {
              const task = withState.get(row.taskId)

              return task === undefined
                ? Effect.fail(new NotFoundError('Blocking Task not found'))
                : Effect.succeed(
                    toDependencyView(
                      row,
                      dependentTask,
                      visibleIn.get(task.workspaceId) === true ? taskReferenceValue(task) : redactedTaskReference(task)
                    )
                  )
            })
          }
        })
    })
  })
)
