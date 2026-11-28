# ADR 0031: Fix Flow Durable Recovery Actions

## Status

Accepted

## Context

Launch Loop failures were classified at the runner boundary, but a failure could leave operators with only a safe summary and no governed way to recover it. Runner-local retries are unsafe across replicas and restarts: the canonical WorkflowRun/step state, lease fence, and operator audit record must remain authoritative.

## Decision

Fix Flow is the shared recovery contract for Ready Check and runner failures.

- Failure evidence is bounded and redacted by schema: it contains safe summaries, canonical references, and optional safe metadata, never raw logs, source, credentials, or secret material.
- A recovery plan exposes exactly one recommended operator action for each failure category. The API, CLI, and web task/run surfaces use the same action names and canonical IDs.
- Loop-step failures are persisted on `workflow_run_step_states.fix_flow_json`. WorkflowRun controls (`pause`, `resume`, `cancel`, `retry`, and `takeover`) are applied transactionally with an idempotent `control_commands` audit row.
- Resource versions and lease fencing are checked by the canonical WorkflowRun store. Takeover cannot replace an active lease; retry clears the old lease and leaves the step claimable from persisted state.
- Readiness repair creates a marked repair Task and dependency, allowing repeated requests to find the same repair Task. Context refresh and other environment/sandbox actions are represented by durable control commands and safe evidence refs.
- Runner credentials can poll the bounded control-command projection for a WorkflowRun or Task; the runner loop observes command IDs before claiming work and passes them to the execution adapter.
- `/runs/:runId/summary` is a safe compatibility read model for the command center; it advertises only server-authorized actions and never exposes runner-local diagnostics.

## Consequences

- Recovery remains visible and repeatable after API or runner restarts and across API replicas.
- Operators receive one clear action rather than a menu of unsafe mutations, while idempotency keys prevent accidental duplicate actions.
- The existing operational control table and WorkflowRun state remain the source of truth; no second local recovery state machine is introduced.
- Actions that require an external runner capability are queued durably and must be observed by the authorized runner before execution.

## Evidence

- `packages/core/src/fix-flow.test.ts` covers action routing, canonical IDs, and bounded diagnostics.
- `packages/application/src/workflow-run.service.ts` persists Fix Flow evidence and fenced WorkflowRun controls.
- `apps/api/src/services/fix-flow.service.ts` implements Task and WorkflowRun recovery paths.
- `packages/db/drizzle/20260713200000_fix_flow_recovery/migration.sql` adds the durable state columns.
