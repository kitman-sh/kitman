---
title: Kits Guide
description: Deploying, installing, publishing and syncing Kits.
---

# Kits Guide

A Kit is what Kitman runs and what agents get: Loops, Agents and Schedules, plus a setup of skills, plugins, MCP servers and instructions. It is a repository whose `kitman.config.ts` exports `defineKit({ … })`. Kits change only at their source.

A Kit reaches the Workspace, a Team or one person in one of two ways, and a name is only ever one of them there:

- **Deployed** from its repository with `kitman deploy`, by hand or from CI through a Deploy Binding.
- **Installed** from npm with `kitman kit add <name>`. An install follows its Workspace's [release channel](#release-channel) unless pinned.

A Team's Tasks and Runs get the Kits of its Owner chain, nearest first: the Team's, then the Workspace's, then Kitman's shipped Kits.

## Starting a Kit

```sh
kitman init --kit acme-kit
```

This writes a `defineKit` project with an example Loop, its test and a GitLab pipeline that deploys the default branch. The example Loop defines two Steps and calls them in order, and its test scripts one of them, so `bun test` runs it with no Kitman and no agent.

A Loop is built of Steps. A Step you define with `step` has a payload, the results it ends in and the errors it fails with, and calls other Steps, such as an agent's work or a verification. A Loop calls its agents as functions: `agent` takes the Loop's own name for the agent, a key of its `agents`, which says which Agent does the work:

```ts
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

/** Runs the repository's checks at the Run's head. */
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
```

`kitman kit build` reads each Loop's outline from its source: every Step, branch, repeat and end, which the Loop's page and each Run's page draw. It fails when a Loop calls an agent by a literal name its `agents` does not declare. A name picked at run time, as `agent(seat)`, is checked when the Step runs, and fails it.

## Forking a shipped Loop

```sh
kitman loop fork tidy acme-tidy
```

This writes a Kit that depends on `@kitman-sh/software-engineering` and forks one of its Loops. A fork replaces one Step with a Layer and keeps every other Step, and `kitman loop fork` lists the Steps the Loop calls in the Kit's `kitman.config.ts`, so replacing another is a one-line change. This fork has Tidy's `tidied` Step keep out of generated code:

```ts
import { defineLoop } from '@kitman-sh/sdk/loop'
import { loops, steps } from '@kitman-sh/software-engineering'

const shippedTidied = steps.tidied.run.defaultValue()

export default defineLoop({
  ...loops.tidy,
  provide: steps.tidied.layer(payload =>
    shippedTidied({ ...payload, words: `${payload.words ?? 'Anywhere'}, outside the generated code` })
  )
})
```

A replacement takes the Step's payload and gives one of its results, so one of another shape does not typecheck. Deploy the fork to the Workspace or a Team, and its Loop replaces the installed one in that layer.

## Publishing to npm

Add `kitman kit build` to `prepack` in the Kit's `package.json`, and a `version`. A Kit that `kitman init --kit` made also has `"private": true`, which npm refuses to publish: take it out.

```json
{ "version": "1.0.0", "scripts": { "prepack": "kitman kit build" } }
```

`kitman kit build` writes the bundle, setup archives and declarations into `dist/kit` and names them in `package.json`'s `kitman` field, so `npm publish` ships the built Kit. There is no Kitman publish command. A package published without the build cannot be added.

## Listing, installing and removing

```sh
kitman kit list [--team <team>|--me]
kitman kit show <name>
kitman kit add <npm name> [--team <team>|--me]
kitman kit pin <name> <version>
kitman kit unpin <name>
kitman kit remove <name> [--yes]
```

`kitman kit list` shows each Kit with its version and how it got there: deployed from a repository, or installed from npm. `kitman kit remove` removes whichever the name is. A deployed Kit prints what removing it takes away and goes only with `--yes`, and needs the rights a deploy does.

### Release channel

An unpinned npm install follows its Workspace's release channel, the one its Runners follow:

- `stable`, the default: npm's `latest` dist-tag.
- `next`: the newer of npm's `next` and `latest` dist-tags, so a release candidate published under `next` reaches the install, and a stable release newer than it reaches it too.

Kitman asks npm for each channel's dist-tag about once a minute, once per Kit and channel, and moves every unpinned install behind it, whether or not its Workspace runs anything. Starting a Run asks npm nothing: it uses the install's version as it stands, so a Run started in the minute after a release may still run the one before. When npm does not answer, or a version is refused, `kitman kit show` gives the reason as the install's problem and the install stays where it is until a later check succeeds.

A pinned version always wins on either channel. Moving back from `next` to `stable` never downgrades an install: one on a version `next` brought stays on it until npm's `latest` names a newer release. Otherwise a `stable` install follows `latest` wherever it points, back to an older release too when the publisher retags it. A Workspace admin sets the channel in Settings → General → Release channel, or with `kitman workspace channel stable|next`.

In the web, Settings → Kits lists a Team's Kits and shows each deployed Kit's versions, the records it owns and edits made since.

## The Marketplace

The Marketplace lists references to Kits shared as git and npm packages. Adding one installs an npm Kit, or opens a merge request that extends the configuration repository with it.

## Your machine

`kitman sync` sets up this machine's Harnesses from your Kits: the Workspace's, your Teams' and your own, with the Kitman MCP server.
