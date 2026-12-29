import { questionSettledEvent } from '@kitman/core/event-reads'
import { PmQuestionKinds } from '@kitman/core/loop'
import {
  questionAdvice,
  type QuestionOption,
  recommendationProblem,
  splitQuestionOptions
} from '@kitman/core/question-recommendation'
import { isDate } from '@kitman/core/schema'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { testParentRunId, testRunEvents, type TestRunEvents } from './child-runs'
import { defineStep } from './host-step'
import { StepFailed } from './steps'

export { questionSettledEvent, type QuestionOption }

const PmQuestionRequest = Schema.Struct({
  kind: Schema.Literals(PmQuestionKinds),
  recommendation: Schema.String,
  reason: Schema.String,
  /** The Mission it is about, whose lead it goes to first; the asking Run's Mission when left out. */
  missionId: Schema.optionalKey(Schema.String),
  /**
   * The target date of that Mission it is about, as YYYY-MM-DD; with `mayMove` a later date answers it too, besides
   * its options, and only a person may answer it.
   */
  deadline: Schema.optionalKey(Schema.Struct({ targetDate: Schema.String.check(isDate), mayMove: Schema.Boolean }))
})

export const OpenQuestionRequest = Schema.Struct({
  prompt: Schema.String,
  /** Closed options; free text when left out. */
  options: Schema.optionalKey(Schema.Array(Schema.String)),
  optionDescriptions: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  recommended: Schema.optionalKey(Schema.String),
  recommendationReason: Schema.String,
  informationOnly: Schema.optionalKey(Schema.Literal(true)),
  default: Schema.optionalKey(Schema.String),
  timeoutMillis: Schema.optionalKey(Schema.Finite),
  humanOnly: Schema.optionalKey(Schema.Literal(true)),
  to: Schema.optionalKey(Schema.String),
  pm: Schema.optionalKey(PmQuestionRequest)
})

export type OpenQuestionRequest = typeof OpenQuestionRequest.Type

/** The Question opened, and the Run that asked it, which its `question.settled` is correlated by. */
export const OpenedQuestion = Schema.Struct({ questionId: Schema.String, runId: Schema.String })

export type OpenedQuestion = typeof OpenedQuestion.Type

