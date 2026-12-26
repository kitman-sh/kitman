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

It acts for you, but it isn't you. It can't approve a pull request, open the network, turn on full auto or turn on a PM. Those take a person.
