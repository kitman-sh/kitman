# ADR-0033: Separate Task Members From Loop Bindings

## Status

Accepted

Amended for Loop settings and Run vocabulary by [ADR-0046](0046-use-events-as-the-loop-entry-point.md).

## Date

2026-08-02

## Context

The current Task model has singular human and Agent assignment fields. The approved design separates human participation from deterministic AI execution: people are Task Members, while a Task optionally selects a reusable Loop. Agents are personas used by Loop steps and are never assigned directly to a Task.

## Decision

- Add `TaskMember` as a many-to-many relation between a Task and a human member.
- Support `participant`, `watcher`, and `decision_maker` roles. Project access remains mandatory; Task membership does not grant Project access.
- Do not expose a Task owner or accountable-person role.
- Add one active `TaskLoopBinding` per executable Task. It references a reusable Loop and the policy used to resolve a LoopVersion for a future run.
- A binding change affects future LoopRuns only. Every admitted LoopRun retains its immutable LoopVersion and execution closure.
- Remove direct Task-to-Agent assignment from schema, contracts, routes, fixtures, and UI.

## Consequences

- Members and Loop configuration have separate API operations and UI sections.
- Container and reference Task profiles cannot start a Loop.
- Starting a Loop validates the current binding, profile, dependencies, and Runner eligibility.
- Existing singular assignment fields and Agent selectors are deleted during the clean cut.
