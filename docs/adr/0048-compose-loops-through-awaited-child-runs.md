# Compose Loops through awaited Child Runs

- Status: Superseded by [ADR-0050](0050-run-loops-as-effect-programs-on-runners.md): a Loop calls another with `call` in ordinary Effect code; child calls and repetition are no longer compiled to declarative control flow.

## Context

Reusable Review and Code Quality Loops must retain independent versioning, typed contracts, audit history, budgets, and execution evidence when another Loop uses them. Copying their Steps into each parent would lose that identity and upgrade path, while hiding repeated scan and remediation cycles inside one Agent attempt would make convergence opaque and difficult to resume safely.

## Decision

- Every Loop declares an Effect Schema Loop Input and is directly callable. Manual launch, Schedule, and Child Run calls provide that same typed input through Kitman's Event intake without requiring authors to declare a synthetic request Event.
- When Clauses are optional declarative Event subscriptions. They match typed Events and bind schema-compatible Event data and subject fields into the Loop Input. The SDK exposes generic namespaced Event authoring alongside typed conveniences for reserved Kitman Events; executable mapping callbacks cannot enter the control plane.
- Schedule is deepened rather than replaced: it follows or pins a Loop reference, stores schema-validated Loop Input, and resolves the exact LoopVersion closure for each Run. Calendar rules, timezones, misfires, overlap, and fire identity remain durable Schedule behavior.
- A Step may invoke another Loop through a Stable Resource Reference. Publication validates the child input and output contracts, rejects reference cycles, and limits nesting to eight levels. Run admission resolves and pins the complete LoopVersion closure before execution.
- An invocation starts an awaited Child Run linked to the root Run. The Child Run inherits the parent Task, branch, ChangeRequest, bounded context, delegable authority, and reserved budget; it returns one typed terminal result to the calling Step.
- Parent cancellation cancels an awaited Child Run. A blocked child blocks the calling Step, while failure follows the calling Step's retry policy before failing it.
- Effect Schema defines Loop Inputs, Event data, When Clause bindings, Schedule input, Child Run results, findings, and convergence envelopes. The same schema AST produces portable validation and schema-driven UI, MCP, and CLI authoring contracts.
- The Effect-native Loop Authoring Contract supports structured repetition with persisted iteration evidence and a typed convergence result. Child coordination and repetition compile to declarative portable control flow executed through Effect Workflow; arbitrary cyclic Step graphs and uploaded executable predicates remain invalid.
- Compiler, closure resolution, Event dispatch, scheduling, Child Run coordination, finding persistence, and convergence evaluation expose Effect service interfaces with live and test Layers. Expected failures remain distinct tagged errors, and Promise APIs remain thin adapters over canonical Effect operations.
- Kitman-authored Loops compile through the same public authoring interface as customer-authored Loops. Handwritten LoopDefinition values remain limited to import compatibility, migrations, and low-level contract fixtures.
- Budget exhaustion pauses repetition for authorized extension. It never counts as convergence or discards unresolved findings.

## Consequences

Reusable Loops remain separately governable and observable without duplicating their definitions. Review and Code Quality iterations survive restarts, preserve least-privilege authority, and can prove that all convergence evidence applies to one repository revision. Manual, scheduled, Event-driven, and composed execution share one authoring and intake model. The execution closure, graph inspector, runtime admission, cancellation, schema-driven authoring surfaces, and certification suites must understand callable Loops, When Clauses, Child Runs, and structured repetition.

## Not doing

Kitman does not add code-quality-specific request Events, expose `schedule.fired` as normal authoring, inline child Steps into parent definitions, permit recursive Loop references, support detached child invocation in this feature, add custom orchestration persistence beside Effect Workflow, hand-author built-in Loop wire definitions, or treat an Agent's private retry loop as Loop convergence.
