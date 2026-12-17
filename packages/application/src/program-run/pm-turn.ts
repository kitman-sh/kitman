import * as RuntimeType from '@kitman/core/runtime-type'
import { currentDate, toDate } from '@kitman/core/time'
import { questions, runs } from '@kitman/db'
import { and, asc, eq, inArray, lte, or, sql } from 'drizzle-orm'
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
          sql`${questions.pmTurn} = 'open'`,
          sql`${questions.status} = 'open'`,
          or(eq(questions.pmTurnRunId, runId), inArray(questions.pmTurnRunId, children))
        )
      )
      .returning()

    for (const question of ended) yield* noticeAfterPmTurnIn(tx, question)
  })

/** How long the PM has the first turn on a Question before it goes to people. */
export const pmTurnLimitMillis = 15 * 60_000

const lapseBatch = 100

/** Predicate matching open Questions whose PM turn has passed `pmTurnLimitMillis`. */
export const lapsingPmTurnWhere = (now: Date) =>
  and(
    sql`${questions.pmTurn} = 'open'`,
    sql`${questions.status} = 'open'`,
    lte(questions.createdAt, toDate(now.getTime() - pmTurnLimitMillis))
  )

/**
 * Ends the PM's turn on each open Question it has held past `pmTurnLimitMillis` without deciding it, recording when,
 * and tells each Question's addressee. Returns how many it ended.
 */
export const endLapsedPmTurnsIn = (tx: Transaction, now: Date) =>
  Effect.gen(function* () {
    const lapsing = lapsingPmTurnWhere(now)

    const due = tx
      .select({ id: questions.id })
      .from(questions)
      .where(lapsing)
      .orderBy(asc(questions.createdAt))
      .limit(lapseBatch)

    const ended = yield* tx
      .update(questions)
      .set({ pmTurn: 'ended', pmTurnLapsedAt: now, updatedAt: now })
      .where(and(lapsing, inArray(questions.id, due)))
      .returning()

    for (const question of ended) yield* noticeAfterPmTurnIn(tx, question)

    return ended.length
  })
