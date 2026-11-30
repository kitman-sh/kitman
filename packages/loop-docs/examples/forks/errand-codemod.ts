// #region fork
import * as Effect from 'effect/Effect'
import { Done, done, loops } from '@kitman-sh/software-engineering'
import { agent, defineLoop } from '@kitman-sh/sdk/loop'
import * as Schema from 'effect/Schema'

const implementer = agent('implementer')

const codemod = ({ words }: { readonly words: string }) =>
  Effect.map(
    implementer('codemod', {
      prompt: `Write and run a codemod that does this: ${words}`,
      output: Schema.Struct({ summary: Schema.String, changed: Schema.Boolean })
    }),
    ran => new Done(ran)
  )

export default defineLoop({ ...loops.errand, provide: done.layer(codemod) })
// #endregion
