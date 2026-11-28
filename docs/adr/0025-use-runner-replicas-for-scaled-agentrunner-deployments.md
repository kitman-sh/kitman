# ADR-0025: Use RunnerReplicas For Scaled AgentRunner Deployments

## Status

Accepted

## Date

2026-07-02

## Context

AgentRunners need to run on a single workstation, a CI host, a Docker deployment with multiple containers, several Linux daemon workers, or a horizontally scaled environment such as a Kubernetes Deployment with three replicas. If each process, container, or pod becomes a separate AgentRunner, users see duplicated configuration and fleet health becomes noisy. If one worker becomes an elected leader, scale and failure recovery are weaker than the pull-based lease model already chosen for AgentRuns and Loop Steps.

The model must preserve Kitman Cloud as the canonical work and lease authority, avoid duplicate execution, support cache reuse without making runner-local state canonical, and expose enough telemetry to debug queueing, saturation, cache misses, and replica failures.

## Decision

Model `AgentRunner` as the logical runner installation or fleet. Model each live worker process, service, container, or pod as a `RunnerReplica` under that AgentRunner.

Each RunnerReplica heartbeats independently, reports capacity, active leases, drain state, cache hints, current phase, and safe telemetry. Work-unit claims are owned by a RunnerReplica and fenced with a lease ID, attempt, and fencing token. Normal work does not require Kubernetes leader election; all replicas may claim work when they have capacity, and Kitman Cloud serializes claims, eligibility, priority, concurrency, fairness, and lease expiry.

Cache reuse stays an optimization. Replicas may report warm cache hints so scheduling can prefer a warm replica, but correctness cannot depend on cache affinity. Cache-key locks or prepare-env work units prevent multiple replicas from cloning, installing, or building the same DevelopmentEnvironment at once.

## Alternatives Considered

### One AgentRunner per process, container, or pod

Pros: simple process identity.

Cons: duplicates runner configuration, makes one deployment look like many unrelated runners, complicates capability aggregation, and weakens operator observability.

Rejected because a scaled deployment should be one runner fleet with multiple live replicas.

### Runtime leader election for all work

Pros: easy to reason about one active claimer.

Cons: wastes replicas, creates failover gaps, and duplicates lease semantics that Kitman Cloud already owns.

Rejected for normal work. Leader election remains acceptable only for optional maintenance when that maintenance cannot be modeled as normal work units.

### Stateful or stable-identity workers by default

Pros: stable network and storage identity.

Cons: unnecessary for stateless runner claim loops and can make scaling and replacement slower.

Rejected as the default. Ordinary services, containers, Deployments, or process supervisors are the normal shape; StatefulSets, pinned workers, or PVC-per-replica caches can be selected only when a cache/storage policy needs stable replica storage.

## Consequences

- Runner dashboards need two levels: AgentRunner fleet health and RunnerReplica health.
- Claim, heartbeat, completion, and telemetry APIs need `runnerReplicaId` alongside `agentRunnerId`.
- Lease completion must validate the current fencing token.
- Operators can scale runner Deployments horizontally without registering new logical runners.
- Cache metrics and cache-key locks become important for performance at scale.
