# Lease every Work Unit from the work_units table

- Status: Accepted
- Date: 2026-10-25
- Amends: [ADR-0047](0047-use-work-units-for-runner-execution.md) (one lease protocol, now also one store)
- Amended by: [ADR-0085](0085-finish-the-oldest-run-first.md) (the claim order), [ADR-0113](0113-retry-a-step-its-runner-lost-outside-its-attempts.md) (an expired agent Step or verification lease uses no attempt)

## Context

A Runner claims three kinds of Work Unit: a Run's orchestration, an agent StepAttempt and a verification. Each kind keeps its lease in its own table: `work_units`, `step_attempts` and `run_verifications`. Each table has its own claim, heartbeat, release, expiry and stop code. The Runner service finds which kind a Work Unit is by probing each table in turn. The three copies have drifted apart:

- A verification's expired lease is noticed only by the next claim. The worker's lease expiry does not cover verifications, so no signal is sent.
- Lease state for signals reads only orchestration and StepAttempt rows. A revoked or settled verification never sends its replica `LeaseRevoked` or `Settled`.
- Attempts are counted differently: `lease_attempt` from 0 on `work_units`, `attempt` from 1 on `run_verifications`, and a new StepAttempt row per retry.

## Decision

- `work_units` holds the lease of every Work Unit, of kind `orchestration`, `agent_step` or `verification`. Claim, heartbeat, release, lease expiry, fencing and lease state are written once, against `work_units`.
- A StepAttempt and a verification keep their domain state in their own rows: launch, Output, checkpoints, steers, checks and evidence. Each references its Work Unit, and its own lease columns are dropped.
- A Work Unit's id is the id of the StepAttempt or verification it leases. The id a Runner presents does not change, and a lease held while the migration runs stays valid.
- `lease_attempt` counts a Work Unit's claims, for every kind. A kind's attempt limit is counted in its own row: a verification's `attempt` rises only when its lease expires, as it does now, and an agent Step's attempt is its StepAttempt.
- Each StepAttempt has its own Work Unit. A retry is a new StepAttempt with a new Work Unit, whose fencing token continues from the previous attempt's.
- A Work Unit's kind decides only what differs between kinds: who may claim it (harness and SandboxBackend), the payload the claim returns, what completion settles, and what lease expiry does.
  - An expired orchestration lease is offered again.
  - An expired agent Step lease fails the attempt and starts the next one, up to the attempt limit, after which the Step fails.
  - An expired verification lease is offered again, up to the same limit, after which the Step fails.
- Only orchestration is limited to one active Work Unit per Run. A program may run agent Steps and verifications in parallel.
- Claims keep their current order: orchestration, then agent Steps, then verifications.
- Each kind moves in its own release. Its migration gives every program StepAttempt or verification a `work_units` row with its lease and a status mapped from its own. The code switches to `work_units` in the same release and stops naming the old lease columns.
- A later release drops the old lease columns and the signal triggers that name them, once no deployed release reads them.

## Consequences

- Signals, expiry and stop reach every kind through one path, which removes the drift listed above.
- `step_attempts` and `run_verifications` become domain records, and `work_units` becomes the only table a claim scans.
- A migration copies lease columns while Runners may hold leases, so each kind's migration and its code switch ship together. A release that moves a kind deploys stop-first, because an old and a new release serving at once would each honour a different copy of a lease.
- Keeping the old columns until a later release means an automatic rollback runs the previous release against a schema it knows.

## Not doing

- One Work Unit spanning all attempts of a Step.
- Changing the claim order or the attempt limit.
- Moving delivery or cache preparation jobs onto Work Units.
