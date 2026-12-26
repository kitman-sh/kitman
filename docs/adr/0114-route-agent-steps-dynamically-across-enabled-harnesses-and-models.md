# Route agent Steps dynamically across enabled Harnesses and models

- Status: Accepted
- Amended by: [ADR-0117](0117-offer-an-opencode-model-only-where-its-provider-is-signed-in.md) (an OpenCode choice needs its provider's login, and a provider that trains on what it is sent needs an admin's acceptance)
- Date: 2026-12-17
- Amends: [ADR-0067](0067-run-agents-on-the-harness-the-runner-has.md) (Agents route across the Workspace's enabled Harnesses and models by semantic role and domain rather than pinning models in Kits or falling back only to a Runner's default Harness)

## Context

Kitman's shipped Kit (`@kitman-sh/software-engineering`) pinned `harness`, `model`, and static `fallbacks` directly on Agent declarations. That created four problems:

1. Teams could not enable or disable Harnesses or specific models at the Workspace or Runner level without forking Kits and rewriting Agent definitions.
2. Every `implementer` Step ran on the same pinned model even though models differ in strength across domains (`backend`, `devops`, `performance` versus `frontend`, `design`, and `planner`).
3. Pinned models went stale on new releases and ignored a Workspace's cost and quality posture for low-effort Steps such as `planned-implementer`.
4. In heterogeneous fleets (for example, a host Runner with Antigravity and Claude Code beside a Docker Runner with Claude Code only), greedy first-idle claiming let the less-capable Runner immediately downgrade a Step to a secondary choice while a `#1`-capable Runner was online and available.

## Decision

1. **Zero-config Workspace routing policy with layered controls.** A Workspace's `modelRouting` policy lives in `organizations.metadata` (`WorkspaceModelRoutingPolicy`, exposed on Workspace settings and `GET /workspaces/:workspaceId/model-routing`). Every Runner-detected, sandbox-compatible, and Runner-enabled Harness participates by default. Workspace admins can disable Harnesses (`disabledHarnesses`) or models (`disabledModels`), add custom/BYO models (`customModels`), choose a `posture` (`best`, `balanced`, or `budget`), toggle `crossVendorReview` (enabled by default), and define explicit `role` or `role:domain` `overrides`. Individual Runners can opt out of specific Harnesses or models through `disabledHarnesses` and `disabledModels` in `runners.settingsJson`.
2. **Declarative Model Catalogue and deterministic ranker.** `@kitman/core` owns `CuratedModelCatalogue`, where each entry declares `{ id, harness, model, provider, tier, supportsEffort, strengths: { roles, domains }, priority }`. Workspace `customModels` merge over the curated catalogue by `id`. `routeModelChoices` filters disabled Harnesses and models, scores remaining candidates deterministically from tier fit for `(effort, posture)`, domain match, role match, and priority, and breaks ties stably.
3. **Strict precedence fold.** Each agent Step resolves its ordered candidate chain in five layers:
   1. Explicit Step or Run override (`step-override`).
   2. Workspace explicit override: `overrides["<role>:<domain>"]` before `overrides["<role>"]` (`workspace-override`).
   3. Kit explicit `harness` or `model` pin on a third-party or custom Agent (`kit-pin`).
   4. Dynamic router over the Workspace's enabled pool (`auto`).
   5. Runner `preferredHarness` safety net if no catalogued model matches (`default`).
4. **Deterministic, monorepo-friendly domain inference.** `WorkDomain` is a closed vocabulary of six values: `frontend`, `design`, `backend`, `devops`, `performance`, and `general`. `inferWorkDomain` resolves it without external LLM calls in strict precedence order: explicit Step/Task domain → Agent's inherent `domain` → touched-file path heuristics (dominant domain at 75% or more, otherwise `general`) → Repository domain or markers → `general`. Completed attempts record `changedPaths` in `stepAttempts.launchJson` so downstream Steps in the same Run inherit path-derived domain context.
5. **Cross-vendor review.** When `crossVendorReview` is enabled and the Step's `RoutingRole` is `reviewer` or `judge`, Kitman inspects prior attempts in the same Run to determine the authoring `ModelProvider` (`anthropic`, `google`, `openai`, `deepseek`, `other`). Candidates matching that provider are stably partitioned after candidates from other providers and never dropped, so single-provider fleets still complete reviews.
6. **Best-available-in-fleet claiming.** Single-runner evaluation stays pure in `offeredChoice`. A fleet helper (`bestFleetChoiceIndex`) computes the best unheld choice index achievable by any online Runner in the Workspace. `claimAgentStep` claims a Step only when the claiming Runner can serve a choice at or ahead of `bestFleetChoiceIndex`. A less-capable Runner never downgrades a Step while a `#1`-capable Runner is online and unheld, yet `#2` is claimed immediately when all `#1`-capable Runners are offline or under a Harness Hold.
7. **Semantic Kit Agents and Oversight.** `AgentFields` and `AgentDeclaration` gain optional `role?: RoutingRole` and `domain?: WorkDomain`. `@kitman-sh/software-engineering` removes hardcoded `harness`, `model`, and `fallbacks` from its shipped Agents and declares semantic `role`, inherent `domain` (`climber` → `performance`, `releaser` → `devops`), and `effort`. Platform Oversight (`platformJudge`) declares `role: 'judge'` so it routes dynamically with cross-vendor avoidance. Each StepAttempt freezes its `StepRoutingProvenance` (`role`, `domain`, `domainSource`, `effort`, `posture`, `source`, `crossVendorAvoided`) in `stepAttempts.launchJson`.
8. **Proactive quota seam for Phase 2.** Phase 1 uses Kitman's existing reactive `runner_harness_holds` and `quotaWait` pipeline. Availability checks are isolated behind the fleet availability seam so Phase 2 proactive subscription usage polling can plug in without changing the router or policy schemas.

## Consequences

- Teams get domain-matched, cross-vendor routing immediately across whatever Harnesses their Runners have installed and logged in, with no Kit forks required.
- Workspace overrides take precedence over third-party Kit pins, while third-party Kits that pin a model still work when no Workspace override is set.
- Every Run and StepAttempt records exact routing provenance, and Workspace Settings plus `kitman routing` show a live Routing Preview Matrix against fleet supply.
- Resumed attempts keep the Harness and model they launched on; mid-conversation Harness switching remains out of scope.
- Adding or re-ranking curated defaults requires updating `CuratedModelCatalogue` in `@kitman/core`, though Workspaces can adopt new models immediately via `customModels`.

## Rejected alternatives

- **External LLM domain classifier.** Adds latency, extra API keys, and non-deterministic routing; path heuristics plus explicit and Agent-inherent domains are deterministic and free.
- **Dropping same-provider models on review.** Would stall Workspaces that only run one provider; partitioning them after other providers gives cross-vendor preference without stalling.
- **Greedy first-idle claiming.** Lets a Docker-only Runner downgrade `#1` work whenever it polls first while a `#1`-capable host Runner is online.
- **Per-user model routing policies.** Splits team routing behavior across individuals; `user_agent_preferences` remains scoped to `kitman sync`.
