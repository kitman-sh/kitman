# Canonical terminology clean-cut inventory

**Status:** V1 complete; this document is the required removal ledger for V2–V4.

This migration has no external consumers and no compatibility period. Every
product-facing occurrence below is either renamed in the same cut or deleted.
The only permitted use of `Workflow` is the private Effect durable-execution
substrate described in [ADR-0037](../adr/0037-direct-canonical-prelaunch-cutover.md).
It must never escape a Kitman API, event, SDK, CLI, MCP, web route, metric, or
documentation contract.

## Canonical glossary

| Legacy surface                                                                                             | Decision                    | Canonical product term                                    | Boundary                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------- | --------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `Workflow`, `WorkflowDefinition`, `WorkflowVersion`, `WorkflowStep`, `WorkflowChange`                      | Rename                      | `Loop`, `LoopVersion`, `LoopStep`, `LoopChange`           | Durable process configuration; not the Effect runtime.                                                                                        |
| `WorkflowRun` and `workflow_runs`                                                                          | Rename                      | `LoopRun` and `loop_runs`                                 | The one task execution root.                                                                                                                  |
| task-level `AgentRun` / `agent-runs` start, control, and list surface                                      | Delete                      | —                                                         | An AgentRun is optional nested Loop-step evidence, never a task execution resource.                                                           |
| `AgentDefinition`                                                                                          | Rename                      | `Agent`                                                   | A reusable Loop-step persona.                                                                                                                 |
| `AgentRunner` / `agent_runners`                                                                            | Rename                      | `Runner`                                                  | A host and its routing/trust policy.                                                                                                          |
| `assignedToUserId` / `assigned_to_user_id`                                                                 | Replace                     | `TaskMember`                                              | Explicit human participation with `participant`, `watcher`, or `decision_maker`.                                                              |
| `assignedAgentIdentityId` / `assigned_agent_identity_id`                                                   | Delete                      | —                                                         | A Task selects a Loop, never an Agent or identity.                                                                                            |
| `AgentIdentity` as an execution selector                                                                   | Delete from product surface | —                                                         | It remains the private authentication/audit adapter only.                                                                                     |
| `Run` as an unqualified resource                                                                           | Delete                      | `Loop launch plan` where a pre-execution plan is required | Product copy can say “run” only in an already explicit Loop context; public contracts must never export a generic Run or Run Preview surface. |
| `/todayProjection`, `/dashboard`, `/automations`, `/runs`, `/agent-definitions` and `compatibilityTargets` | Delete                      | `/today`, `/work`, `/agents`, `/loops`, `/runners`        | No redirect, alias, or parallel shell is retained.                                                                                            |
| `TodayProjection` attention model / `Operations TodayProjection`                                           | Replace                     | `TodayProjection`                                         | Today groups blocking questions, loops in motion, and review handoffs.                                                                        |

## Pre-cutover execution preservation

The AgentRun removal migration does not reuse AgentRun IDs as Loop IDs. It
creates deterministic canonical LoopRun and LoopStepAttempt records only when
the original Task, Session, active Loop binding, and StepSnapshot establish a
valid scope. It retains the original run and command payloads in immutable
`loop_step_attempt_history`, rewrites dependent feedback, change-request,
live-event, and run-link references through an explicit map, verifies counts
and references, and only then removes the legacy tables. An incomplete mapping
raises an error and leaves the migration unapplied.

## Inventory and disposition

The following groups cover the 329 files identified by the V1 survey. The
listed globs are the implementation call sites; a V2–V4 change is not complete
until its group-specific verification is clean.

