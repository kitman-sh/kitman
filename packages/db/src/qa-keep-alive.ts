import { PgClient } from '@effect/sql-pg'
import { currentDate } from '@kitman/core/time'
import { TasksDb } from '@kitman/tasks/infrastructure'
import { and, eq, inArray, isNotNull } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { qaWorkspaceExists } from './qa-database'
import { heldLease, onlineRunners, replicaId, runId, runnerId, runningBuilds } from './qa-fixtures'
import { runnerReplicas, runners, workUnits } from './schema'

/** Heartbeats once for the Runners shown online, and renews the leases of the running Builds. */
export const keepAliveOnce = Effect.gen(function* () {
  const db = yield* TasksDb

  if (!(yield* qaWorkspaceExists('keep alive'))) return
  const now = yield* currentDate

  yield* db
    .update(runners)
    .set({ lastHeartbeatAt: now })
    .where(inArray(runners.id, onlineRunners.map(runnerId)))
  yield* db
    .update(runnerReplicas)
    .set({ lastHeartbeatAt: now })
    .where(inArray(runnerReplicas.id, onlineRunners.map(replicaId)))

  const held = yield* db
    .select({ id: workUnits.id })
    .from(workUnits)
    .where(
      and(
        inArray(workUnits.runId, runningBuilds.map(runId)),
        eq(workUnits.status, 'active'),
        isNotNull(workUnits.leaseRunnerReplicaId)
      )
    )

  for (const { id } of held) yield* db.update(workUnits).set(heldLease(id, now)).where(eq(workUnits.id, id))
}).pipe(tick => Effect.flatMap(PgClient.PgClient, pg => pg.withTransaction(tick)))
