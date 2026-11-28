# ADR-0045: Use Effect Workflow for Loop durability and Effect-native authoring

## Status

Accepted. Superseded in part by [ADR-0050](0050-run-loops-as-effect-programs-on-runners.md): Loops no longer compile to a portable LoopDefinition interpreted in the control plane, and the WorkflowEngine runs on the Runner with its journal stored by the control plane through the fenced Runner RPC, not in the control plane on Postgres. Superseded in part by [ADR-0078](0078-keep-a-waitfor-timeout-with-its-wait-in-the-control-plane.md): a Durable Wait is one `DurableDeferred` whose expiry the control plane settles, not a `DurableDeferred.raceAll` against a `DurableClock`. Effect Workflow durability, `DurableDeferred`, `DurableClock` and the rule that the API and worker never evaluate user code stand.

## Date

2026-08-20

## Context

Loop authors currently work close to the portable `LoopDefinition` wire contract: step keys, schema references, bindings, data paths, event names, and correlation paths are largely assembled as strings. Runtime validation is strict, but the normal authoring surface does not infer event payloads or step dataflow deeply enough to make invalid Loops difficult to express.

Kitman also needs durable, externally resumable waits for provider feedback, Task messages, cancellation, and timeouts. The application already runs LoopRuns with Effect Workflow through a Postgres-backed WorkflowEngine and uses `Workflow`, `DurableDeferred`, and `DurableClock`. Building a separate workflow engine, wait store, event cursor, or Effect-shaped abstraction would duplicate those primitives and create two durability models.

Effect v4 still exports Workflow under `effect/unstable/workflow` at the accepted release candidate, but Kitman already depends on this API and certifies its durable runtime. The export label alone is not a reason to replace it with a bespoke framework.

## Decision

- The canonical TypeScript Loop authoring contract is Effect-native. Effect Schema defines Loop inputs, outputs, event payloads, and trust-boundary decoding. Operations use Effect error channels and services rather than custom promise-only or exception-based equivalents.
- A small code-first authoring interface infers typed step outputs, event payloads, correlations, and bindings, then compiles them to the existing portable `LoopDefinition` wire format. Authors do not normally write schema references, data paths, bindings, or raw event-name strings.
- Schema-driven forms, Agent Code Mode, and graph inspection use the same authoring model. Kitman will not create a second visual Loop language.
- Raw portable definitions remain importable and exportable, but are boundary-validated and are not the normal human or Agent authoring interface.
- Effect-native authoring compiles to declarative data; it does not permit uploaded TypeScript, JavaScript, Effect programs, schema callbacks, or correlation predicates to execute in the Kitman API or worker. The portable schema and correlation subset is interpreted only by trusted Kitman code.
- Only trusted Kitman orchestration, durable waits, timers, state transitions, and allow-listed integration primitives execute in the control plane. Agent, Code Mode, repository, shell, test, architecture, simplification, and other user-controlled executable Steps run only as leased and fenced LoopStepAttempts on a kitman-runner through its selected LoopStepRuntime, Harness, and Sandbox.
- A Durable Wait accepts one typed event or a typed `anyOf` set, correlation and authorization policy, timeout, and cancellation behavior. It returns a discriminated typed event, timeout, or cancellation result.
- Loop durability uses Effect Workflow directly. `DurableDeferred` persists external completion and process-independent resumption. `DurableDeferred.raceAll` combines event, timeout, and cancellation outcomes, and `DurableClock` supplies durable timers through the Postgres-backed WorkflowEngine. _(Superseded: the WorkflowEngine runs on the Runner and stores its journal through the Runner RPC (ADR-0050). A wait's timeout is settled by the control plane with the wait itself (ADR-0078).)_
- Kitman owns only the domain responsibilities Effect Workflow does not: provider and Task event normalization, authorization, correlation, idempotent outbox delivery, execution evidence, and policy enforcement. It will not add a second workflow or wait persistence layer.
- Wait payload schemas belong to the owning LoopVersion and the existing platform event contract. They are not separately published, aliased, or versioned resources.
- Promise APIs remain thin adapters over the canonical Effect operations for framework and basic SDK consumers.
- The current sequential timeout-before-deferred behavior must be replaced by a durable race so an external event can win before expiry. _(Met by ADR-0078: the control plane settles each wait once, and an Event before expiry wins.)_

## Consequences

- TypeScript authors receive inferred dataflow and event payload types, while persisted Loops remain portable and inspectable.
- Human forms and Agent-authored Loops cannot drift into separate execution semantics.
- Completion recorded before a workflow reaches its await remains available through Effect Workflow, avoiding a custom lost-wakeup protocol.
- Runtime upgrades follow Effect Workflow API changes directly and must pass the existing durable-core certification plus Durable Wait restart, race, and idempotency tests.
- Public authoring APIs expose Kitman Loop concepts with Effect types; runtime-only WorkflowEngine details do not become requirements for ordinary Loop authors.
- Effect Workflow remains the trusted orchestration plane and does not weaken the Runner execution boundary established by ADR-0042 and ADR-0043.
- Existing TypeBox wire contracts can remain during this work. Effect Schema is introduced at the new authoring and event boundary rather than through a repository-wide migration.

## Not doing

- Implementing a Kitman-specific workflow engine, durable deferred, clock, scheduler, or wait store.
- Executing user-provided or repository-provided code in the Kitman API or worker process.
- Adding an independent event-schema registry or mutable schema alias for each wait.
- Migrating every existing TypeBox contract to Effect Schema as part of the Engineering Loop.
- Building a free-form drag-and-drop Loop editor.
- Requiring slash commands for authorized provider or Task feedback to resume a LoopRun.
