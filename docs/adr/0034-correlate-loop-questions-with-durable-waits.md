# ADR-0034: Correlate Loop Questions With Durable Waits

## Status

Accepted

Amended for Run and Question vocabulary by [ADR-0046](0046-use-events-as-the-loop-entry-point.md).

Amended by [ADR-0120](0120-replace-the-personal-inbox-with-a-decision-inbox.md): a Question carries the decision schema, and a conversation with the Run that asked.

## Date

2026-08-02

## Context

Task questions are currently generic thread entries, while durable execution uses `Wait` and `WaitResolution`. The product must show a Loop-blocking question on Today and Task detail, accept one authorized answer, and resume the exact blocked Loop step.

## Decision

- Add `LoopQuestion` as the product correlation record linking `taskId`, `loopRunId`, `stepKey`, `waitId`, visible Task thread evidence, responder policy, status, answer, and resolution outcome.
- Keep `Wait` as the sole durable resume authority. Do not duplicate Wait state in `LoopQuestion`.
- Create the visible question, block the exact Loop step, and publish Today/execution evidence atomically.
- Accept an answer only while the question is open and the correlated Wait is resumable. Require authorization and an idempotency key.
- Use the lifecycle `open -> answered -> resume_requested -> resumed`, with explicit `resume_failed`, `expired`, and `cancelled` outcomes.

## Consequences

- Duplicate answers cannot resume execution twice.
- Resume failures remain visible with a safe retry or escalation action.
- Today, Task detail, Session evidence, audit, and LoopRun state converge from one correlation.
- Generic uncorrelated Task questions remain allowed, but they do not claim to block or resume a Loop.
