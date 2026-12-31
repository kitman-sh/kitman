import {
  type ActionSubjectType,
  type DecisionDrafts,
  type DecisionOption,
  openQuestion,
  type OptionsDecision,
  PmQuestionKinds,
  type PmQuestionRequest,
  QuestionSettled,
  questionSettledEvent,
  type RecordedEvent,
  type StructuredDecision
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

type PmMeta = {
  /** The PM's classification: hand-on kinds, a matter of taste, or a direction only a person sets. */
  readonly kind: PmQuestionKind
  /** What it is about; a Mission's lead is asked first about that Mission. */
  readonly subject: { readonly type: ActionSubjectType; readonly id: string }
  /** The Mission a Question about its Task or Run is in, so its lead is asked first. */
  readonly missionId?: string | undefined
  /**
   * The Mission's target date it is about; with `mayMove` a later date answers it too, besides its options, and only a
   * person may answer it.
   */
  readonly deadline?: { readonly targetDate: string; readonly mayMove: boolean } | undefined
}

export type PmOptionsAsk<
  Options extends readonly DecisionOption[] = readonly DecisionOption[],
  Drafts extends DecisionDrafts | undefined = undefined
> = OptionsDecision<Options, Drafts> & PmMeta

export type PmStructuredAsk<
  A = unknown,
  Options extends readonly DecisionOption[] = readonly [],
  Drafts extends DecisionDrafts | undefined = undefined
> = StructuredDecision<A, Options, Drafts> & PmMeta

export type PmAsk =
  | PmOptionsAsk<readonly DecisionOption[], DecisionDrafts | undefined>
  | PmStructuredAsk<unknown, readonly DecisionOption[], DecisionDrafts | undefined>

const recommendationSummary = (question: PmAsk) => {
  const { recommendation } = question

  if ('option' in recommendation) {
    const label = question.options?.find(option => option.id === recommendation.option)?.label

    return label ?? recommendation.option
  }

  if ('value' in recommendation) return JSON.stringify(recommendation.value)

  return 'Information only'
}

const runPmAsk = (name: string, question: PmAsk) =>
  Effect.gen(function* () {
    const recommendation = recommendationSummary(question)
    const reason = question.recommendation.why

    if (recommendation.trim() === '' || reason.trim() === '')
      return yield* new PmQuestionRefused({
        step: name,
        message: "A PM's Question recommends an answer and says why: set its recommendation and reason"
      })

    const missionId = question.subject.type === 'mission' ? question.subject.id : question.missionId

    const pm: PmQuestionRequest = {
      kind: question.kind,
      recommendation,
      reason,
      ...(missionId === undefined ? undefined : { missionId }),
      ...(question.deadline === undefined ? undefined : { deadline: question.deadline })
    }

    const { subject: _subject, missionId: _missionId, deadline: _deadline, ...decision } = question

    // Narrow so TypeScript resolves openQuestion's structured vs options overload.
    return yield* decision.answer !== undefined
      ? openQuestion(name, { ...decision, kind: question.kind, pm })
      : openQuestion(name, { ...decision, kind: question.kind, pm })
  })

/**
 * Asks a person a PM's decision in the decision schema from the PM's own pm or pm-mission Run, and returns
 * `{ questionId, runId }` at once: the PM applies the answer when its `question.settled` arrives. Kitman addresses it
 * to the first of the Mission's lead, the Vision's owner and the PM Run's Delivery Owner who can see the Run, and
 * refuses it from any other Run. Refused, before anything is asked, without a recommendation and a reason.
 */
export function pmAsk<
  const Options extends readonly DecisionOption[],
  const Drafts extends DecisionDrafts | undefined = undefined
>(name: string, question: PmOptionsAsk<Options, Drafts>): ReturnType<typeof runPmAsk>
export function pmAsk<
  A,
  const Options extends readonly DecisionOption[] = readonly [],
  const Drafts extends DecisionDrafts | undefined = undefined
>(name: string, question: PmStructuredAsk<A, Options, Drafts>): ReturnType<typeof runPmAsk>
export function pmAsk(name: string, question: PmAsk): ReturnType<typeof runPmAsk>
export function pmAsk(
  name: string,
  question:
    | PmOptionsAsk<readonly DecisionOption[], DecisionDrafts | undefined>
    | PmStructuredAsk<unknown, readonly DecisionOption[], DecisionDrafts | undefined>
): ReturnType<typeof runPmAsk> {
  return runPmAsk(name, question)
}

/** The settlement of the Question `questionId` a `question.settled` Event carries, if it is that one's. */
export const pmAnswerOf = (event: RecordedEvent, questionId: string) =>
  event.type === questionSettledEvent
    ? Option.filter(
        Schema.decodeUnknownOption(QuestionSettled)(event.data),
        settled => settled.questionId === questionId
      )
    : Option.none()
