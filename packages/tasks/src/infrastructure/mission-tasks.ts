import { tasks, workflowStates } from '@kitman/db'
import { TeamReader } from '@kitman/db/team-reader'
import { eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { TaskId } from '../domain'
import { TasksDb } from './db'
import { makeTaskDeliveryRepository } from './task-delivery-repository'

/**
 * Reads Missions' Tasks, for every Team as done-when is the same whoever asks, with the delivery of those in the
 * `delivering` Missions.
 */
export const makeMissionTasks = Effect.gen(function* () {
  const db = yield* TasksDb
  const deliveries = yield* makeTaskDeliveryRepository

  return (missionIds: readonly string[], delivering = missionIds) =>
    Effect.gen(function* () {
      if (missionIds.length === 0) return []

      const inMissions = yield* db
        .select({
          id: tasks.id,
          missionId: tasks.missionId,
          stateCategory: tasks.stateCategory,
          categorySince: tasks.categorySince,
          state: workflowStates.name
        })
        .from(tasks)
        .leftJoin(workflowStates, eq(workflowStates.id, tasks.stateId))
        .where(inArray(tasks.missionId, [...missionIds]))

      const delivered = yield* deliveries
        .of(
          inMissions.flatMap(({ id, missionId }) =>
            missionId !== null && delivering.includes(missionId) ? [TaskId.make(id)] : []
          )
        )
        .pipe(Effect.provideService(TeamReader, undefined))

      return inMissions.map(task => {
        const delivery = delivered.get(TaskId.make(task.id))

        return {
          ...task,
          delivery: delivery?.status,
          releaseIds: delivery?.changeRequests.flatMap(change => change.release?.id ?? []) ?? []
        }
      })
    })
})
