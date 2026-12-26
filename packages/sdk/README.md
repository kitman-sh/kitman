<a href="https://kitman.sh"><img alt="Kitman" src="https://kitman.sh/brand/kitman-logo.svg" width="220"></a>

# @kitman-sh/sdk

Teach [Kitman](https://kitman.sh) a new trick. A Loop is plain TypeScript: an agent fixes, another reviews, you say yes.

Start a Kit, with an example Loop and its test:

```sh
kitman init --kit acme-kit
```

Write one:

```ts [loops/second-opinion.ts]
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
```

Then `kitman deploy`, and anyone in your Workspace can start it.

- [Your first Loop](https://kitman.sh/docs/teach/first-loop)
- [Agents](https://kitman.sh/docs/teach/agents)
- [Every Step there is](https://kitman.sh/docs/reference/sdk)
- [Set up a repository with `kitman.config.ts`](https://kitman.sh/docs/reference/config)

Source-available under the [O'Saasy License](https://github.com/kitman-sh/kitman/blob/master/LICENSE.md).
