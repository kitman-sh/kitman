# Run agents in herdr-core terminals

- Status: Accepted
- Amended by: [ADR-0138](0138-hand-off-runner-updates-side-by-side-under-a-local-supervisor.md) (a Runner that updates beside its old version updates herdr-core only when the running core cannot serve it, and otherwise at the service's next start)
- Date: 2026-11-01
- Amends: [ADR-0060](0060-run-agents-only-through-an-agent-backend-in-srt-or-docker.md) (the herdr session), [ADR-0065](0065-onboard-in-the-web-and-pair-machines-with-one-command.md) (what the pairing command installs)

## Context

The herdr Agent Backend drives the monolithic `herdr` multiplexer over its session socket, protocol 22. Each Run is a herdr workspace and each StepAttempt a tab. herdr is now split in two: `herdr-core` (`hc`) runs terminals and keeps them alive, and `herdr-app` is the window that arranges them. herdr-core has no workspaces, tabs or panes. It has flat terminals with labels, and agent status comes from the program itself over OSC 7501. Claude Code, Codex, Pi and OpenCode all report it.

The legacy integration also polls `agent.wait` every 100 ms, stops an agent by typing ^C bytes, and fills a Harness's PATH with a wrapper script so herdr launches it inside `srt`.

## Decision

- **herdr-core replaces `herdr`, with no fallback.** The Agent Backend speaks herdr-core's JSON-RPC API, protocol generation 1. It accepts a core only when `hello` reports generation 1 and the methods and features it uses. It pins no version.
- **Updating Kitman updates herdr-core.** Every time a Runner starts, it runs `herdr-core update` for its session before it connects. Because the Runner updater restarts the Runner after every Kitman update, herdr-core moves along with Kitman, and a reboot catches up too. The command takes the latest release and restarts the core, and terminals keep running through the restart. It never uses `--force`, so it never crosses into another protocol generation before Kitman supports one. A failed update, such as no network or an install that a package manager manages, does not stop the Runner. It runs on the installed core and reports `update_failed`, as a failed Kitman update does, so a machine stuck on an old herdr-core is never silent.
- **The Runner reaches the core through `herdr-core connect`.** It runs one long-lived child for requests and opens a separate connection for each long wait or event stream, because one connection answers its requests in order. Kitman computes no socket paths. It invokes `herdr-core`, never `hc`, because a window manager may ship its own `hc`.
- **Each StepAttempt runs in one terminal, or a second when the first never settles.** `terminal.run` starts the Harness with its argv, working directory and environment. Under `srt` or `docker`, the argv is the sandbox command wrapping the Harness, so the PATH wrapper goes away. The terminal carries the labels `kitman.run`, `kitman.attempt` and `kitman.runner`, which is how a Runner finds the terminals it made.
- **Status comes from the core.** The Harness is ready once it reports any status other than `working`. A turn ends when `turn` advances past the prompt's turn, and `blocked` means it needs a person. The Runner follows the terminal's events and polls nothing but the brief: while herdr-core refuses it because the terminal's output has not settled, the Runner sends it again every 500 ms for 2 minutes, longer under load, up to 6. A terminal that never settles is removed and the Harness started once more in a fresh one, in a scope of its own; when that one does not settle either, the Step fails with `terminal_unsettled`, a failure of the Runner's infrastructure. A terminal that never reports a status within the launch timeout fails its launch. A core restart, which every update does, ends every connection while the terminals keep running, so an attempt reconnects and rebuilds from the core's snapshot, and fails only when no connection comes back within 30 s.
- **A turn ending is not the agent stopping.** A Harness can wake its agent by itself, as Claude Code does when a background command exits, so a turn that ends with no Output and a live terminal starts an idle grace of 60 s. A sign from the Harness ends the grace and the agent goes on. A grace that expires reads the terminal from the core, because events stop while the core restarts, then reminds the agent to submit. After two reminders with no sign, one more grace fails the Step with `output_missing`. Reminders are per idle period, not per Step: an agent working on a turn after the one a reminder went in woke by itself, which restores both, and the reply to a reminder restores nothing. The rule lives in the Agent Backend and reads only `status` and `turn`, so it holds for every Harness.
- **Stopping is the core's job.** Cancel and teardown call `terminal.interrupt`, then `terminal.kill`, then `terminal.rm`.
- **Sessions.** A personal Runner uses its owner's default core, so the owner can find the agents with `hc ls` and attach to them. It labels each terminal `herdr.space=kitman-<run>` and `herdr.tab=<step>-<attempt>`, so herdr-app, if the owner runs it, shows each Run as a space and each Step attempt as a tab, and closes the space with its last tab. The tab id names the attempt because herdr-app needs tab ids unique across spaces. A shared Runner uses a core of its own under `HC_SESSION=kitman-<runner digest>`, labels nothing for the app, and stops that core when it exits. Each StepAttempt and check gets an `HC_SESSION` of its own, so a herdr-core command run there reaches neither the Runner's core nor its owner's. The Runner stops that session's core when the attempt or check ends, or when it starts again after a crash, which it can because the session's name carries the Runner. Those sessions aside, a Runner never stops a core it didn't start, and touches only terminals that carry its `kitman.runner` label. The Harness's argv sets it, because herdr-core overwrites the `HC_SESSION` in a terminal's environment with its own.
- **The identity stays `herdr`.** herdr-core is herdr's runtime, so `runtimeKind: 'herdr'`, the routing `backend: 'herdr'`, the `herdr` Runner label and the `herdr-runner:` credential names keep their values. No stored Kitman state changes.
- **Pairing installs herdr-core** from `https://releases.herdr.dev/core/install.sh` where `herdr-core` is missing. It doesn't install `herdr-app`. That is the person's choice.
- **Deleted:** the herdr socket client and server supervisor, the workspace and tab surface, the agent-wait polling, the ^C stop, the `srt` PATH wrapper, `herdr` in the pairing script, and every test fixture that speaks protocol 22.

## Consequences

- Upgrading a Runner needs no data migration. The Runner updater finishes work in flight before it switches, so no attempt spans both backends.
- A machine with only the legacy `herdr` runs no agent Steps until it has `herdr-core`, and its Runner reports that as a Runner Problem.
- Workspaces that earlier Runners left in a person's legacy herdr session stay there. Kitman doesn't clean them up, because they belong to a tool Kitman no longer drives.
- A personal Runner's start restarts its owner's default core whenever a newer release exists. Their terminals keep running.
- Pairing installs herdr-core's latest release, whatever its generation. Once that moves past generation 1 before Kitman speaks the new one, a newly paired machine's Runner reports `herdr_core_missing` naming the generation, and a Kitman release that speaks it is the fix. Machines already paired stay on generation 1.
- An idle agent fails about three minutes after it last stirred. An agent that ends its turn on a longer background command and answers each reminder by ending its turn again fails with that command still running, whatever the Harness would do on its exit. The reminder tells it to wait within its turn, which keeps this to models that ignore it. A longer grace would hold every Step whose agent has really stopped for that much longer.
- An agent that keeps waking by itself without submitting is bounded by the Step timeout, not the reminders, and fails with `timeout`.
- herdr-app names a space it doesn't know by its own defaults, so a Run's space shows the herdr-app default name until someone renames it.

## Not doing

- Keeping the legacy `herdr` backend beside herdr-core, or detecting which one is installed.
- Renaming `herdr` identifiers in stored state.
- Driving herdr-app from the Runner. The Runner shapes what the app shows only through labels.
