# ADR-0037: Make A Direct Canonical Pre-Launch Cutover

## Status

Accepted. Amended by [ADR-0053](0053-manage-tasks-in-teams-with-triage.md): its cutover migrates existing Task rows instead of reseeding them.

## Date

2026-08-02

## Context

Kitman has no users or external consumers. Preserving old product terminology, routes, schema, or contracts would add complexity without protecting anyone and would leave two competing models for future implementation agents.

## Decision

- Replace the old model directly with the canonical Task, Members, Loop, LoopRun, LoopStepAttempt, Agent, Runner, Session, Kit, Memory, Decision, and Artefact vocabulary.
- Update Web, CLI/TUI, MCP, worker, runner, API, SDK, live events, fixtures, tests, telemetry, and documentation together.
- Do not add compatibility aliases, redirects, versioned legacy contracts, dual reads/writes, feature flags, deprecation windows, or consumer telemetry gates.
- Delete superseded routes and the web `compatibilityTargets` map. The root route may redirect to `/today` as normal application routing.
- Prefer clean schema creation plus development reset/reseed over preservation migrations when simpler.
- Keep Effect Workflow as an internal implementation substrate. Use `LoopRun` as the sole execution root and `LoopStepAttempt` as its attempt/evidence record, as refined by ADR-0038. Do not retain a separate per-Agent run resource.

## Consequences

- V1-V4 form one release-blocking clean-cut sequence.
- Recovery uses source control and development database reset/reseed, never the old contract.
- Repository vocabulary scans, generated-contract checks, route manifests, clean-database creation, and all first-party builds/tests prove completion.
- Legacy code, schema, routes, events, fixtures, flags, and docs are deleted in the same migration rather than deferred.
