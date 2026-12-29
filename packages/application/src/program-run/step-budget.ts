import type { StepTime } from '@kitman/core/step-time'
import { toDate } from '@kitman/core/time'
import { questions, stepAttempts, workUnits, type ProgramStepLaunch } from '@kitman/db'
import { and, eq, isNotNull } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from '../program-journal'

/** The least an answer leaves its agent, so one to a Question asked in the budget's last seconds is not wasted. */
const leastAfterAnswerMillis = 5 * 60_000

/** What a claim that starts the Step's clock gives it; none for a Step with no time budget. */
export const budgetAtClaim = (launch: ProgramStepLaunch | null) => launch?.remainingMillis ?? launch?.timeoutMillis

/** A launch whose next claim starts the whole budget. */
export const withFullBudget = (launch: ProgramStepLaunch | null) => {
  if (launch === null) return null
  const { remainingMillis: _left, ...full } = launch

  return full
}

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
      .for('update')

    const launch = held?.launchJson

    if (held === undefined || held.deadlineAt !== null || launch?.remainingMillis === undefined) return

    const budget = launch.timeoutMillis ?? 0
    const least = answered ? Math.min(leastAfterAnswerMillis, budget) : 0
    const granted = Math.max(0, least - launch.remainingMillis)
    const remainingMillis = launch.remainingMillis + granted

    yield* tx
      .update(stepAttempts)
      .set({
        launchJson: { ...launch, remainingMillis, timeoutMillis: budget + granted },
        deadlineAt: held.leaseId === null ? null : toDate(now.getTime() + remainingMillis),
        updatedAt: now
      })
      .where(eq(stepAttempts.id, stepAttemptId))
  })

/** How a Step that spent its budget by `now` spent its time; undefined when it waited on nobody. */
export const spentTime = (
  tx: Transaction,
  attempt: Pick<typeof stepAttempts.$inferSelect, 'runId' | 'stepKey' | 'launchJson'>,
  now: Date
): Effect.Effect<StepTime | undefined, Error> =>
  Effect.gen(function* () {
    const asked = yield* tx
      .select({ humanOnly: questions.humanOnly, createdAt: questions.createdAt, resolvedAt: questions.resolvedAt })
      .from(questions)
      .where(
        and(
          eq(questions.runId, attempt.runId),
          eq(questions.stepKey, attempt.stepKey),
          isNotNull(questions.stepAttemptId)
        )
      )

    const waited = (of: typeof asked) =>
      of.reduce(
        (total, { createdAt, resolvedAt }) => total + Math.max(0, (resolvedAt ?? now).getTime() - createdAt.getTime()),
        0
      )

    const waitedMillis = waited(asked)

    if (waitedMillis === 0) return undefined

    const onTheClock = waited(asked.filter(question => !question.humanOnly))

    return { workedMillis: Math.max(0, (attempt.launchJson?.timeoutMillis ?? 0) - onTheClock), waitedMillis }
  })
