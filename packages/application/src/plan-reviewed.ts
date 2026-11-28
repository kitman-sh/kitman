import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { runs, stepAttempts, tasks } from '@kitman/db'
import { and, eq, inArray, isNotNull } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { declares } from './delivery-target'
import type { Transaction } from './program-journal'
import { unsettledStatuses } from './program-run/shared'

const planReviewPassed = (tx: Transaction, workspaceId: string, taskId: string) =>
  Effect.map(
    tx
      .select({ origin: tasks.originJson })
      .from(tasks)
      .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, workspaceId)))
      .limit(1),
    ([task]) => task?.origin.kind === 'plan_ticket' && task.origin.planReviewed === true
  )

const agentWorkedOn = (tx: Transaction, taskId: string) =>
  Effect.map(
    tx
      .select({ id: stepAttempts.id })
      .from(stepAttempts)
      .where(
        and(eq(stepAttempts.taskId, taskId), eq(stepAttempts.checkout, 'write'), isNotNull(stepAttempts.startedAt))
      )
      .limit(1),
    ([attempt]) => attempt !== undefined
  )

const runUnsettledOn = (tx: Transaction, taskId: string) =>
  Effect.map(
    tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.taskId, taskId), inArray(runs.status, [...unsettledStatuses])))
      .limit(1),
    ([run]) => run !== undefined
  )

const hasPlannedImplementer = (manifest: JsonValue) =>
  RuntimeType.isJsonObject(manifest) &&
  RuntimeType.isJsonObject(manifest.agents) &&
  manifest.agents['planned-implementer'] !== undefined

const fixesEarlierWork = (input: JsonObject) =>
  ['continuing', 'earlier', 'reviewed', 'scope'].some(field => input[field] !== undefined)

/**
 * A Loop whose Input declares `planReviewed` and whose Agents have a `planned-implementer`, such as Build, is given it
 * on the Task its Input names, when plan review passed that Task and no other Run has worked on it or may be about to;
 * a caller's own never stands.
 */
export const withPlanReviewed = (
  tx: Transaction,
  run: {
    readonly workspaceId: string
    readonly taskId?: string | undefined
    readonly manifest: JsonValue
    /** Admitted as a Child Run, which is refused on a Task with an unsettled Run outside its ancestry. */
    readonly isChild: boolean
    /** It continues a ChangeRequest, or starts from an earlier Run's branch. */
    readonly startsFromWork: boolean
  },
  input: JsonValue | undefined
) =>
  Effect.gen(function* () {
    if (!declares(run.manifest, 'planReviewed') || !RuntimeType.isJsonObject(input)) return input

    const { planReviewed: _planReviewed, ...requested } = input

    const isFirst =
      run.taskId !== undefined &&
      requested.taskId !== undefined &&
      hasPlannedImplementer(run.manifest) &&
      !run.startsFromWork &&
      !fixesEarlierWork(requested) &&
      (yield* planReviewPassed(tx, run.workspaceId, run.taskId)) &&
      !(yield* agentWorkedOn(tx, run.taskId)) &&
      (run.isChild || !(yield* runUnsettledOn(tx, run.taskId)))

    return isFirst ? { ...requested, planReviewed: true } : requested
  })
