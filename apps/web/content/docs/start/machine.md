---
title: Set up your machine
description: One command turns your laptop, or a machine in the corner, into the place your agents work.
---

# Set up your machine

In the web, open **Set up your machine** and copy the command. Paste it into a terminal on Linux or macOS. SSH is fine too.

Got the CLI already?

```sh
kitman pair <pairing code>
```

The code works once, for 10 minutes. The web makes another whenever you ask.

## What it does

It asks nothing and opens no browser. It:

1. installs Bun, the `kitman` CLI and herdr-core, which runs your agents' terminals, where they're missing
2. signs this machine in
3. starts your personal **Runner** as a user service, so it's there after a restart
4. adds Kitman's MCP server to each coding agent it finds

## Your agents

A Runner uses the agents you already have, with your own logins. Log in to one, then restart the Runner.

| Agent       | Command  |
| ----------- | -------- |
| Claude Code | `claude` |
| Codex       | `codex`  |
| Pi          | `pi`     |
| Antigravity | `agy`    |

On Linux, sandboxed Claude Code needs `ANTHROPIC_API_KEY`, or a token from `claude setup-token` in `CLAUDE_CODE_OAUTH_TOKEN`, in the Runner's environment. Codex and Antigravity don't run in the default sandbox yet. [Runners](/docs/runner-operations#harnesses) has the details.

## Something off?

```sh
kitman runner doctor
```

It names each Runner here, the agents it found, and what the others lack.

To repair a machine or a checkout, run this in a repository. It fixes only what's missing:

```sh
kitman init
```
