import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import { substantiveCriteria } from '@kitman/core'
import { questions } from '@kitman/db'
import { and, eq, isNotNull, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { declares } from './delivery-target'
import type { Transaction } from './program-journal'
import { splitOffsOf } from './split-offs'
import { deliveredVisibleTask, namedChangeRequests } from './task-out-of-scope'

/** One split-off Task's share of the Run's Task; one in a Team Kitman may not name has no id or key. */
export type TaskSplitEntry = {
  readonly taskId?: string
  readonly taskKey?: string
  readonly criteria: readonly string[]
}

/** What splits did to a Task's criteria it lists now: what each split-off Task holds, and what a split asked that none took. */
export const taskSplitOf = (
  tx: Pick<Transaction, 'select'>,
  workspaceId: string,
  task: { readonly id: string; readonly criteria: readonly string[] }
) =>
  Effect.gen(function* () {
    const listed = new Set(task.criteria)

    const splitOffs = yield* splitOffsOf(tx, workspaceId, task.id)

    const taskSplit: TaskSplitEntry[] = splitOffs.flatMap(splitOff => {
      const criteria = splitOff.holds.filter(criterion => listed.has(criterion))

      if (criteria.length === 0) return []

      return [
        splitOff.visibility === 'workspace'
          ? { taskId: splitOff.id, taskKey: splitOff.taskKey, criteria }
          : { criteria }
      ]
    })

    const proposals = yield* tx
      .select({ split: questions.splitJson })
      .from(questions)
      .where(
        and(
          eq(questions.workspaceId, workspaceId),
          isNotNull(questions.splitJson),
          sql`${questions.splitJson} ->> 'taskId' = ${task.id}`
        )
      )

    const held = new Set(taskSplit.flatMap(entry => entry.criteria))

    const named = new Set(proposals.flatMap(({ split }) => (split?.entries ?? []).flatMap(entry => entry.criteria)))

    const taskSplitAsked = task.criteria.filter(
      (criterion, at) => named.has(criterion) && !held.has(criterion) && task.criteria.indexOf(criterion) === at
    )

    return { taskSplit, taskSplitAsked }
  })

/**
 * Kitman sets `taskSplit` and `taskSplitAsked` for a Loop whose Input declares them, under the conditions
 * `taskOutOfScope` is given under; a caller's own never stands.
 */
export const withTaskSplit = (
  tx: Pick<Transaction, 'select'>,
  run: { readonly workspaceId: string; readonly taskId?: string | undefined; readonly manifest: JsonValue },
  input: JsonValue | undefined
) =>
  Effect.gen(function* () {
    const splitDeclared = declares(run.manifest, 'taskSplit')
    const askedDeclared = declares(run.manifest, 'taskSplitAsked')

    if ((!splitDeclared && !askedDeclared) || !RuntimeType.isJsonObject(input)) return input

    const { taskSplit: requestedSplit, taskSplitAsked: requestedAsked, ...rest } = input

    const requested = {
      ...rest,
      ...(splitDeclared || requestedSplit === undefined ? undefined : { taskSplit: requestedSplit }),
      ...(askedDeclared || requestedAsked === undefined ? undefined : { taskSplitAsked: requestedAsked })
    }

    const task = yield* deliveredVisibleTask(tx, run, namedChangeRequests(input).slice(0, 1))

    if (task === undefined) return requested

    const split = yield* taskSplitOf(tx, run.workspaceId, {
      id: task.id,
      criteria: substantiveCriteria(task.criteria)
    })

    return {
      ...requested,
      ...(splitDeclared ? { taskSplit: split.taskSplit } : undefined),
      ...(askedDeclared ? { taskSplitAsked: split.taskSplitAsked } : undefined)
    }
  })
