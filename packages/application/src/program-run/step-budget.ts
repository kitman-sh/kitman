import type { StepTime } from '@kitman/core/step-time'
import { toDate } from '@kitman/core/time'
import { questions, stepAttempts, workUnits, type ProgramStepLaunch } from '@kitman/db'
import { and, desc, eq, gte, isNotNull } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from '../program-journal'
import { stepWaitsOnQuestion } from './refused-push'

/** The least an answer leaves its agent, so one to a Question asked in the budget's last seconds is not wasted. */
const leastAfterAnswerMillis = 5 * 60_000

/** What a claim that starts the Step's clock gives it; none for a Step with no time budget. */
export const budgetAtClaim = (launch: ProgramStepLaunch | null) => launch?.remainingMillis ?? launch?.timeoutMillis

/** A launch whose next claim starts the whole budget again, from `now`. */
export const withFullBudget = (launch: ProgramStepLaunch | null, now: Date) => {
  if (launch === null) return null
  const { remainingMillis: _left, grantedMillis: _granted, ...full } = launch

  return { ...full, budgetSince: now.toISOString() }
}

/** What a round sent back keeps of the budget the round before it ran on. */
export const carriedBudget = (launch: ProgramStepLaunch | null) => ({
  ...(launch?.remainingMillis === undefined ? undefined : { remainingMillis: launch.remainingMillis }),
  ...(launch?.grantedMillis === undefined ? undefined : { grantedMillis: launch.grantedMillis }),
  ...(launch?.budgetSince === undefined ? undefined : { budgetSince: launch.budgetSince })
})

/** Stops the clock of the locked `attempt`, keeping what is left of its budget; one stopped already stays so. */
export const stopBudgetClock = (
  tx: Transaction,
  attempt: Pick<typeof stepAttempts.$inferSelect, 'id' | 'deadlineAt' | 'launchJson'>,
  now: Date
) => {
  const { deadlineAt, launchJson } = attempt

  return deadlineAt === null || launchJson === null
    ? Effect.void
    : Effect.asVoid(
        tx
          .update(stepAttempts)
          .set({
            deadlineAt: null,
            launchJson: { ...launchJson, remainingMillis: Math.max(0, deadlineAt.getTime() - now.getTime()) },
            updatedAt: now
          })
          .where(eq(stepAttempts.id, attempt.id))
      )
}

/**
 * Stops the clock of the locked `attempt` as its Runner gives it back, when a human-only Question is what it last asked:
 * an answer that came while the Runner was stopping the agent had started it again.
 */
export const stopBudgetClockOnPark = (
  tx: Transaction,
  attempt: Pick<typeof stepAttempts.$inferSelect, 'id' | 'deadlineAt' | 'launchJson'>,
  now: Date
) =>
  Effect.gen(function* () {
    const [last] = yield* tx
      .select({ humanOnly: questions.humanOnly })
      .from(questions)
      .where(and(eq(questions.stepAttemptId, attempt.id), stepWaitsOnQuestion))
      .orderBy(desc(questions.createdAt), desc(questions.id))
      .limit(1)

    if (last?.humanOnly === true) yield* stopBudgetClock(tx, attempt, now)
  })

/**
 * Starts a stopped clock again: at once while a Runner holds the Step, else when one next claims it, since waiting for a
 * slot is not running.
 */
