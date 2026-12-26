# Hand off Runner updates side-by-side under a local supervisor

- Status: Accepted
- Date: 2026-12-26
- Task: KIT-1312

## Context

With automatic updates, a managed Runner kept claiming work until a quiet moment when it held no Step and no in-flight claim, then switched `~/.local/bin/kitman` and exited for its service manager to restart it. A one-slot Runner hits that quiet moment between Steps, but a Runner with several slots and a full queue rarely has every slot free at once, so it can stay on an old release indefinitely unless a person forces a switch or Kitman refuses its client protocol.

A deadline-based drain was already rejected (KIT-936) because stopping claims and cutting running agent Steps loses work. At the same time, a Runner on a host machine runs under `systemd` (`KillMode=control-group`, `Restart=on-failure`) or `launchd` (`KeepAlive`), and its `RunnerReplica` capacity is enforced per replica in Kitman Cloud ([ADR-0025](0025-use-runner-replicas-for-scaled-agentrunner-deployments.md)) across its `io` and `compute` resource pools ([ADR-0133](0133-give-work-a-resource-class-and-a-runner-a-pool-for-each.md)).

## Decision

- **A managed `kitman runner start` runs a thin local supervisor as the service's main process**, spawning the Runner worker as a child process. Container Runners (`container: true`, including Kubernetes pods updated by their orchestrator) run the worker directly without the supervisor, and Engine and Egress remain separate services with their own lifecycles ([ADR-0125](0125-run-every-run-in-a-microvm-of-its-own.md)).
- **Updates hand off side-by-side.** When a new release is downloaded and verified, the active worker stops claiming, waits for any in-flight claim RPCs to settle, and asks the supervisor to start the new binary as a second worker beside it. The two workers register as distinct `RunnerReplica`s under the same logical Runner, requiring no API or database schema changes.
- **The link switches only after the new worker is ready.** The supervisor starts the new worker directly from its versioned binary path. Only after the new worker registers its replica, opens Runner RPC, and reports `ready` does `~/.local/bin/kitman` switch to it. If the new worker fails before `ready`, the old worker resumes claiming and reports `update_failed`.
- **The two versions share the Runner's configured slot budget locally.** Each draining worker reports its in-flight `io`, `compute`, and `exclusive` counts to the supervisor over a versioned local IPC channel (`127.0.0.1:0` with a per-supervisor token) whenever work finishes. The active worker subtracts the summed occupied counts from its configured `io` and `compute` pools, blocks `compute` while a draining worker holds `exclusive`, waits for draining `compute` work to reach zero before running its own `exclusive` work, and wakes its idle slots immediately whenever an occupied count drops.
- **Only the active worker heartbeats the logical Runner.** Once the new worker is `ready`, each draining worker stops calling `heartbeatRunner` (so the Runner's reported version, applied settings, and problems do not flap back to the old release) and continues only `heartbeatRunnerReplica` (with `drainState: 'draining'` and zero advertised capacity, so fleet slot totals do not double-count) plus per-Work-Unit lease heartbeats until its last Step finishes, then calls `stopRunnerReplica` and exits cleanly.
- **Handoff workers skip host-wide crash cleanup.** A worker started beside a draining sibling skips startup `removeRunnerTerminals`, `reapRunner`, `clearScratch`, `updateHerdrCore`, and idle-assumed cache/image pruning so it cannot disturb the draining worker's live Steps. A draining worker exiting after handoff skips `herdr-core` server shutdown on shared Runners.

## Consequences

- Multi-slot host Runners move to new releases automatically under continuous load without cutting agent Steps or Verifications and without pausing claims on freed slots.
- `systemd` unit files, `launchd` plists, cgroup slice placement, `journalctl` logging, and `kitman runner status/logs/restart` need no changes; `MainPID` stays alive across updates without incrementing `RestartSteps`.
- The supervisor process stays on the version that started the service until the next service restart, so the supervisor-worker IPC protocol must evolve only additively.
- An already-deployed Runner needs one last restart onto the release that introduces the supervisor before subsequent updates hand off side-by-side.

## Rejected alternatives

- **Spawning a detached peer or transient systemd unit from the old process.** Under `systemd`'s default `KillMode=control-group`, exiting `MainPID` kills children in the service cgroup; escaping the cgroup breaks `runnerSlicePlacement`, `journalctl`, `kitman runner status/restart`, and requires a separate design for macOS `launchd`.
- **Sharing slot budgets across replicas in Kitman Cloud.** [ADR-0025](0025-use-runner-replicas-for-scaled-agentrunner-deployments.md) models multiple `RunnerReplica`s as independent horizontal scale units (such as Kubernetes pods), each with its own full capacity. Summing capacity across replicas in the control plane would break horizontal scaling and still require local process supervision on hosts.
- **A drain deadline (revisiting KIT-936).** Stops claiming during drain and cuts running agent Steps when the deadline expires.
