import { openBlockers } from '@kitman/db/task-blockers'
import { decisions, missions, taskHistory, tasks } from '@kitman/db'
import { TaskId, WorkflowStateId } from '@kitman/tasks/domain'
import { and, asc, eq, gt, inArray, ne, notExists, notInArray, type SQLWrapper, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { currentDate, toDate } from '@kitman/core/time'
import * as Effect from 'effect/Effect'
import { ApplicationNotFoundError } from '../errors'
import { readerOf, visibleMissions } from './missions'
import { parkedByPmLabelIn, requireMissionPm, type TaskParked } from './park-task'
import { backlogRoom, claimedPriority, stateChanges } from './backlog-room'
import { type ProgramLease, type StoreContext, pickupStatesOf, requesterOf, requireRunLease } from './shared'
import type { Transaction } from '../program-journal'
import { kitmanFaultKind } from '../split-offs'

export type BacklogReleased = {
  readonly released: readonly TaskParked[]
  /** When to release again with no Event, while Tasks nothing blocks wait for room on the Runners. */
  readonly againAt?: string
}

/** How long Tasks wait for room that opens with no Event of their Mission, as when a Runner comes online. */
const againAfterMillis = 15 * 60_000

/** One release at a time in a Workspace, so each counts the Tasks the one before it moved. */
const lockReleases = (tx: Transaction, workspaceId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`backlog_release:${workspaceId}`}, 0))`)

const laterChange = alias(taskHistory, 'later_change')

const fromCategory = (payload: SQLWrapper) => sql<string>`${payload}->>'fromCategory'`

export interface ReleaseBacklogStore {
  /**
   * Moves the Backlog Tasks of the Mission whose blockers are all completed to their Team's pickup state, the most urgent
   * first and as many as `backlogRoom` has room for, with `againAt` while it leaves some, as an agent of the leased Run, which is the Mission's PM Run or pm-mission Child Run: refused with not_the_pm from any other. The
   * gate Task, a Task a person parked with an active Decision they approved scoped to it, a Task moved back to Backlog
   * from a later state (parked by the PM or a person), and a Task with the "Parked by PM" Label, a Kitman bug
   * the fileKitmanBug Step filed, and a Task whose Team has no pickup state stay where they are. A Mission its Delivery Owner cannot read is not found.
   */
  readonly releaseBacklog: (
    lease: ProgramLease,
    request: { readonly missionId: string }
  ) => Effect.Effect<BacklogReleased, Error>
}

export const releaseBacklogStore = ({ db, taskCommands }: StoreContext): ReleaseBacklogStore => ({
  releaseBacklog: (lease, { missionId }) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run } = yield* requireRunLease(tx, lease)
        const reader = yield* readerOf(tx, run)

        const [mission] = reader.member
          ? yield* visibleMissions(tx, run.workspaceId, reader.person, eq(missions.id, missionId))
          : []

        if (mission === undefined) return yield* new ApplicationNotFoundError(`Mission ${missionId} not found`)

        yield* requireMissionPm(tx, run.id, missionId, 'releases its Backlog')

        yield* lockReleases(tx, run.workspaceId)

        const parked = tx
          .select({ id: decisions.id })
          .from(decisions)
          .where(
            and(
              eq(decisions.workspaceId, run.workspaceId),
              eq(decisions.scopeType, 'task'),
              eq(decisions.scopeId, tasks.id),
              eq(decisions.status, 'active'),
              inArray(decisions.approvedByActorType, ['human', 'delegated_agent'])
            )
          )

        // Its current Backlog stay began with a move back from a later state, not with creation or Triage.
        const movedBack = tx
          .select({ id: taskHistory.id })
          .from(taskHistory)
          .where(
            and(
              eq(taskHistory.taskId, tasks.id),
              inArray(taskHistory.event, stateChanges),
              notInArray(fromCategory(taskHistory.payloadJson), ['backlog', 'triage']),
              notExists(
                tx
                  .select({ id: laterChange.id })
                  .from(laterChange)
                  .where(
                    and(
                      eq(laterChange.taskId, tasks.id),
                      inArray(laterChange.event, stateChanges),
                      gt(laterChange.sequence, taskHistory.sequence),
                      ne(fromCategory(laterChange.payloadJson), 'backlog')
                    )
                  )
              )
            )
          )

        // Held until the moves commit, so a second release reads them moved.
        const backlog = yield* tx
          .select({ id: tasks.id, teamId: tasks.teamId, stateId: tasks.stateId, priority: tasks.priority })
          .from(tasks)
          .where(
            and(
              eq(tasks.workspaceId, run.workspaceId),
              eq(tasks.missionId, missionId),
              eq(tasks.stateCategory, 'backlog'),
              mission.gateTaskId === null ? undefined : ne(tasks.id, mission.gateTaskId),
              notExists(parked),
              notExists(parkedByPmLabelIn(tx)),
              sql`${tasks.originJson} ->> 'followUpKind' IS DISTINCT FROM ${kitmanFaultKind}`,
              notExists(movedBack)
            )
          )
          .orderBy(asc(tasks.sortKey), asc(tasks.id))
          .for('update')

        if (backlog.length === 0) return { released: [] }

        const blocked = new Set(
          (yield* openBlockers(
            tx,
            backlog.map(task => task.id)
          )).map(blocker => blocker.dependantId)
        )

        const unblocked = backlog
          .filter(task => !blocked.has(task.id))
          .toSorted((a, b) => claimedPriority(a.priority) - claimedPriority(b.priority))

        if (unblocked.length === 0) return { released: [] }

        const teamIds = [...new Set(unblocked.map(task => task.teamId))]

        const pickupOf = yield* pickupStatesOf(tx, teamIds)
        const now = yield* currentDate

        const takesRoom = yield* backlogRoom(tx, {
          workspaceId: run.workspaceId,
          teamIds,
          requestedByUserId: yield* requesterOf(tx, run.id),
          now
        })

        const released: TaskParked[] = []
        let left = false

        for (const task of unblocked) {
          const pickup = pickupOf.get(task.teamId)

          if (pickup === undefined) continue

          if (!takesRoom(task)) {
            left = true
            continue
          }

          yield* taskCommands.changeState({
            workspaceId: run.workspaceId,
            taskId: TaskId.make(task.id),
            stateId: WorkflowStateId.make(pickup),
            actor: { type: 'agent', id: `run:${run.id}` },
            cause: { kind: 'run', runId: run.id }
          })

          released.push({ taskId: task.id, fromStateId: task.stateId, stateId: pickup })
        }

        return {
          released,
          ...(left ? { againAt: toDate(now.getTime() + againAfterMillis).toISOString() } : undefined)
        }
      })
    )
})
