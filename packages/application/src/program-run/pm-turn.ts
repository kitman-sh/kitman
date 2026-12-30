import * as RuntimeType from '@kitman/core/runtime-type'
import { currentDate, toDate } from '@kitman/core/time'
import { questions, runs } from '@kitman/db'
import { and, asc, eq, inArray, isNull, like, lte, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { notify } from '../notifications'
import type { Transaction } from '../program-journal'

type QuestionRow = typeof questions.$inferSelect

const stoppedReason = 'The PM stopped'

/** Why the turns of a PM's Run ended as it settled. */
export const pmStoppedReason = (status: string) => `${stoppedReason} (${status})`

/** Why the turns of a Mission's Child Run ended as its PM released the Mission. */
export const pmReleasedReason = 'The PM released the Mission'

/** Ends the PM's turn on a Question that is open to it. */
export const endedPmTurn = (now: Date) => ({
  pmTurn: 'ended' as const,
  pmTurnLevel: null,
  pmTurnEndedAt: now
})

/** Ends the PM's turn on each Question an update settles, where one is open. */
export const endedPmTurnIfOpen = (now: Date) => ({
  pmTurn: sql`case when ${questions.pmTurn} = 'open' then 'ended' else ${questions.pmTurn} end`,
  pmTurnLevel: sql`case when ${questions.pmTurn} = 'open' then null else ${questions.pmTurnLevel} end`,
  pmTurnEndedAt: sql`case when ${questions.pmTurn} = 'open' then ${sql.param(now, questions.pmTurnEndedAt)}::timestamp else ${questions.pmTurnEndedAt} end`
})

/** An open Question no PM decided or let lapse: it had no turn, or its turn ended only because the PM went away. */
export const leftWithoutPmWhere = and(
  sql`${questions.status} = 'open'`,
  eq(questions.humanOnly, false),
  isNull(questions.handedOnByRunId),
  isNull(questions.pmTurnLapsedAt),
  or(
    isNull(questions.pmTurn),
    and(
      sql`${questions.pmTurn} = 'ended'`,
      or(like(questions.pmReason, `${stoppedReason} (%`), eq(questions.pmReason, pmReleasedReason))
    )
  )
)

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
 * tells each Question's addressee why it was handed to them.
 */
export const endPmTurnsHeldByIn = (tx: Transaction, runId: string, reason: string) =>
  Effect.gen(function* () {
    const now = yield* currentDate
    const children = tx.select({ id: runs.id }).from(runs).where(eq(runs.parentRunId, runId))

    const locked = yield* tx
      .select({ id: questions.id })
      .from(questions)
      .where(
        and(
          sql`${questions.pmTurn} = 'open'`,
          sql`${questions.status} = 'open'`,
          or(eq(questions.pmTurnRunId, runId), inArray(questions.pmTurnRunId, children))
        )
      )
      .orderBy(asc(questions.id))
      .for('update')

    if (locked.length === 0) return

    const ended = yield* tx
      .update(questions)
      .set({ ...endedPmTurn(now), pmReason: reason, updatedAt: now })
      .where(
        and(
          inArray(
            questions.id,
            locked.map(row => row.id)
          ),
          sql`${questions.pmTurn} = 'open'`,
          sql`${questions.status} = 'open'`
        )
      )
      .returning()

    for (const question of ended) yield* noticeAfterPmTurnIn(tx, question, reason)
  })

/**
 * Starts the limit of the turns `runId` holds on these Questions, as it reads their `run.question_asked`: a Question
 * the PM has not read yet has used none of its turn. Locks Questions in id order.
 */
export const startReadPmTurnsIn = (tx: Transaction, runId: string, questionIds: readonly string[], now: Date) =>
  questionIds.length === 0
    ? Effect.void
    : Effect.gen(function* () {
        const locked = yield* tx
          .select({ id: questions.id })
          .from(questions)
          .where(
            and(
              inArray(questions.id, [...new Set(questionIds)]),
              eq(questions.pmTurnRunId, runId),
              sql`${questions.pmTurn} = 'open'`,
              sql`${questions.status} = 'open'`,
              isNull(questions.pmTurnReadAt)
            )
          )
          .orderBy(asc(questions.id))
          .for('update')

        if (locked.length === 0) return

        yield* tx
          .update(questions)
          .set({ pmTurnReadAt: now })
          .where(
            and(
              inArray(
                questions.id,
                locked.map(row => row.id)
              ),
              isNull(questions.pmTurnReadAt)
            )
          )
      })

/** How long the PM has the first turn on a Question, from when it read it, before it goes to people. */
export const pmTurnLimitMillis = 15 * 60_000

/** Why a Question's PM turn ended after passing `pmTurnLimitMillis` unanswered. */
export const pmTurnLapseReason = () =>
  `The PM did not decide it within ${pmTurnLimitMillis / 60_000} minutes of reading it`

const lapseBatch = 100

/** Predicate matching open Questions whose PM turn has passed `pmTurnLimitMillis` since the PM read it. */
export const lapsingPmTurnWhere = (now: Date) =>
  and(
    sql`${questions.pmTurn} = 'open'`,
    sql`${questions.status} = 'open'`,
    lte(questions.pmTurnReadAt, toDate(now.getTime() - pmTurnLimitMillis))
  )

/**
 * Ends the PM's turn on each open Question it has held past `pmTurnLimitMillis` without deciding it, recording when
 * and why, and tells each Question's addressee. Returns how many it ended.
 */
export const endLapsedPmTurnsIn = (tx: Transaction, now: Date) =>
  Effect.gen(function* () {
    const lapsing = lapsingPmTurnWhere(now)

    const due = yield* tx
      .select({ id: questions.id })
      .from(questions)
      .where(lapsing)
      .orderBy(asc(questions.pmTurnReadAt), asc(questions.id))
      .limit(lapseBatch)

    if (due.length === 0) return 0

    const locked = yield* tx
      .select({ id: questions.id })
      .from(questions)
      .where(
        and(
          lapsing,
          inArray(
            questions.id,
            due.map(row => row.id)
          )
        )
      )
      .orderBy(asc(questions.id))
      .for('update')

    if (locked.length === 0) return 0

    const reason = pmTurnLapseReason()

    const ended = yield* tx
      .update(questions)
      .set({ ...endedPmTurn(now), pmTurnLapsedAt: now, pmReason: reason, updatedAt: now })
      .where(
        and(
          lapsing,
          inArray(
            questions.id,
            locked.map(row => row.id)
          )
        )
      )
      .returning()

    for (const question of ended) yield* noticeAfterPmTurnIn(tx, question, reason)

    return ended.length
  })