/** What a `question.settled` carries: an answer and who gave it, or that its Run ended or withdrew it first. */
export const QuestionSettled = Schema.Union([
  Schema.Struct({
    questionId: Schema.String,
    runId: Schema.String,
    name: Schema.String,
    status: Schema.Literals(['answered', 'defaulted']),
    answer: Schema.String,
    by: Schema.Literals(['person', 'default', 'auto', 'pm']),
    /** The Kitman Feedback a person's `Send` to a `feedback_confirm` Question sent. */
    feedbackId: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({
    questionId: Schema.String,
    runId: Schema.String,
    name: Schema.String,
    status: Schema.Literal('canceled')
  })
])

export type QuestionSettled = typeof QuestionSettled.Type

/** A Question a test Run opened, by its id. */
export type OpenedInTest = {
  readonly questionId: string
  readonly step: string
  readonly request: OpenQuestionRequest
  settled: boolean
}

const recordSettled = (test: TestRunEvents, question: OpenedInTest, settled: Record<string, string>) => {
  question.settled = true
  test.recorded.push({
    sequence: Math.max(0, ...test.recorded.map(event => event.sequence)) + 1,
    id: `${questionSettledEvent}:${testParentRunId}:${question.questionId}`,
    type: questionSettledEvent,
    occurredAt: '1970-01-01T00:00:00.000Z',
    correlation: {
      runId: testParentRunId,
      ...(question.request.pm?.missionId === undefined ? undefined : { missionId: question.request.pm.missionId })
    },
    data: { questionId: question.questionId, runId: testParentRunId, name: question.step, ...settled }
  })
}

/**
 * Settles each open Question of a test Run that has an answer scripted by its Step, or, while nobody attends the Run,
 * a default, as time passes on a read.
 */
export const settleScriptedQuestions = (test: TestRunEvents) => {
  for (const question of test.questions.values()) {
    if (question.settled) continue

    const scripted = test.answers[question.step]

    if (scripted !== undefined) recordSettled(test, question, { status: 'answered', answer: scripted, by: 'person' })
    else if (!test.attended && question.request.humanOnly !== true && question.request.default !== undefined)
      recordSettled(test, question, { status: 'defaulted', answer: question.request.default, by: 'default' })
  }
}

export const OpenQuestionStep = defineStep({
  id: 'openQuestion',
  kind: 'open_question',
  capability: 'ask',
  request: OpenQuestionRequest,
  result: OpenedQuestion,
  doubleEachRun: shared => (request, step) =>
    Effect.sync(() => {
      const questionId = `test-question/${step}`

      shared(testRunEvents).questions.set(questionId, { questionId, step, request, settled: false })

      return { questionId, runId: testParentRunId }
    })
})

/** Whether the Question was still open; one that settled first is left as it is. */
export const QuestionWithdrawn = Schema.Struct({ questionId: Schema.String, withdrawn: Schema.Boolean })

export type QuestionWithdrawn = typeof QuestionWithdrawn.Type

export const WithdrawQuestionStep = defineStep({
  id: 'withdrawQuestion',
  kind: 'withdraw_question',
  capability: undefined,
  request: Schema.Struct({ questionId: Schema.String }),
  result: QuestionWithdrawn,
  doubleEachRun:
    shared =>
    ({ questionId }) =>
      Effect.sync(() => {
        const test = shared(testRunEvents)
        const question = test.questions.get(questionId)
        const withdrawn = question === undefined || !question.settled

        if (question !== undefined && withdrawn) recordSettled(test, question, { status: 'canceled' })

        return { questionId, withdrawn }
      })
})

/**
 * Withdraws a Question this Run opened with `openQuestion` once its answer no longer matters, taking it out of its
 * addressee's Inbox and recording its `question.settled` as `canceled`. One that already settled is left as it is; any
 * other Question fails with `not_found`.
 */
export const withdrawQuestion = (name: string, questionId: string) => WithdrawQuestionStep.step(name, { questionId })

/** A Question `openQuestion` opens: closed options or free text, recommending an answer and saying why. */
export type OpenQuestion = {
  readonly prompt: string
  /** The default when nobody answers, taken at once while nobody attends the Run, else after `timeout`. */
  readonly default?: string
  readonly timeout?: Duration.Input
  /** Only a person may answer it: its default is never taken. */
  readonly humanOnly?: true
  /** The user id of one person who can see the Run, who alone is told and may answer it, besides admins. */
  readonly to?: string
  /** A PM's Question, which only a PM's own Run may ask; `pmAsk` declares it. */
  readonly pm?: typeof PmQuestionRequest.Type
} & (
  | { readonly options: readonly QuestionOption[]; readonly freeText?: never }
  | { readonly freeText: true; readonly options?: never }
) &
  (
    | { readonly recommended: string; readonly recommendationReason: string; readonly informationOnly?: never }
    | { readonly informationOnly: true; readonly recommendationReason: string; readonly recommended?: never }
  )

/**
 * Opens a Question and returns its id at once, journaled by `name`, without waiting for its answer: the Run goes on
 * handling other Events. When it settles, answered, defaulted, or canceled with its Run, Kitman records a
 * `question.settled` correlated by the Run's id, which the Loop reads with `nextEvents`. It takes `ask`'s options,
 * `to` among them, but not a structured answer.
 */
export const openQuestion = (name: string, question: OpenQuestion) =>
  Effect.gen(function* () {
    const split = question.options === undefined ? undefined : splitQuestionOptions(question.options)

    const advice = questionAdvice({
      ...(split?.optionDescriptions === undefined ? undefined : { optionDescriptions: split.optionDescriptions }),
      ...(question.recommended === undefined ? undefined : { recommended: question.recommended }),
      recommendationReason: question.recommendationReason,
      ...(question.informationOnly === true ? { informationOnly: true } : undefined)
    })

    const refused = recommendationProblem({
      ...advice,
      ...(split === undefined ? undefined : { options: split.options })
    })

    if (refused !== undefined) return yield* new StepFailed({ step: name, reason: refused })

    if (question.default !== undefined && split !== undefined && !split.options.includes(question.default))
      return yield* new StepFailed({
        step: name,
        reason: `The default "${question.default}" is not one of the options: ${split.options.join(', ')}`
      })

    return yield* OpenQuestionStep.step(name, {
      prompt: question.prompt,
      ...(split === undefined ? undefined : { options: [...split.options] }),
      ...(advice.optionDescriptions === undefined
        ? undefined
        : { optionDescriptions: { ...advice.optionDescriptions } }),
      ...(advice.recommended === undefined ? undefined : { recommended: advice.recommended }),
      recommendationReason: advice.recommendationReason ?? question.recommendationReason,
      ...(advice.informationOnly === true ? { informationOnly: true } : undefined),
      ...(question.default === undefined ? undefined : { default: question.default }),
      ...(question.timeout === undefined
        ? undefined
        : { timeoutMillis: Duration.toMillis(Duration.fromInputUnsafe(question.timeout)) }),
      ...(question.humanOnly === true ? { humanOnly: true } : undefined),
      ...(question.to === undefined ? undefined : { to: question.to }),
      ...(question.pm === undefined ? undefined : { pm: question.pm })
    })
  })
