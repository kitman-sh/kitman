import {
  countedEnvironmentRuns,
  type EnvironmentLoss,
  type ReportedEnvironmentEnd,
  type RunnerEnvironments,
  type RunnerEnvironmentsQuery
} from '@kitman/core/runner-environment'
import { currentDate, toDate } from '@kitman/core/time'
import { runnerEnvironments, runs, workUnits } from '@kitman/db'
import { and, count, countDistinct, desc, eq, exists, gt, inArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'

/**
 * Stores how each Environment of a Runner ended, once. Only an attempt that carried on in one can say anew how it ended.
 * An end for a Work Unit outside `workspaceIds`, those the Runner works in, or for one that is gone, is dropped:
 * refusing it would have the Runner send it for ever.
 */
export const recordEnvironmentEnds = (
  db: Pick<Transaction, 'select' | 'insert'>,
  input: {
    readonly runnerId: string
    readonly workspaceIds: readonly string[]
    readonly ends: readonly ReportedEnvironmentEnd[]
  }
) =>
  Effect.gen(function* () {
    const reportedAt = yield* currentDate
    const named = [...new Set(input.ends.map(({ workUnitId }) => workUnitId))]

    const runOf = new Map(
      (yield* db
        .select({ id: workUnits.id, runId: workUnits.runId })
        .from(workUnits)
        .where(and(inArray(workUnits.id, named), inArray(workUnits.workspaceId, input.workspaceIds)))).map(
        ({ id, runId }) => [id, runId]
      )
    )

    for (const reported of input.ends) {
      const runId = runOf.get(reported.workUnitId)

      if (runId === undefined || runId === null) continue
      const { environment, workUnitId, backend, carriedOn } = reported
      const ended = { loss: reported.end === 'lost' ? reported.loss : null, reportedAt }

      const inserting = db
        .insert(runnerEnvironments)
        .values({ runnerId: input.runnerId, environment, runId, workUnitId, backend, ...ended })

      yield* carriedOn === true
        ? inserting.onConflictDoUpdate({
            target: [runnerEnvironments.runnerId, runnerEnvironments.environment],
            set: ended
          })
        : inserting.onConflictDoNothing()
    }
  })

const lostTo = (loss: EnvironmentLoss) =>
  sql<number>`count(*) FILTER (WHERE ${runnerEnvironments.loss} = ${loss})`.mapWith(Number)

/**
 * Counts the Environments of a Runner's last `countedEnvironmentRuns` Runs that used `vm`, or with `since` those of
 * every such Run that began after it.
 */
export const environmentsOf = (
  db: Pick<Transaction, 'select'>,
  { runnerId, since }: { readonly runnerId: string } & RunnerEnvironmentsQuery
) =>
  Effect.gen(function* () {
    const ofRunner = and(eq(runnerEnvironments.runnerId, runnerId), eq(runnerEnvironments.backend, 'vm'))

    const used = db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          exists(
            db
              .select({ one: sql`1` })
              .from(runnerEnvironments)
              .where(and(ofRunner, eq(runnerEnvironments.runId, runs.id)))
          ),
          since === undefined ? undefined : gt(runs.createdAt, toDate(since))
        )
      )

    const countedRuns =
      since === undefined ? used.orderBy(desc(runs.createdAt), desc(runs.id)).limit(countedEnvironmentRuns) : used

    const [counted] = yield* db
      .select({
        runs: countDistinct(runnerEnvironments.runId),
        environments: count(),
        lost: count(runnerEnvironments.loss),
        losses: {
          engine: lostTo('engine'),
          vm_exited: lostTo('vm_exited'),
          out_of_memory: lostTo('out_of_memory'),
          machine_restarted: lostTo('machine_restarted'),
          unknown: lostTo('unknown')
        }
      })
      .from(runnerEnvironments)
      .where(and(ofRunner, inArray(runnerEnvironments.runId, countedRuns)))

    if (counted === undefined) return yield* Effect.die('a count gives one row')

    return { ...(since === undefined ? undefined : { since }), ...counted } satisfies RunnerEnvironments
  })
