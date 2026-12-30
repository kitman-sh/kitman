import {
  action,
  getMission,
  type MissionStanding,
  moveTargetDate,
  moveTargetDateOption,
  QuestionSettled,
  questionSettledEvent,
  type RecordedEvent
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { type DeadlineRisk, deadlineRiskOf } from './mission-health'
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

    const refused = yield* pmAsk(`${questionStep}${targetDate}`, {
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
      Effect.as<string | undefined>(undefined),
      Effect.catchTags({
        StepFailed: failed => Effect.succeed(failed.reason),
        PmQuestionRefused: failed => Effect.succeed(failed.message)
      })
    )

    yield* action(`deadline_asked:${targetDate}`, {
      v: 1,
      at: standing.at,
      kind: refused === undefined ? 'asked' : 'not_asked',
      subject,
      reason: clipped(
        refused === undefined
          ? `Asked the lead about the target date ${targetDate}, recommending "${recommendation}": ${reason}`
          : `Not asked: Kitman refused its Question about the target date ${targetDate}: ${refused}`
      )
    })
  })

/**
 * Moves the target date as the Question's answer says, journaling `target_date_moved` or `target_date_not_moved`, or
 * `target_date_move_failed` when Kitman refused this Run the Step itself, which records nothing on the Question.
 */
export const applyMove = (missionId: string, questionId: string, at: string) =>
  Effect.gen(function* () {
    const moved = yield* moveTargetDate(`move_target_date:${questionId}`, { missionId, questionId }).pipe(
      Effect.map(move =>
        move._tag === 'Moved'
          ? {
              kind: 'target_date_moved',
              reason: `Moved the target date to ${move.targetDate} on the answer to Question ${questionId}`
            }
          : { kind: 'target_date_not_moved', reason: `Not applied: ${move.reason}` }
      ),
      Effect.catchTag('StepFailed', failed =>
        Effect.succeed({
          kind: 'target_date_move_failed',
          reason: `This Run could not carry out the answer to Question ${questionId}: ${failed.reason}`
        })
      )
    )

    yield* action(`${moved.kind}:${questionId}`, {
      v: 1,
      at,
      kind: moved.kind,
      subject: { type: 'mission', id: missionId },
      reason: clipped(moved.reason)
    })
  })

/** Carries out the answer to a deadline Question about the Mission, whichever of its PM Runs asked it, unless it is in `handled`, which it is added to. */
export const followDeadlineAnswer = (missionId: string, event: RecordedEvent, handled: Set<string>) =>
  Effect.gen(function* () {
    if (event.type !== questionSettledEvent) return

    const settled = Option.getOrUndefined(Schema.decodeUnknownOption(QuestionSettled)(event.data))

    if (settled === undefined || settled.status === 'no_longer_needed' || !settled.name.startsWith(questionStep)) return

    const { questionId, answer } = settled

    if (handled.has(questionId)) return

    handled.add(questionId)

    const targetDate = settled.name.slice(questionStep.length)

    const noted = (kind: string, reason: string) =>
      action(`${kind}:${questionId}`, {
        v: 1,
        at: event.occurredAt,
        kind,
        subject: { type: 'mission', id: missionId },
        reason
      })

    if (answer === cutScope)
      return yield* noted('scope_cut_chosen', `The lead cuts scope to keep the target date ${targetDate}`)

    if (answer === keepGoing)
      return yield* noted('kept_going', `The lead keeps going past the target date ${targetDate}`)

    return yield* applyMove(missionId, questionId, event.occurredAt)
  })