| Group                                                  | Evidence and affected first-party call sites                                                                                                                                                                                   | V2–V4 disposition                                                                                                                                         | Verification                                                |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Persistence and migrations                             | `packages/db/src/schema/{kitman,operational-run}.ts`, `packages/application/src/{workflow-run.*,loop-run.*}`, durable certification tests                                                                                      | Rename tables, FKs, enum values, index names, projections, store APIs, fixtures, and migration assertions to Loop names; reset obsolete development data. | `rg -n '\b(workflow_runs                                    | workflow_run     | WorkflowRun                                    | WorkflowDefinition)\b' packages/db packages/application` |
| Core exports and contracts                             | `packages/core/src/{workflow,loop,operational-run,definition-catalog,agent-runner}.ts`, `packages/core/src/index.ts`, `packages/sdk/src/**`                                                                                    | Replace public schemas and exports with TaskMember, TaskLoopBinding, Loop, LoopRun, Agent, Runner, Session, and nested evidence contracts.                | `rg -n '\b(Workflow                                         | AgentDefinition  | AgentRunner                                    | Run)\b' packages/core/src packages/sdk/src`              |
| HTTP and generated contract                            | `apps/api/src/{contract,index,layer}.ts`, `apps/api/src/routes/{workflows,agent-runs,agent-runners,definition-catalog}.ts`, `apps/api/src/services/{workflow-run,workflow-change,agent-run,agent-runner,definition-catalog}.*` | Replace route descriptors and services together; remove task-level AgentRun endpoints and legacy operation IDs.                                           | `bun --filter @kitman/api test && rg -n '/v1/(workflows     | agent-runs       | agent-runners                                  | todayProjection)' apps/api packages/sdk`                 |
| Live state and events                                  | `packages/live/src/{contracts,reducer,validation}.ts`, API live event builder/coverage services, web live collections                                                                                                          | Replace payloads and event kinds atomically. Remove direct assignment payloads and dual subscriptions.                                                    | `bun --filter @kitman/live test && rg -n 'assigned(ToUserId | AgentIdentityId) | workflow' packages/live apps/api/src/services` |
| First-party clients                                    | `apps/{web,cli,mcp,worker}/src/**`, `packages/agent-runtime/src/**`, `packages/skill/**`                                                                                                                                       | Consume generated canonical descriptors only. Rename UI and command vocabulary; delete legacy routes/screens/actions rather than forwarding them.         | `bun typecheck && rg -n '\b(WorkflowRun                     | AgentDefinition  | AgentRunner                                    | assignedAgentIdentityId                                  | compatibilityTargets)\b' apps packages --glob '!**/node_modules/**'` |
| Documentation, fixtures, telemetry, and release assets | `CONTEXT.md`, `README.md`, `docs/adr/**`, `docs/wayfinder/**`, web docs/E2E fixtures, certification scripts, release manifests                                                                                                 | Rewrite active guidance and fixture names, archive only explicitly historical material, and remove old metric dimensions, dashboards, alerts, and flags.  | `rg -n -i '\b(workflowrun                                   | agentdefinition  | agentrunner                                    | assignedagentidentityid                                  | compatibilitytargets                                                 | /todayProjection | /dashboard)\b' CONTEXT.md README.md docs apps scripts release deploy` |

## Effect boundary

`effect/workflow`, `Workflow`, `WorkflowEngine`, `DurableClock`, and
`DurableDeferred` are implementation substrate imports. Their occurrence is
allowed only behind private application/worker runtime adapters. They are not
exported from `@kitman/core`, route contracts, SDK descriptors, live-event
catalogues, metrics, or user-facing copy. The V4 verifier separately checks
that boundary instead of relying on a broad word scan that would falsely reject
the upstream Effect API.

## Execution evidence

- Initial repository inventory: `rg -l --glob '!node_modules/**' --glob '!apps/web/.data/**' --glob '!apps/web/.impeccable/**' --glob '!output/**' -i '\b(workflow|workflowrun|workflow_run|workflow_runs|agentdefinition|agent_definition|agentrunner|agent_runner|assignedagentidentityid|assigned_agent_identity_id|assignedtouserid|assigned_to_user_id|compatibilitytargets|/todayProjection|/dashboard)\b' apps packages docs scripts release deploy CONTEXT.md README.md | sort` returned **329 files** on this branch before V2.
- Baseline first-party suite: `bun test` passed (143s) before edits. The suite
  emits expected telemetry fixtures to stdout.
- V4 will add `scripts/verify-canonical-vocabulary.ts` as the durable,
  allow-listed version of these scans. Until then, this ledger is deliberately
  an inventory, not a claim that legacy code has been removed.
