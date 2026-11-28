# 0008: Use Task as the Canonical Work Model Name

## Status

Accepted

## Context

Kitman Live Agent Control Plane V1 is Task-centered. Earlier API and SDK surfaces used WorkItem naming in some places, including WorkItem routes, exports, and client helpers.

Keeping both Task and WorkItem names during the V1 live control plane work would require compatibility aliases across core contracts, API routes, SDK methods, documentation, and live event vocabulary. That would make the public and internal boundary less clear at the same time that LiveScope, AgentRun, Session, Memory, and bridge contracts are being standardized around Tasks.

## Decision

Use Task as the canonical domain, API, SDK, and live-event name for the unit of work.

Do not add WorkItem compatibility shims, aliases, routes, or SDK helpers in this MR. WorkItem compatibility is intentionally dropped as a breaking rename. Existing WorkItem callers must migrate to Task names before using this version.

If a concrete shipped external consumer later requires compatibility, add a dedicated adapter or migration layer in a separate change with explicit tests and deprecation documentation.

## Consequences

- The V1 control plane keeps one vocabulary: Task, TaskId, Task routes, Task SDK helpers, and Task live scopes/events.
- The current MR is intentionally breaking for clients that still call WorkItem-named APIs or import WorkItem-named types.
- Release notes must call out the WorkItem-to-Task rename before shipping this branch.
- Future WorkItem compatibility work needs an explicit consumer-driven requirement; it should not be added speculatively.

## Not Doing

- Do not keep deprecated WorkItem aliases in `@kitman/core` or `@kitman-sh/sdk` by default.
- Do not keep duplicate WorkItem HTTP routes by default.
- Do not emit both WorkItem and Task live event names for the same domain event.
