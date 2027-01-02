import { questionRepliedEvent, questionSettledEvent } from '@kitman/core/event-reads'
import { DraftedAnswer, PmQuestionRequest } from '@kitman/core/decision-question'
import { QuestionClosedReason } from '@kitman/core/loop'
import {
  questionAdvice,
  type QuestionOption,
  recommendationProblem,
  splitQuestionOptions
} from '@kitman/core/question-recommendation'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type { DecisionOption } from '@kitman/core/decision-question'
import { Activity } from 'effect/workflow'
import { testParentRunId, testRunEvents, type TestRunEvents } from './child-runs'
import type { AnyDecision, DecisionDrafts, OptionsDecision, StructuredDecision } from './decision'
import { defineStep } from './host-step'
import {
  AnswerTakenBy,
  type CapabilityDenied,
  decisionAsked,
  type DuplicateStep,
  LoopHost,
  namedActivity,
  questionsPolicy,
  StepFailed,
  takeStep
} from './steps'

export { type DecisionOption, PmQuestionRequest, questionRepliedEvent, questionSettledEvent, type QuestionOption }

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
    /** Set when `answer` is the id of an option drafted in the Question's conversation. */
    drafted: Schema.optionalKey(DraftedAnswer),
    by: AnswerTakenBy,
    /** The Kitman Feedback a person's `Send` to a `feedback_confirm` Question sent. */
    feedbackId: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({
    questionId: Schema.String,
    runId: Schema.String,
    name: Schema.String,
    status: Schema.Literal('no_longer_needed'),
    closedBecause: QuestionClosedReason
  })
])

export type QuestionSettled = typeof QuestionSettled.Type

/** What a `question.replied` Event carries: a person's words in the conversation of a Question the Run asked. */
export const QuestionReplied = Schema.Struct({
  questionId: Schema.String,
  runId: Schema.String,
  name: Schema.String,
  messageId: Schema.String,
  words: Schema.String,
  userId: Schema.String
})

export type QuestionReplied = typeof QuestionReplied.Type

/** A Question a test Run opened, by its id. */
export type OpenedInTest = {
  readonly questionId: string
  readonly step: string
  readonly request: OpenQuestionRequest
  settled: boolean
}

const recordSettled = (
  test: TestRunEvents,
  question: { readonly questionId: string; readonly step: string; readonly missionId?: string | undefined },
  settled: Record<string, string>
) =>
  test.recorded.push({
    sequence: Math.max(0, ...test.recorded.map(event => event.sequence)) + 1,
    id: `${questionSettledEvent}:${testParentRunId}:${question.questionId}`,
    type: questionSettledEvent,
    occurredAt: '1970-01-01T00:00:00.000Z',
    correlation: {
      runId: testParentRunId,
      ...(question.missionId === undefined ? undefined : { missionId: question.missionId })
    },
    data: { questionId: question.questionId, runId: testParentRunId, name: question.step, ...settled }
  })

/** What settles an open Question of a test Run, if anything does. */
const scriptedAnswer = (test: TestRunEvents, { step, request }: OpenedInTest) => {
  const scripted = test.answers[step]

  if (scripted !== undefined) return { status: 'answered', answer: scripted, by: 'person' }

  return !test.attended && request.humanOnly !== true && request.default !== undefined
    ? { status: 'defaulted', answer: request.default, by: 'default' }
    : undefined
}

/**
 * Settles each open Question of a test Run that has an answer scripted by its Step, or, while nobody attends the Run,
 * a default, as time passes on a read; and each open decision whose settlement is due by `now`.
 */
export const settleScriptedQuestions = (test: TestRunEvents, now: number) => {
  for (const question of test.questions.values()) {
    if (question.settled) continue

    const settled = scriptedAnswer(test, question)

    if (settled === undefined) continue
    question.settled = true
    recordSettled(test, { ...question, missionId: question.request.pm?.missionId }, settled)
  }

  for (const opened of test.decisions.values()) {
    const { settlement } = opened

    if (opened.settled || settlement === undefined || (settlement.at ?? now) > now) continue
    opened.settled = true
    recordSettled(
      test,
      { questionId: opened.questionId, step: opened.asked.step, missionId: opened.asked.pm?.missionId },
      {
        status: settlement.by === 'person' ? 'answered' : 'defaulted',
        answer: settlement.answer,
        by: settlement.by
      }
    )
  }
}

/** When the next unanswered rule of a test Run's open decisions applies, if one will. */
export const nextDecisionDue = (test: TestRunEvents) => {
  const due = [...test.decisions.values()].flatMap(({ settled, settlement }) =>
    settled || settlement?.at === undefined ? [] : [settlement.at]
  )

  return due.length === 0 ? undefined : Math.min(...due)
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

        if (question !== undefined) {
          const withdrawn = !question.settled

          if (withdrawn) {
            question.settled = true
            recordSettled(
              test,
              { ...question, missionId: question.request.pm?.missionId },
              { status: 'no_longer_needed', closedBecause: 'withdrawn' }
            )
          }

          return { questionId, withdrawn }
        }

        const decision = test.decisions.get(questionId)

        if (decision !== undefined) {
          const withdrawn = !decision.settled

          if (withdrawn) {
            decision.settled = true
            recordSettled(
              test,
              { questionId: decision.questionId, step: decision.asked.step, missionId: decision.asked.pm?.missionId },
              { status: 'no_longer_needed', closedBecause: 'withdrawn' }
            )
          }

          return { questionId, withdrawn }
        }

        return { questionId, withdrawn: true }
      })
})

