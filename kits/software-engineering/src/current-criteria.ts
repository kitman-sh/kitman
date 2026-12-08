import { step, taskCriteria } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { implementer } from './agents'
import { CriterionAnswer } from './build-schemas'
import { numberedCases } from './out-of-scope'

/** Whether two reads of the Task's acceptance criteria list the same criteria, in the Task's own words. */
export const sameCriteria = (left: readonly string[], right: readonly string[]) => {
  const now = new Set(right)

  return new Set(left).size === now.size && left.every(criterion => now.has(criterion))
}

/** The implementer names a criterion in its words, which may differ from the Task's in case, spacing or a full stop. */
const wording = (text: string) => text.trim().replace(/\s+/gu, ' ').replace(/\.$/u, '').toLowerCase()

/** Whether `named` is one of `criteria`, as an implementer names it. */
export const isCriterionOf = (criteria: readonly string[], named: string) =>
  criteria.some(criterion => wording(criterion) === wording(named))

export class CurrentCriteria extends Schema.TaggedClass<CurrentCriteria>()('CurrentCriteria', {
  acceptanceCriteria: Schema.optional(Schema.Array(Schema.String))
}) {}

/** The Run's Task's acceptance criteria as it has them now, which a Loop may read again and again. */
export const currentCriteria = step('currentCriteria', {
  payload: {},
  success: CurrentCriteria,
  run: () => Effect.map(taskCriteria('read'), read => new CurrentCriteria(read))
})

export class Reanswered extends Schema.TaggedClass<Reanswered>()('Reanswered', {
  criteria: Schema.Array(CriterionAnswer)
}) {}

const Answers = Schema.Struct({ criteria: Schema.Array(CriterionAnswer) })

const reanswerPrompt = (criteria: readonly string[], cases: readonly string[]) =>
  [
    [
      "A person edited the Task's acceptance criteria during the Run. Answer each one the Task has now, in `criteria`, in its words below: met, with the test or file that shows it; after_merge, with why it can only be seen once merged; or not_met, with why. A criterion not listed here no longer counts, so leave it out. Change no code.",
      ...criteria.map(criterion => `- ${criterion}`)
    ].join('\n'),
    ...(cases.length === 0
      ? []
      : [
          [
            "A criterion that is not met only because it falls in one of the Task's numbered Out of scope cases is not_met, with `outOfScope` set to the case's number:",
            ...numberedCases(cases)
          ].join('\n')
        ])
  ].join('\n\n')

/** The implementer's answers to the Task's acceptance criteria as Kitman read them, none other counted. */
export const reanswered = step('reanswered', {
  payload: {
    criteria: Schema.Array(Schema.String).annotate({
      description: "The Task's acceptance criteria as it has them now."
    }),
    cases: Schema.Array(Schema.String).annotate({ description: "The Task's Out of scope list." })
  },
  success: Reanswered,
  run: ({ criteria, cases }) =>
    criteria.length === 0
      ? Effect.succeed(new Reanswered({ criteria: [] }))
      : Effect.map(
          implementer('reanswer', { prompt: reanswerPrompt(criteria, cases), output: Answers }),
          answers =>
            new Reanswered({ criteria: answers.criteria.filter(answer => isCriterionOf(criteria, answer.criterion)) })
        )
})
