# ADR 0030: Durable Hosted MCP Approval Projections

## Status

Accepted

## Context

A hosted Code Mode execution can pause in the MCP request handler, while the Workspace approvals page lists and decides approvals through separate HTTP requests. A route-local execution store cannot make that approval visible across API replicas or after an API restart. A delegated Agent Auth actor also has a different runtime/session identity from the human who delegated it.

## Decision

Hosted MCP pauses use two identities:

- the runtime/session actor identity protects MCP session resume;
- the canonical approval identity maps a delegated agent to its delegating human (`human:<userId>`), while ordinary humans and autonomous agents retain their own canonical identities.

The API persists safe approval metadata and decisions in `hosted_mcp_approvals`. Each read carries the approval as a decision with the options `allow` and `deny`, and `POST /v1/mcp/approvals/:executionId/answer` takes one of those option ids from a person. The Workspace approvals list and that route read and write this shared state, and require Workspace owner/admin authorization through `WorkspaceAccessService`. They never use a route-local execution store as the source of approval visibility.

The live Code Mode continuation remains bound to the MCP handler/session. A decision made by another replica is durable and is consumed when the agent resumes on the owning live session. A restart invalidates that in-memory MCP session; the durable approval decision is retained for audit/reconciliation, but the old session is rejected rather than dispatching an operation without its continuation. Clients must reconnect/re-execute after a restart. This is an explicit session-affinity contract, not an implicit availability assumption.

Hosted MCP accepts delegated Agent Auth sessions, but continues to reject autonomous Agent Auth sessions on this browser-oriented endpoint.

## Consequences

- Delegating humans can discover and decide pauses created by their delegated tool.
- Unauthorized Workspace users cannot list or decide approval records.
- Separate UI requests can land on another API handler or replica without losing approval visibility or decisions.
- Raw Code Mode source and execution results are not persisted by this approval projection.
- Durable approval state does not claim durable arbitrary-code continuation; the explicit session-affinity/restart behavior prevents a false-success or unauthorized replay.

## Evidence

- `apps/api/src/routes/hosted-mcp.test.ts` covers delegated-to-human discovery/decision, unauthorized users, independent handlers, and restart behavior.
- `apps/mcp/src/code-mode-lifecycle.test.ts` covers canonical approval identity distinct from runtime actor identity.
- `packages/db/drizzle/20260713100000_hosted_mcp_approvals/migration.sql` defines the shared approval projection.
