---
title: Publish a Kit
description: Deploy it to your Workspace, or put it on npm for everyone.
---

# Publish a Kit

A Kit is a package of Loops, Agents, skills and Schedules. This is a whole one:

```ts [kitman.config.ts]
import { defineKit } from '@kitman-sh/sdk/loop'
import secondOpinion from './loops/second-opinion'

export default defineKit({
  loops: [secondOpinion],
  schedules: {
    monday: {
      name: 'Monday fix',
      loop: 'second-opinion',
      input: { ticket: 'the oldest open bug' },
      rule: { frequency: 'weekly', daysOfWeek: [1], hour: 9, minute: 0 },
      timezone: 'Europe/London'
    }
  }
})
```

## To your Workspace

```sh
kitman deploy
```

One Team only? Add `--team`:

```sh
kitman deploy --team API
```

## From CI

Trust one branch once. After that, every merge deploys, with no stored secret:

```sh
kitman deploy bind --branch main
```

`kitman init --kit` writes the pipeline for GitLab. On GitHub, copy [this workflow](https://github.com/kitman-sh/kitman/blob/master/docs/loops/ci.md#github-actions).

## To npm

A new Kit is private. Take out `"private": true`, give it a version, and build it before it's packed:

```json [package.json]
{
  "version": "1.0.0",
  "scripts": { "prepack": "kitman kit build" }
}
```

Then publish like any package:

```sh
npm publish
```

## Get one

```sh
kitman kit add @acme/kitman-kit
```

It follows new versions by itself. Pin it when you'd rather not:

```sh
kitman kit pin @acme/kitman-kit 1.4.0
```

> [!TIP]
> **Want it listed?** [The Kits page](https://kitman.sh/kits) is [a file on GitHub](https://github.com/kitman-sh/kitman/blob/master/apps/site/content/kits.json). Open a pull request with yours.

More in [the full Kits guide](/docs/kits).
