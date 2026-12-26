import { TeamReader } from '@kitman/db/team-reader'
import * as Effect from 'effect/Effect'
import { refuseResumeIn } from '../admission-hold'
import { ApplicationError } from '../errors'
import { resumeIn } from '../run-operations'
import { anyPmRunOfIn, requireReadableRun } from './missions'
import { type ProgramLease, type StoreContext, requireRunLease } from './shared'

export type RetriedRun = { readonly runId: string; readonly attempt: number }

export type PmRunOf = { readonly pm: boolean }

export interface RetriesStore {
  /**
   * Resumes a failed or stopped Run its Delivery Owner may see from its checkpoints, as runs.resume does, recording on
   * its new attempt the lease's Run as the one that retried it and `reason`. The Run keeps its purpose.
   */
  readonly retryRun: (
    lease: ProgramLease,
    retry: { readonly runId: string; readonly reason: string; readonly attempt?: number }
  ) => Effect.Effect<RetriedRun, Error>
  /**
   * Whether `runId` is a PM Run of the Mission, or of its Vision, any that ever drove it as `pm_runs` holds, or a
   * Child Run of one.
   */
  readonly pmRunOf: (
    lease: ProgramLease,
    of: { readonly runId: string; readonly missionId: string }
  ) => Effect.Effect<PmRunOf, Error>
}

export const retriesStore = ({ db, noticed }: StoreContext): RetriesStore => ({
  retryRun: (lease, { runId, reason, attempt }) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          const { run } = yield* requireRunLease(tx, lease)

          if (runId === run.id) return yield* new ApplicationError('run_not_retriable', 'A Run cannot retry itself')
          const { reader } = yield* requireReadableRun(tx, run, runId)
          yield* refuseResumeIn(tx)

          const retried = yield* resumeIn(tx, runId, {
            byRunId: run.id,
            reason,
            ...(attempt === undefined ? undefined : { failedAttempt: attempt })
          }).pipe(Effect.provideService(TeamReader, reader))

          return { runId: retried.id, attempt: retried.attempt }
        })
      )
      .pipe(noticed),
  pmRunOf: (lease, { runId, missionId }) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run } = yield* requireRunLease(tx, lease)

        return { pm: yield* anyPmRunOfIn(tx, run.workspaceId, missionId, [runId]) }
      })
    )
})
