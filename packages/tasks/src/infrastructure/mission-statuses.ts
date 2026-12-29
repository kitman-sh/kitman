import { projectMissionStatus } from '@kitman/core'
import { missions, missionUpdates } from '@kitman/db'
import { and, inArray, isNotNull } from 'drizzle-orm'
import * as Arr from 'effect/Array'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { MayCompleteMissions, MissionStatuses } from '../application'
import {
  missionProgress,
  missionWork,
  newestFirst,
  type EnteredWork,
  type Mission,
  type MissionHealth,
  type MissionTask
} from '../domain'
import { TasksDb } from './db'
import { makeMissionTasks } from './mission-tasks'

/** What Kitman recorded and reads now of a Mission, to project its status from. */
export type MissionFacts = {
  readonly statusSince: Date | null
  /** Its work as last recorded, whose time stands only while the work still is that. */
  readonly recorded: EnteredWork | undefined
  readonly tasks: readonly MissionTask[]
  readonly updates: readonly { readonly id: string; readonly health: MissionHealth; readonly postedAt: Date }[]
  readonly mayComplete: boolean
}

const unrecorded = { statusSince: null, recorded: undefined, tasks: [], updates: [] } as const

const instant = (at: Date | null | undefined) => at?.toISOString() ?? null

export const missionStatus = (
  mission: Pick<Mission, 'id' | 'status' | 'gateTaskId'>,
  { statusSince, recorded, tasks, updates, mayComplete }: MissionFacts
) => {
  const kind = missionWork(mission.gateTaskId, tasks)

  const { overall } = missionProgress(
    [],
    tasks.map(({ stateCategory }) => ({ teamId: '', stateCategory }))
  )

  return projectMissionStatus({
    missionId: mission.id,
    status: mission.status,
    statusSince: instant(statusSince),
    tasks: {
      ...overall,
      waitingForRelease: tasks.filter(
        ({ stateCategory, delivery }) => stateCategory === 'completed' && delivery === 'unreleased'
      ).length
    },
    work: { kind, since: recorded?.kind === kind ? instant(recorded.since) : null },
    updates: updates
      .toSorted(newestFirst)
      .map(({ health, postedAt }) => ({ health, postedAt: postedAt.toISOString() })),
    mayComplete
  })
}

export const MissionStatusesLive = Layer.effect(
  MissionStatuses,
  Effect.gen(function* () {
    const db = yield* TasksDb
    const missionTasks = yield* makeMissionTasks

    return MissionStatuses.of({
      of: Effect.fn('MissionStatuses.of')(function* (projected) {
        const mayComplete = yield* MayCompleteMissions
        const ids = projected.map(mission => mission.id)

        const [rows, tasks, updates] = yield* Effect.all(
          [
            db
              .select({
                id: missions.id,
                statusSince: missions.statusSince,
                workKind: missions.workKind,
                workSince: missions.workSince
              })
              .from(missions)
              .where(inArray(missions.id, ids)),
            // Only an active Mission's status follows from what its Tasks merged.
            missionTasks(
              ids,
              projected.filter(mission => mission.status === 'active').map(mission => mission.id)
            ),
            db
              .select({
                id: missionUpdates.id,
                missionId: missionUpdates.missionId,
                health: missionUpdates.health,
                postedAt: missionUpdates.postedAt
              })
              .from(missionUpdates)
              .where(and(inArray(missionUpdates.missionId, ids), isNotNull(missionUpdates.postedAt)))
          ],
          { concurrency: 'unbounded' }
        ).pipe(Effect.orDie)

        const rowOf = new Map(rows.map(row => [row.id, row]))
        const tasksOf = Arr.groupBy(tasks, task => task.missionId ?? '')
        const updatesOf = Arr.groupBy(updates, update => update.missionId)

        return mission => {
          const row = rowOf.get(mission.id)

          if (row === undefined) return missionStatus(mission, { ...unrecorded, mayComplete })

          return missionStatus(mission, {
            statusSince: row.statusSince,
            recorded: row.workKind === null ? undefined : { kind: row.workKind, since: row.workSince ?? undefined },
            tasks: tasksOf[mission.id] ?? [],
            updates: (updatesOf[mission.id] ?? []).flatMap(({ id, health, postedAt }) =>
              postedAt === null ? [] : [{ id, health, postedAt }]
            ),
            mayComplete
          })
        }
      })
    })
  })
)
