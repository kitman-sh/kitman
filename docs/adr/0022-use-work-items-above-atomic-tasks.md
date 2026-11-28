# ADR-0022: Use Work Items Above Atomic Tasks

## Status

Superseded by ADR-0023

## Superseded Rationale

This direction adds a second canonical work model above Tasks. It conflicts with ADR-0008's Task-centered public model and does not satisfy the stronger platform requirement that work can be projected across teams and Projects without copying, attaching, or manually syncing board-local cards.

ADR-0023 replaces Work Items with composable Task primitives: TaskPlacement, TaskRelation, TaskProfile, TaskView, Loops, and LoopSteps.

## Date

2026-06-20

## Context

Kitman Tasks are the smallest operational unit in the system. Agents claim tasks, assemble context, record session updates, create delivery artifacts, and move tasks through execution states.

Humans still need an overview of larger work such as bugs, features, epics, and cross-project initiatives. Linear's model is a useful reference: small executable issues roll up into projects, milestones, and initiatives, while relationships such as blocking remain distinct from containment.

The first draft added `epic` to `Task.type` and stored task-to-task composition edges. That was simple, but it blurred execution work with overview artifacts.

## Decision

Introduce first-class Work Items above Tasks.

- Tasks remain atomic executable work.
- Work Items represent planning records with kind `bug`, `feature`, `epic`, or `initiative`.
- Initiatives are workspace-level work items that can span multiple projects.
- Project-scoped Work Items link to Tasks from the same project through explicit task links.
- Initiatives span projects by relating to project-scoped Work Items.
- Work Items relate to other Work Items through explicit relations.
- Task dependencies remain the execution-gating graph.

## Alternatives Considered

### Add `epic` to `Task.type`

- Pros: Small diff, uses existing task APIs and status fields.
- Cons: Makes epics look executable, pollutes task boards with planning containers, and couples human overview hierarchy to agent execution state.
- Rejected: It undermines the "Task is the smallest work fabric" boundary.

### Use tags or naming conventions

- Pros: No schema changes.
- Cons: Cannot enforce relationships, hard to query, weak for agent automation, and poor for future UI rollups.
- Rejected: Too implicit for a system primarily operated by agents.

### Use only Projects for larger work

- Pros: Existing concept and UI surface.
- Cons: Too coarse for bugs/features/epics within a project and cannot model larger task groups without creating many projects.
- Rejected: Projects remain the workspace/project boundary, not the internal work hierarchy.

## Consequences

- More schema up front, but cleaner long-term boundaries.
- Existing task execution flows remain untouched.
- Future UI can build pane-of-glass project and initiative overview without changing task semantics.
- Agents can inspect planning context only when needed instead of carrying it through every task operation.
