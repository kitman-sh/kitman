import { openBlockers } from '@kitman/db/task-blockers'
import { decisions, labels, missions, taskHistory, taskLabels, tasks, taskTeams, workflowStates } from '@kitman/db'
import { parkedByPmLabel, TaskId, WorkflowStateId } from '@kitman/tasks/domain'
import { and, asc, eq, gt, inArray, ne, notExists, notInArray, type SQLWrapper, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import { ApplicationNotFoundError } from '../errors'
import { readerOf, visibleMissions } from './missions'
import { requireMissionPm, type TaskParked } from './park-task'
import { type ProgramLease, type StoreContext, preferredPickup, requireRunLease } from './shared'

export type BacklogReleased = { readonly released: readonly TaskParked[] }

const stateChanges = ['TaskStateChanged', 'TaskMovedTeam']

const laterChange = alias(taskHistory, 'later_change')

const fromCategory = (payload: SQLWrapper) => sql<string>`${payload}->>'fromCategory'`

export interface ReleaseBacklogStore {
  /**
   * Moves each Backlog Task of the Mission whose blockers are all completed to its Team's pickup state as an agent of
   * the leased Run, which is the Mission's PM Run or pm-mission Child Run: refused with not_the_pm from any other. The
   * gate Task, a Task a person parked with an active Decision they approved scoped to it, a Task moved back to Backlog
   * from a later state (parked by the PM or a person), and a Task with the "Parked by PM" Label or whose Team has no
   * pickup state stay where they are. A Mission its Delivery Owner cannot read is not found.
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

        const parkedByPm = tx
          .select({ id: labels.id })
          .from(taskLabels)
          .innerJoin(labels, eq(labels.id, taskLabels.labelId))
          .where(and(eq(taskLabels.taskId, tasks.id), sql`lower(${labels.name}) = ${parkedByPmLabel.toLowerCase()}`))

        // Held until the moves commit, so a second release reads them moved.
        const backlog = yield* tx
          .select({ id: tasks.id, teamId: tasks.teamId })
          .from(tasks)
          .where(
            and(
              eq(tasks.workspaceId, run.workspaceId),
              eq(tasks.missionId, missionId),
              eq(tasks.stateCategory, 'backlog'),
              mission.gateTaskId === null ? undefined : ne(tasks.id, mission.gateTaskId),
              notExists(parked),
              notExists(parkedByPm),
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

        const unblocked = backlog.filter(task => !blocked.has(task.id))
        const teamIds = [...new Set(unblocked.map(task => task.teamId))]

        if (teamIds.length === 0) return { released: [] }

        const teams = yield* tx
          .select({ teamId: taskTeams.teamId, defaultStateId: taskTeams.defaultStateId })
          .from(taskTeams)
          .where(inArray(taskTeams.teamId, teamIds))

        const pickups = yield* tx
          .select({ id: workflowStates.id, teamId: workflowStates.teamId, pickup: workflowStates.agentPickup })
          .from(workflowStates)
          .where(and(inArray(workflowStates.teamId, teamIds), eq(workflowStates.agentPickup, true)))
          .orderBy(asc(workflowStates.position))

        const pickupOf = new Map(
          teamIds.map(teamId => [
            teamId,
            preferredPickup(
              pickups.filter(state => state.teamId === teamId),
              teams.find(team => team.teamId === teamId)?.defaultStateId
            )
          ])
        )

        const released: TaskParked[] = []

        for (const task of unblocked) {
          const pickup = pickupOf.get(task.teamId)

          if (pickup === undefined) continue

          yield* taskCommands.changeState({
            workspaceId: run.workspaceId,
            taskId: TaskId.make(task.id),
            stateId: WorkflowStateId.make(pickup.id),
            actor: { type: 'agent', id: `run:${run.id}` },
            cause: { kind: 'run', runId: run.id }
          })

          released.push({ taskId: task.id, stateId: pickup.id })
        }

        return { released }
      })
    )
})
