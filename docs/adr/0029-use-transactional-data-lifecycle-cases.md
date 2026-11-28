# ADR-0029: Use transactional data lifecycle cases for offboarding

## Status

Accepted

## Date

2026-07-12

## Context

Workspace, Project, Task, and runner offboarding must be resumable and must not turn an operator request into an unsafe SQL delete. State changes need optimistic concurrency, idempotent retries, durable audit facts, and an outbox intent. Legal holds, safe export manifests, erasure decisions, residue, credential revocations, and tombstones must remain explainable after the source object is redacted or removed.

## Decision

Persist offboarding in PostgreSQL `lifecycle_*` tables. A lifecycle case advances through the explicit state machine in `@kitman/core`; transitions, side-effect events, audit rows, and outbox intents are committed in one transaction. The service fences authority and records runner/credential revocations when a case enters containment. Holds block data disposition but never delay credential or lease containment. Exports contain digests and an omission ledger; erasure creates a safe tombstone and never claims provider-owned deletion without evidence. New WorkflowRun and AgentRun admission locks all applicable lifecycle case rows and rechecks their state in the same transaction as the run insert or claim, making lifecycle transition and admission linearizable. Residue checks include both AgentRunner and RunnerReplica health for runner, replica, and Workspace scopes.

HTTP mutations require an idempotency key and resource-version precondition. The route layer uses existing workspace owner/admin authorization and the Effect service/layer composition.

## Alternatives considered

### Direct deletes from workspace/project services

Rejected: this cannot represent legal holds, unknown runner residue, cross-scope references, or a resumable audit trail.

### Reusing migration cases

Rejected: migration authority and data disposition have different states, retention rules, and subject identities. Sharing tables would make either contract ambiguous.

### Queue-only offboarding

Rejected: a queue is not canonical state and cannot safely recover after a process or provider failure without a transactional case and event ledger.

## Consequences

- PostgreSQL migrations and foreign keys are part of the public durability contract.
- A `residue_unknown` case is intentionally not rendered clean and requires reconciliation before completion.
- Physical erasure remains policy/provider-specific; this slice records governed disposition and safe tombstone facts rather than pretending external deletion succeeded.
- Runner containment is conservative and may disable more capabilities than a local cleanup would remove; a later reconciliation can narrow residue without restoring revoked authority.
