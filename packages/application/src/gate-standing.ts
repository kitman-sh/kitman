import { tasks } from '@kitman/db'
import { readableTeam } from '@kitman/db/team-reader'
import { GateNotReady, MissionId, TaskId } from '@kitman/tasks/domain'
import { makeMissionCompletion, TasksDb } from '@kitman/tasks/infrastructure'
import { and, eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError } from './errors'
import type { Transaction } from './program-journal'

/** Runs the Tasks package's repositories in the caller's transaction. */
export const inTasksDb = (tx: Transaction) =>
  // SAFETY: both are drizzle's effect-postgres database over the one PgClient; a transaction's handle takes the same queries.
  Effect.provideService(TasksDb, tx as TasksDb['Service'])

/** The Mission the Task gates and whether it is ready, read in the caller's transaction; none when it gates none. */
export const gateOfIn = (tx: Transaction, taskId: string) =>
  Effect.flatMap(makeMissionCompletion, completion => completion.gateOf(TaskId.make(taskId))).pipe(inTasksDb(tx))

/** Refuses a Run on a gate Task until every other Task of its Mission is closed by delivery status. */
export const refuseUnreadyGateIn = (
  tx: Transaction,
  requested: { readonly workspaceId: string; readonly requestedByUserId: string },
  taskId: string | undefined
) =>
  Effect.gen(function* () {
    if (taskId === undefined) return

    const [inWorkspace] = yield* tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, requested.workspaceId)))

    if (inWorkspace === undefined) return

    const gate = yield* gateOfIn(tx, taskId)

    if (gate === undefined || gate.ready) return

    const seen = yield* tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          inArray(tasks.id, [...gate.notReleased]),
          readableTeam(tasks.teamId, { person: requested.requestedByUserId })
        )
      )

    const refusal = new GateNotReady({
      taskId: TaskId.make(taskId),
      missionId: MissionId.make(gate.missionId),
      notReleased: seen.length
    })

    return yield* new ApplicationError('GateNotReady', refusal.message)
  })
