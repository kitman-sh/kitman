import {
  getMission,
  type MissionStanding,
  moveTargetDate,
  moveTargetDateOption,
  QuestionSettled,
  questionSettledEvent,
  type RecordedEvent
} from '@kitman-sh/sdk/loop'
import type { PmFact } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { type DeadlineRisk, deadlineRiskOf } from './mission-health'
import { pmAction, refusedCause } from './pm-action'
import { pmAsk } from './pm-ask'
import { clipped } from './pm-reason'

export const cutScope = 'Cut scope'

export const keepGoing = 'Keep going'

/** The target dates this Run asked about, or was refused to. */
export type AskedDeadlines = Set<string>

const questionStep = 'ask_deadline:'

/** Whether the PM has yet to ask about the target date its Mission's forecast passes. */
export const deadlineDue = (standing: MissionStanding) =>
  standing.deadlineAsked !== true && deadlineRiskOf(standing) !== undefined

/** Cutting is advised while at least half of the open Tasks fit before the target date. */
const adviceOf = ({ targetDate, passed, openTasks, fitting, moveTo }: DeadlineRisk, mayMove: boolean) => {
  if (fitting > 0 && fitting * 2 >= openTasks)
    return {
      recommendation: cutScope,
      reason: `${fitting} of its ${openTasks} open Tasks fit before ${targetDate}, so cutting ${openTasks - fitting} keeps the date`
    }

  const why = passed
    ? `${targetDate} has passed, so cutting scope no longer keeps the date`
    : `only ${fitting} of its ${openTasks} open Tasks fit before ${targetDate}, so keeping the date would cut most of what is left`

  return mayMove
    ? {
        recommendation: moveTargetDateOption(moveTo),
        reason: `${why}; ${moveTo} leaves a week more than its open Tasks take at the median lead time`
      }
    : { recommendation: keepGoing, reason: why }
}

/**
 * Asks the lead once about a target date the Mission's forecast passes, journaling `asked`, or `not_asked` when
 * Kitman refuses. It offers to move the date only when the PM Run's Delivery Owner may.
 */
export const askAboutDeadline = (missionId: string, standing: MissionStanding, asked: AskedDeadlines) =>
  Effect.gen(function* () {
    const risk = deadlineRiskOf(standing)

    if (risk === undefined || !deadlineDue(standing) || asked.has(risk.targetDate)) return

    const { targetDate, moveTo } = risk

    asked.add(targetDate)

    const mission = yield* getMission(`deadline_mission:${targetDate}`, missionId)
    const mayMove = mission.may.updateTargetDate
    const { recommendation, reason } = adviceOf(risk, mayMove)
    const subject = { type: 'mission' as const, id: missionId }

    const opened = yield* pmAsk(`${questionStep}${targetDate}`, {
      kind: 'deadline',
      prompt: [
        `The target date ${targetDate} of Mission ${mission.name} is at risk: ${risk.reason}. How should it go on?`,
        mayMove
          ? `To move the target date to a later day, answer with that date, such as ${moveTo}.`
          : "The PM cannot move the target date, as the person it acts for may not. The Mission's lead can move it on the Mission page."
      ].join('\n\n'),
      options: [
        {
          value: cutScope,
          description: 'You cut Tasks from the Mission; the forecast follows. The PM cuts none itself.'
        },
        { value: keepGoing, description: `Nothing changes, and the PM does not ask about ${targetDate} again.` },
        ...(mayMove
          ? [
              {
                value: moveTargetDateOption(moveTo),
                description: "The PM sets the Mission's target date to it, and asks again only if that date is at risk."
              }
            ]
          : [])
      ],
      recommendation,
      reason,
      subject,
      deadline: { targetDate, mayMove }
    }).pipe(
      Effect.map(({ questionId }) => ({ questionId })),
      Effect.catchTags({
        StepFailed: failed => Effect.succeed({ refused: failed.reason }),
        PmQuestionRefused: failed => Effect.succeed({ refused: failed.message })
      })
    )

    yield* pmAction(`deadline_asked:${targetDate}`, {
      at: standing.at,
      kind: 'refused' in opened ? 'not_asked' : 'asked',
      subject,
      fact:
        'refused' in opened
          ? { kind: 'deadline_not_asked', missionId, targetDate, cause: refusedCause(opened.refused) }
          : {
              kind: 'deadline_asked',
              missionId,
              targetDate,
              questionId: opened.questionId,
              recommendation,
              detail: clipped(reason)
            }
    })
  })

/**
 * Moves the target date as the Question's answer says, journaling `target_date_moved` or `target_date_not_moved`, or
 * `target_date_move_failed` when Kitman refused this Run the Step itself, which records nothing on the Question.
 */
export const applyMove = (missionId: string, questionId: string, at: string) =>
  Effect.gen(function* () {
    const moved = yield* moveTargetDate(`move_target_date:${questionId}`, { missionId, questionId }).pipe(
      Effect.map((move): { readonly kind: string; readonly fact: PmFact } =>
        move._tag === 'Moved'
          ? {
              kind: 'target_date_moved',
              fact: { kind: 'target_date_moved', missionId, targetDate: move.targetDate, questionId }
            }
          : {
              kind: 'target_date_not_moved',
              fact: { kind: 'target_date_not_moved', missionId, questionId, cause: refusedCause(move.reason) }
            }
      ),
      Effect.catchTag('StepFailed', failed =>
        Effect.succeed({
          kind: 'target_date_move_failed',
          fact: {
            kind: 'target_date_not_moved' as const,
            missionId,
            questionId,
            cause: { kind: 'not-carried-out' as const, detail: clipped(failed.reason) }
          }
        })
      )
    )

    yield* pmAction(`${moved.kind}:${questionId}`, {
      at,
      kind: moved.kind,
      subject: { type: 'mission', id: missionId },
      fact: moved.fact
    })
  })

/** Carries out the answer to a deadline Question about the Mission, whichever of its PM Runs asked it, but not `handled`'s. */
export const followDeadlineAnswer = (missionId: string, event: RecordedEvent, handled: string | undefined) =>
  Effect.gen(function* () {
    if (event.type !== questionSettledEvent) return

    const settled = Option.getOrUndefined(Schema.decodeUnknownOption(QuestionSettled)(event.data))

    if (settled === undefined || settled.status === 'canceled' || !settled.name.startsWith(questionStep)) return

    const { questionId, answer } = settled

    if (questionId === handled) return

    const targetDate = settled.name.slice(questionStep.length)

    const noted = (kind: string, chosen: 'cut-scope' | 'keep-going') =>
      pmAction(`${kind}:${questionId}`, {
        at: event.occurredAt,
        kind,
        subject: { type: 'mission', id: missionId },
        fact: { kind: 'deadline_answered', missionId, targetDate, questionId, answer: chosen }
      })

    if (answer === cutScope) return yield* noted('scope_cut_chosen', 'cut-scope')

    if (answer === keepGoing) return yield* noted('kept_going', 'keep-going')

    return yield* applyMove(missionId, questionId, event.occurredAt)
  })
