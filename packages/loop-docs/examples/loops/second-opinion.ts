// #region loop
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { agent, ask, defineLoop } from '@kitman-sh/sdk/loop'

const implementer = agent('implementer')

const reviewer = agent('reviewer')

export default defineLoop({
  id: 'second-opinion',
  title: 'Second opinion',
  input: Schema.Struct({ ticket: Schema.String }),
  output: Schema.Struct({ merge: Schema.Boolean, summary: Schema.String }),
  agents: { implementer: 'implementer', reviewer: 'reviewer' },
  checkout: 'write',
  capabilities: ['agent_work', 'ask'],
  run: ({ ticket }) =>
    Effect.gen(function* () {
      const { summary } = yield* implementer('fix', {
        prompt: `Fix ${ticket}.`,
        output: Schema.Struct({ summary: Schema.String })
      })

      const verdict = yield* reviewer('review', {
        prompt: `Review the change on this branch: ${summary}`,
        output: Schema.Struct({ approve: Schema.Boolean, why: Schema.String })
      })

      const answer = yield* ask('approve', {
        prompt: 'Merge it?',
        options: ['Merge', 'Wait'],
        recommended: verdict.approve ? 'Merge' : 'Wait',
        recommendationReason: verdict.why
      })

      return { merge: answer === 'Merge', summary }
    })
})
// #endregion
