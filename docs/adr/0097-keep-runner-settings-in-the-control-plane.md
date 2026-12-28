# Keep Runner settings in the control plane

- Status: Accepted
- Amended by: [ADR-0126](0126-give-each-work-unit-its-own-access-and-deploy-where-the-app-lives.md) (a machine's consent to deploys is local too), [ADR-0127](0127-start-work-by-its-learned-size-and-the-room-a-runner-has.md) (a Runner that works in Environments is set by memory and processor, once its owner agrees)
- Date: 2026-11-15
- Amends: [ADR-0088](0088-keep-a-steps-agent-to-its-own-credential.md) (where a personal Runner's sandbox and check hosts are set, and that a personal Runner whose sandbox is missing runs another one it can instead of stopping)

## Context

A Runner's behavior came from environment variables on its host: `KITMAN_RUNNER_CONCURRENCY`, `KITMAN_RUNNER_SANDBOX`, `KITMAN_RUNNER_DOCKER_IMAGE`, `KITMAN_RUNNER_CHECK_HOSTS`, `KITMAN_RUNNER_CHECK_DOCKER_IMAGE` and `KITMAN_RUNNER_CHECK_REGISTRY_IMAGE`. Nobody could see or change them from Kitman; changing one meant a systemd drop-in and a restart, and the Runner's capabilities showed the sandboxes it could run, not the one it ran.

## Decision

- **Kitman keeps a Runner's settings**: concurrency (1 to 32), sandbox (`srt`, `docker` or `host`), Docker image, check hosts, and the images of a pipeline check's own Docker daemon and registry mirror, each image pinned by digest. A personal Runner's owner or a Workspace admin changes them; a shared Runner never takes `host`.
- **Each change is a `runner_setting_changed` audit event** on the Runner, with the setting, the old and new value and who made it, which its settings history reads.
- **The Runner reads them at start and in each heartbeat.** It applies concurrency at once, by gating the claims of a fixed set of slots, one per Work Unit it may run; the sandbox for the Steps and checks it starts next, while a running Step keeps its own; check hosts for the next checks; and images when it starts. It reports what it applies, and its page shows where that differs.
- **A personal Runner whose sandbox this machine cannot run runs another one it can**, and reports `sandbox_missing`, instead of stopping as ADR-0088 had it: at start `srt`, else `docker`; after a change the one it runs already, unless that is `host`, else `srt`, else `docker`. It never falls back to `host`. With no sandbox it can run, it stops at start, and after a change keeps the one it runs. A shared Runner runs where it can without a Problem.
- **Running agents on the host takes the machine's consent**, `KITMAN_RUNNER_ALLOW_FULL_ACCESS=1`, which Kitman cannot give. A Runner set to `host` without it runs agents in `srt` and reports `full_access_refused`, so a compromised or mistaken control plane cannot turn off a machine's sandbox. A machine that set `KITMAN_RUNNER_SANDBOX=host` itself has given that consent while the variable stays.
- **What starts the Runner or protects its host stays local**: its id, the API URL, the credential file, that consent, `KITMAN_RUNNER_FULL_ACCESS` (its use of the machine's own delivery tools and logins) and `SSH_AUTH_SOCK`.
- **Checks can have a sandbox of their own.** `checkSandbox` names one, or is null, the default, to follow `sandbox`. `vm` ([ADR-0125](0125-run-every-run-in-a-microvm-of-its-own.md)) in `sandbox` covers agents and checks, and in `checkSandbox` checks alone; a shared Runner may use both, but never `host` in either. While `vm` is missing for checks they run where the agents do, never on the host while another sandbox is left.
- **`vm` that cannot run is a Problem on a shared Runner too**, since only a person sets it: `sandbox_missing` names what is missing. A Runner advertises `vm` for a kind of work only when its kitman runs that work in VMs and a test VM started.
- **A Runner names the sandboxes it reads** in a header of each call. Kitman sends one from before `vm`, which names none, the default sandbox instead, and leaves out `checkSandbox`; its settings stay as they were set.
- **A Runner has memory and processor settings**, `memoryGib` and `cpuCores`, each `auto` or a number of at least 1 ([ADR-0127](0127-start-work-by-its-learned-size-and-the-room-a-runner-has.md)). It reports what they come to on its machine at each heartbeat. It names the settings it reads in a header of each call, and Kitman leaves both out for one that does not name them.
- **A Runner's Environments can go back a version of a Harness.** `previousHarnesses` lists the Harnesses that get the older of the two versions a `kitman` release pins, from the next Environment on. Kitman leaves it out for a Runner that does not name it in that header.
- **A Runner's Environments have one disk budget**, `environmentDiskGib`: `auto`, a third of the disk, or a number of at least 20. One number covers snapshots, images, Harnesses and Engine versions, since they fill the same disk; the Runner deletes by last use what no Environment uses, the cheapest to make again first. Kitman leaves it out for a Runner that does not name it in that header.
- **The old variables migrate once.** A Runner reports the values they give as it starts; Kitman adopts each one for a setting nobody has set yet, recorded as a change by its environment variables, and leaves out what it would refuse and a shared Runner's sandbox, which the variable never set. After that the Runner warns at each start for each one still set and ignores it. A control plane that keeps no settings refuses a heartbeat carrying them, so the Runner sends them only to one that answers with settings, and against an older one still reads them from its environment.

## Consequences

- Kitman shows which sandbox a Runner uses, not only the ones it could, and why a Runner behaves as it does.
- A new image needs the Runner to restart: the agent backend and the check daemons are built once, at start, and rebuilding them under running Steps would remove their containers.
- A raised concurrency claims more work from the next work signal, or within a minute without one, since slots that found the queue empty wait for a signal.
- Per-check approved hosts (KIT-185) replace the Runner-wide check hosts for shared Runners.
