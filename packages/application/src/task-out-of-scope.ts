import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import { changeRequestTasks, tasks, teams } from '@kitman/db'
import { and, eq, isNull } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { declares } from './delivery-target'
import type { Transaction } from './program-journal'

const changeRequestOf = (input: { readonly [field: string]: JsonValue }) =>
  [input.changeRequestId, input.deliveredBy].find(
    (value): value is string => RuntimeType.isString(value) && value !== ''
  )

/** Only a workspace-visible Team's Task gives its list, as reviews and forge reports show it to every reader. */
export const withTaskOutOfScope = (
  tx: Pick<Transaction, 'select'>,
  run: { readonly workspaceId: string; readonly taskId?: string | undefined; readonly manifest: JsonValue },
  input: JsonValue | undefined
) =>
  Effect.gen(function* () {
    if (!declares(run.manifest, 'taskOutOfScope') || !RuntimeType.isJsonObject(input)) return input

    // Kitman sets it; a caller's own never stands.
    const { taskOutOfScope: _, ...requested } = input
    const changeRequestId = changeRequestOf(input)

    const [task] =
      run.taskId === undefined
        ? []
        : yield* tx
            .select({ id: tasks.id, outOfScope: tasks.outOfScopeJson })
            .from(tasks)
            .innerJoin(teams, eq(teams.id, tasks.teamId))
            .where(
              and(eq(tasks.id, run.taskId), eq(tasks.workspaceId, run.workspaceId), eq(teams.visibility, 'workspace'))
            )
            .limit(1)

    const cases = (task?.outOfScope ?? []).filter(item => item.trim() !== '')

    if (task === undefined || cases.length === 0) return requested

    if (changeRequestId !== undefined) {
      const [delivered] = yield* tx
        .select({ taskId: changeRequestTasks.taskId })
        .from(changeRequestTasks)
        .where(
          and(
            eq(changeRequestTasks.changeRequestId, changeRequestId),
            eq(changeRequestTasks.taskId, task.id),
            eq(changeRequestTasks.workspaceId, run.workspaceId),
            isNull(changeRequestTasks.unlinkedAt)
          )
        )
        .limit(1)

      if (delivered === undefined) return requested
    }

    return { ...requested, taskOutOfScope: cases }
  })