export const startBudgetClock = (
  tx: Transaction,
  stepAttemptId: string,
  now: Date,
  { answered }: { readonly answered: boolean }
) =>
  Effect.gen(function* () {
    const [held] = yield* tx
      .select({
        deadlineAt: stepAttempts.deadlineAt,
        launchJson: stepAttempts.launchJson,
        leaseId: workUnits.leaseId
      })
      .from(stepAttempts)
      .innerJoin(workUnits, eq(workUnits.id, stepAttempts.id))
      .where(eq(stepAttempts.id, stepAttemptId))
      .for('update', { of: stepAttempts })

    const launch = held?.launchJson

    if (held === undefined || held.deadlineAt !== null || launch?.remainingMillis === undefined) return

    const least = answered ? Math.min(leastAfterAnswerMillis, launch.timeoutMillis ?? 0) : 0
    const granted = Math.max(0, least - launch.remainingMillis)
    const remainingMillis = launch.remainingMillis + granted

    yield* tx
      .update(stepAttempts)
      .set({
        launchJson: { ...launch, remainingMillis, grantedMillis: (launch.grantedMillis ?? 0) + granted },
        deadlineAt: held.leaseId === null ? null : toDate(now.getTime() + remainingMillis),
        updatedAt: now
      })
      .where(eq(stepAttempts.id, stepAttemptId))
  })

type Asked = Pick<
  typeof questions.$inferSelect,
  'status' | 'humanOnly' | 'pmTurn' | 'pmTurnEndedAt' | 'answerJson' | 'createdAt' | 'resolvedAt'
>

/** Whether a person gave the answer or still owes it, rather than the PM, an agent, a default or nobody. */
const isPersons = ({ status, pmTurn, answerJson }: Asked) =>
  status !== 'no_longer_needed' &&
  pmTurn !== 'open' &&
  answerJson?.byDefault !== true &&
  answerJson?.byAuto !== true &&
  answerJson?.answeredByAgent === undefined

const waitOf = (question: Asked, now: Date) => {
  const until = (question.resolvedAt ?? now).getTime()
  const since = (from: Date) => Math.max(0, until - from.getTime())
  const onPerson = isPersons(question) ? since(question.pmTurnEndedAt ?? question.createdAt) : 0

  // A human-only Question stopped the clock, so its wait took nothing from the budget.
  const onTheClock = question.humanOnly ? 0 : since(question.createdAt)

  return { onPerson, onTheClock, onOthers: Math.max(0, onTheClock - onPerson) }
}

/** Waits this short in all, such as on a default taken at once, are not worth telling. */
const leastToldMillis = 30_000

/** How a Step that spent its budget by `now` spent its time; undefined when it waited on no answer. */
export const spentTime = (
  tx: Transaction,
  attempt: Pick<typeof stepAttempts.$inferSelect, 'runId' | 'stepKey' | 'launchJson'>,
  now: Date
): Effect.Effect<StepTime | undefined, Error> =>
  Effect.gen(function* () {
    const launch = attempt.launchJson

    const asked: readonly Asked[] = yield* tx
      .select({
        status: questions.status,
        humanOnly: questions.humanOnly,
        pmTurn: questions.pmTurn,
        pmTurnEndedAt: questions.pmTurnEndedAt,
        answerJson: questions.answerJson,
        createdAt: questions.createdAt,
        resolvedAt: questions.resolvedAt
      })
      .from(questions)
      .where(
        and(
          eq(questions.runId, attempt.runId),
          eq(questions.stepKey, attempt.stepKey),
          isNotNull(questions.stepAttemptId),
          stepWaitsOnQuestion,
          launch?.budgetSince === undefined ? undefined : gte(questions.createdAt, toDate(launch.budgetSince))
        )
      )

    const waits = asked.map(question => waitOf(question, now))

    const total = (millisOf: (wait: (typeof waits)[number]) => number) =>
      waits.reduce((sum, wait) => sum + millisOf(wait), 0)

    const waitedMillis = total(({ onPerson }) => onPerson)
    const otherWaitMillis = total(({ onOthers }) => onOthers)

    if (waitedMillis + otherWaitMillis < leastToldMillis) return undefined

    const budget = (launch?.timeoutMillis ?? 0) + (launch?.grantedMillis ?? 0)

    return {
      workedMillis: Math.max(0, budget - total(({ onTheClock }) => onTheClock)),
      waitedMillis,
      ...(otherWaitMillis === 0 ? undefined : { otherWaitMillis })
    }
  })
