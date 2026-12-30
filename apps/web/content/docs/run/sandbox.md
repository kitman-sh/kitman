---
title: Sandbox
description: What an agent can reach on your machine, and what it can't.
---

# Sandbox

Agents run in a sandbox from the start. You don't turn it on.

## What it stops

An agent, and the code it writes, can't read:

- your SSH keys and GPG keys
- your Kitman login and registry tokens
- your browser profiles
- tokens you exported in your shell
- what other agents said and did

Your home directory is hidden, apart from the tools on its path and the agent's own login.

## What it can reach

- Kitman, for its own Step
- its model provider
- package registries
- the repository's git host
- the hosts you allow

Work in a virtual machine also reaches what common projects install from: see [the list](/docs/runner-operations#what-a-virtual-machine-reaches), or run `kitman network-host list --defaults`.

> [!WARNING]
> An agent can use its own login. If you give the Runner a Claude token from `claude setup-token`, the agent can read it. An `ANTHROPIC_API_KEY` it can use, but not read. On a Mac, Claude Code signs in from your Keychain, and the agent can reach that login.

## Allow a host

For one Team, by a person:

```sh
kitman network-host add docs.example.com --team <team>
```

Or in the repository, reviewed like any change: `network: ['docs.example.com']` in its [`kitman.config.ts`](/docs/reference/config).

In a virtual machine, a program that asks for another host over HTTP or HTTPS gets a `403` that names the host, says whether it is not listed or who blocks it, and where a person can allow it. A check's output names each such host too.

An agent in a virtual machine can ask for the host itself, and works on while it waits. You get a Question in your Inbox and on its Run's page, with the host, the Step and the agent's reason in its own words. The Run goes on showing as working. **This Run** is already chosen, so **Allow** opens the host for that Run alone:

| Answer         | Who may give it                                               |
| -------------- | ------------------------------------------------------------- |
| This Run       | Whoever may answer the Run's Questions                        |
| This Team      | Of those, a member of the Team, or a Workspace owner or admin |
| This Workspace | Of those, a Workspace owner or admin                          |
| Refuse         | Whoever may answer the Run's Questions                        |

A level you may not give is shown, with who may. This repository is shown too, but takes a ChangeRequest that adds the host to its `kitman.config.ts`.

Only a person can answer, in a full-auto Team too. The host opens within seconds, and Kitman tells the agent. A host you refuse isn't asked for again in that Run. The Run's page lists the hosts allowed for it, with who allowed each.

## Block one

Blocks win over everything:

```sh
kitman network-host block example.com --workspace
```

Web search, too:

```sh
kitman policy block webSearch --workspace
```

And signing agents in with a subscription, which leaves them only API keys:

```sh
kitman policy block subscriptions --workspace
```

## Which sandbox

| Name     | What it is                                                          |
| -------- | ------------------------------------------------------------------- |
| `srt`    | The default. The operating system's own sandbox, on Linux and macOS |
| `docker` | A container for each Step                                           |
| `host`   | None. An agent can do anything you can, as you                      |

```sh
kitman runner settings <runner> --sandbox docker
```

Nobody can switch your sandbox off from the web. That takes a setting on your own machine.

## What doesn't fit yet

- Codex and Antigravity don't run in `srt`. Antigravity only runs on `host`.
- Tests that need Docker or a database on your machine can't reach them. A Postgres is [one line of config](/docs/reference/config#a-database-for-tests).

More in [the sandbox, in full](/docs/runner-operations#the-sandbox).
