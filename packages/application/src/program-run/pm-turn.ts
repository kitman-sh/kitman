import * as RuntimeType from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import { questions, runs } from '@kitman/db'
import { and, eq, inArray, or } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { notify } from '../notifications'
import type { Transaction } from '../program-journal'

type QuestionRow = typeof questions.$inferSelect

/** Who a Question would have gone to with no PM: its own addressee, or undefined for its Run's Delivery Owner. */
const addresseeWithoutPm = (question: QuestionRow, run: typeof runs.$inferSelect) => {
  const requestedBy = run.triggerJson.metadata.requestedByUserId
  const [addressee] = question.responderPolicyJson.eligibleMemberIds

  return addressee === undefined || (RuntimeType.isString(requestedBy) && addressee === requestedBy)
    ? undefined
    : addressee
}

/** Tells a Question's addressee it waits for them, once its PM's turn ended unanswered, and why the PM passed it. */
export const noticeAfterPmTurnIn = (tx: Transaction, question: QuestionRow, passedBecause?: string) =>
  Effect.gen(function* () {
    const [run] = yield* tx.select().from(runs).where(eq(runs.id, question.runId)).limit(1)

    if (run === undefined) return
    const addressee = addresseeWithoutPm(question, run)

    yield* notify(tx, {
      run,
      kind: 'question_waiting',
      cause: question.waitId,
      shown: question.stepKey,
      ...(addressee === undefined ? undefined : { addressee }),
      ...(passedBecause === undefined ? undefined : { reason: passedBecause })
    })
  })

/**
 * Ends the PM's turn on each open Question held by the Run, or by a Child Run of it, as that Run stops running, and
 * tells each Question's addressee.
 */
export const endPmTurnsHeldByIn = (tx: Transaction, runId: string) =>
  Effect.gen(function* () {
    const now = yield* currentDate
    const children = tx.select({ id: runs.id }).from(runs).where(eq(runs.parentRunId, runId))

    const ended = yield* tx
      .update(questions)
      .set({ pmTurn: 'ended', updatedAt: now })
      .where(
        and(
          eq(questions.pmTurn, 'open'),
          eq(questions.status, 'open'),
          or(eq(questions.pmTurnRunId, runId), inArray(questions.pmTurnRunId, children))
        )
      )
      .returning()

    for (const question of ended) yield* noticeAfterPmTurnIn(tx, question)
  })
