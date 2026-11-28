# 0009: Use TaskDependencies for Kitman 1.0 Orchestration

## Status

Accepted, amended 2026-06-08 by Decision D032 in `docs/13_DECISIONS.md`.

## Context

Kitman 1.0 is now defined as the first full agent-platform release bar, beyond the initial CLI/MCP MVP. The 1.0 product needs to coordinate multiple Agent Sessions in parallel across local and remote runtimes while keeping Tasks as the control surface.

The current repository already has Tasks, Sessions, Task thread entries, AgentIdentity, AgentRun contracts, LiveEvent foundations, local MCP, TUI, and agent skill artifacts. It does not yet have a durable dependency graph or dependency-aware execution eligibility.

The design has to preserve existing Project privacy rules. Project content is visible only to members of the Project Team or Workspace owners/admins. Cross-Project dependencies are valuable for company-scale agent workflows, but naive dependency display can leak hidden Task titles, descriptions, status details, sessions, or context.

## Decision

Use first-class `TaskDependency` edges for 1.0 orchestration.

`TaskDependency` is a directed blocking edge where one Task blocks another Task. It may cross Project boundaries. Creating or removing a cross-Project dependency requires access to both Tasks. Actors with access to only one side see only redacted dependency stubs and dependency state, not hidden Project content.

Keep dependency semantics strict for 1.0:

- A dependency is satisfied only when the blocking Task is `done` or the dependency is explicitly waived.
- `review` does not satisfy a dependency.
- `archived` does not satisfy a dependency unless it was waived first.
- `blocked` thread entries remain narrative/status updates and are not a replacement for dependency edges.

Do not add a separate durable Plan entity for 1.0. Planning Sessions may generate a Task graph, but canonical execution state is Tasks, TaskDependencies, Task status, Sessions, AgentRuns, thread entries, LiveEvents, ContextPacks, and Memory.

Use derived `TaskExecutionEligibility` rather than adding new dependency-specific Task statuses. A Task can be `ready` or `queued` while still not eligible for Agent execution because dependencies or readiness checks are unsatisfied.

Kitman owns orchestration eligibility and AgentRun leases. Authorized local or remote Agent runtimes claim eligible work. Kitman Cloud must not silently shell out to local tools.

Delegated agent tools may create Tasks within the delegating human's permissions. Autonomous AgentIdentities may create Tasks only with an explicit planning capability grant. Authorized agents and humans may create, delete, and waive TaskDependencies directly. TaskDependencies are operational graph facts, not governance Proposals, and direct dependency mutations must be audited, permission-checked, cycle-checked, reversible, and reflected in eligibility immediately.

## Consequences

- The Task graph becomes a robust platform primitive rather than a markdown-only planning convention.
- Cross-Project dependency support is included from the start, but with redacted visibility to preserve Project boundaries.
- Agent scheduling can be deterministic: claimable work is computed from Task status, dependency satisfaction, acceptance criteria, context availability, runtime binding, and Agent assignment or queue policy.
- Existing milestone markdown plans remain historical inputs. The new Kitman 1.0 task graph is the forward source of truth.
- The first implementation work must bootstrap native TaskDependencies before loading the full 1.0 graph into Kitman.

## Not Doing

- Do not add a durable Plan entity for 1.0.
- Do not model non-blocking relations such as related-to, duplicate, parent, or epic through `TaskDependency`.
- Do not make dependency state a Task status enum value.
- Do not expose hidden cross-Project Task content through dependency responses.
- Do not let autonomous AgentIdentities create new Tasks without explicit planning authority. TaskDependency edge maintenance is not governed by this planning gate and is handled as direct authorized graph mutation.
- Do not add a web dashboard, billing provider, GitHub/GitLab sync, Linear/Jira sync, or raw transcript storage as part of this decision.
