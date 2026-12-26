import { labels, missions, taskLabels, tasks, visions, workflowStates } from '@kitman/db'
import { parkedByPmLabel, TaskId, WorkflowStateId } from '@kitman/tasks/domain'
import { and, asc, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import { postRunNoteOnce } from './artifacts'
import { readerOf, visibleMissions } from './missions'
import type { Transaction } from '../program-journal'
import { type ProgramLease, type StoreContext, requireRunLease } from './shared'

export const closedCategories = ['completed', 'canceled', 'duplicate'] as const

export const isClosedTask = (task: { readonly stateCategory: string }) =>
  closedCategories.some(category => category === task.stateCategory)

export type TaskParked = { readonly taskId: string; readonly fromStateId: string; readonly stateId: string }

export interface ParkTaskStore {
  /**
   * Moves a Task of the Mission to its Team's first Backlog state as an agent of the leased Run, which is the Mission's
   * PM Run or pm-mission Child Run, with the "Parked by PM" Label and, once per Step, `note` on its thread: refused with
   * not_the_pm from any other. A Task outside the Mission, or a Mission its Delivery Owner cannot read, is not found; a
   * closed Task is refused with task_closed, and a Team with no Backlog state with no_backlog_state.
   */
  readonly parkTask: (
    lease: ProgramLease,
    request: { readonly step: string; readonly taskId: string; readonly missionId: string; readonly note?: string }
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

/**
 * The leased Run, its reader and the Mission it does `what` for: refused with not_the_pm unless the Run is the Mission's
 * PM Run or pm-mission Child Run; a Mission the Run's Delivery Owner cannot read is not found.
 */
export const requirePmMission = (tx: Transaction, lease: ProgramLease, missionId: string, what: string) =>
  Effect.gen(function* () {
    const { run } = yield* requireRunLease(tx, lease)
    const reader = yield* readerOf(tx, run)

    const [mission] = reader.member
      ? yield* visibleMissions(tx, run.workspaceId, reader.person, eq(missions.id, missionId))
      : []

    if (mission === undefined) return yield* new ApplicationNotFoundError(`Mission ${missionId} not found`)

    yield* requireMissionPm(tx, run.id, missionId, what)

    return { run, reader, mission }
  })

/** `requirePmMission`, with the Task of the Mission, locked, that `what` is done to; one outside it is not found. */
export const requirePmTask = (
  tx: Transaction,
  lease: ProgramLease,
  of: { readonly taskId: string; readonly missionId: string },
  what: string
) =>
  Effect.gen(function* () {
    const { run, reader, mission } = yield* requirePmMission(tx, lease, of.missionId, what)

    const [task] = yield* tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, of.taskId), eq(tasks.workspaceId, run.workspaceId), eq(tasks.missionId, of.missionId)))
      .for('no key update')
      .limit(1)

    if (task === undefined)
      return yield* new ApplicationNotFoundError(`Task ${of.taskId} not found in Mission ${of.missionId}`)

    return { run, reader, mission, task }
  })

/** The Team's first Backlog state, refused with no_backlog_state when it has none. */
export const backlogStateOf = (tx: Transaction, teamId: string) =>
  Effect.gen(function* () {
    const [backlog] = yield* tx
      .select({ id: workflowStates.id })
      .from(workflowStates)
      .where(and(eq(workflowStates.teamId, teamId), eq(workflowStates.category, 'backlog')))
      .orderBy(asc(workflowStates.position))
      .limit(1)

    return backlog ?? (yield* new ApplicationError('no_backlog_state', "The Task's Team has no Backlog state"))
  })

/** The "Parked by PM" Label on a Task an outer query reads. */
export const parkedByPmLabelIn = (tx: Transaction) =>
  tx
    .select({ id: labels.id })
    .from(taskLabels)
    .innerJoin(labels, eq(labels.id, taskLabels.labelId))
    .where(and(eq(taskLabels.taskId, tasks.id), sql`lower(${labels.name}) = ${parkedByPmLabel.toLowerCase()}`))

export const parkTaskStore = ({ db, taskCommands, redactorFor }: StoreContext): ParkTaskStore => ({
  parkTask: (lease, { step, taskId, missionId, note }) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run, task } = yield* requirePmTask(tx, lease, { taskId, missionId }, 'parks one of its Tasks')

        if (isClosedTask(task))
          return yield* new ApplicationError(
            'task_closed',
            `Task ${taskId} is ${task.stateCategory}, so it is not parked`
          )

        const backlog = yield* backlogStateOf(tx, task.teamId)

        yield* taskCommands.park({
          workspaceId: run.workspaceId,
          taskId: TaskId.make(task.id),
          stateId: WorkflowStateId.make(backlog.id),
          actor: { type: 'agent', id: `run:${run.id}` },
          cause: { kind: 'run', runId: run.id }
        })

        if (note !== undefined) {
          const redact = yield* redactorFor(run.id)

          yield* postRunNoteOnce(tx, {
            run,
            task,
            content: redact(note),
            metadata: { runId: run.id, step, parked: true }
          })
        }

        return { taskId: task.id, fromStateId: task.stateId, stateId: backlog.id }
      })
    )
})
