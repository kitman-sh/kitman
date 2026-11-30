import * as Effect from 'effect/Effect'
import * as Predicate from 'effect/Predicate'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import { defineLoop } from '@kitman-sh/sdk/loop'
import { checked, fixed } from './fix'

export default defineLoop({
  id: 'fix-until-green',
  title: 'Fix until green',
  input: Schema.Struct({ ticket: Schema.String.annotate({ description: 'The ticket to fix.' }) }),
  output: Schema.Struct({ status: Schema.Literals(['fixed', 'red']), revision: Schema.optional(Schema.String) }),
  agents: { implementer: 'implementer' },
  checkout: 'write',
  capabilities: ['agent_work', 'verify'],
  run: ({ ticket }) =>
    // #region retry
    Effect.gen(function* () {
      yield* fixed({ ticket })

      return yield* checked({})
    }).pipe(
      Effect.retry({ schedule: Schedule.recurs(2), while: Predicate.isTagged('ChecksFailed') }),
      Effect.map(({ revision }) => ({ status: 'fixed' as const, revision })),
      Effect.catchTags({
        ChecksFailed: () => Effect.succeed({ status: 'red' as const }),
        CannotFix: () => Effect.succeed({ status: 'red' as const })
      })
    )
  // #endregion
})
