# 0029: Use provenance-separated support matrix evidence

## Status

Accepted.

## Context

Runner support spans deterministic contracts and observations that require
external execution. A local fixture can prove digest binding, policy mapping,
cleanup accounting, and protocol parsing, but it cannot prove a native arm64
runner, a real Docker/Kubernetes control plane, a managed Codex credential, or
provider quota. Treating all passing probes as one evidence class would make a
partial test look like a release certification.

## Decision

The support matrix has an immutable row manifest and a separate evidence
bundle. Every row names its architecture, capability, exact component-manifest
digest, and minimum evidence requirement. Evidence records distinguish:

- `observed` `synthetic` or `local` evidence, which is scoped to the harness
  that produced it;
- `observed` `native`, `credentialed`, or `native_credentialed` evidence, which
  is required only for rows that explicitly demand it; and
- `unavailable` `none` evidence, which has no observation timestamp or digest
  and cannot certify a required row.

Observed evidence is content-addressed and must pass redaction validation.
Evaluation rejects missing or mismatched rows, rejects synthetic evidence for
native/credentialed requirements, and returns `not_certified` whenever a
required row is unavailable. The strict CLI gate exits non-zero in that state.

The repository harness executes signed synthetic runner/preflight probes,
DevelopmentEnvironment lifecycle probes, and deterministic providers for
`just-bash`, `secure-exec`, Docker, Kubernetes, DirectModel, and Pi. Native
Codex and quota manifests are parsed and pinned, but their real rows remain
unavailable until independently observed on the required native and
credentialed runtime.

## Consequences

- A passing local command is useful evidence without being a false release
  claim.
- Native architecture and credentialed provider work cannot be silently
  substituted with emulation, fixtures, or parser tests.
- Component manifest changes invalidate the matrix through exact digests.
- Full certification requires an operator-controlled evidence path in addition
  to the repository fixture harness.
- CI remains disabled; local validation and strict certification commands are
  still runnable.
