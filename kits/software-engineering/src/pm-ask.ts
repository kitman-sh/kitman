import {
  type ActionSubjectType,
  openQuestion,
  PmQuestionKinds,
  type QuestionOption,
  QuestionSettled,
  questionSettledEvent,
  type RecordedEvent
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'

/** The decisions a PM classifies: hand-on kinds, a matter of taste, or a direction only a person sets. */
export const PmQuestionKind = Schema.Literals(PmQuestionKinds)

export type PmQuestionKind = typeof PmQuestionKind.Type

export class PmQuestionRefused extends Schema.TaggedError<PmQuestionRefused>()('PmQuestionRefused', {
  step: Schema.String,
  message: Schema.String
}) {}

export type PmAsk = {
  readonly kind: PmQuestionKind
  /** The decision and its context; it names any other Run by link only. */
  readonly prompt: string
  /** Closed options, one of which is the recommendation; free text when left out. */
  readonly options?: readonly QuestionOption[]
  readonly recommendation: string
  readonly reason: string
  /** What it is about; a Mission's lead is asked first about that Mission. */
  readonly subject: { readonly type: ActionSubjectType; readonly id: string }
  /** Only a person may answer it. */
  readonly humanOnly?: true
  /** The Mission a Question about its Task or Run is in, so its lead is asked first. */
  readonly missionId?: string
  /**
   * The Mission's target date it is about; with `mayMove` a later date answers it too, besides its options, and only a
   * person may answer it.
   */
  readonly deadline?: { readonly targetDate: string; readonly mayMove: boolean }
}

/**
 * Asks a person a PM's decision from the PM's own pm or pm-mission Run, and returns `{ questionId, runId }` at once:
 * the PM applies the answer when its `question.settled` arrives. Kitman addresses it to the first of the Mission's
 * lead, the Vision's owner and the PM Run's Delivery Owner who can see the Run, and refuses it from any other Run.
 * Refused, before anything is asked, without a recommendation and a reason.
 */
export const pmAsk = (name: string, question: PmAsk) =>
  Effect.gen(function* () {
    if (question.recommendation.trim() === '' || question.reason.trim() === '')
      return yield* new PmQuestionRefused({
        step: name,
        message: "A PM's Question recommends an answer and says why: set its recommendation and reason"
      })

    const missionId = question.subject.type === 'mission' ? question.subject.id : question.missionId

    const pm = {
      kind: question.kind,
      recommendation: question.recommendation,
      reason: question.reason,
      ...(missionId === undefined ? undefined : { missionId }),
      ...(question.deadline === undefined ? undefined : { deadline: question.deadline })
    }

    const advice = {
      recommended: question.recommendation,
      recommendationReason: question.reason,
      pm,
      ...(question.humanOnly === true ? { humanOnly: true as const } : undefined)
    }

    return yield* openQuestion(
      name,
      question.options === undefined
        ? { prompt: question.prompt, freeText: true, ...advice }
        : { prompt: question.prompt, options: question.options, ...advice }
    )
  })

/** The settlement of the Question `questionId` a `question.settled` Event carries, if it is that one's. */
export const pmAnswerOf = (event: RecordedEvent, questionId: string) =>
  event.type === questionSettledEvent
    ? Option.filter(
        Schema.decodeUnknownOption(QuestionSettled)(event.data),
        settled => settled.questionId === questionId
      )
    : Option.none()
