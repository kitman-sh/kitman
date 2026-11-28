# ADR-0023: Use Task Placements And Relations For Composable Work

## Status

Superseded by [ADR-0049](0049-orchestrate-work-and-let-trackers-own-issues.md): Tasks are synced from Work Sources, and TaskPlacement, TaskView, TaskRelation and TaskProfile are retired.

## Date

2026-06-23

## Context

Kitman should be built from solid, composable primitives. A Task should be closer to a durable platform object than a board card. Projects, teams, boards, epics, initiatives, reports, and agent queues should compose around Tasks instead of creating parallel work records or copying cards between boards.

ADR-0022 introduced Work Items above Tasks for bugs, features, epics, and initiatives. That direction creates a second canonical work model with its own status, priority, hierarchy, and task-link surface. It also does not eliminate the failure mode where work has to be attached, copied, or manually synchronized across boards.

Kitman needs a model where the same canonical Task can appear in multiple Projects or team boards, while preserving one thread, one audit trail, one delivery artifact set, one execution lifecycle, and one permission-checked work graph.

## Decision

Keep Task as the canonical work object and add composable primitives around it.

- `Task` is the durable work object. It owns title, description, execution status, acceptance criteria, assignment, thread, sessions, links, assets, context, delivery, audit, and execution eligibility.
- `TaskPlacement` projects one Task into a TaskView, such as a Project board, team board, initiative view, agent queue, or report. A Project does not own or copy a Task; it renders placements of Tasks.
- `TaskRelation` connects Tasks to Tasks with typed graph edges such as `contains`, `implements`, `relates_to`, `duplicates`, or non-gating semantic relationships.
- `TaskDependency` remains the execution-gating edge. It may later be implemented as a specialized TaskRelation only if waiver, satisfaction, privacy, and eligibility semantics stay explicit.
- `TaskProfile` configures task behavior for concepts such as bug, feature, epic, initiative, incident, spike, or research. Profiles are configurable from the start, with built-in defaults that Workspaces can extend. Profiles define claimability, board visibility, required fields, allowed statuses, rollup behavior, and automation hooks.
- `TaskView` defines a query or projection over Tasks and TaskPlacements. Boards are TaskViews, not containers that own work.
- `Loop` is the automation primitive for both user-authored automation and Kitman-internal automation. `LoopStep` is the execution primitive. Rule-shaped automation is a Loop authoring form or template, not a separate AutomationRule runtime or schema.
- `codemode` LoopSteps run Kitman-related custom code in secure-exec with a typed Kitman SDK/operation proxy, following the Code Mode MCP model. Loop authors should call `kitman.*` operations rather than depend on a bespoke Kitman action DSL.
- Loops support two source modes: `git_backed` registration for teams that want GitOps, and `direct` creation through API, SDK, MCP, or CLI for simple automation. Both modes register the same LoopDefinition shape and execute through the same LoopRun model.
- Direct Loops must be exportable and importable as portable LoopBundles, so they are not trapped in the database and can later be committed to Git or restored after data loss.

## Invariants

