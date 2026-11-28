# ADR-0044: Use stable resource references for TaskProfile Loop defaults

## Status

Accepted. Superseded in part by [ADR-0049](0049-orchestrate-work-and-let-trackers-own-issues.md), which retires TaskProfile Loop defaults (default Loops return through Task Types in [ADR-0057](0057-choose-default-loops-by-task-type.md)), and [ADR-0051](0051-build-without-mandatory-quality-passes.md), which removes architecture and simplification from the Engineering Loop. [ADR-0058](0058-deploy-loops-and-configuration-as-packages-from-ci.md) replaces aliases for Loops and Agents: their ids resolve through the layers to the deployed Package version. Stable Resource References for Kits stand.

## Date

2026-08-20

## Context

TaskProfiles need to select different default orchestration: engineering profiles should enter the Engineering Loop, while research and other profiles may select specialized Loops. Tasks must still be able to override their default.

Loops reuse Agents, and Agents compose Kits. Requiring every TaskProfile, TaskLoopBinding, Loop, and Agent to copy exact downstream versions would make one approved update require edits throughout the resource graph. Conversely, resolving mutable references without recording exact inputs would make execution history unverifiable.

Kitman already governs Loop aliases and freezes typed context manifests. TaskLoopBinding is the separate Task selection seam, and admitted execution must remain reproducible.

## Decision

- TaskProfile may select a default Loop through a governed Stable Resource Reference. An explicit TaskLoopBinding overrides the profile default.
- Bug, Feature, Design migration Feature, and Incident profiles select the Engineering Loop by default. Other built-in profiles remain unchanged until they have an explicit specialized Loop contract.
- TaskLoopBinding may follow a stable Loop reference or select an exact LoopVersion. A new LoopRun resolves the current reference into an immutable LoopVersion and execution closure; active and historical LoopRuns never move.
- Loops reference reusable Agent identities, and Agents reference only the stable Kits they need. The Engineering Loop and specialized Loops share the same Implementer, Code Reviewer, Architecture Improver, and Code Simplifier Agents.
- Structural skills are supplied through complete Matt Pocock and Addy Osmani process Kits. An Agent that attaches either process Kit receives its full collection for now. Backend, Frontend, and DevOps remain separate technology Kits, assigned as default Workspace Kits and published as Workspace-visible Marketplace resources.
- Moving a `stable` alias is the single governed update point for future consumers. Activation remains approved, audited, conflict-checked, and reversible.
- At execution time, stable Loop, Agent, Kit, and Skill references resolve to exact versions and digests recorded in the applicable immutable execution and context snapshots. Updating a source may affect later resolutions, but never rewrites an active step or historical evidence.

## Consequences

- Updating an approved Loop, Agent, Kit, or Skill version does not require editing every consumer.
- New executions follow the activated stable graph automatically, while completed work remains reproducible.
- Current contracts that require only `loopVersionId` on TaskLoopBinding or exact `AgentPinnedKitRef` values must separate stable selection from resolved execution snapshots.
- Stable references are not ungoverned `latest` pointers: activation policy, provenance, resource versions, exact digests, rollback, and audit remain mandatory.
- TaskProfile defaults do not make a Loop mandatory; Tasks may select another allowed Loop or exact version.
- Projects inherit the three technology Kits through default Workspace policy and retain the audited opt-out defined by Workspace Kit policy.

## Not doing

- Rewriting active LoopRuns when an alias moves.
- Copying process skills into every technology Kit or Agent.
- Making Engineering Loop the default for container, reference, Spike, or generic Task profiles without a sharper execution contract.
