import { toDate } from '@kitman/core/time'
import { changeRequests, changeRequestTasks, organizations, runs, runVerifications, stepAttempts } from '@kitman/db'
import { emitSignalIn, type SignalDb, type SignalValueInput } from '@kitman/db/signals'
import { and, asc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import {
  emitAttemptEndedSignalsIn,
  emitChangeRequestMergedSignalsIn,
  emitChangeRequestRevertedSignalsIn,
  emitReviewRunRoundsSignalIn,
  emitReworkSignalIfNeededIn,
  emitStepSettledSignalsIn,
  emitVerificationSignalIn
} from './signal-producers'

export interface SignalsCatchUpSummary {
  readonly workspaces: number
  readonly attempts: number
  readonly steps: number
  readonly reviews: number
  readonly verifications: number
  readonly alignments: number
  readonly mergedChangeRequests: number
  readonly revertedChangeRequests: number
  readonly reworkRuns: number
}

const atOrAfterStamp = (column: ReturnType<typeof sql>, stamp: Date) =>
  sql`${column} >= ${stamp.toISOString()}::timestamptz`

/**
 * Rolling-deploy catch-up job: for each Workspace, emits platform Signals for source events recorded
 * at or after `organizations.signals_started_at` that have none yet.
 * Strictly idempotent via emission keys; never emits for events before `signals_started_at`.
 */
export const catchUpSignals = (db: SignalDb): Effect.Effect<SignalsCatchUpSummary, Error> =>
  Effect.gen(function* () {
    const workspaces = yield* db
      .select({ id: organizations.id, signalsStartedAt: organizations.signalsStartedAt })
      .from(organizations)
      .orderBy(asc(organizations.createdAt), asc(organizations.id))

    let attempts = 0
    let steps = 0
    let reviews = 0
    let verifications = 0
    let alignments = 0
    let mergedChangeRequests = 0
    let revertedChangeRequests = 0
    let reworkRuns = 0

    for (const workspace of workspaces) {
      const stamp = workspace.signalsStartedAt

      // 1. Ended StepAttempts at or after signals_started_at.
      const endedAttempts = yield* db
        .select({
          id: stepAttempts.id,
          workspaceId: stepAttempts.workspaceId,
          teamId: stepAttempts.teamId,
          runId: stepAttempts.runId,
          stepKey: stepAttempts.stepKey,
          status: stepAttempts.status,
          choiceRecordJson: stepAttempts.choiceRecordJson,
          tokensReported: stepAttempts.tokensReported,
          inputTokens: stepAttempts.inputTokens,
          outputTokens: stepAttempts.outputTokens,
          cachedTokens: stepAttempts.cachedTokens,
          failureSummary: stepAttempts.failureSummary,
          completedAt: stepAttempts.completedAt
        })
        .from(stepAttempts)
        .where(
          and(
            eq(stepAttempts.workspaceId, workspace.id),
            inArray(stepAttempts.status, ['completed', 'failed', 'canceled']),
            isNotNull(stepAttempts.completedAt),
            atOrAfterStamp(sql`(${stepAttempts.completedAt} AT TIME ZONE 'UTC')`, stamp)
          )
        )
        .orderBy(asc(stepAttempts.completedAt), asc(stepAttempts.id))

      for (const attempt of endedAttempts) {
        if (attempt.completedAt === null) continue
        yield* emitAttemptEndedSignalsIn(db, attempt, attempt.completedAt, 'signals-catch-up')
        attempts += 1
      }

      // 2. Settled Steps whose final attempt ended at or after signals_started_at.
      const settledSteps = yield* db
        .select({
          runId: stepAttempts.runId,
          stepKey: stepAttempts.stepKey,
          teamId: sql<string | null>`max(${stepAttempts.teamId})`,
          attemptCount: sql<number>`count(*)::int`,
          served: sql<boolean>`bool_or(${stepAttempts.status} = 'completed')`,
          lastEndedAt: sql<Date>`max(${stepAttempts.completedAt})`
        })
        .from(stepAttempts)
        .where(eq(stepAttempts.workspaceId, workspace.id))
        .groupBy(stepAttempts.runId, stepAttempts.stepKey)
        .having(
          and(
            sql`bool_and(${stepAttempts.status} IN ('completed', 'failed', 'canceled'))`,
            sql`max(${stepAttempts.completedAt}) IS NOT NULL`,
            sql`(max(${stepAttempts.completedAt}) AT TIME ZONE 'UTC') >= ${stamp.toISOString()}::timestamptz`
          )
        )

      for (const step of settledSteps) {
        yield* emitStepSettledSignalsIn(
          db,
          {
            workspaceId: workspace.id,
            teamId: step.teamId,
            runId: step.runId,
            stepKey: step.stepKey,
            status: step.served ? 'completed' : 'failed',
            attemptCount: step.attemptCount
          },
          step.lastEndedAt,
          'signals-catch-up'
        )
        steps += 1
      }

      // 3. Completed Review Runs at or after signals_started_at.
      const reviewRuns = yield* db
        .select()
        .from(runs)
        .where(
          and(
            eq(runs.workspaceId, workspace.id),
            eq(runs.role, 'review'),
            eq(runs.status, 'completed'),
            isNotNull(runs.completedAt),
            atOrAfterStamp(sql`(${runs.completedAt} AT TIME ZONE 'UTC')`, stamp)
          )
        )
        .orderBy(asc(runs.completedAt), asc(runs.id))

      for (const run of reviewRuns) {
        if (run.completedAt === null) continue
        yield* emitReviewRunRoundsSignalIn(db, run, run.outputJson, run.completedAt, 'signals-catch-up')
        reviews += 1
      }

      // 4. Settled check Verifications at or after signals_started_at.
      const settledVerifications = yield* db
        .select({
          id: runVerifications.id,
          workspaceId: runVerifications.workspaceId,
          teamId: runVerifications.teamId,
          runId: runVerifications.runId,
          requestJson: runVerifications.requestJson,
          status: runVerifications.status,
          resultJson: runVerifications.resultJson,
          completedAt: runVerifications.completedAt
        })
        .from(runVerifications)
        .where(
          and(
            eq(runVerifications.workspaceId, workspace.id),
            isNotNull(runVerifications.requestJson),
            inArray(runVerifications.status, ['completed', 'failed', 'canceled']),
            isNotNull(runVerifications.completedAt),
            atOrAfterStamp(sql`(${runVerifications.completedAt} AT TIME ZONE 'UTC')`, stamp)
          )
        )
        .orderBy(asc(runVerifications.completedAt), asc(runVerifications.id))

      for (const verification of settledVerifications) {
        if (verification.completedAt === null) continue
        yield* emitVerificationSignalIn(db, verification, verification.completedAt, 'signals-catch-up')
        verifications += 1
      }

      // 5. Run Alignments judged at or after signals_started_at.
      const alignedRuns = yield* db
        .select({
          id: runs.id,
          workspaceId: runs.workspaceId,
          teamId: runs.teamId,
          alignmentJson: runs.alignmentJson
        })
        .from(runs)
        .where(
          and(
            eq(runs.workspaceId, workspace.id),
            isNotNull(runs.alignmentJson),
            sql`(${runs.alignmentJson}->>'judgedAt') ~ '^\\d{4}-\\d{2}-\\d{2}T'`,
            sql`pg_input_is_valid(${runs.alignmentJson}->>'judgedAt', 'timestamptz')`,
            sql`((${runs.alignmentJson}->>'judgedAt')::timestamptz) >= ${stamp.toISOString()}::timestamptz`
          )
        )

      for (const run of alignedRuns) {
        const alignment = run.alignmentJson

        if (alignment === null) continue
        const value: SignalValueInput = { kind: 'enum', value: alignment.verdict }

        yield* emitSignalIn(db, {
          workspaceId: run.workspaceId,
          teamId: run.teamId,
          subjectKind: 'run',
          subjectId: run.id,
          name: 'alignment.verdict',
          value,
          at: toDate(Date.parse(alignment.judgedAt)),
          source: 'signals-catch-up',
          key: run.id
        })
        alignments += 1
      }

      // 6. Merged ChangeRequests at or after signals_started_at.
      const mergedCrs = yield* db
        .select({
          id: changeRequests.id,
          workspaceId: changeRequests.workspaceId,
          teamId: changeRequests.teamId,
          stepAttemptId: changeRequests.stepAttemptId,
          mergedAt: changeRequests.mergedAt
        })
        .from(changeRequests)
        .where(
          and(
            eq(changeRequests.workspaceId, workspace.id),
            eq(changeRequests.status, 'merged'),
            isNotNull(changeRequests.mergedAt),
            atOrAfterStamp(sql`(${changeRequests.mergedAt} AT TIME ZONE 'UTC')`, stamp)
          )
        )

      for (const cr of mergedCrs) {
        if (cr.mergedAt === null) continue
        yield* emitChangeRequestMergedSignalsIn(db, cr, cr.mergedAt, undefined, 'signals-catch-up')
        mergedChangeRequests += 1
      }

      // 7. Reverted ChangeRequests at or after signals_started_at.
      const revertedCrs = yield* db
        .select({
          id: changeRequests.id,
          workspaceId: changeRequests.workspaceId,
          teamId: changeRequests.teamId,
          stepAttemptId: changeRequests.stepAttemptId,
          revertedAt: changeRequests.revertedAt
        })
        .from(changeRequests)
        .where(
          and(
            eq(changeRequests.workspaceId, workspace.id),
            isNotNull(changeRequests.revertedAt),
            atOrAfterStamp(sql`(${changeRequests.revertedAt} AT TIME ZONE 'UTC')`, stamp)
          )
        )

      for (const cr of revertedCrs) {
        if (cr.revertedAt === null) continue

        const rows = yield* db
          .select({ taskId: changeRequestTasks.taskId })
          .from(changeRequestTasks)
          .where(and(eq(changeRequestTasks.changeRequestId, cr.id), isNull(changeRequestTasks.unlinkedAt)))

        yield* emitChangeRequestRevertedSignalsIn(
          db,
          cr,
          rows.map(row => row.taskId),
          cr.revertedAt,
          'signals-catch-up'
        )
        revertedChangeRequests += 1
      }

      // 8. Rework Runs started at or after signals_started_at.
      const taskRuns = yield* db
        .select({
          id: runs.id,
          workspaceId: runs.workspaceId,
          teamId: runs.teamId,
          taskId: runs.taskId,
          createdAt: runs.createdAt
        })
        .from(runs)
        .where(
          and(
            eq(runs.workspaceId, workspace.id),
            isNotNull(runs.taskId),
            atOrAfterStamp(sql`(${runs.createdAt} AT TIME ZONE 'UTC')`, stamp)
          )
        )

      for (const run of taskRuns) {
        yield* emitReworkSignalIfNeededIn(db, run, 'signals-catch-up')
        reworkRuns += 1
      }
    }

    return {
      workspaces: workspaces.length,
      attempts,
      steps,
      reviews,
      verifications,
      alignments,
      mergedChangeRequests,
      revertedChangeRequests,
      reworkRuns
    }
  })
