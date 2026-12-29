import { runPartialEvent } from '@kitman/core'
import { missions, runs } from '@kitman/db'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { visibleEvents } from '../event-visibility'
import { deliveryOwnerOf } from '../notifications'
import type { Transaction } from '../program-journal'
import { runSubjectsIn } from '../run-events'
import { requireRunLease, unsettledStatuses, type ProgramLease, type StoreContext } from './shared'

type RunRow = typeof runs.$inferSelect

type Subjects = Effect.Success<ReturnType<typeof runSubjectsIn>>

export interface DrivingPmStore {
  /**
   * Checks the lease, and reads whether a running PM drives the Mission the Run works for and may read what the Run
   * records, so it follows up on a Run that ends partial.
   */
  readonly pmStanding: (lease: ProgramLease) => Effect.Effect<{ readonly driven: boolean }, Error>
}

export const runningRun = (row: RunRow | undefined): row is RunRow =>
  row !== undefined && unsettledStatuses.includes(row.status) && row.pausedAt === null

/**
 * The running PM Run of the Mission and the pm-mission Child Run it named to drive it; undefined with none. With
 * `lock`, the PM Run is locked FOR SHARE.
 */
export const drivingPmIn = (tx: Transaction, missionId: string, { lock }: { readonly lock: boolean }) =>
  Effect.gen(function* () {
    const [mission] = yield* tx
      .select({ pmChildRunId: missions.pmChildRunId })
      .from(missions)
      .where(eq(missions.id, missionId))
      .limit(1)

    if (mission?.pmChildRunId == null) return undefined

    const [named] = yield* tx
      .select({ parentRunId: runs.parentRunId })
      .from(runs)
      .where(eq(runs.id, mission.pmChildRunId))
      .limit(1)

    if (named?.parentRunId == null) return undefined

    const query = tx.select().from(runs).where(eq(runs.id, named.parentRunId)).limit(1)
    const [pm] = yield* lock ? query.for('share') : query

    return runningRun(pm) ? { pm, childRunId: mission.pmChildRunId } : undefined
  })

/** Whether the PM Run's Delivery Owner may read the Run's `run.partial` as `nextEvents` reads it. */
const pmReadsPartialIn = (tx: Transaction, pm: RunRow, run: RunRow, subjects: Subjects) =>
  Effect.map(
    visibleEvents(
      tx,
      [{ eventType: runPartialEvent, correlation: { ...subjects }, data: { runId: run.id, ...subjects } }],
      run.workspaceId,
      { person: deliveryOwnerOf(pm) }
    ),
    shown => shown.length > 0
  )

export const drivingPmStore = ({ db }: StoreContext): DrivingPmStore => ({
  pmStanding: lease =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run } = yield* requireRunLease(tx, lease)
        const subjects = yield* runSubjectsIn(tx, run)

        if (subjects.missionId === undefined) return { driven: false }

        const driving = yield* drivingPmIn(tx, subjects.missionId, { lock: false })

        if (driving === undefined) return { driven: false }

        const [child] = yield* tx.select().from(runs).where(eq(runs.id, driving.childRunId)).limit(1)

        return { driven: runningRun(child) && (yield* pmReadsPartialIn(tx, driving.pm, run, subjects)) }
      })
    )
})
