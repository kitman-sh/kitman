import {
  Answer,
  getMission,
  type MissionStanding,
  moveTargetDate,
  moveTargetDateOption,
  moveTargetDateOptionId,
  QuestionSettled,
  questionSettledEvent,
  type RecordedEvent
} from '@kitman-sh/sdk/loop'
import type { PmCause, PmFact } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { clipDecisionText, decisionTable, maxDecisionActionLength } from './decision-table'
import { type DeadlineRisk, deadlineRiskOf } from './mission-health'
import { action, type PmActionRequest, refusedCause } from './pm-action'
import { pmAsk } from './pm-ask'
import { clipped } from './pm-reason'

export const cutScope = 'cut_scope'

export const keepGoing = 'keep_going'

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
      option: cutScope,
      why: `${fitting} of its ${openTasks} open Tasks fit before ${targetDate}, so cutting ${openTasks - fitting} keeps the date`
    }

  const why = passed
    ? `${targetDate} has passed, so cutting scope no longer keeps the date`
    : `only ${fitting} of its ${openTasks} open Tasks fit before ${targetDate}, so keeping the date would cut most of what is left`

  return mayMove
    ? {
        option: moveTargetDateOptionId(moveTo),
        why: `${why}; ${moveTo} leaves a week more than its open Tasks take at the median lead time`
      }
    : { option: keepGoing, why }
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
    const recommendation = adviceOf(risk, mayMove)
    const subject = { type: 'mission' as const, id: missionId }

    const body = [
      decisionTable(
        ['Field', 'Value'],
        [
          ['Mission', mission.name],
          ['Target date', targetDate],
          ['Status', risk.reason],
          ['Open tasks', String(risk.openTasks)],
          ['Fitting before date', String(risk.fitting)],
          ...(mayMove ? [['Suggested move', moveTo]] : [])
        ]
      )
    ]

    const question = [
      `The target date ${targetDate} of Mission ${mission.name} is at risk: ${risk.reason}. How should it go on?`,
      mayMove
        ? `To move the target date to a later day, choose ${moveTo} or enter another YYYY-MM-DD date.`
        : "The PM cannot move the target date, as the person it acts for may not. The Mission's lead can move it on the Mission page."
    ].join('\n\n')

    const options = [
      {
        id: cutScope,
        label: 'Cut scope',
        action: 'Cut scope',
        consequence: 'You cut Tasks from the Mission; the forecast follows. The PM cuts none itself.'
      },
      {
        id: keepGoing,
        label: 'Keep going',
        consequence: `Nothing changes, and the PM does not ask about ${targetDate} again.`
      },
      ...(mayMove
        ? [
            {
              id: moveTargetDateOptionId(moveTo),
              label: moveTargetDateOption(moveTo),
              action: clipDecisionText(`Move to ${moveTo}`, maxDecisionActionLength),
              consequence: "The PM sets the Mission's target date to it, and asks again only if that date is at risk."
            }
          ]
        : [])
    ] as const

    const base = {
      kind: 'deadline' as const,
      question,
      body,
      options,
      recommendation,
      unanswered: { waits: true as const },
      subject,
      deadline: { targetDate, mayMove }
    }

    const askedResult = mayMove
      ? pmAsk(`${questionStep}${targetDate}`, {
          ...base,
          humanOnly: true,
          answer: Answer.describe(
            Answer.struct({ targetDate: Answer.string({ minLength: 10, maxLength: 10 }) }),
            `A later target date after ${targetDate} as YYYY-MM-DD`
          )
        })
      : pmAsk(`${questionStep}${targetDate}`, base)

    const opened = yield* askedResult.pipe(
      Effect.map(({ questionId }) => ({ questionId })),
      Effect.catchTags({
        StepFailed: failed => Effect.succeed({ refused: failed.reason }),
        PmQuestionRefused: failed => Effect.succeed({ refused: failed.message })
      })
    )

    const recommendationLabel =
      options.find(option => option.id === recommendation.option)?.label ?? recommendation.option

    yield* action(`deadline_asked:${targetDate}`, {
      v: 1,
      at: standing.at,
      kind: 'refused' in opened ? 'not_asked' : 'asked',
      subject,
      fact:
        'refused' in opened
          ? { kind: 'deadline_not_asked', missionId, targetDate, detail: clipped(opened.refused) }
          : {
              kind: 'deadline_asked',
              missionId,
              targetDate,
              questionId: opened.questionId,
              recommendation: recommendationLabel,
              detail: clipped(recommendation.why)
            }
    })
  })

/**
 * Moves the target date as the Question's answer says, journaling `target_date_moved` or `target_date_not_moved`, or
 * `target_date_move_failed` when Kitman refused this Run the Step itself, which records nothing on the Question.
 */
export const applyMove = (missionId: string, questionId: string, at: string) =>
  Effect.gen(function* () {
    const notMoved = (cause: PmCause): PmFact => ({ kind: 'target_date_not_moved', missionId, questionId, cause })

    const moved = yield* moveTargetDate(`move_target_date:${questionId}`, { missionId, questionId }).pipe(
      Effect.map((move): Pick<PmActionRequest, 'kind' | 'fact'> =>
        move._tag === 'Moved'
          ? {
              kind: 'target_date_moved',
              fact: { kind: 'target_date_moved', missionId, targetDate: move.targetDate, questionId }
            }
          : { kind: 'target_date_not_moved', fact: notMoved(refusedCause(move)) }
      ),
      Effect.catchTag('StepFailed', failed =>
        Effect.succeed({
          kind: 'target_date_move_failed',
          fact: notMoved({ kind: 'not-carried-out', detail: clipped(failed.reason) })
        })
      )
    )

    yield* action(`${moved.kind}:${questionId}`, {
      v: 1,
      at,
      kind: moved.kind,
      subject: { type: 'mission', id: missionId },
      fact: moved.fact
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

    const noted = (kind: string, chosen: 'cut-scope' | 'keep-going') =>
      action(`${kind}:${questionId}`, {
        v: 1,
        at: event.occurredAt,
        kind,
        subject: { type: 'mission', id: missionId },
        fact: { kind: 'deadline_answered', missionId, targetDate, questionId, answer: chosen }
      })

    switch (answer) {
      case cutScope:
        return yield* noted('scope_cut_chosen', 'cut-scope')
      case keepGoing:
        return yield* noted('kept_going', 'keep-going')
      default:
        return yield* applyMove(missionId, questionId, event.occurredAt)
    }
  })
