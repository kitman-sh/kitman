# ADR-0035: Freeze Typed Context Manifests For Every Loop Step

## Status

Accepted

## Date

2026-08-02

## Context

Debugging unexpected AI behavior requires knowing exactly which Kits, Memories, Decisions, and Knowledge records reached each Loop step. Recomputing context from current records would make historical execution unverifiable.

## Decision

- Resolve and freeze a `TaskKnowledgeManifest` when each Loop step starts.
- Record every input's kind, stable source ID, version or content hash, scope, inclusion reason, resolution time, applied step, and authorized inspection target.
- Inject only accepted Memories and active Decisions. Omitted, rejected, deprecated, or superseded records retain a traceable omission reason.
- Treat Memories and Decisions as additive evidence; narrower scope does not silently overwrite broader evidence.
- Resolve executable Kit and Agent-environment choices by explicit numeric precedence: required beats recommended, higher-precedence recommended replaces lower, and conflicting required choices block execution.
- Keep manifests append-only for completed, failed, blocked, and cancelled runs.

## Consequences

- Timeline and Session views can trace behavior to exact context inputs.
- Updating a source record affects later steps or runs only; it never rewrites historical evidence.
- Protected content may be redacted, but identity, provenance, scope, version, and the reason for unavailability remain inspectable when authorized.
- Context assembly failures block the step rather than silently dropping required input.

