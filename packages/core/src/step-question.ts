import * as Schema from 'effect/Schema'
import { Id } from './common'
import {
  decisionConsistencyRefusal,
  DecisionOption,
  DecisionRecommendation,
  kindsAPersonSettles,
  PmQuestionKind,
  QuestionBlock,
  UnansweredRule,
  type DecisionDeclaration,
  type DecisionRefusal
} from './decision-question'
import { AnswerSchemaJson } from './question-answer'
import type { JsonObject } from './runtime-type'

/** What an agent's `ask` takes in the decision schema. */
export const StepDecisionAsk = Schema.Struct({
  question: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_000)),
  options: Schema.optionalKey(Schema.Array(DecisionOption)),
  recommendation: DecisionRecommendation,
  body: Schema.optionalKey(Schema.Array(QuestionBlock)),
  unanswered: Schema.optionalKey(UnansweredRule),
  kind: Schema.optionalKey(PmQuestionKind),
  holds: Schema.optionalKey(Schema.Array(Id).check(Schema.isUnique())),
  answerSchema: Schema.optionalKey(AnswerSchemaJson),
  humanOnly: Schema.optionalKey(Schema.Boolean),
  /** Unbounded here: a criterion is as long as the Task's, and Kitman measures a title itself. */
  split: Schema.optionalKey(
    Schema.Array(Schema.Struct({ title: Schema.String, promise: Schema.String, criteria: Schema.Array(Schema.String) }))
  )
})

export type StepDecisionAsk = (typeof StepDecisionAsk)['Type']

/** Whether full auto may settle the ask at once: nobody else must, and it declares nothing about going unanswered. */
export const stepDecisionLeftToAuto = (ask: StepDecisionAsk, humanOnly: boolean) =>
  ask.unanswered === undefined && !humanOnly && (ask.kind === undefined || !kindsAPersonSettles.includes(ask.kind))

/** The decision an agent's ask opens; full auto takes its recommended option in a Run nobody attends. */
export const stepDecision = (ask: StepDecisionAsk, humanOnly: boolean): DecisionDeclaration => ({
  recommendation: ask.recommendation,
  ...(ask.options === undefined ? undefined : { options: ask.options }),
  ...(ask.body === undefined ? undefined : { blocks: ask.body }),
  ...(ask.unanswered === undefined ? undefined : { unanswered: ask.unanswered }),
  ...(ask.kind === undefined ? undefined : { kind: ask.kind }),
  ...(ask.holds === undefined ? undefined : { holds: ask.holds }),
  ...(ask.answerSchema === undefined ? undefined : { answerSchema: ask.answerSchema }),
  ...('option' in ask.recommendation && stepDecisionLeftToAuto(ask, humanOnly)
    ? { unattendedAuto: ask.recommendation.option }
    : undefined)
})

/** The old shape's own fields, none of which an ask in the decision schema sets. */
const oldFields = ['prompt', 'recommended', 'recommendationReason', 'informationOnly'] as const

const decodeAsk = Schema.decodeUnknownResult(StepDecisionAsk)

/** Reads the arguments of an agent's `ask`, or the first rule they break that needs nothing but them to check. */
export const readStepDecisionAsk = (args: JsonObject): { readonly ask: StepDecisionAsk } | DecisionRefusal => {
  const old = oldFields.filter(field => args[field] !== undefined)

  if (old.length > 0)
    return {
      rule: 'decision_shape',
      problem: `An ask with \`question\` does not take ${old.join(', ')}: say what you recommend in \`recommendation\``
    }

  if (args.options === undefined && args.answerSchema === undefined)
    return { rule: 'decision_no_answer', problem: 'A decision has options, an answer schema, or both' }

  const decoded = decodeAsk(args)

  if (decoded._tag === 'Failure')
    return { rule: 'decision_shape', problem: `The decision is not one Kitman reads: ${String(decoded.failure)}` }

  return decisionConsistencyRefusal(stepDecision(decoded.success, false)) ?? { ask: decoded.success }
}
