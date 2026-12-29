---
title: MCP
description: Kitman inside your coding agent. It starts Runs, answers Questions and reads Tasks for you.
---

# MCP

Pairing a machine sets it up in every coding agent it finds. Missing in one? Do it again:

```sh
kitman sync --harness codex
```

For any other client, this is the server:

```json
{ "mcpServers": { "kitman": { "command": "kitman", "args": ["mcp", "run"] } } }
```

## Just ask

> Start a Kitman Build for ENG-142 and tell me when it needs me.

> What's stuck in the API Team?

> Turn this plan into Kitman Tasks, in the right order.

## Its tools

| Tool       | What it does                                                        |
| ---------- | ------------------------------------------------------------------- |
| `execute`  | Runs a little JavaScript with everything Kitman can do as functions |
| `wait_run` | Waits until a Run needs you, or is done                             |
| `skills`   | Explains how to work with Kitman                                    |
| `resume`   | Goes on after an approval                                           |

One call can do a lot, so it costs few tokens:

```js
const tasks = await kitman.teamTasks.list({})
if (tasks.ok) return tasks.data.items.map(task => task.title)
```

## What it can't

It acts for you, but it isn't you. It can't approve a pull request, answer a Question only a person may answer, open the network, turn on full auto, enter a repository's token, pair a machine or delete a Workspace. Those take you, signed in as yourself.

## What it may decide for you

Some decisions are yours to make, but not yours to click. Tell the agent you signed in what you decided, and it can carry these out:

- accept or reject a Mission Proposal
- turn a PM on or off, and ask a Vision's PM to shape
- add, change or remove a Vision's measures
- give, change or end a Mission's delivery grant, which lets its PM merge, tag or deploy without asking

You must have asked for it in that conversation. The agent sends what you said, in your own words, as `personsWords`:

```js
await kitman.proposals.approve({
  proposalId,
  input: { revisionId, personsWords: 'Accept it for me' }
})
```

Without your words Kitman refuses the call and says what to send. It also refuses what you couldn't decide yourself, and every other agent: one in a Run's Step, a PM, a Loop or an autonomous one.

Kitman can't check that you said it. It takes the word of an agent you signed in. So each of these is kept with your words, the agent and its session, and shown as "Ada, through Claude Code" under **Settings → Audit log**. You see your own there. A Workspace admin sees everyone's, except about a private Vision or Mission they aren't a member of, or one that has been deleted.
