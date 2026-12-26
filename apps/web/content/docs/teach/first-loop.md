---
title: Your first Loop
description: A Loop is plain TypeScript. An agent fixes, another reviews, you say yes.
---

# Your first Loop

## Get a Kit

```sh
kitman init --kit acme-kit
```

You get a Kit with an example Loop, its test, and a GitLab pipeline that deploys it.

## Write it

This one has an agent fix a ticket, another agent review it, and you decide:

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

- `run` is the Loop. It reads from top to bottom.
- Each `yield*` is a Step. Kitman remembers what a Step gave, so a Run that stops goes on from there.
- `output` is the shape an agent must answer in. Kitman checks it.
- `agents` says who does what. The names are [Agents](/docs/teach/agents).

A Loop counts once its Kit lists it:

```ts [kitman.config.ts]
import { defineKit } from '@kitman-sh/sdk/loop'
import secondOpinion from './loops/second-opinion'

export default defineKit({
  loops: [secondOpinion]
})
```

## Test it

No Kitman, no agent, no waiting. Say what each Step answers:

```ts [loops/second-opinion.test.ts]
import { expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { testLoop } from '@kitman-sh/sdk/loop'
import secondOpinion from './second-opinion'

test('merges when you say so', async () => {
  const run = await Effect.runPromise(
    testLoop(secondOpinion, {
      input: { ticket: 'ENG-142' },
      outputs: {
        fix: { summary: 'Guarded the empty list.' },
        review: { approve: true, why: 'Small, and tested.' }
      },
      answers: { approve: 'Merge' }
    })
  )

  expect(run.result).toEqual(Exit.succeed({ merge: true, summary: 'Guarded the empty list.' }))
})
```

```sh
bun test
```

## Try it

This runs your working tree on your own machine. Only you can start it.

```sh
kitman dev second-opinion "the empty list crash"
```

## Deploy it

See what would change, then do it:

```sh
kitman deploy --plan
```

```sh
kitman deploy
```

Now anyone in your Workspace can start it, on the web or in a terminal:

```sh
kitman run start second-opinion "the empty list crash"
```

## Start from one that works

Most Loops you'll want are nearly one that exists. Fork it, and replace one Step:

```sh
kitman loop fork tidy acme-tidy
```

## Then what?

::cards

- [Agents](/docs/teach/agents) House rules, models and fallbacks.
- [Publish a Kit](/docs/teach/publish) Share it with a Team, or everyone.
- [The SDK](/docs/reference/sdk) Every Step there is.

::
