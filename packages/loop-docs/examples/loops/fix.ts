// #region fix
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { agent, defineLoop, step, verify } from '@kitman-sh/sdk/loop'

const implementer = agent('implementer')

export class Fixed extends Schema.TaggedClass<Fixed>()('Fixed', { summary: Schema.String }) {}

export class CannotFix extends Schema.TaggedError<CannotFix>()('CannotFix', { reason: Schema.String }) {}

const FixAnswer = Schema.Struct({ fixed: Schema.Boolean, summary: Schema.String })

/** An agent fixes the ticket on the Run's branch, or says why it cannot. */
export const fixed = step('fixed', {
  payload: { ticket: Schema.String.annotate({ description: 'The ticket to fix.' }) },
  success: Fixed,
  error: CannotFix,
  run: ({ ticket }) =>
    Effect.gen(function* () {
      const answer = yield* implementer('fix', { prompt: `Fix ${ticket}.`, output: FixAnswer })

      return answer.fixed ? new Fixed({ summary: answer.summary }) : yield* new CannotFix({ reason: answer.summary })
    })
})

export class Passed extends Schema.TaggedClass<Passed>()('Passed', { revision: Schema.String }) {}

export class ChecksFailed extends Schema.TaggedError<ChecksFailed>()('ChecksFailed', {
  failed: Schema.Array(Schema.String)
}) {}

/** Runs the repository's approved checks at the Run's head. */
export const checked = step('checked', {
  payload: {},
  success: Passed,
  error: ChecksFailed,
  run: () =>
    Effect.gen(function* () {
      const evidence = yield* verify('checks', {})
      const failed = evidence.checks.filter(check => check.status === 'failed').map(check => check.name)

      return evidence.passed ? new Passed({ revision: evidence.revision }) : yield* new ChecksFailed({ failed })
    })
})

export default defineLoop({
  id: 'fix',
  title: 'Fix',
  input: Schema.Struct({ ticket: Schema.String.annotate({ description: 'The ticket to fix.' }) }),
  output: Schema.Struct({
    status: Schema.Literals(['fixed', 'not_fixed', 'red']),
    summary: Schema.String.annotate({ description: 'What changed, or why nothing did.' })
  }),
  agents: { implementer: 'implementer' },
  checkout: 'write',
  capabilities: ['agent_work', 'verify'],
  run: ({ ticket }) =>
    Effect.gen(function* () {
      const { summary } = yield* fixed({ ticket })
      const { revision } = yield* checked({})

      return { status: 'fixed' as const, summary: `${summary} Checks passed at ${revision}.` }
    }).pipe(
      Effect.catchTags({
        CannotFix: ({ reason }) => Effect.succeed({ status: 'not_fixed' as const, summary: reason }),
        ChecksFailed: ({ failed }) =>
          Effect.succeed({ status: 'red' as const, summary: `Failed: ${failed.join(', ')}` })
      })
    ),
  // A build runs each check twice, the second time replaying the first from its journal.
  checks: [
    {
      name: 'fixes',
      script: {
        input: { ticket: 'KIT-1' },
        outputs: { 'fixed/fix': { fixed: true, summary: 'Guarded the empty list.' } }
      }
    }
  ]
})
// #endregion
