---
title: Scope a Task
description: How to scope a Task, so an agent can build it in one session and a review of it ends.
---

# Scope a Task

Read this before you create a Task or write a plan's ticket.

## One Promise per Task

- Give a Task one Promise: one sentence that says what is true once it is done. Write it in the Task's `promise`. Two Promises are two Tasks.
- Every Acceptance Criterion serves the Task's Promise. One that serves another Promise belongs to another Task.
- A Promise is open-ended when it covers cases nobody can list, such as every path, any input or all source code. Reviews of it keep finding one more case. Split it into a first Task with a bounded case, whose cases you list, and later Tasks that each widen it.
- Size a Task to fit one agent session under 200k tokens of context, from reading the code to a verified change. Split one that does not fit.

## One Domain per Task

- Keep each Task within one primary domain: `frontend`, `design`, `backend`, `devops`, or `performance`.
- Agents produce far higher quality, long-term architecture when working within a small, single-domain scope than when bundling full-stack changes into one Task. A bounded domain lets Kitman route the strongest model for that domain from Step 1 and lets the implementer invest in clean abstractions, edge cases, and tests instead of rushing across layers.
- Split cross-domain work along clean contract seams (for example, an API or schema contract in a `backend` Task, followed by a `frontend` Task consuming it) and connect them with `blockedBy`.
- Set `domain` on every ticket and Task whose work belongs to a clear primary domain.

## What to write

- **Decisions:** make every design decision yourself, or ask the person. Leave none to the implementer.
- **Domain:** set `domain` (`frontend`, `design`, `backend`, `devops`, or `performance`) so the right model and skills are chosen from the start.
- **Paths (optional):** list up to 100 literal repository-relative file paths (`paths`) the ticket expects to change or create. Leave out leading `/`, `..` segments, trailing `/`, and glob characters (`*`, `?`, `[`, `]`, `{`, `}`). Kitman stores them on the Task as `plannedPaths` to populate `work.paths.planned` for [conditional routing](/docs/choose-and-measure-models/route#planned-file-paths-from-plans).
- **Interfaces:** name the operations, types, settings or pages the Task adds or changes, and how each behaves.
- **Cases:** list the cases it handles, with the failures, and what happens in each.
- **Tests:** name what a test must show, and where the tests go. Make each Acceptance Criterion something a reviewer can check against the change.
- **Where to start:** name the modules, documents and decisions to read first.
- **Out of scope:** list the cases the Task does not handle. When the Promise is open-ended, list them in `outOfScope`.
- **Blockers:** name the Tasks whose code it needs, and relate them as blockers.

Write no code and no line numbers: both are out of date before the Task is built. Name things by what they are called.

## Two or more related Tasks

Start the **File Tasks** Loop instead of creating related Tasks one by one. It checks the tickets with a plan review, then makes a Task of each ticket and relates their blockers, so none is picked up before the Tasks it needs. In Code Mode:

```js
await kitman.runs.start({
  workspaceId,
  teamId,
  loop: 'file-tasks',
  input: {
    tickets: [
      {
        key: 'first',
        title: '…',
        body: '…',
        promise: '…',
        domain: 'backend',
        paths: ['apps/api/src/routes/example.ts'],
        outOfScope: ['…'],
        acceptanceCriteria: ['…'],
        blockedBy: []
      },
      {
        key: 'wider',
        title: '…',
        body: '…',
        promise: '…',
        domain: 'frontend',
        outOfScope: ['…'],
        acceptanceCriteria: ['…'],
        blockedBy: ['first']
      }
    ]
  }
})
```

From a terminal, pass the same Input to `kitman run start file-tasks --input '<json>'`. Add `missionId` to the Input to file them in a Mission, and `repoBindingId` when they change another repository than the Team's default: the review reads it, and each Task is filed for it. A ticket that changes another repository than that names its own `repoBindingId`. Each ticket needs a `promise` and an `outOfScope` list, which may be empty.

When the plan review has concerns, File Tasks files none of the tickets. The Run completes with an Output whose `concerns` each name a `ticket` and what is wrong with it. Revise the tickets and start File Tasks again with all of them. With no concerns, `concerns` is empty and `tasks` gives each ticket's Task, which records that plan review passed it.

In a Plan Run, write the tickets in the plan: Plan files them.
