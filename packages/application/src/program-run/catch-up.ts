import { runFailureStep } from '@kitman/core/bug-evidence'
import { missions, questions, runs, tasks } from '@kitman/db'
import { readableRun } from '@kitman/db/team-reader'
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationNotFoundError } from '../errors'
import { openChangeRequestOf } from '../notifications'
import { runFailureCauseIn } from '../run-events'
import { readRunFailure } from '../run-failure'
import { readerOf, visibleMissions } from './missions'
import { type ProgramLease, type StoreContext, requireRunLease } from './shared'

export type CaughtUpFailure = {
  readonly runId: string
  readonly loop: string
  readonly taskId?: string
  readonly purpose?: string
  readonly changeRequestId?: string
  readonly attempt: number
  readonly step?: string
  readonly stepKind: string
  readonly errorClass: string
  readonly retriedByRunId?: string
  readonly failedChildRunId?: string
  readonly failedChildErrorClass?: string
  readonly failureSummary?: string
  readonly occurredAt: string
}

export type CaughtUpQuestion = {
  readonly runId: string
  readonly questionId: string
  readonly humanOnly: boolean
  readonly occurredAt: string
}

export type MissionCatchUp = {
  readonly failedRuns: readonly CaughtUpFailure[]
  readonly openQuestions: readonly CaughtUpQuestion[]
}

export interface CatchUpStore {
  /**
   * What of the Mission waits on its PM, as the Run's Delivery Owner may see it: each of its Tasks' latest top-level
   * Run that is failed, with what its `run.failed` carried, and each open Question in a Run of one of its Tasks.
   */
  readonly missionCatchUp: (
    lease: ProgramLease,
    of: { readonly missionId: string }
  ) => Effect.Effect<MissionCatchUp, Error>
}

export const catchUpStore = ({ db }: StoreContext): CatchUpStore => ({
  missionCatchUp: (lease, { missionId }) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run } = yield* requireRunLease(tx, lease)
        const reader = yield* readerOf(tx, run)

        const [mission] = reader.member
          ? yield* visibleMissions(tx, run.workspaceId, reader.person, eq(missions.id, missionId))
          : []

        if (mission === undefined) return yield* new ApplicationNotFoundError(`Mission ${missionId} not found`)

        const readable = readableRun({ person: reader.person })

        const latest = yield* tx
          .selectDistinctOn([runs.taskId])
          .from(runs)
          .innerJoin(tasks, eq(tasks.id, runs.taskId))
          .where(
            and(
              eq(tasks.missionId, missionId),
              eq(runs.workspaceId, run.workspaceId),
              isNull(runs.parentRunId),
              readable
            )
          )
          .orderBy(runs.taskId, desc(runs.createdAt), desc(runs.id))

        const failedRuns: CaughtUpFailure[] = []

        for (const { runs: failed } of latest) {
          if (failed.status !== 'failed') continue

          const record = yield* readRunFailure(tx, failed.id)
          const step = record === undefined ? { stepKind: 'none', errorClass: 'unknown' } : runFailureStep(record)
          const changeRequestId = yield* openChangeRequestOf(tx, failed)

          failedRuns.push({
            runId: failed.id,
            loop: failed.loopId,
            ...(failed.taskId === null ? undefined : { taskId: failed.taskId }),
            ...(failed.purpose === null ? undefined : { purpose: failed.purpose }),
            ...(changeRequestId === undefined ? undefined : { changeRequestId }),
            attempt: failed.attempt,
            ...step,
            ...(failed.retriedByRunId === null ? undefined : { retriedByRunId: failed.retriedByRunId }),
            ...(yield* runFailureCauseIn(tx, failed, step)),
            occurredAt: (failed.completedAt ?? failed.updatedAt).toISOString()
          })
        }

        const open = yield* tx
          .select({
            runId: questions.runId,
            questionId: questions.id,
            humanOnly: questions.humanOnly,
            createdAt: questions.createdAt
          })
          .from(questions)
          .innerJoin(runs, eq(runs.id, questions.runId))
          .innerJoin(tasks, eq(tasks.id, sql`coalesce(${questions.taskId}, ${runs.taskId})`))
          .where(
            and(
              eq(tasks.missionId, missionId),
              eq(questions.workspaceId, run.workspaceId),
              eq(questions.status, 'open'),
              readable
            )
          )
          .orderBy(asc(questions.createdAt), asc(questions.id))

        return {
          failedRuns,
          openQuestions: open.map(({ createdAt, ...question }) => ({
            ...question,
            occurredAt: createdAt.toISOString()
          }))
        }
      })
    )
})
