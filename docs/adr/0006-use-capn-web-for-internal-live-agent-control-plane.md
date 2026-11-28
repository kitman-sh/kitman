# 0006: Use Cap'n Web for the Internal Live Agent Control Plane

## Status

Superseded by ADR-0052

## Context

Kitman needs to become the live operating system for platform teams running local and remote agent work. The required product behavior is broader than a passive Task update feed: humans, local harnesses, remote Agent runtimes, MCP bridges, and A2A clients must all see relevant Task, Session, ThreadEntry, AgentRun, Memory, asset, context, and command state live.

Supported harnesses still need standard integration paths. MCP remains the tool/resource protocol for coding harnesses, A2A is the interoperability protocol for remote agent-to-agent task collaboration, and HTTP remains the stable API surface for normal setup, CRUD, auth-adjacent flows, uploads, webhooks, and SDK compatibility.

At the same time, Kitman-owned clients need lower-latency bidirectional control than a request/response API alone can provide. The TUI, local `kitman mcp` bridge, hosted MCP bridge, and remote Agent runtimes need a persistent live channel for subscriptions, callbacks, heartbeats, command delivery, cancellation, handoff requests, context invalidation, and runtime status.

## Decision

Use Cap'n Web over WebSocket as Kitman's internal live engine for Kitman-owned clients and runtimes. Keep MCP, A2A, and HTTP/REST as the public standards-based integration surfaces.

The internal product boundary is the Kitman Live Fabric:

```text
Public protocols:
  MCP stdio
  MCP Streamable HTTP
  A2A
  HTTP/REST

Internal live engine:
  Cap'n Web over WebSocket

Canonical state:
  Postgres
  durable live event outbox
  audit events

Primary operator surface:
  Kitman TUI
```

Cap'n Web is transport and control plumbing, not canonical product state. Every important live action must still validate through TypeBox contracts, resolve ActorContext or Agent Auth authorization, run through shared Kitman service functions, persist canonical Postgres state, write audit events where required, and emit a durable live event before fanout.

All implementation of the Live Fabric, AgentRun lifecycle, live event outbox, MCP bridge orchestration, remote runtime protocol, A2A bridge, and related background workflows must be integrated with Effect. New live services should be expressed as Effect services/layers at the package and application boundaries, following the existing Kitman architecture where Effect composes configuration, dependencies, transactions, resource lifetime, concurrency, retries, and typed error handling.

## Consequences

- Kitman can provide true bidirectional live behavior for the TUI, local MCP bridge, hosted MCP bridge, and remote Agent runtimes without forcing external harnesses to adopt a non-standard protocol.
- MCP remains the compatibility contract for supported coding harnesses. A local `kitman mcp` process can speak stdio to the harness and Cap'n Web to Kitman Cloud behind the scenes.
- A2A remains the interoperability edge for external remote agents and agent-to-agent task collaboration, not the internal orchestration model.
- Cap'n Web's TypeScript types do not replace runtime validation. TypeBox remains the runtime contract system for external inputs and service boundaries.
- The durable event outbox is required for replay, resume, auditability, reconnect handling, and multi-surface consistency. WebSocket delivery alone is not sufficient.
- Long-lived Cap'n Web stubs and sessions require explicit lifecycle management, disposal, reconnect, auth refresh, rate limits, and backpressure handling.
- The V1 target is the full Kitman Live Agent Control Plane, implemented in dependency order rather than as disconnected prototypes.

## Not Doing

- Do not expose Cap'n Web as the official public harness API in V1.
- Do not make WebSocket messages bypass Kitman service authorization, validation, audit, or persistence.
- Do not store raw terminal logs by default.
- Do not let autonomous agents approve durable Memory or mark Tasks `done` without human review.
- Do not make local `.kitman/` files canonical state.
