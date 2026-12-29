import { currentDate } from '@kitman/core/time'
import { LiveEventTypes } from '@kitman/core'
import { tasks, taskTypes } from '@kitman/db'
import { asc, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { TaskTypeRepository } from '../application'
import { TaskType, TaskTypeId } from '../domain'
import { TasksDb } from './db'
import { announceChange } from './task-live'

const typeFromRow = (row: typeof taskTypes.$inferSelect) =>
  new TaskType({
    id: TaskTypeId.make(row.id),
    workspaceId: row.workspaceId,
    name: row.name,
    color: row.color,
    ...(row.outcome === null ? undefined : { outcome: row.outcome }),
    ...(row.defaultLoop === null ? undefined : { defaultLoop: row.defaultLoop }),
    position: row.position,
    isDefault: row.isDefault
  })

const columns = (type: TaskType) => ({
  name: type.name,
  color: type.color,
  outcome: type.outcome ?? null,
  defaultLoop: type.defaultLoop ?? null,
  position: type.position,
  isDefault: type.isDefault
})

export const TaskTypeRepositoryLive = Layer.effect(
  TaskTypeRepository,
  Effect.gen(function* () {
    const db = yield* TasksDb

    return TaskTypeRepository.of({
      inWorkspace: workspaceId =>
        db
          .select()
          .from(taskTypes)
          .where(eq(taskTypes.workspaceId, workspaceId))
          .orderBy(asc(taskTypes.position), asc(taskTypes.id))
          .pipe(
            Effect.map(rows => rows.map(typeFromRow)),
            Effect.orDie
          ),
      taskCounts: workspaceId =>
        db
          // One count per Type, each from tasks_type_idx alone; every Task with a Type counts, as for deleting it. A
          // GROUP BY over the Types' Tasks sorted them all, as the planner expects few Tasks per Type.
          .select({
            typeId: taskTypes.id,
            count: sql<number>`(select count(*)::int from ${tasks} where ${tasks.typeId} = ${taskTypes.id})`
          })
          .from(taskTypes)
          .where(eq(taskTypes.workspaceId, workspaceId))
          .pipe(
            Effect.map(rows => new Map(rows.map(row => [row.typeId, row.count]))),
            Effect.orDie
          ),
      insert: type =>
        db
          .insert(taskTypes)
          .values({ id: type.id, workspaceId: type.workspaceId, ...columns(type) })
          .pipe(Effect.asVoid, Effect.orDie),
      update: types =>
        Effect.forEach(
          types,
          type =>
            Effect.flatMap(currentDate, updatedAt =>
              db
                .update(taskTypes)
                .set({ ...columns(type), updatedAt })
                .where(eq(taskTypes.id, type.id))
            ),
          { discard: true }
        ).pipe(Effect.orDie),
      delete: typeId => db.delete(taskTypes).where(eq(taskTypes.id, typeId)).pipe(Effect.asVoid, Effect.orDie),
      announce: workspaceId =>
        announceChange(db, {
          workspaceId,
          type: LiveEventTypes.TaskTypesChanged,
          source: 'task-types',
          data: { kind: 'task_types', operation: 'updated', workspaceId },
          // Types show inside every Task read, which all carry the Workspace key.
          keys: [`workspace:${workspaceId}:task-types`, `workspace:${workspaceId}`]
        })
    })
  })
)
