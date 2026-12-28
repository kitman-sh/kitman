# Hand off Runner updates side by side under a local supervisor

- Status: Accepted
- Date: 2026-12-27
- Task: KIT-1312
- Amends: [ADR-0082](0082-run-agents-in-herdr-core-terminals.md) (when a Kitman update also updates herdr-core)

## Context

With automatic updates, a Runner kept claiming until a moment when it held no Step and no claim, then switched `~/.local/bin/kitman` and exited for its service manager to restart it. A Runner with several slots and a full queue rarely has every slot free at once, so it could stay on an old release until a person pressed "Switch now" or Kitman refused its client protocol.

KIT-936 rejected a deadline, because the drain after it stops claims and cuts agent Steps. A Runner on a machine runs under systemd, which kills its service's whole control group once the main process exits, or under launchd. Kitman enforces capacity for each `RunnerReplica` ([ADR-0025](0025-use-runner-replicas-for-scaled-agentrunner-deployments.md)), in an `io` and a `compute` pool ([ADR-0133](0133-give-work-a-resource-class-and-a-runner-a-pool-for-each.md)).

## Decision

- **`kitman runner start` runs a small supervisor, and the Runner is its child process, a worker.** The supervisor is the service's main process for as long as the service runs. A stop on purpose ends it with 0, and a worker that crashes alone ends it with that exit code, so the service manager restarts the service as before. A Runner in a container, or one started from a credential file, has no supervisor: its orchestrator updates it.
- **An update starts the new version beside the old one.** The old worker downloads and checks the release, and the supervisor starts it from its versioned path. The two are separate `RunnerReplica`s of one Runner, which needs no change to the API or its database.
- **The old worker claims until the new one is ready.** Ready means that it registered its replica, was heard by Kitman and opened its Runner RPC, which can take minutes. The supervisor then links `~/.local/bin/kitman` to the new version, and the old worker stops claiming, waits for the claims it has open and says what it holds. Only then does the new worker claim. A worker that ends before it is ready, or that `kitman` cannot be linked to, changes nothing: the old one never stopped claiming, and reports `update_failed`.
- **Workers share the Runner's slots by age.** The supervisor tells each worker what the workers started before it still hold, and the worker claims within the rest. A deploy takes no slot ([ADR-0137](0137-run-every-deploy-beside-a-runners-slots.md)), so what an old worker holds leaves the new one as many deploys at once as before. What an old worker holds only shrinks once it has settled its claims, so a late report leaves a slot idle for a moment and never fills it twice. A release that arrives while an old worker still finishes adds a third worker, by the same rule. One that the new worker asks for before it claims starts once it does.
- **The worker that claims lends compute permits to older ones.** An old agent Step may still ask for a check, as `kitman verify` does. Its worker borrows the permit from the worker that claims, through the supervisor, so both count against one limit. No check starts beside `exclusive` work of either worker.
- **The worker that claims speaks for the Runner.** An old worker sends no Runner heartbeat any more, only its replica's, which drains with no capacity, and those of its Work Units. Once its last Step ends, it stops its replica and exits.
- **A worker that starts beside another leaves the machine as it is.** It removes no terminals, processes, scratch files, caches or images, and does not move the service into its slice. It updates herdr-core only when the core that runs cannot serve it, since that restarts the core under the old worker's Steps. herdr-core otherwise follows at the next start of the service. Engine and Egress switch, and Environments and Egress policies left behind are removed, only once one worker is left. The last worker to leave stops a shared Runner's herdr-core server; the supervisor tells each one that leaves whether it is the last.
- **A crash beside another worker does not end the service.** The worker that claims stops what the attempts of a crashed older one left. When the worker that claims crashes, the supervisor starts another after 5 seconds, and twice as long after each further crash, up to a minute.
- **They talk over a loopback port, with a token of the supervisor's own.** The supervisor stays on the version that started the service, so messages and their fields are only ever added.

## Consequences

- A busy Runner moves to a new release with no pause in its claims and no Step or check cut. For that time it needs memory for two Runner processes.
- Units, plists, the cgroup slice, `journalctl` and `kitman runner status`, `logs` and `restart` work as before.
- Two processes may use one clone of a repository, so git work in a clone takes a lock that holds between processes.
- A Runner that is already deployed updates once more in the old way, onto the first release with a supervisor.
- A fix to the supervisor itself reaches a machine when its service restarts.

## Rejected alternatives

- **Start the new version from the old process, detached or as a systemd unit of its own.** systemd kills a child with the service's control group. A process outside of it is lost to the slice, the journal and `kitman runner status`, and launchd needs another design.
- **Stop claiming before the new version starts.** It fixes what the old worker holds earlier, but freed slots stay idle for as long as the new one takes to start.
- **Share the slots in Kitman.** Replicas of one Runner are units to scale by, such as pods, each with its own capacity. Adding them up would break that.
- **A deadline for the quiet moment.** It stops claims and cuts agent Steps, as KIT-936 found.
