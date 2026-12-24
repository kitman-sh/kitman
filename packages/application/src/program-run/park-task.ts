import { missions, tasks, visions, workflowStates } from '@kitman/db'
import { TaskId, WorkflowStateId } from '@kitman/tasks/domain'
import { and, asc, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import { readerOf, visibleMissions } from './missions'
import type { Transaction } from '../program-journal'
import { type ProgramLease, type StoreContext, requireRunLease } from './shared'

const closedCategories: readonly string[] = ['completed', 'canceled', 'duplicate']

export type TaskParked = { readonly taskId: string; readonly fromStateId: string; readonly stateId: string }

export interface ParkTaskStore {
  /**
   * Moves a Task of the Mission to its Team's first Backlog state as an agent of the leased Run, which is the Mission's
   * PM Run or pm-mission Child Run: refused with not_the_pm from any other. A Task outside the Mission, or a Mission its
   * Delivery Owner cannot read, is not found; a closed Task is refused with task_closed, and a Team with no Backlog state
   * with no_backlog_state.
   */
  readonly parkTask: (
    lease: ProgramLease,
    request: { readonly taskId: string; readonly missionId: string }
  ) => Effect.Effect<TaskParked, Error>
}

/** Refuses with not_the_pm unless `runId` is the Mission's PM Run or pm-mission Child Run. */
export const requireMissionPm = (tx: Transaction, runId: string, missionId: string, what: string) =>
  Effect.gen(function* () {
    const [pm] = yield* tx
      .select({ pmRunId: missions.pmRunId, pmChildRunId: missions.pmChildRunId, visionPmRunId: visions.pmRunId })
      .from(missions)
      .leftJoin(visions, eq(visions.id, missions.visionId))
      .where(eq(missions.id, missionId))
      .limit(1)

    if (pm === undefined || ![pm.pmChildRunId, pm.visionPmRunId ?? pm.pmRunId].includes(runId))
      return yield* new ApplicationError('not_the_pm', `Only the Mission's PM ${what}`)
  })

export const parkTaskStore = ({ db, taskCommands }: StoreContext): ParkTaskStore => ({
  parkTask: (lease, { taskId, missionId }) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run } = yield* requireRunLease(tx, lease)

        const reader = yield* readerOf(tx, run)

        const [mission] = reader.member
          ? yield* visibleMissions(tx, run.workspaceId, reader.person, eq(missions.id, missionId))
          : []

        if (mission === undefined) return yield* new ApplicationNotFoundError(`Mission ${missionId} not found`)

        yield* requireMissionPm(tx, run.id, missionId, 'parks one of its Tasks')

        const [task] = yield* tx
          .select({ id: tasks.id, teamId: tasks.teamId, stateId: tasks.stateId, stateCategory: tasks.stateCategory })
          .from(tasks)
          .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, run.workspaceId), eq(tasks.missionId, missionId)))
          .limit(1)

        if (task === undefined)
          return yield* new ApplicationNotFoundError(`Task ${taskId} not found in Mission ${missionId}`)

        if (closedCategories.includes(task.stateCategory))
          return yield* new ApplicationError(
            'task_closed',
            `Task ${taskId} is ${task.stateCategory}, so it is not parked`
          )

        const [backlog] = yield* tx
          .select({ id: workflowStates.id })
          .from(workflowStates)
          .where(and(eq(workflowStates.teamId, task.teamId), eq(workflowStates.category, 'backlog')))
          .orderBy(asc(workflowStates.position))
          .limit(1)

        if (backlog === undefined)
          return yield* new ApplicationError('no_backlog_state', "The Task's Team has no Backlog state")

        yield* taskCommands.changeState({
          workspaceId: run.workspaceId,
          taskId: TaskId.make(task.id),
          stateId: WorkflowStateId.make(backlog.id),
          actor: { type: 'agent', id: `run:${run.id}` },
          cause: { kind: 'run', runId: run.id }
        })

        return { taskId: task.id, fromStateId: task.stateId, stateId: backlog.id }
      })
    )
})