/**
 * Withdraws a Question this Run opened with `openQuestion` once its answer no longer matters, taking it out of its
 * addressee's Inbox and recording its `question.settled` as `no_longer_needed` with `withdrawn`. One that already
 * settled is left as it is; any other Question fails with `not_found`.
 */
export const withdrawQuestion = (name: string, questionId: string) => WithdrawQuestionStep.step(name, { questionId })

/** Whether the named Question was still open when withdrawn. */
export const AskWithdrawn = Schema.Struct({ name: Schema.String, withdrawn: Schema.Boolean })

export type AskWithdrawn = typeof AskWithdrawn.Type

export const WithdrawStep = defineStep({
  id: 'withdraw',
  kind: 'withdraw',
  capability: undefined,
  request: Schema.Struct({ name: Schema.String }),
  result: AskWithdrawn,
  doubleEachRun:
    shared =>
    ({ name }, step) =>
      Effect.gen(function* () {
        const test = shared(testRunEvents)
        const ask = test.asks.get(name)

        if (ask !== undefined) {
          if (ask.settled) return { name, withdrawn: false }
          ask.settled = true
          yield* ask.close()

          return { name, withdrawn: true }
        }

        const opened = [...test.questions.values()].find(question => question.step === name)

        if (opened !== undefined) {
          if (opened.settled) return { name, withdrawn: false }
          opened.settled = true
          recordSettled(test, opened, { status: 'no_longer_needed', closedBecause: 'withdrawn' })

          return { name, withdrawn: true }
        }

        const decision = [...test.decisions.values()].find(entry => entry.asked.step === name)

        if (decision !== undefined) {
          if (decision.settled) return { name, withdrawn: false }
          decision.settled = true
          recordSettled(
            test,
            { questionId: decision.questionId, step: decision.asked.step, missionId: decision.asked.pm?.missionId },
            { status: 'no_longer_needed', closedBecause: 'withdrawn' }
          )

          return { name, withdrawn: true }
        }

        return yield* new StepFailed({ step, code: 'not_found', reason: `Question "${name}" not found` })
      })
})

/**
 * Closes this Run's own open Question by its `ask` or `openQuestion` name with `closedBecause: 'withdrawn'`. An open
 * `ask` fails with `QuestionClosed`; an `openQuestion` emits `question.settled`. A Question of another Run is refused.
 */
export const withdraw = (name: string) => WithdrawStep.step(`withdraw:${name}`, { name })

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
  readonly pm?: PmQuestionRequest
} & (
  | { readonly options: readonly QuestionOption[]; readonly freeText?: never }
  | { readonly freeText: true; readonly options?: never }
) &
  (
    | { readonly recommended: string; readonly recommendationReason: string; readonly informationOnly?: never }
    | { readonly informationOnly: true; readonly recommendationReason: string; readonly recommended?: never }
  )

type WithPm = { readonly pm?: PmQuestionRequest }

const openDecision = (name: string, asked: AnyDecision & WithPm) =>
  takeStep(name, OpenQuestionStep.kind, OpenQuestionStep.capability, step =>
    Effect.gen(function* () {
      const questions = yield* questionsPolicy(undefined)

      return yield* namedActivity(
        Activity.make({
          name: OpenQuestionStep.journalName(step),
          success: OpenedQuestion,
          error: StepFailed,
          execute: Effect.gen(function* () {
            const base = yield* decisionAsked(step, asked, questions)

            return yield* (yield* LoopHost).openDecision({
              ...base,
              ...(asked.pm === undefined ? undefined : { pm: asked.pm })
            })
          })
        })
      )
    })
  )

const openPromptQuestion = (name: string, question: OpenQuestion) =>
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

type OpenQuestionEffect = Effect.Effect<
  OpenedQuestion,
  StepFailed | DuplicateStep | CapabilityDenied,
  Effect.Services<ReturnType<typeof openDecision>> | Effect.Services<ReturnType<typeof openPromptQuestion>>
>

/**
 * Opens a Question and returns its id at once, journaled by `name`, without waiting for its answer: the Run goes on
 * handling other Events. When it settles, answered, defaulted, or canceled with its Run, Kitman records a
 * `question.settled` correlated by the Run's id, which the Loop reads with `nextEvents`. It takes a decision as `ask`
 * does, whose settled `answer` is an option's id, a drafted option's, or its `answer` schema's JSON; or a `prompt` with
 * `options` or `freeText`.
 */
export function openQuestion<
  const Options extends readonly DecisionOption[],
  const Drafts extends DecisionDrafts | undefined = undefined
>(name: string, decision: OptionsDecision<Options, Drafts> & WithPm): OpenQuestionEffect
export function openQuestion<
  A,
  const Options extends readonly DecisionOption[] = readonly [],
  const Drafts extends DecisionDrafts | undefined = undefined
>(name: string, decision: StructuredDecision<A, Options, Drafts> & WithPm): OpenQuestionEffect
export function openQuestion(name: string, question: OpenQuestion): OpenQuestionEffect
export function openQuestion(name: string, question: OpenQuestion | (AnyDecision & WithPm)): OpenQuestionEffect {
  return 'question' in question ? openDecision(name, question) : openPromptQuestion(name, question)
}
