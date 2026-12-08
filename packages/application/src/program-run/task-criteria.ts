import { tasks, teams } from '@kitman/db'
import { and, eq, or } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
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
}

export const taskCriteriaStore = ({ db }: StoreContext): TaskCriteriaStore => ({
  taskCriteria: lease =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run } = yield* requireRunLease(tx, lease)

        if (run.taskId === null) return {}

        const [task] = yield* tx
          .select({ acceptanceCriteria: tasks.acceptanceCriteriaJson })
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

        return task === undefined ? {} : { acceptanceCriteria: nonBlank(task.acceptanceCriteria) }
      })
    )
})
