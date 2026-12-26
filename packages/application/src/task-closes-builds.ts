import { changeRequests, runs } from '@kitman/db'
import { TaskProgress } from '@kitman/tasks/application'
import { buildLoopId, type TaskChangeCause } from '@kitman/tasks/domain'
import { and, desc, eq, exists, inArray, not, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'
import { stopIn } from './program-run/lifecycle'
import { unsettledStatuses } from './program-run/shared'

/** A Task that moved into Done or Canceled, and what moved it. */
export type TaskClosing = {
  readonly taskId: string
  readonly category: 'completed' | 'canceled'
  readonly cause: TaskChangeCause | undefined
  readonly byUserId: string | undefined
}

const closedAs = { completed: 'Done', canceled: 'Canceled' } as const

/** Holds for a ChangeRequest the outer `runs` row opened, or one from its branch. */
export const changeRequestOfRun = or(
  eq(changeRequests.createdByActorId, sql`'run:' || ${runs.id}`),
  and(eq(changeRequests.repoBindingId, runs.repoBindingId), eq(changeRequests.sourceBranch, runs.branch))
)

/** A stopped Build never completes, so it moves no Task. */
const noTask = () => Effect.die(new Error('A stopped Build moves no Task'))

const noTaskProgress = TaskProgress.of({ applyMilestone: noTask, reopen: noTask, complete: noTask })

/** The Run `runId` and every Run above it. */
const withAncestors = (tx: Transaction, runId: string) =>
  Effect.gen(function* () {
    const found = new Set<string>()
    let next: string | undefined = runId

    while (next !== undefined && !found.has(next)) {
      found.add(next)

      const rows: readonly { readonly parentRunId: string | null }[] = yield* tx
        .select({ parentRunId: runs.parentRunId })
        .from(runs)
        .where(eq(runs.id, next))
        .limit(1)

      next = rows[0]?.parentRunId ?? undefined
    }

    return found
  })

/**
 * Stops the Task's Builds still going once it is Done or Canceled, so they free their Runner slots instead of redoing
 * merged or unwanted work. A Build is landing, and goes on, when its own ChangeRequest merged or is the one whose merge
 * moved the Task, or when its own Run moved the Task. A stopped Build keeps its checkpoints, so a resume continues any
 * work it had not pushed.
 */
export const stopClosedTaskBuildsIn = (tx: Transaction, closing: TaskClosing) =>
  Effect.gen(function* () {
    const movedBy = closing.cause?.kind === 'run' ? yield* withAncestors(tx, closing.cause.runId) : new Set<string>()

    const landing = exists(
      tx
        .select({ id: changeRequests.id })
        .from(changeRequests)
        .where(
          and(
            closing.cause?.kind === 'change_request'
              ? or(eq(changeRequests.status, 'merged'), eq(changeRequests.id, closing.cause.changeRequestId))
              : eq(changeRequests.status, 'merged'),
            changeRequestOfRun
          )
        )
    )

    // Newest first, so a Rebuild stops for the Task before its parent would stop it.
    const going = yield* tx
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.taskId, closing.taskId),
          eq(runs.loopId, buildLoopId),
          inArray(runs.status, unsettledStatuses),
          not(landing)
        )
      )
      .orderBy(desc(runs.createdAt), desc(runs.id))

    const reason = `Stopped because its Task is ${closedAs[closing.category]}. Resume the Run to continue from where it stopped.`

    yield* Effect.forEach(
      going.filter(build => !movedBy.has(build.id)),
      build => stopIn(tx, build.id, reason, closing.byUserId),
      { discard: true }
    )
  }).pipe(Effect.provideService(TaskProgress, noTaskProgress))
