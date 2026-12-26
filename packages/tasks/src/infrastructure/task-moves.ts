import { taskHistory, tasks } from '@kitman/db'
import { and, asc, eq, inArray, isNotNull, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { medianLeadTime, taskAt, type TaskMove } from '../domain'
import { TasksDb } from './db'

export const epoch = (seconds: number | string) => new Date(Number(seconds) * 1000)

const historyMoves = ['TaskCreated', 'TaskStateChanged', 'TaskMovedTeam']

// Moves recorded before history kept the state's category and pickup read the state as it is now.
const stateOf = (field: string) =>
  sql.raw(
    `(SELECT state.${field} FROM workflow_states AS state WHERE state.id = coalesce(task_history.payload_json ->> 'toStateId', task_history.payload_json ->> 'stateId'))`
  )

/** The state moves, oldest first, of each of these Tasks that completed or moved after `at`; a Task with neither is as it is now. */
export const taskMovesOf = (db: TasksDb['Service'], taskIds: readonly string[], at: Date) =>
  Effect.gen(function* () {
    const movesOf = new Map<string, TaskMove[]>()

    if (taskIds.length === 0) return movesOf

    const moves = yield* db
      .select({
        taskId: taskHistory.taskId,
        event: taskHistory.event,
        at: sql<number>`extract(epoch FROM ${taskHistory.occurredAt})::float8`,
        toCategory: sql<string | null>`coalesce(${taskHistory.payloadJson} ->> 'toCategory', ${stateOf('category')})`,
        fromCategory: sql<
          string | null
        >`coalesce(${taskHistory.payloadJson} ->> 'fromCategory', (SELECT state.category FROM workflow_states AS state WHERE state.id = ${taskHistory.payloadJson} ->> 'fromStateId'))`,
        toPickup: sql<
          boolean | null
        >`coalesce((${taskHistory.payloadJson} ->> 'toPickup')::boolean, ${stateOf('agent_pickup')})`
      })
      .from(taskHistory)
      .where(
        and(
          inArray(taskHistory.taskId, [...taskIds]),
          inArray(taskHistory.event, historyMoves),
          sql`(EXISTS (SELECT 1 FROM tasks AS done WHERE done.id = ${taskHistory.taskId} AND done.completed_at IS NOT NULL) OR EXISTS (SELECT 1 FROM task_history AS later WHERE later.task_id = ${taskHistory.taskId} AND later.occurred_at > ${at}))`
        )
      )
      .orderBy(asc(taskHistory.occurredAt), asc(taskHistory.sequence))

    for (const move of moves) {
      const kept: TaskMove = {
        at: epoch(move.at),
        created: move.event === 'TaskCreated',
        fromCategory: move.fromCategory ?? undefined,
        toCategory: move.toCategory ?? '',
        toPickup: move.toPickup === true
      }

      movesOf.set(move.taskId, [...(movesOf.get(move.taskId) ?? []), kept])
    }

    return movesOf
  })

/** The median milliseconds from pickup to completion over the completed Tasks `where` holds for; none without a sample. */
export const medianLeadTimeOf = (where: SQL | undefined, at: Date) =>
  Effect.gen(function* () {
    const db = yield* TasksDb

    const done = yield* db
      .select({ id: tasks.id, completedAt: sql<number>`extract(epoch FROM ${tasks.completedAt})::float8` })
      .from(tasks)
      .where(and(eq(tasks.stateCategory, 'completed'), isNotNull(tasks.completedAt), where))

    const movesOf = yield* taskMovesOf(
      db,
      done.map(task => task.id),
      at
    )

    return medianLeadTime(
      done.flatMap(task => {
        const current = { isBug: false, stateCategory: 'completed', completedAt: epoch(task.completedAt) }

        return taskAt(current, movesOf.get(task.id) ?? [], at) ?? []
      })
    )
  })
