import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import { changeRequestTasks, tasks, teams } from '@kitman/db'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { declares } from './delivery-target'
import type { Transaction } from './program-journal'

/** The ChangeRequests the Input names, `changeRequestId` first. */
export const namedChangeRequests = (input: { readonly [field: string]: JsonValue }) => [
  ...new Set(
    [input.changeRequestId, input.deliveredBy].filter(
      (value): value is string => RuntimeType.isString(value) && value !== ''
    )
  )
]

/** The Run's Task when its Team is workspace-visible and each of these ChangeRequests delivers it. */
export const deliveredVisibleTask = (
  tx: Pick<Transaction, 'select'>,
  run: { readonly workspaceId: string; readonly taskId?: string | undefined },
  changeRequestIds: readonly string[]
) =>
  Effect.gen(function* () {
    if (run.taskId === undefined) return undefined

    const [task] = yield* tx
      .select({ id: tasks.id, outOfScope: tasks.outOfScopeJson, criteria: tasks.acceptanceCriteriaJson })
      .from(tasks)
      .innerJoin(teams, eq(teams.id, tasks.teamId))
      .where(and(eq(tasks.id, run.taskId), eq(tasks.workspaceId, run.workspaceId), eq(teams.visibility, 'workspace')))
      .limit(1)

    if (task === undefined) return undefined

    const uniqueChangeRequestIds = [...new Set(changeRequestIds)]

    if (uniqueChangeRequestIds.length > 0) {
      const delivered = yield* tx
        .select({ changeRequestId: changeRequestTasks.changeRequestId })
        .from(changeRequestTasks)
        .where(
          and(
            inArray(changeRequestTasks.changeRequestId, uniqueChangeRequestIds),
            eq(changeRequestTasks.taskId, task.id),
            eq(changeRequestTasks.workspaceId, run.workspaceId),
            isNull(changeRequestTasks.unlinkedAt)
          )
        )

      const deliveredIds = new Set(delivered.map(row => row.changeRequestId))

      if (deliveredIds.size !== uniqueChangeRequestIds.length) return undefined
    }

    return task
  })

export const nonBlank = (items: readonly string[]) =>
  items.flatMap(item => {
    const trimmed = item.trim()

    return trimmed === '' ? [] : [trimmed]
  })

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
    const task = yield* deliveredVisibleTask(tx, run, namedChangeRequests(input).slice(0, 1))
    const cases = (task?.outOfScope ?? []).filter(item => item.trim() !== '')

    return cases.length === 0 ? requested : { ...requested, taskOutOfScope: cases }
  })
