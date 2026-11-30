// #region fork
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { agent, defineLoop } from '@kitman-sh/sdk/loop'
import fix, { Fixed, fixed } from '../loops/fix'

const implementer = agent('implementer')

const withCodemod = ({ ticket }: { readonly ticket: string }) =>
  Effect.map(
    implementer('codemod', {
      prompt: `Write and run a codemod that fixes ${ticket}.`,
      output: Schema.Struct({ summary: Schema.String })
    }),
    ({ summary }) => new Fixed({ summary })
  )

export default defineLoop({ ...fix, id: 'fix-with-codemod', provide: fixed.layer(withCodemod) })
// #endregion
