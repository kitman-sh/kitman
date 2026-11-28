# ADR-0036: Use One Governed Marketplace Resource Lifecycle

## Status

Accepted. Superseded in part by [ADR-0058](0058-deploy-loops-and-configuration-as-packages-from-ci.md): the Marketplace carries Kits only; Loops and Agents are shared as code.

## Date

2026-08-02

## Context

Kitman already has a governed Kit preview and adoption lifecycle. Sharing Agents and Loops through Marketplace must not introduce weaker parallel governance or hidden remote execution dependencies.

## Decision

- Use one versioned Marketplace resource envelope for `kit`, `agent`, and `loop_bundle`.
- Require publisher identity, visibility, immutable version, provenance/content digest, compatibility, trust/review/lifecycle state, capability impact, and installability.
- Require a valid SPDX license expression for public or organization-visible resources. Unlicensed resources remain workspace-only.
- Offer an adoption preview. It names local resources, version pins, Runner/environment requirements, approvals, conflicts, and rollback/disable behavior.
- Adoption creates local resources that follow the latest version unless the adopter pins one. Agent adoption creates a draft local Agent version; LoopBundle adoption creates a draft LoopChange and never activates automation silently.
- Forbid secrets, resolved credentials, raw logs, prompts, and local paths in catalog metadata or bundles.

## Consequences

- Kits ship first; Agents and LoopBundles ship only after lifecycle parity tests pass.
- Every adoption is audited and supports safe update, rollback, disable, and uninstall where the resource permits it.
- Rejected resources never materialize. Deprecated versions remain inspectable for rollback but cannot be selected for new adoption.
- Marketplace search and detail can expose trust, compatibility, license, version, and adoption state consistently across resource kinds.

