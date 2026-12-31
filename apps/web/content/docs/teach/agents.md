---
title: Agents
description: An Agent is a role. Give it house rules, a model, and someone to call when it's out.
---

# Agents

Kitman ships a few: `implementer`, `reviewer`, `planner`, `plan-reviewer`, `investigator`, `releaser` and `judge`. A Loop asks for a role. You decide who plays it.

```sh
kitman agent list
```

## House rules

Extend an Agent in a Kit. This adds one section to what the reviewer is told:

```ts
import { defineKit } from '@kitman-sh/sdk/loop'

export default defineKit({
  agents: {
    reviewer: {
      extends: 'reviewer',
      instructions: `## House rules
Never approve a migration that edits a released one.`,
      effort: 'high'
    }
  }
})
```

You only name what changes. Everything else stays, also when the shipped Agent gets better.

## Pick who does it

Name the harness, and who's next when a machine doesn't have it:

```ts
import { defineKit } from '@kitman-sh/sdk/loop'

export default defineKit({
  agents: {
    reviewer: {
      extends: 'reviewer',
      harness: 'claude',
      effort: 'high',
      fallbacks: [
        { harness: 'codex', model: 'gpt-5.5' },
        { harness: 'pi', effort: 'medium' }
      ]
    }
  }
})
```

Name nothing, and Kitman picks a model for the role from the ones your Workspace allows. See its choices, or change them under **Settings → Model routing**:

```sh
kitman routing
```

`fallbacks` are Kit candidates a rule can replace, and `defineKit` declarations keep working.

## Skills

A Kit can carry skills. Kitman puts them on the machine of whoever runs the agent, and in your own coding agent too:

```sh
kitman sync
```

More in [Agents and effort](/docs/loop-operations#agents-and-effort). To override Agents with Model Profiles and unconditional Agent Rules without editing a Kit, see [Choose and measure models: Override](/docs/choose-and-measure-models/override). To inspect why a Step picked its model, track Review finding fates, and measure Agent performance, see [Choose and measure models: See](/docs/choose-and-measure-models/see).
