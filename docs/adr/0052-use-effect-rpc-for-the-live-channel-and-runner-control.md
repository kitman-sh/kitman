# Use Effect RPC for the live channel and Runner control

- Status: Accepted
- Amended by: [ADR-0077](0077-split-the-runner-rpc-into-replica-journal-and-capability-groups.md) (the Runner group is replica, journal and capability groups on one endpoint)
- Date: 2026-10-08
- Supersedes: ADR-0006
- Amends: ADR-0007 (normalized `AgentEvent`s travel over the Effect RPC live channel), ADR-0050 (the journal is stored through the Runner's RPC channel)

## Context

ADR-0006 chose Cap'n Web over WebSocket for Kitman-owned live clients: the web app, the TUI, the local and hosted MCP bridges and the A2A bridge. It is a second contract language beside Effect. Its contracts are hand-written TypeScript types with TypeBox validation, and its server pushes by calling back into client objects. Runners use neither. They poll HTTP routes to claim work, renew leases and receive control commands, so a cancellation, a work signal or a steering message waits for the next poll.

Kitman is on Effect 4, whose RPC module defines a group of procedures with Effect Schema. It serves that group over WebSocket, with typed failures and streaming responses, and comes with an in-memory test client. ADR-0050 makes Runners execute Effect programs whose journal the control plane stores, and those programs and the SDK already use Effect Schema.

## Decision

- Kitman-owned clients and Runners talk to the control plane over Effect RPC on a WebSocket. Each audience gets its own RPC group, defined with Effect Schema in a shared package:
  - the live group for the web app, the TUI and the MCP and A2A bridges;
  - the Runner group for replicas.
- Communication is bidirectional on one connection. The client sends requests. The server pushes through streaming procedures the client opens: event subscriptions, presence, and for Runners work signals, lease revocations, cancellations and steering deliveries. The server never calls into client objects; a callback becomes a stream.
- A stream resumes after a reconnect from the durable live event outbox cursor, so a dropped connection loses nothing. Postgres and the outbox stay canonical, and the transport is never the durability boundary.
- Every procedure resolves ActorContext or Agent Auth, runs through the same application services as HTTP, MCP and the CLI, and writes audit where required.
- The Runner group carries claim, heartbeat, complete, release and the orchestration journal, each fenced by lease and token. Registration, credentials and grants stay HTTP.
- HTTP/REST, MCP and A2A remain the public, standards-based surfaces. Effect RPC is internal.
- Cap'n Web is removed with a hard cutover once every Kitman-owned client uses the live group.

## Consequences

- One schema language covers the Runner contract, the live contract and the SDK, and failures cross the wire as typed errors.
- A Runner holds one socket. Pushes replace polling, so cancellation and steering arrive at once and idle Runners make no requests.
- The handlers can be tested in-process with Effect's RPC test client.
- Effect's RPC module is in `unstable`, so Kitman pins its Effect version and keeps the protocol layer in one place.

## Not doing

- Keeping Cap'n Web beside Effect RPC.
- Offering Effect RPC as a public API.
