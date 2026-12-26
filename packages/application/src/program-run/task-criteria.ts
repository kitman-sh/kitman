import { substantiveCriteria } from '@kitman/core'
import { tasks, teams } from '@kitman/db'
import { and, eq, or } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from '../program-journal'
import { taskSplitOf, type TaskSplitEntry } from '../task-split'
import { nonBlank } from '../task-out-of-scope'
import { type ProgramLease, type StoreContext, requireRunLease } from './shared'

export interface TaskCriteriaStore {
  /**
   * Checks the lease, and reads the Run's Task's acceptance criteria as the Task has them now. Absent for a Run without a
   * Task, or whose Task is now in another Team the Workspace cannot see.
   */
  readonly taskCriteria: (
    lease: ProgramLease
  ) => Effect.Effect<{ readonly acceptanceCriteria?: readonly string[] }, Error>
  /**
   * Checks the lease, and reads what splits did to the Run's Task's acceptance criteria now, as `withTaskSplit` gives a
   * Run when it starts. Absent for a Run without a Task, or whose Task is now in another Team the Workspace cannot see.
   */
  readonly taskSplit: (lease: ProgramLease) => Effect.Effect<
    {
      readonly taskSplit?: readonly TaskSplitEntry[]
      readonly taskSplitAsked?: readonly string[]
    },
    Error
  >
}

/** The Run's Task, when the Workspace may still see it from the Run's Team. */
const visibleTaskOf = (tx: Transaction, lease: ProgramLease) =>
  Effect.gen(function* () {
    const { run } = yield* requireRunLease(tx, lease)

    if (run.taskId === null) return undefined

    const [task] = yield* tx
      .select({ id: tasks.id, acceptanceCriteria: tasks.acceptanceCriteriaJson })
      .from(tasks)
      .innerJoin(teams, eq(teams.id, tasks.teamId))
      .where(
        and(
          eq(tasks.id, run.taskId),
          eq(tasks.workspaceId, run.workspaceId),
          run.teamId === null
            ? eq(teams.visibility, 'workspace')
            : or(eq(tasks.teamId, run.teamId), eq(teams.visibility, 'workspace'))
        )
      )
      .limit(1)

    return task === undefined ? undefined : { ...task, workspaceId: run.workspaceId }
  })

export const taskCriteriaStore = ({ db }: StoreContext): TaskCriteriaStore => ({
  taskCriteria: lease =>
    db.transaction(tx =>
      Effect.map(visibleTaskOf(tx, lease), task =>
        task === undefined ? {} : { acceptanceCriteria: nonBlank(task.acceptanceCriteria) }
      )
    ),
  taskSplit: lease =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const task = yield* visibleTaskOf(tx, lease)

        if (task === undefined) return {}

        return yield* taskSplitOf(tx, task.workspaceId, {
          id: task.id,
          criteria: substantiveCriteria(task.acceptanceCriteria)
        })
      })
    )
})
