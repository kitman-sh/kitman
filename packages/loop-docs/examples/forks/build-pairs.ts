// #region fork
import { Implemented, loops, steps } from '@kitman-sh/software-engineering'
import { agent, defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import * as Struct from 'effect/Struct'

const implementer = agent('implementer')

const Change = Schema.Struct(Struct.pick(Implemented.fields, ['title', 'summary', 'claims', 'criteria']))

const pairs = () =>
  Effect.gen(function* () {
    const change = yield* implementer('pair', {
      prompt:
        'Build the Task your brief describes, test-first. Answer each of its acceptance criteria in `criteria`: met, with the test that shows it, after_merge or not_met, with why. Give none when it has none.',
      output: Change
    })

    return new Implemented(change)
  })

export default defineLoop({ ...loops.build, provide: steps.implemented.layer(pairs) })
// #endregion
