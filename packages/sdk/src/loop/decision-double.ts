import { decisionAnswerProblem, defaultDecisionLimits, readDecision } from '@kitman/core/decision-question'
import { needsDecisionCode, needsDecisionReason } from '@kitman/core/needs-decision'
import { decodeAnswerSchema } from '@kitman/core/question-answer'
import { currentDate } from '@kitman/core/time'
import * as Effect from 'effect/Effect'
import type { TestRunEvents } from './child-runs'
import { type DecisionAsked, StepFailed } from './steps'

/** How a decision settles in a test Run: who takes which answer, and when, at once when left out. */
export type DecisionSettlement = {
  readonly answer: string
  readonly by: 'person' | 'auto' | 'unanswered'
  readonly at?: number
}

/** A decision a test Run opened with `openQuestion`. */
export type DecisionOpenedInTest = {
  readonly questionId: string
  readonly asked: DecisionAsked
  /** None while it waits for an answer nobody scripted. */
  readonly settlement?: DecisionSettlement
  settled: boolean
}

type TestDecider = Pick<TestRunEvents, 'answers' | 'attended' | 'fullAuto' | 'scriptProblems'>

const autoOption = ({ decision, humanOnly }: DecisionAsked, test: TestDecider) =>
  !test.fullAuto || humanOnly === true
    ? undefined
    : (decision.auto ?? (test.attended ? undefined : decision.unattendedAuto))

/**
 * Opens a decision as Kitman does in a Workspace with the default limits, refusing what Kitman refuses but for the
 * records it names, and says how it settles; undefined while it waits.
 */
export const decideInTest = (test: TestDecider, asked: DecisionAsked) =>
  Effect.gen(function* () {
    const { step } = asked

    if (asked.questions === 'refuse')
      return yield* new StepFailed({ step, reason: needsDecisionReason(asked.prompt), code: needsDecisionCode })

    const read = readDecision(asked.decision, {
      limits: defaultDecisionLimits,
      now: yield* currentDate,
      humanOnly: asked.humanOnly === true,
      ...(asked.pm === undefined ? undefined : { pmKind: asked.pm.kind })
    })

    if ('rule' in read) return yield* new StepFailed({ step, reason: read.problem, code: read.rule })

    const { options, answerSchema, unanswered } = read.decision
    const scripted = test.answers[step]

    if (scripted !== undefined) {
      const schema = answerSchema === undefined ? undefined : decodeAnswerSchema(answerSchema)

      const problem = decisionAnswerProblem(
        {
          optionIds: (options ?? []).map(option => option.id),
          ...(schema !== undefined && 'schema' in schema ? { answerSchema: schema.schema } : undefined)
        },
        scripted
      )

      if (problem === undefined) return { answer: scripted, by: 'person' } satisfies DecisionSettlement

      const reason = `testLoop's answers script "${scripted}" for "${step}". ${problem}`
      test.scriptProblems.push(reason)

      return yield* new StepFailed({ step, reason })
    }

    const auto = autoOption(asked, test)

    if (auto !== undefined) return { answer: auto, by: 'auto' } satisfies DecisionSettlement

    return unanswered !== undefined && 'applies' in unanswered
      ? ({ answer: unanswered.applies, by: 'unanswered', at: Date.parse(unanswered.on) } satisfies DecisionSettlement)
      : undefined
  })
