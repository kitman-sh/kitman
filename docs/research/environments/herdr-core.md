# Can an agent's terminal run under herdr-core inside an Environment?

Yes. herdr-core 0.1.23 ran in smolvm 1.45.0 VMs, and its terminals could be watched, typed into and resized from the
machine. They outlived every restart and pause below, as long as the herdr-core inside was started on its own first.

**`agent-vm` runs herdr-core inside the Environment.** It does not build the other design, a herdr-core on the machine
whose terminal runs an exec session into the Environment.

| Question                                                                  | Answer |
| ------------------------------------------------------------------------- | ------ |
| Install protocol generation 1, which the Runner needs, without a network  | Yes    |
| Run a full-screen program, attach to it from the machine, type and detach | Yes    |
| Resize                                                                    | Yes    |
| Attach again after a restart of the Runner                                | Yes¹   |
| Attach again after a restart of the machine's herdr-core                  | Yes    |
| Attach again after a restart of the herdr-core inside                     | Yes²   |
| Attach again after a restart of the Engine                                | Yes    |
| Attach again after a pause and resume of the VM                           | Yes    |

¹ No Runner process was restarted. What such a restart does to herdr-core was: a new client attached, and the machine's
herdr-core restarted, as `herdr-core update` does when a Runner starts.
² Tried in Kitman's Environment image only.

## What was run

Measured by hand on 2026-12-25 on Linux x64, with smolvm 1.45.0, herdr-core 0.1.23 (protocol generation 1) and guest
kernel 6.18.67, in two images: Alpine 3.22 as root, and [Kitman's own](../../../docker/environment/Dockerfile), Debian 13
as the user `kitman`. The code of those measurements was not kept. The suite cases below were written afterwards and passed
on 2026-12-26 on x64, with the same smolvm and herdr-core.

The machine's herdr-core reached the one inside with `herdr-core machine add --via <command>`, which runs a command that
carries bytes both ways. Two were tried:

- **CLI**: `smolvm machine exec --state-dir <state> --name <vm> -i -- sh -c`, which does not pass through the Engine's
  server.
- **WebSocket**: a relay to the Engine's own API, `/exec/interactive` with `tty=false`.

## Start the herdr-core inside first, on its own

Neither image has a systemd user manager, so a herdr-core there ends with whatever started it. Left to start by itself, it
is a child of the first connection from outside. When the machine's herdr-core restarted, that connection closed, and the
core inside ended with all its terminals. This was seen over both routes.

Started once through the Engine's one-shot exec, which `engine.run` uses, it belongs to no connection. Any command does,
such as `herdr-core ls --json`. Every "yes" on restarts and pauses in this page is with that start.

## Installing

The machine's own binary is static and ran unchanged in both images. Two ways to bring it in need no network in the VM:
writing the file through the Engine, and `herdr-core machine add --install`. In `$HOME/.local/bin` it counts as a plain
install; in `/usr/local/bin` herdr-core takes it for a system package. For the start above, the file has to be there before
the first connection, which writing it through the Engine allows.

## Restarts and pauses

Times are how long the machine's herdr-core took to reach the one inside again, each from single tries.

| Event                                    | CLI             | WebSocket                             |
| ---------------------------------------- | --------------- | ------------------------------------- |
| Restart of the Engine                    | never cut off   | 256 ms in Debian, 1,137 ms in Alpine  |
| Pause of 5 s                             | 2,649 ms Alpine | 255 ms in Debian, 2,801 ms in Alpine  |

- **The machine's herdr-core**: after a restart it was back in 207 to 261 ms, and after a stop and a start in 383 ms.
- **The herdr-core inside**: a restart gave it a new process, while its two terminals kept running.
- **The Engine**: the VM, herdr-core, the terminals and Docker in it kept running. Over the WebSocket an open `attach` ended
  with exit code 11 and had to be started again. Over the CLI, attaching, typing and resizing worked even while the Engine
  was stopped.
- **A pause of 25 s**, longer than herdr-core's heartbeat of 15 s: the machine was listed as `unreachable`, and was back
  6,601 ms after the resume without being asked to connect.

## Why not herdr-core on the machine

A terminal of the machine's herdr-core that ran an interactive exec session into the VM ended with exit code 1 as soon as
the Engine restarted, so a Step would have to resume from its checkpoint. The record of that try does not say which route
the session took. As the CLI route stays connected through such a restart, a session over it may survive; that was not tried.

## What `agent-vm` has to get right

- Start the herdr-core inside with `engine.run` before anything connects to it.
- Remove the machine's entry with `machine.rm` when it removes the Environment: herdr-core keeps the entry through a stop
  and a start, even one added with `--temp`.
- Not take a VM it cannot reach for a finished terminal. While a VM was paused, `terminal.list` left its terminals out and
  `terminal.get` failed with `unavailable`. An open `events.subscribe` sent no `finished`, and a new one still listed them.

Still to decide there:

- **CLI or WebSocket.** The CLI needs no relay and stays connected through an Engine restart, but reads the Engine's state
  directory. The WebSocket stays within the Engine's API, but its connection is cut.
- **Through the machine's herdr-core or straight to the one inside.** The first lets an operator use `hc ls` and
  `hc attach`. A direct `herdr-core connect` over the WebSocket also worked.

## The repeatable test

`bun run test:environments` has four cases in [`environments-terminals.test.ts`](../../../apps/cli/src/environments-terminals.test.ts), all in
Alpine and over the CLI route. Each starts a full-screen program under a herdr-core in an Environment, attaches from a
pseudo-terminal of the machine, types a line and reads the program's answer to it.

- "runs a full-screen terminal under herdr-core in an Environment, to attach to, type into, resize and detach from"
- "keeps a herdr-core terminal in an Environment through a restart of the machine's herdr-core, to attach to and type into
  again", and the same through "a restart of the Engine" and "a pause of its VM"

The program counts the lines typed, so the last three show that the same program still runs. With the separate start left
out, the restart of the machine's herdr-core failed its case, because the terminal had ended.

They need KVM and an installed herdr-core, and are skipped without them. A Task's checks skip them, and CI runs them
before a merge. The WebSocket route, Kitman's image, a restart of the herdr-core inside,
the longer pause and the times above have no case.

The machine's herdr-core serves the operator and other Steps, and another `HOME` does not keep a test apart from it. The
cases name an `HC_SESSION` of their own in every command, and restart or stop that core only after
`herdr-core server status` shows no terminal in it.

## Not tested

- arm64.
- A real Harness. The programs were a full-screen test program and Kitman's stand-in agent, which reports its status.
  `apps/cli/src/environments-agent-runner-restarts.test.ts` and `environments-agent-service-restarts.test.ts` have since
  restarted a whole Runner, the Engine and Egress while Claude Code worked on a Step.
- Pauses longer than 25 s, and how long herdr-core then waits between tries to connect.
- An Environment restored from a checkpoint or branched.

## Sources

- Kitman: [`herdr-core-connection.ts`](../../../packages/agent-runtime/src/herdr-core-connection.ts),
  [`herdr-core-agent-backend.ts`](../../../packages/agent-runtime/src/herdr-core-agent-backend.ts),
  [`engine.ts`](../../../packages/agent-runtime/src/environment/engine.ts) and
  [ADR-0082](../../adr/0082-run-agents-in-herdr-core-terminals.md).
- herdr-core 0.1.23: its command help, its `schema` and its [release list](https://releases.herdr.dev/core/latest.json).
- smolvm 1.45.0: its command help and the API description `smolvm serve openapi` prints.
