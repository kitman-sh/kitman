import { missions, pmRuns, runs, teams } from '@kitman/db'
import { readableTeam } from '@kitman/db/team-reader'
import { and, eq, inArray, or } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { refuseResumeIn } from '../admission-hold'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import type { Transaction } from '../program-journal'
import { resumeIn } from '../run-operations'
import { readerOf } from './missions'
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

/** Refuses a Run in another Workspace, or in a Team its Delivery Owner cannot see, as not found. */
const requireRetriable = (tx: Transaction, caller: typeof runs.$inferSelect, runId: string) =>
  Effect.gen(function* () {
    const notFound = new ApplicationNotFoundError(`Run ${runId} not found`)

    const [target] = yield* tx
      .select({ id: runs.id, teamId: runs.teamId })
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, caller.workspaceId)))
      .limit(1)

    if (target === undefined) return yield* notFound

    const reader = yield* readerOf(tx, caller)

    if (!reader.member) return yield* notFound

    if (target.teamId === null) return

    const [team] = yield* tx
      .select({ id: teams.id })
      .from(teams)
      .where(and(eq(teams.id, target.teamId), readableTeam(teams.id, { person: reader.person })))
      .limit(1)

    if (team === undefined) return yield* notFound
  })

export const retriesStore = ({ db, noticed }: StoreContext): RetriesStore => ({
  retryRun: (lease, { runId, reason, attempt }) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          const { run } = yield* requireRunLease(tx, lease)

          if (runId === run.id) return yield* new ApplicationError('run_not_retriable', 'A Run cannot retry itself')
          yield* requireRetriable(tx, run, runId)
          yield* refuseResumeIn(tx)

          const retried = yield* resumeIn(tx, runId, {
            byRunId: run.id,
            reason,
            ...(attempt === undefined ? undefined : { failedAttempt: attempt })
          })

          return { runId: retried.id, attempt: retried.attempt }
        })
      )
      .pipe(noticed),
  pmRunOf: (lease, { runId, missionId }) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run } = yield* requireRunLease(tx, lease)

        const [mission] = yield* tx
          .select({ visionId: missions.visionId })
          .from(missions)
          .where(and(eq(missions.id, missionId), eq(missions.workspaceId, run.workspaceId)))
          .limit(1)

        if (mission === undefined) return { pm: false }

        const [named] = yield* tx
          .select({ id: runs.id, parentRunId: runs.parentRunId })
          .from(runs)
          .where(and(eq(runs.id, runId), eq(runs.workspaceId, run.workspaceId)))
          .limit(1)

        if (named === undefined) return { pm: false }

        const subject = or(
          eq(pmRuns.missionId, missionId),
          mission.visionId === null ? undefined : eq(pmRuns.visionId, mission.visionId)
        )

        const candidates = [named.id, ...(named.parentRunId === null ? [] : [named.parentRunId])]

        const [pm] = yield* tx
          .select({ runId: pmRuns.runId })
          .from(pmRuns)
          .where(and(inArray(pmRuns.runId, candidates), subject))
          .limit(1)

        return { pm: pm !== undefined }
      })
    )
})
