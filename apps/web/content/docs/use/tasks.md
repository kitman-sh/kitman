---
title: Tasks
description: Write what you want. Hand it to an agent, or do it yourself.
---

# Tasks

A title is enough. The rest helps an agent get it right the first time.

::ways

#web

Press **C**, or **New task** in a Team.

#terminal

Starting a Loop from words makes the Task for you:

```sh
kitman run start build "add SSO to the admin app"
```

#agent

> Make a Kitman Task: add SSO to the admin app.

::

## A good Task

- **One Promise.** One sentence that's true once the Task is done.
- **Acceptance criteria.** Reviews hold the work to each one.
- **Out of scope.** What it should leave alone.
- **One sitting.** Small enough for one agent session. Split the rest.

The [scoping guide](/docs/scope-tasks) is short, and agents read it too.

## Hand it over

::ways

#web

Move it to **Ready for agents**, or press **Start run**.

#terminal

```sh
kitman run start build ENG-142
```

#agent

> Start a Kitman Build for ENG-142.

::

Its Task Type picks the Loop: Build for a Feature or Bug, Research for an Investigation. The Task then moves by itself, from In Progress to In Review to Done.

## Order matters

Make a Task **block** another, in any Team. Agents wait for what's before them. In a hurry?

```sh
kitman run start build ENG-143 --override-blockers
```

## With others

Invite teammates under **Settings → Members**. Everyone in the Workspace sees every Team and can join it, except a private one. That's for its members only.

Configure semantic search under **Settings → Finding related work** (it starts at `none` on every install). Tasks show a **Possibly the same work** section for duplicate suggestions; see [Finding related work](/docs/finding-related-work) and the opt-in [Dedupe Loop](/docs/loops/dedupe).

## From the keyboard

| Key | Does            |
| --- | --------------- |
| `C` | New Task        |
| `S` | State           |
| `P` | Priority        |
| `A` | Assignee        |
| `L` | Labels          |
| `R` | Start a Run     |
| `?` | Every other key |

Everything else is in [every detail about Tasks](/docs/task-composition).
