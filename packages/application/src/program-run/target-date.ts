import { isLoopSafeText } from '@kitman/core'
import { notAppliedPrefix, notAppliedReason, targetDateAnswered } from '@kitman/core/target-date-answer'
import { currentDate } from '@kitman/core/time'
import { missions, questions } from '@kitman/db'
import { and, desc, eq, isNotNull, isNull, ne } from 'drizzle-orm'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import type { Transaction } from '../program-journal'
import { readerOf, visibleMissions } from './missions'
import { requireMissionPm } from './park-task'
import { type ProgramLease, type StoreContext, requireRunLease } from './shared'

export type TargetDateMove = Data.TaggedEnum<{
  Moved: { readonly targetDate: string }
  NotMoved: { readonly reason: string }
}>

export const TargetDateMove = Data.taggedEnum<TargetDateMove>()

/** The change a deadline Question's answer authorizes, and the person the Run makes it as. */
export type TargetDateChange = {
  readonly runId: string
  readonly workspaceId: string
  readonly missionId: string
  readonly targetDate: string
  /** The target date the Question was about, which the change must still find. */
  readonly targetDateAsked: string
  readonly actsFor: string
}

export interface TargetDateStore {
  /**
   * Sets the Mission's target date to the one its PM's answered deadline Question names, once, through `update`, which
   * succeeds with why it was refused, if it was. Only the Mission's current PM Run or pm-mission Child Run may, else
   * not_the_pm. A Delivery Owner who no longer may, or a target date changed since it was asked about, moves nothing;
   * the Question records either way what came of its answer.
   */
  readonly moveTargetDate: (
    lease: ProgramLease,
    request: { readonly missionId: string; readonly questionId: string },
    update: (change: TargetDateChange) => Effect.Effect<string | undefined, Error>
  ) => Effect.Effect<TargetDateMove, Error>
}

/** Whether a PM asked about this target date of the Mission before, in a Question still open or that was answered. */
export const deadlineAskedIn = (tx: Transaction, missionId: string, targetDate: string) =>
  Effect.map(
    tx
      .select({ id: questions.id })
      .from(questions)
      .where(
        and(
          eq(questions.pmMissionId, missionId),
          eq(questions.pmTargetDate, targetDate),
          ne(questions.status, 'no_longer_needed')
        )
      )
      .limit(1),
    ([asked]) => asked !== undefined
  )

/** The latest deadline Question of the Mission answered with a new target date that nothing came of yet. */
export const unappliedMoveIn = (tx: Transaction, missionId: string) =>
  Effect.map(
    tx
      .select({ id: questions.id, answer: questions.answerJson })
      .from(questions)
      .where(
        and(
          eq(questions.pmMissionId, missionId),
          isNotNull(questions.pmTargetDate),
          eq(questions.status, 'answered'),
          isNull(questions.resolutionOutcome)
        )
      )
      .orderBy(desc(questions.resolvedAt), desc(questions.id)),
    answered => answered.find(({ answer }) => answer !== null && targetDateAnswered(answer.value) !== undefined)?.id
  )

/** What an answer comes to as the Mission stands: moved already, refused, or a change left to make. */
type PlannedMove = Data.TaggedEnum<{
  Moved: { readonly targetDate: string }
  NotMoved: { readonly reason: string }
  Change: { readonly change: TargetDateChange }
}>

const PlannedMove = Data.taggedEnum<PlannedMove>()

const refusal = (reason: string) => PlannedMove.NotMoved({ reason })

const plannedMove = (
  tx: Transaction,
  lease: ProgramLease,
  { missionId, questionId }: { readonly missionId: string; readonly questionId: string }
) =>
  Effect.gen(function* () {
    const { run } = yield* requireRunLease(tx, lease)

    yield* requireMissionPm(tx, run.id, missionId, 'moves its target date')

    const [question] = yield* tx
      .select()
      .from(questions)
      .where(
        and(
          eq(questions.id, questionId),
          eq(questions.workspaceId, run.workspaceId),
          eq(questions.pmMissionId, missionId),
          isNotNull(questions.pmTargetDate)
        )
      )
      .limit(1)

    if (question === undefined || question.pmTargetDate === null)
      return yield* new ApplicationNotFoundError('Question not found')

    const targetDate =
      question.status === 'answered' && question.answerJson?.answeredByUserId !== undefined
        ? targetDateAnswered(question.answerJson.value)
        : undefined

    if (targetDate === undefined)
      return yield* new ApplicationError(
        'target_date_not_answered',
        `No person answered Question ${questionId} with a new target date`
      )

    const refusedBefore = notAppliedReason(question.resolutionOutcome ?? undefined)

    if (refusedBefore !== undefined) return refusal(refusedBefore)

    if (question.resolutionOutcome !== null) return PlannedMove.Moved({ targetDate })

    const reader = yield* readerOf(tx, run)

    const [mission] = reader.member
      ? yield* visibleMissions(tx, run.workspaceId, reader.person, eq(missions.id, missionId))
      : []

    if (mission === undefined || reader.person === undefined)
      return refusal('the person this PM acts for can no longer see the Mission')

    if (mission.targetDate === targetDate) return PlannedMove.Moved({ targetDate })

    if (mission.targetDate !== question.pmTargetDate)
      return refusal(
        `the target date changed since the PM asked, from ${question.pmTargetDate} to ${mission.targetDate ?? 'none'}`
      )

    // As getMission's `may.updateTargetDate`, which may have changed since the PM asked.
    if (reader.person !== mission.leadId && !reader.admin)
      return refusal('the person this PM acts for no longer leads the Mission, nor administers the Workspace')

    return PlannedMove.Change({
      change: {
        runId: run.id,
        workspaceId: run.workspaceId,
        missionId,
        targetDate,
        targetDateAsked: question.pmTargetDate,
        actsFor: reader.person
      }
    })
  })

/** The refusal as a Question's outcome may hold it. */
const shownRefusal = (reason: string) =>
  isLoopSafeText(`${notAppliedPrefix}${reason}`) ? reason : 'Kitman refused the change'

export const targetDateStore = ({ db }: StoreContext): TargetDateStore => ({
  moveTargetDate: (lease, request, update) =>
    Effect.gen(function* () {
      const planned = yield* db.transaction(tx => plannedMove(tx, lease, request))

      const move = yield* PlannedMove.$match(planned, {
        Moved: ({ targetDate }) => Effect.succeed(TargetDateMove.Moved({ targetDate })),
        NotMoved: ({ reason }) => Effect.succeed(TargetDateMove.NotMoved({ reason })),
        Change: ({ change }) =>
          Effect.map(update(change), refused =>
            refused === undefined
              ? TargetDateMove.Moved({ targetDate: change.targetDate })
              : TargetDateMove.NotMoved({ reason: shownRefusal(refused) })
          )
      })

      const outcome = TargetDateMove.$match(move, {
        Moved: ({ targetDate }) => `Applied: the target date is ${targetDate}`,
        NotMoved: ({ reason }) => `${notAppliedPrefix}${reason}`
      })

      yield* db.transaction(tx =>
        Effect.gen(function* () {
          yield* requireRunLease(tx, lease)

          yield* tx
            .update(questions)
            .set({
              resolutionOutcome: outcome,
              updatedAt: yield* currentDate
            })
            .where(and(eq(questions.id, request.questionId), isNull(questions.resolutionOutcome)))
        })
      )

      return move
    })
})
