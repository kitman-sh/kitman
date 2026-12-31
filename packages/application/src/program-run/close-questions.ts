import { JournalQuestionClosed, journalFailure, type QuestionClosedReason } from '@kitman/core'
import { questions, runs } from '@kitman/db'
import { and, asc, eq, inArray, isNull, ne, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { lockEventWaits } from '../event-waits'
import { resolveRun } from '../notifications'
import { settleDeferred, type Transaction } from '../program-journal'
import { recordRunDisplays } from '../run-display-record'
import { questionSettledIn } from '../run-events'
import type { Notifications } from '@kitman/tasks/application'
import { endedPmTurnIfOpen } from './pm-turn'
import { announceQuestionWritingIn } from './question-thread'
import { unsettledStatuses } from './shared'

/**
 * Closes the Run's open Questions `where` matches with `no_longer_needed` and `closedBecause`, recording
 * `question.settled` for each one `openQuestion` opened and resolving `ask` deferreds with `QuestionClosed` when the
 * Run itself did not end.
 */
export const closeQuestionsIn = (
  tx: Transaction,
  run: typeof runs.$inferSelect,
  now: Date,
  closedBecause: QuestionClosedReason,
  where?: SQL
): Effect.Effect<
  readonly {
    readonly id: string
    readonly waitId: string
    readonly stepKey: string
    readonly deferredName: string | null
    readonly settlesAsEvent: boolean
    readonly approvesChangeRequestId: string | null
    readonly approvesDeployId: string | null
    readonly heldVerificationId: string | null
    readonly networkHost: string | null
    readonly pmMissionId: string | null
    readonly overturnsJson: (typeof questions.$inferSelect)['overturnsJson']
  }[],
  Error,
  Notifications
> =>
  Effect.gen(function* () {
    const locked = yield* tx
      .select({ id: questions.id, askerWriting: questions.askerWriting })
      .from(questions)
      .where(and(eq(questions.runId, run.id), eq(questions.status, 'open'), where))
      .orderBy(asc(questions.id))
      .for('update')

    if (locked.length === 0) return []

    const writingIds = new Set(locked.filter(row => row.askerWriting).map(row => row.id))

    const closed = yield* tx
      .update(questions)
      .set({
        status: 'no_longer_needed',
        closedBecause,
        pendingAnswerJson: null,
        pendingAnswerSettlesAt: null,
        ...endedPmTurnIfOpen(now),
        askerWriting: false,
        replyTurnLeaseId: null,
        replyTurnSequence: null,
        replyTurnReplied: false,
        resolvedAt: now,
        updatedAt: now
      })
      .where(
        and(
          inArray(
            questions.id,
            locked.map(row => row.id)
          ),
          eq(questions.status, 'open')
        )
      )
      .returning({
        id: questions.id,
        workspaceId: questions.workspaceId,
        teamId: questions.teamId,
        waitId: questions.waitId,
        stepKey: questions.stepKey,
        deferredName: questions.deferredName,
        settlesAsEvent: questions.settlesAsEvent,
        approvesChangeRequestId: questions.approvesChangeRequestId,
        approvesDeployId: questions.approvesDeployId,
        heldVerificationId: questions.heldVerificationId,
        networkHost: questions.networkHost,
        pmMissionId: questions.pmMissionId,
        overturnsJson: questions.overturnsJson
      })

    if (closed.length > 0) yield* recordRunDisplays(tx, [run.id], now)

    for (const question of closed) {
      if (writingIds.has(question.id)) yield* announceQuestionWritingIn(tx, question, 'ended')
      yield* resolveRun(run.id, ['question_waiting'], question.waitId)

      if (question.settlesAsEvent) {
        yield* questionSettledIn(
          tx,
          run,
          { id: question.id, name: question.stepKey, at: now, missionId: question.pmMissionId },
          { status: 'no_longer_needed', closedBecause }
        )
      } else if (
        closedBecause !== 'run_ended' &&
        question.deferredName !== null &&
        question.approvesChangeRequestId === null &&
        question.approvesDeployId === null &&
        question.heldVerificationId === null &&
        question.networkHost === null &&
        question.overturnsJson === null
      ) {
        yield* settleDeferred(
          tx,
          run.id,
          question.deferredName,
          journalFailure(JournalQuestionClosed.make({ step: question.stepKey, closedBecause })),
          now
        )
      }
    }

    return closed
  })

/**
 * Closes the open Questions of a Run as `no_longer_needed` with `closedBecause`, recording `question.settled` for each
 * one `openQuestion` opened and resolving open `ask` deferreds with `QuestionClosed` when `closedBecause` is not
 * `run_ended`.
 */
export const closeOpenQuestionsIn = (
  tx: Transaction,
  run: typeof runs.$inferSelect,
  now: Date,
  closedBecause: QuestionClosedReason = 'run_ended'
): Effect.Effect<void, Error, Notifications> => Effect.asVoid(closeQuestionsIn(tx, run, now, closedBecause))

/**
 * Closes each open Question of an earlier unsettled top-level Run on `taskId` with `run_replaced`, in the transaction
 * that admits `newRun`.
 */
export const closeReplacedQuestionsIn = (
  tx: Transaction,
  newRun: typeof runs.$inferSelect,
  taskId: string,
  now: Date
): Effect.Effect<void, Error, Notifications> =>
  Effect.gen(function* () {
    const earlier = yield* tx
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.workspaceId, newRun.workspaceId),
          eq(runs.taskId, taskId),
          isNull(runs.parentRunId),
          ne(runs.id, newRun.id),
          inArray(runs.status, [...unsettledStatuses]),
          sql`EXISTS (SELECT 1 FROM ${questions} WHERE ${questions.runId} = ${runs.id} AND ${questions.status} = 'open')`
        )
      )
      .orderBy(asc(runs.id))

    if (earlier.length === 0) return

    const earlierIds = earlier.map(row => row.id)

    const [hasEventQuestion] = yield* tx
      .select({ id: questions.id })
      .from(questions)
      .where(
        and(inArray(questions.runId, earlierIds), eq(questions.status, 'open'), eq(questions.settlesAsEvent, true))
      )
      .limit(1)

    if (hasEventQuestion !== undefined) yield* lockEventWaits(tx, newRun.workspaceId)

    const lockedRuns = yield* tx
      .select()
      .from(runs)
      .where(and(inArray(runs.id, earlierIds), inArray(runs.status, [...unsettledStatuses])))
      .orderBy(asc(runs.id))
      .for('no key update')

    for (const earlierRun of lockedRuns) yield* closeOpenQuestionsIn(tx, earlierRun, now, 'run_replaced')
  })
