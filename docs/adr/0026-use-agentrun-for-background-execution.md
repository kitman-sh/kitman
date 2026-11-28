# ADR-0026: Use AgentRun For Background Execution

## Status

Accepted

## Date

2026-07-03

## Context

Background agent work needs a run page, timeline, controls, evidence, cost summaries, and dashboards, but introducing a separate background-run domain object would split product and internal language from the existing AgentRun model. That split would make APIs, UI labels, runner events, and docs harder to reason about without adding execution power.

## Decision

Use `AgentRun` as the single public and internal noun for agent execution, including work that continues without the originating human device or session. "Background" is a launch mode, capability, or UI descriptor on an AgentRun, not a separate domain object.

## Consequences

- Product routes, CLI commands, SDK/MCP operations, dashboards, controls, evidence, and audit should say AgentRun.
- AgentRun may need read-optimized timeline, control, evidence, delivery, cost, retention, and lineage projections, but those projections must not become separate execution primitives.
- Runner correctness remains in LoopRun, Step, Work Unit, lease, and RunnerReplica records.