- A Task is not a board card.
- Every Task has exactly one home TaskPlacement.
- A Task can have zero or more additional TaskPlacements beyond its home.
- A Project Board is a TaskView that renders TaskPlacements for that board.
- A Task has one canonical execution lifecycle. The same Task must not be `done` in one Project and `in_progress` in another.
- TaskPlacements carry view-local column and ordering. Built-in Project Boards may default their columns from canonical Task status, but placement-local columns are presentation and triage state, not execution truth.
- TaskPlacement roles are `owner`, `participant`, or `observer`. The home placement is the owner placement.
- A Task's thread, sessions, links, assets, ContextPacks, delivery artifacts, audit history, and execution eligibility remain canonical and are not duplicated per Project.
- `tasks.projectId` is retained only as denormalized home Project compatibility while legacy Task list, assignment, source-sync, AgentRun, ContextPack, RepoBinding, and eligibility paths still need a scalar Project default. It must not define board ownership, Project Board membership, or cross-Project Task visibility.
- Cross-Project visibility must preserve ProjectTeam privacy. Actors may see that a redacted related or placed Task exists when authorized by the visible edge, but not private content from Projects they cannot access.
- Enabled Loops perform repeatable placement, relation, and routing work directly. Loop actions are audited and reversible, but normal routing automation is not proposal-gated by default.
- Kitman should not introduce a second automation system for TaskPlacement or TaskRelation maintenance. If automation reacts to Kitman state, evaluates guards, uses context, mutates Kitman state, waits, retries, calls agents, or runs customer-hosted code, it is a Loop or a LoopStep.
- Prefer programmable LoopSteps over an expanding built-in action catalog. Built-in actions are reserved for tiny stable platform operations, while Kitman state changes should usually be expressed through Code Mode SDK calls with explicit allowed capabilities.
- Git-backed and direct Loops share one runtime, one permission model, one UI inspection model, and one export/import format.
- Git-backed Loops keep manifests, schemas, and code in a repository while Kitman Cloud stores registration metadata, immutable version snapshots, content hashes, policy, audit, and run coordination state.
- Direct Loops store versioned definitions and direct package content in Kitman Cloud, but must be exportable without secrets as LoopBundles.
- Initial execution targets customer-hosted Kitman Runners. Hosted runners or hosted agents can be added later without changing the LoopDefinition contract.
- Access control should follow the simplest useful rule: the home placement anchors the Task's primary context and default access, while additional placements make the Task visible and actionable through their TaskViews according to normal ProjectTeam or Team permissions. More restrictive ownership or sharing rules should be added only when a concrete use case requires them.

## Example

An epic called "Launch new billing flow" is a Task with an `epic` TaskProfile. Its home placement is on the Backend Project Board, and it also has a participant placement on the Frontend Project Board.

The epic has `contains` relations to:

- "Backend billing API", placed on the Backend Project Board.
- "Frontend checkout UI", placed on the Frontend Project Board.
- "Webhook retry edge case", placed on the Backend Project Board.

The backend and frontend teams see the same epic where relevant, but the child Tasks only appear where they belong. No work is copied. The thread, links, assets, dependency state, and delivery evidence remain attached to canonical Tasks.

## Loop Automation Examples

These examples are Loops. Some may be presented to users as simple "when/if/then" rules, but they should compile to the same Loop model with triggers, guards, capabilities, step state, audit, retries, and rollback/reversal metadata where applicable.

- If a Task touches repository paths under `apps/web/**`, a Code Mode LoopStep calls the Kitman SDK to place it on the Frontend Project Board.
- If a Task touches repository paths under `services/api/**`, a Code Mode LoopStep calls the Kitman SDK to place it on the Backend Project Board.
- If an epic contains a Task placed in another Project, a Code Mode LoopStep calls the Kitman SDK to place the epic in that Project with a participant or observer role.
- If a Task blocks a Task in another Project, a Code Mode LoopStep calls the Kitman SDK to expose a redacted blocker placement or dependency stub where privacy permits.
- If a ChangeRequest touches multiple Project RepoBinding path prefixes, a Code Mode LoopStep attaches the ChangeRequest once and projects its visibility to every relevant TaskPlacement.

## LoopStep Packaging And Execution

LoopSteps should support a small set of powerful execution forms:

- `codemode`: secure-exec JavaScript/TypeScript with typed Kitman SDK bindings and explicit operation/capability grants. This is the default for Kitman state automation.
- `agent_run`: delegate open-ended reasoning or implementation to an Agent bound to a Task and Session.
- `package_ref`: run a versioned package entrypoint with integrity metadata.
- `runner_sandbox` or equivalent custom-code execution: run customer code from a repository, Docker image, or similar package under an AgentRunner sandbox policy.
- `wait_for_event` and `human_approval`: model durable coordination points inside the LoopRun state machine.

Packaging should be inspired by Cloudflare Workers and Prefect-style deployments: code is packaged separately from orchestration metadata, runtime bindings are explicit, infrastructure or runner selection is declarative, versions and integrity are tracked, and secrets stay host-side. Git-backed loops can keep code and manifests in Git; direct loops can store versioned package material in Kitman Cloud. In both cases, the LoopRun state machine remains authoritative for ordering, retries, waits, capabilities, and audit.

LoopBundles are the portable export/import unit for direct Loops and an optional snapshot format for Git-backed Loops. A LoopBundle contains the LoopDefinition, schema snapshots or refs, step package refs or direct package content, content hashes, capabilities, runner selectors, and safe metadata. It does not contain secrets, runner credentials, provider tokens, raw runtime logs, or resolved environment values.

