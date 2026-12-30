---
title: Set up your machine
description: One command turns your laptop, or a machine in the corner, into the place your agents work.
---

# Set up your machine

Kitman shows you a command while you set up. Later it's under **Runners → Pair a machine**. Paste it into a terminal on Linux or macOS. SSH is fine too.

Got the CLI already? Name your Kitman's API:

```sh
kitman pair <pairing code> --api-url http://localhost:3002
```

The code works once, for 10 minutes. The web makes another whenever you ask.

On a Linux machine with KVM, switch on **Run work in virtual machines (new)** to add `--vm`: its work then runs in [virtual machines](/docs/cli#join-a-machine-for-virtual-machines).

> [!NOTE]
> **Another machine than the one Kitman runs on?** It can't reach `localhost`. Put Kitman [on a server](/docs/run/self-hosting#on-a-server) first.

## What it does

It asks nothing and opens no browser. It:

1. installs Bun, the `kitman` CLI and herdr-core, which runs your agents' terminals, where they're missing
2. signs this machine in
3. starts your personal **Runner** as a user service, so it's there after a restart
4. adds Kitman's MCP server to each coding agent it finds

## Your agents

A Runner uses the agents you already have, with your own logins.

| Agent       | Command  |
| ----------- | -------- |
| Claude Code | `claude` |
| Codex       | `codex`  |
| Pi          | `pi`     |
| Antigravity | `agy`    |

Logged in to a new one? Restart the Runner, and it finds it:

```sh
kitman runner restart <runner>
```

Codex and Antigravity don't run in the default [sandbox](/docs/run/sandbox) yet. [Runners](/docs/runner-operations#harnesses) has the details.

## On Linux

Two more things. The sandbox needs these packages, whatever your distribution calls them:

```sh
sudo apt install bubblewrap socat ripgrep
```

And it hides your Claude login, so give Claude Code a token of its own:

```sh
claude setup-token
```

```sh
systemctl --user edit kitman-runner-<runner id>
```

Add these two lines, then restart the Runner:

```ini
[Service]
Environment=CLAUDE_CODE_OAUTH_TOKEN=<the token>
```

An API key works the same way, as `ANTHROPIC_API_KEY`.

## On a Mac

The sandbox needs one package. Your Claude login works as it is.

```sh
brew install ripgrep
```

## Something off?

```sh
kitman runner doctor
```

It names each Runner here with its id, the agents it found, and what the others lack.

To repair a machine or a checkout, run this in a repository. It fixes only what's missing:

```sh
kitman init
```
