# Build task management as an Effect onion with Effect Schema contracts

- Status: Accepted
- Date: 2026-10-12
- Amends: ADR-0028 (for task management, Effect Schema is the contract source, and HTTP route schemas are derived from it)
- Partly superseded by: [ADR-0062](0062-define-every-contract-with-effect-schema.md) (every context now defines its contracts with Effect Schema)

## Context

The task management that ADR-0049 removed was written as one service of more than 6,000 lines. That service mixed access checks, persistence, validation, live events and audit. Its contracts were hand-written TypeBox, it had no domain model of its own, and none of it could be kept on its own when the product changed.

ADR-0053 brings task management back with Teams, Workflow States, Triage, Initiatives and Saved Views. Kitman is now on Effect 4, and the live RPC group, the SDK and Loops already define their contracts with Effect Schema.

## Decision

- **Task management is one bounded context in its own package, `@kitman/tasks`, with three layers:**
  - **Domain.** It holds:
    - Effect Schema value objects and the aggregates Team, Task, Initiative and Saved View;
    - domain events as tagged classes, and typed domain errors;
    - pure decision functions that take a command and the current state and return events or a typed error.

    The domain imports nothing but `effect`, so it is safe to use in the browser.
  - **Application.** Use cases are Effect services. Ports are Context services:
    - repositories, and TaskKey allocation;
    - Team membership, read from the access context;
    - the transactional outbox.

    Queries are kept separate from commands.
  - **Infrastructure.** Drizzle repositories, the query compiler for typed filters, the outbox writer, and the consumer of Run milestones.

  An inner layer never imports an outer one, and a test fails the build when one does. HTTP, live RPC, MCP and web are adapters outside the package.
- **Each command runs in one transaction.** It loads the aggregate, decides, saves the new state, and appends its domain events to the Task's history and to the durable live event outbox, writing audit in the same transaction. The events are history and integration; the aggregate's state remains the source of truth, so this is not event sourcing.
- **Other contexts integrate through application services and events:**
  - Task Events become Events for When Clauses. They are admitted in the same transaction as the change that raised them, so a Loop start is never lost or duplicated.
  - Milestones arrive as they happen, never from a periodic scan. A Run's start and failure come through the write-back port that Loops already call. A ChangeRequest opening, merging or closing comes from the one place every ChangeRequestObservation is recorded: the code host's webhooks, Kitman's own ChangeRequest operations, and the existing reconciliation that recovers missed deliveries. Task management applies each as an idempotent command keyed by Task, source and milestone.
  - Team membership comes from the access context through a port. Every Workspace member may see and change every Team and Task (ADR-0053), so task management has no access rules of its own beyond Workspace membership.
  - Task domain events feed the Inbox, which stores a Notification for each person who should know (ADR-0055).
- **Effect Schema is the single contract source.** Domain schemas feed command and query schemas, which feed the Elysia route schemas, OpenAPI, Eden types, the SDK and Code Mode contracts, and the live RPC group. Task management has no hand-written TypeBox.
  - A route uses Elysia's Standard Schema support, with OpenAPI generated from the same schema.
  - Where that path cannot produce exact OpenAPI, the route uses a TypeBox wrapper derived from the Effect schema's JSON Schema, typed with the Effect schema's type.
  - The Standard Schema path held: `Schema.toStandardJSONSchemaV1(Schema.toStandardSchemaV1(schema))` gives Elysia validation, OpenAPI, Eden types and the Code Mode contract from one schema, so no TypeBox wrapper was needed.
- **Reads:** List, board, Triage and Saved View queries compile their typed filter to SQL. Live changes stream to clients from the outbox cursor over the live RPC group, and the web keeps in sync as ADR-0056 describes.

## Consequences

- Domain rules are tested as pure functions, without a database. Use cases and their adapters are tested together through the application services on real Postgres, so no in-memory repositories have to be kept in step with the real ones.
- The first piece of work proves the contract derivation end to end: validation, OpenAPI, Eden types and Code Mode generation.
- Other contexts keep their TypeBox contracts until they are rebuilt.

## Not doing

- Event sourcing.
- Replacing Elysia with Effect's HTTP API.
- Moving other contexts' contracts to Effect Schema as part of this work.