Templates should sit above this model. A "place frontend work on the frontend board" template should produce a normal Loop with a Code Mode step, not a special action type that only works for that one case.

## Alternatives Considered

### First-class Work Items above Tasks

Rejected. This creates a second work model with duplicate status, priority, hierarchy, and linking semantics. It also makes bugs and features ambiguous: sometimes they are executable Tasks, sometimes planning Work Items.

### Store multiple `projectId` values directly on Task

Rejected. This makes Project-specific board order, column, access role, and automation provenance hard to model. Multi-Project membership is a relation with metadata, not a scalar Task field.

### Copy Tasks between Projects

Rejected. Copying creates divergent threads, delivery artifacts, statuses, audit records, and agent context. Kitman should remove this manual action entirely.

### Tags or naming conventions

Rejected. Tags are useful for search and grouping, but they do not provide permission-checked placement, ordering, relation semantics, or automation provenance.

### Separate AutomationRule system

Rejected. A separate rule engine would duplicate Loop triggers, guards, capabilities, approval policy, audit, retries, and step state. It would also split user-facing automation from Kitman-internal automation, which is exactly the kind of rigid second system this architecture is avoiding.

### Bespoke Kitman action DSL

Rejected. An action language such as `create_or_update_task_placement(...)` would duplicate the public Kitman SDK, drift from Code Mode MCP parity, and force every new platform capability to be expressed twice. Use typed Kitman SDK operations from secure-exec Code Mode steps instead.

### Git-only Loop authoring

Rejected. Git-backed Loops are important for teams that want repository review, disaster recovery, and GitOps-style promotion, but requiring Git for every automation makes simple "make automation for this" workflows too heavy. Direct Loops are acceptable when they can be exported, imported, reviewed, audited, and executed through the same contracts.

### Direct-only Loop authoring

Rejected. Some teams will want Loops to live next to application code, reviewed through merge requests, registered by CI, and executed by customer-hosted runners from immutable repository refs. Git-backed registration should be a first-class mode rather than an afterthought.

## Grilling Decisions

- Every Task must have a home placement. A Task without a home is an invalid durable work object.
- Task access does not need a heavy standalone access model immediately. The home placement provides primary context and default access; additional placements expose the Task through their TaskViews under the normal permissions for those views.
- TaskPlacement should target TaskViews in the full model, not a narrow Project-only slice. Project Boards, team boards, initiative views, agent queues, and reports are all TaskViews.
- Placement-local columns and order should exist in the full model. Canonical Task status remains execution truth; local columns are board/view presentation or triage state.
- Placement roles are `owner`, `participant`, and `observer`. Do not add an `impacted` role.
- TaskProfiles are configurable from the start. Built-in profiles seed the platform, but profiles are not just a hard-coded enum.
- Enabled Loops apply direct audited mutations. Requiring a human approval step for normal placement/routing automation recreates the manual work the model is meant to eliminate.
- Simple automations should be easy to author as rule-shaped Loops, while complex automations use the same LoopStep model with typed context, secure-exec Code Mode, AgentRuns, waits, retries, and customer-hosted code.
- Do not invent a Kitman-specific action DSL. Give LoopStep code a typed Kitman SDK/operation proxy and constrain it with capabilities, sandbox policy, budgets, runner selection, audit, and typed outputs.
- Support both Git-backed and direct Loop source modes. GitOps should be available without making Git mandatory, and direct Loops should be convenient without becoming database-only automation.

## Consequences

- Existing Task-centered API language remains aligned with ADR-0008.
- The current WorkItem schema should be removed or not merged.
- Initial implementation should define the full-scope TaskProfile, TaskView, TaskPlacement, and TaskRelation contracts/schema before adding UI or route breadth.
- Project Board queries read TaskPlacements for the Project Board TaskView instead of assuming `tasks.projectId` is canonical ownership. A participant placement on a Project Board renders there even when the Task's home `projectId` points at another Project.
- Cross-Project access and redaction rules become a core part of the Task graph contract.
- Loops become first-class consumers and maintainers of the Task graph rather than an afterthought.
- Loop implementation must include registration/export/import contracts early enough that direct Loops are portable and Git-backed Loops do not fork into a separate runtime.
