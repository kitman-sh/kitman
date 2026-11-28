# ADR-0047: Use Work Units for Runner execution

## Status

Accepted. Amended by [ADR-0079](0079-lease-every-work-unit-from-the-work-units-table.md): every Work Unit's lease lives in `work_units`.

## Context

Runners previously selected Projects locally and polled StepAttempt endpoints.
That duplicated scheduling decisions outside the control plane and retained two
lease protocols.

## Decision

The control plane claims one canonical Work Unit for a live RunnerReplica.
The Work Unit contains the frozen Project, execution, input manifest, and
credential-free RepoBinding metadata required to execute the work. A replica
presents its complete lease tuple for heartbeat, completion, or release.

An empty claim subscribes to a scoped WorkSignal, rechecks the authoritative
claim transaction, and waits for a bounded timeout. Signals are hints only;
they never contain work state or grant a lease.

Runner startup accepts only a Runner identity and installation configuration.
Each process registers a fresh Replica and marks it stopped during scoped
shutdown. Stopped Replicas are operational history, while disabled Runners are
an administrative scheduling state.

## Consequences

- The Runner does not accept a Project, backend, polling interval, or iteration
  selection at startup.
- Legacy StepAttempt runner polling endpoints and the generic RunnerBackend
  compatibility layer are removed.
- Scheduling, fencing, and RepoBinding selection remain server-owned.
