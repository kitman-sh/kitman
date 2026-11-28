# Use LoopRun As The Sole Execution Root

- Status: Superseded by ADR-0046
- Date: 2026-03-10
- Supersedes: ADR-0026 where it defines a separate per-Agent run as a product execution resource

## Context

Tasks select reusable Loops, not Agents. A Loop owns the deterministic process: step order, retries, review feedback, waits, human questions, and completion. Keeping a separate run resource for an Agent would duplicate lifecycle state and make a subordinate step persona appear to own the workflow.

The generic name `Run` is shorter but ambiguous across Loop execution, harness/provider calls, CI runs, and task Sessions.

## Decision

- Starting executable Task work creates a `LoopRun` from the Task's resolved `LoopVersion`.
- `LoopRun` is the sole execution root and owns orchestration state, steps, waits, questions, retries, review bounce-backs, cancellation, and terminal outcome.
- Every execution attempt is a `LoopStepAttempt` owned by one `LoopRun` and one `LoopStep`.
- An Agent-backed attempt references the selected Agent directly. The attempt also records the Runner, harness/model configuration, frozen input manifest, outputs, timings, retry/review evidence, and terminal state needed for debugging.
- Do not create a separate per-Agent run aggregate, route family, command set, event lifecycle, or UI history.
- Public task routes, commands, SDK operations, live events, telemetry, and controls use `LoopRun` and `LoopStepAttempt`.
- Do not create a generic `Run` resource. Product copy may say “Run” inside an already explicit Loop context, but contracts use the precise type.
- Treat background execution as a `LoopRun` mode or capability, not a separate execution object.

## Consequences

- Today, Task detail, questions, Sessions, artefacts, and execution timelines converge on one `LoopRun` identity.
- Agents remain reusable Loop-step personas. Their work is inspectable through the corresponding `LoopStepAttempt`, without a parallel lifecycle.
- The execution hierarchy is explicit: `Task -> Session -> LoopRun -> LoopStepAttempt`.
- Legacy task-level and per-Agent execution records, routes, commands, events, fixtures, and UI are removed during the clean cut; retained development evidence is reset/reseeded or transformed into `LoopRun` plus `LoopStepAttempt` records.
- One lifecycle and one evidence lineage reduce synchronization, authorization, live-event, and debugging complexity.
