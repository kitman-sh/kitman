# Runner operations

## Start a Runner

`kitman pair` and `kitman init` register a developer's personal Runner and keep
`kitman runner start` running as a user service: a systemd user unit
`kitman-runner-<runner-id>.service` on Linux, a launchd agent
`dev.kitman.kitman-runner-<runner-id>` on macOS. Elsewhere, start it yourself.
`kitman runner doctor` shows each Runner's service state on this machine. It also shows the delivery the Runner's Team works under, `gated` or `auto` for full auto, and what that makes its provider actions: under `gated`, approve, merge and release are `gated`, for a person to decide. A Runner that serves more than one Team shows `per_team`, for its delivery and for those actions, until `--team` names one; `--team` leaves a Runner owned by one Team on that Team. When Kitman cannot read the Team's delivery, the row shows `unknown` and `deliveryUnknownBecause` says why.

On Linux it also tests whether this machine can start VMs for each Runner it runs: it opens `/dev/kvm` for reading and writing, starts and stops one small VM on the Runner's Engine, and opens the device again. `vms` is `ready`, `not tried: no Engine` when the device opens but the Runner has no [Engine](#the-engine) installed, `not tried:` with the error when that could not be looked up, or `no_kvm` or `egress_down`, with the Problem and its fix.

Pairing reuses the machine's Runner only when Kitman accepts the Runner
credential stored for it, asked with the Runner's own heartbeat. A missing or
refused credential is replaced: `kitman pair` provisions a new key pair with the
owner's session, which revokes the Runner's old identity, and restarts the
service. A Runner no longer listed is registered again. Redeeming a code stores
the owner's session first, so `kitman pair` with no code finishes a pairing that
failed partway, or re-keys the Runner, without a new code.

A Pairing Code can also name a Runner. A Workspace admin mints one for a new
shared Runner from the Runners page ("Pair a shared Runner", with its name and
labels), and the Runner's panel offers "Pair again": to its owner for a personal
Runner, to a Workspace admin for any other. Redeeming such a code sends the
machine's new public key, and Kitman registers the Runner or re-keys it, revoking
its old identity. No person is signed in on the machine: `kitman pair` stores
only the Runner credential and starts its service. A redemption that fails
leaves the code unspent, so the same command can be run again.

For a container or a cluster, `kitman pair <code> --credential-file <path>`
writes the Runner credential, with its API and Runner id, to that file instead,
and installs no service. The install command passes the option on:
`curl … | sh -s -- <code> --credential-file <path>`. Each container or replica
that mounts the file runs `kitman runner start --credential-file <path>`, or
sets `KITMAN_RUNNER_CREDENTIAL_FILE`. They all run as one Runner, each its own
RunnerReplica.

### A Runner in a Kubernetes pod

`kitman runner pod` is what the image `ghcr.io/kitman-sh/runner` starts, under `tini`. [The guide](../../apps/web/content/docs/run/kubernetes.md)
sets it up with the manifests in [`deploy/kubernetes`](../../deploy/kubernetes). Each pod of the StatefulSet is a Runner of its own:

- **Joining.** While its volume holds no identity, it reads `$KITMAN_PAIRING_CODES_DIR/<ordinal>` every 10 s; the ordinal
  is the end of `KITMAN_POD_NAME`. It [tests access to KVM](#access-to-kvm) before it spends a code, and redeems it with
  `sandbox: vm`. A code Kitman refused is kept as a hash with the reason in `refused-pairing-codes.json`, so neither this
  process nor a later one sends it again. A network error, a 429 or a 5xx refuses nothing: it tries again a minute later. So does
  a machine that starts no VM.
- **Identity.** `runner-pod.json` in Kitman's config directory, with mode 0600, in the format of `--credential-file`. Once
  it is there no code is read.
- **Services.** It writes the same units for the [Engine](#the-engine) and [Egress](#egress) as a machine has, and runs them
  itself, since a pod has no systemd: each is a process of its own that is started again alone when it ends, after its unit's
  `RestartSec=`, doubled up to `RestartMaxDelaySec=` while it keeps ending within a minute. VMs outlive the Engine, as on a
  machine. The Runner is a third, `kitman runner start --credential-file`, started again also after a Problem that stopped
  it. The Engine and Egress get none of the pod's API keys.
- **Readiness.** `$KITMAN_POD_STATE_DIR/ready` exists while the Runner takes work and the Engine and Egress answer. The first
  time it needs the first check to pass; `runner-pod-checked.json` notes that it did.
- **Stopping.** On SIGTERM the Runner ends first, within 100 s, then Egress and the Engine.

It never updates itself, as [no Runner in a container does](#updates).

### Join a machine for VMs

`kitman pair <code> --vm`, or the install command with `--vm` after its code, joins a Linux machine whose Runner works in
[VMs](#vms-for-agents-and-checks). It needs KVM, a systemd user manager and the network, and no Docker, herdr-core,
bubblewrap, Bun or Harness: with `--vm` the install command installs `kitman` alone. It works on x86_64 and arm64:

1. It tests [access to KVM](#access-to-kvm) before it spends the code. No Runner exists then, so it downloads the pinned
   Engine, checks its hash and runs it from a new directory in the home directory that only this user can open. That
   Engine, its VM and the directory are gone when the check ends, however it ends. What a killed command leaves, the next
   one removes. The checked archive is kept for the Runner's own Engine.
2. It registers the Runner, or pairs the one the code names, sets its `sandbox` to `vm`, and runs its Engine, Egress and
   the Runner as services. A code that names a Runner sets `vm` with the authority of the person who minted it.
3. It downloads the Environment image, clones a small repository that is part of `kitman` in an Environment, runs that
   repository's check and prints how long it took. It prepares no snapshot.

It ends by saying what agents still need: `ANTHROPIC_API_KEY` for the Runner's service, herdr-core for their terminals,
and a Kitman served over HTTPS.

When a step fails, the command says why and what to run, and the same command can be run again: a machine that spent its
code already goes on with the Runner it has. Nothing runs as root. Where the machine refuses to keep the user's services
running after they sign out, or needs a udev rule, the command to run is printed.

It reports `checking_machine`, `installing`, `first_check` and then `ready` or `failed`, with the Problem and its fix,
to the status of the Pairing Code. A report Kitman does not take stops nothing. `--vm` does not go with `--deploy` or
`--credential-file`.

### The Runner's service

The service always starts the managed install, `~/.local/bin/kitman runner start
--runner <runner-id>`. That link points at one version under
`<data dir>/kitman/versions/`, so switching it and restarting the service moves
the Runner to another version. Run from a checkout or any other install,
`kitman pair` and `kitman init` first install the control plane's own `kitman`
there, checked against its sha256, as the install script does. A control plane
that serves no Runner binaries (a dev API) gets no service.

`kitman pair` and `kitman runner status` also adopt this user's older Runner
services. A service that runs anything but the managed `kitman` is rewritten to
it and restarted, if this machine holds its Runner's credential and no drop-in of
its unit sets `ExecStart=`. A service whose Runner is in none of its owner's
Workspaces is stopped and removed with its stored credential. Nothing is removed
unless every Workspace's Runners could be listed.

A unit or plist only named like a Runner's service is not one: unless its command
is `kitman runner start` with the id in its name, Kitman never stops, changes or
deletes it, and `kitman runner status` does not show it. The same holds for one that
systemd or launchd loaded under that name from another directory, and for one whose
file or drop-in Kitman cannot read. Kitman also recognises
that command in a shell, such as `bash -lc '… kitman runner start <id>'`, and
behind `env`, `exec`, `nice`, `ionice`, `nohup`, `setsid`, `stdbuf`,
`systemd-inhibit`, `systemd-cat`, `caffeinate`, `command`, `timeout`, `taskset`,
`chrt`, `dbus-run-session`, `sudo` and `mise exec … --`. It reads a unit's own
drop-ins (`<unit>.d/*.conf`) with it. It does not look inside a script file, and
leaves a service with a credential file alone. `kitman pair` and
`kitman runner remove` say when they leave such a file as it is, and
`kitman runner doctor` shows it as `not a Kitman Runner service`. One exception:
a Runner that systemd runs from such a unit restarts it when Kitman refuses its
client protocol as it starts, to update itself.

`kitman pair` and `kitman runner status` also leave a service as it is when it
sets `KITMAN_API_URL` and gives no `--api-url`: Kitman does not read which
control plane that names, so cannot tell whether its Runner still exists. So too
when a drop-in from outside `<unit>.d` sets `EnvironmentFile=` and the command
gives no `--api-url`.

On a machine:

- `kitman runner status` prints each Runner it runs, with its state, each
  Problem and its fix, the installed `kitman` version and the service state.
- `kitman runner logs [--runner <id>] [--follow]` shows the service's journal
  on Linux, or its log file under `~/Library/Logs/kitman/` on macOS.
- `kitman runner restart [--runner <id>]` restarts the service.
- `kitman runner install [--runner <id>]` moves the service into the Runner's
  slice on Linux: it sets only the unit's `Slice=` line, keeping every other
  line, such as its `Environment=` lines, and restarts it when that changed it;
  run again, it changes nothing.
- `kitman runner remove [--runner <id>] [--force]` takes the Runner off Kitman and
  the machine, with [everything it made there](#remove-a-runner).

- `kitman runner engine install|status|remove [--runner <id>]` installs, shows
  and removes the Runner's [Engine](#the-engine) and its [Egress](#egress) on
  Linux.

`--runner` can be left out when the machine runs one Runner.

### Remove a Runner

`kitman runner remove` leaves nothing of the Runner on the machine:

1. The Runner claims no more work. When it still holds some, the command says what
   and asks before it ends it; `--force` does not ask. With no answer, or any but
   yes, nothing is removed and the Runner claims again.
2. It stops and deletes the Runner's service, or ends a Runner you started yourself,
   and removes the Runner from Kitman.
3. It ends what the Runner's Steps left running, deletes its Environments, and stops
   and deletes the services of its [Engine](#the-engine) and [Egress](#egress), with
   their units, drop-ins, sockets and slice.
4. It deletes the data directory: snapshots, images, Harnesses, certificates, logins
   and logs. Of a directory that `KITMAN_HERDR_ROOT_DIR` names it deletes only what a
   Runner puts there.
5. It deletes the Runner's credential and its files in `~/.config/kitman`.

With the last Runner of the machine go the `kitman` program, its cache, and the
sign-in and settings that joining made. A sign-in or a file that was there before
joining stays. While another Runner is there, the program and what both use stay
too, and so they do beside a service of the Runner's name that Kitman does not
recognise. A Runner counts as there when it has a service, a stored credential or
data on the machine, or once started there, also with `--credential-file`: each
notes itself in `~/.config/kitman/started-runners` as it starts. The command names
those it kept something for, and how to remove them.

The command needs neither Kitman nor the Engine to answer. When it could not remove
the Runner from Kitman, it says so; remove it on the Runners page then. It ends with
a list of what it deleted and of what it could not delete, with the reason, and
exits non-zero for the latter. It keeps a note in `~/.config/kitman/removing-runners`
until it is done, so the same command finishes what an interrupted or failed one
left. A Claude login that was on the machine is named by its kind, with how to revoke
it, since deleting the file does not.

It does not touch a file you gave with `--credential-file`, the KVM udev rule, or
Harness settings that `kitman pair` synced. Those name `kitman` as an MCP server;
`~/.config/kitman/harness-sync.json`, which lists them, stays with them. Nor does it
touch whether your services run while you are signed out, which it tells you how to turn
off. systemd keeps the services' journal for as long as it keeps any.

### The Engine

The Engine is smolvm, the program that runs a Runner's Environments
([ADR-0125](../adr/0125-run-every-run-in-a-microvm-of-its-own.md)). Checks set
and [Claude Code Steps](#claude-code-steps-in-vm) set to `vm` run in them, and a shared Runner's [Loop programs](#loop-programs-in-vm). `kitman runner engine install` downloads
the one version Kitman pins, for x86_64 or arm64, from smolvm's own release,
checks its sha256 and unpacks it beside earlier versions. Run again, it changes
nothing while that version runs and answers; otherwise it repairs what is wrong.
While Environments run on another version it leaves that one, and the Runner
[updates it](#updates-of-the-engine-and-egress). When that Engine does not say what
runs, it is replaced once no VM is left in its unit, with its state and images kept.
While one is, the command changes nothing and prints how to end them.
A download with another hash is deleted, and the error names both hashes.

Each Runner has an Engine of its own, in `engines/<runner-id>` of the Runner's
data directory, which only the Runner's user can open:

- `versions/<version>`: each unpacked smolvm.
- `engine.sock`: the Unix socket `smolvm serve` answers on. Linux limits the
  path of a socket to 107 bytes, and smolvm first makes its own in a directory beside this one, so install refuses a
  data directory that leaves its Engine's a path of more than 83 bytes.
- `state`: its machines, images and database, apart from any smolvm you run.
- `images`: the only directory whose image archives it boots. A released Runner
  leaves it empty.
- `programs`: the bundle of each Loop program that runs, in a directory that its
  Environment alone has mounted.
- `update-waits-since`: since when the Runner waits to update its services, so a
  restart does not start the wait again.
- `before-switch.service`: the unit from before a switch, while one is made.

It runs as the systemd user unit `kitman-engine-<runner-id>.service`, in the
[Runner's slice](#priority-and-the-runners-slice) but with no dependency on the
Runner's unit, so restarting or updating the Runner leaves it running. systemd
restarts it on failure, and `KillMode=process` keeps its Environments running
meanwhile. `Delegate=yes` lets it start again beside them: smolvm gives each VM a
cgroup below the service's own. systemd before version 261, such as Ubuntu 24.04's, also
needs the service's `ExecStopPost=` for that; without it the Engine does not start again
until its last VM is gone. An Engine installed before the service had it gets it from
`kitman runner engine install`. smolvm also binds a loopback port for its
guests, 10081 unless told otherwise; install picks a free one from 20000 to
29999, so several Engines fit on one machine.

While it runs, a Runner whose Engine was installed when it started measures its
Environments once a second: the highest memory in use, the processor time and the
duration of each Work Unit's work in an Environment, and of its setup and each
check. It keeps these sizes in `sizes/<runner-id>.json` of its data directory,
through restarts, until Kitman has taken them. A size whose Environment was lost,
or went unsampled for over 10 seconds, is marked `partial` and not counted.

Kitman keeps sizes for 90 days and learns from them what work is expected to need
on that Runner, by repository and kind of work or by check: the 90th percentile of
the last 20 sizes, or, with fewer than 3, a careful default where that is larger.
`kitman runner sizes <runner>`, or `runners.sizes` in the API, SDK and MCP, lists
what is expected and the highest seen, for the repositories you may read
([ADR-0127](../adr/0127-start-work-by-its-learned-size-and-the-room-a-runner-has.md)).

An Environment for a Verification, a measure, a `command` Step, an agent Step or an
`after-merge` gets its share of the Runner's memory, or what its work is expected to need when that is more, in whole GiB.
It never gets more than the machine's memory less what the Runner keeps free: 2 GiB or a
tenth, whichever is more.

When a check, setup or measure fails and the Environment's own kernel ended a process
because the whole VM had no memory left, or when the machine ended the VM for memory, it
ran out of memory, which is no failed check:

- The Verification keeps no evidence and runs again, up to three times in all, with at
  least twice the memory. This counts as no lost Runner.
- The size is kept with the memory it ran out of, and that work is expected to need at
  least twice as much until 20 further sizes of it are recorded.
- When it had the most its Runner gives one Environment, only a Runner that gives more is
  offered it. With none, or after the third time, the Step fails with code
  `out_of_memory` and names the check, what it had, and the most any Runner has.
- A `command` Step is not run again, since it may have had effects outside. It ends
  `interrupted` with the reason `out_of_memory`, and a `build` with the `images` it had
  pushed. When its setup ran out, the command had not begun, and it is offered again.

Agent Steps and Loop programs in `vm` go on with at least twice the memory too, up to
three times in all, using none of their attempts. After that, or when no Runner gives
more, they fail with `out_of_memory` and what they had:

- An agent Step ran out when the kernel ended its Harness, or the machine ended its VM.
  It goes on from its last checkpoint, which the Runner saves once more if the VM still runs.
- A command of the agent that the kernel ended does not stop the Step. The Transcript
  names the command and the memory the Environment has, and the next Step of that
  repository is expected to need at least twice as much.
- An `after-merge` starts again in a new Environment on the same Runner, from the same
  merged checkout. One that still runs out counts as failed, and the Step's agent is told.
- A Loop program goes on from its journal. Later programs of its Run start with the raised
  memory. Those of other Runs start with 1 GiB, as nothing is learned from it. Resuming
  or retrying a failed Run counts its three times anew, and keeps the raised memory.

A container that hits a limit the project set on it fails its check, as anywhere else.

A Runner also reports how each of its Environments ended, before it settles or gives
back the Work Unit: `ended`, or `lost` with a reason. What Kitman does not take, the
Runner sends again within a minute, until it restarts. Kitman keeps it with the Work
Unit, its Run and the backend, and counts:
`kitman runner show <runner>`, or `runners.environments` in the API, SDK and MCP,
gives the Runs, the Environments and the losses by reason over the Runner's last 200
Runs that used `vm`. With `--since` or `since`, a time, they cover every such Run that
began after it.

- `engine`: the Engine did not answer, or refused what the work needed.
- `vm_exited`: the VM ended without being asked to.
- `out_of_memory`: the machine's kernel ended the VM for memory.
- `machine_restarted`: the VM was gone after a restart of the machine.
- `unknown`: anything else, such as its Docker or Egress failing under the work.

No claim asks for the Environment of an `after-merge`, nor for those of a preparation,
which makes a snapshot or a project's image. The Runner tells Kitman when it wants each
one, before it waits for memory, when it started, and when it ended or was given up. The
work never waits for this. One the Engine did not delete is reported ended once it is
gone. What Kitman does not take stays in
`environment-reports/<runner-id>/` of the data directory and is sent again in order, with
its own time. A Runner that starts reports the end of those that a killed process left.
Kitman keeps them for 30 days. `kitman runner show <runner>`, or `unclaimedEnvironments`
in the API's answer for a Runner, lists those that are wanted or running, with the kind,
the repository and since when, and only counts those in repositories you may not see. A
Runner from before this reports none.

An Environment that later work carries on in after a restart of the Runner or the
Engine is not lost, and neither is one the Runner deletes itself. One that was never
created is not counted.

Without a systemd user manager it can reach, install fails and says so. The
service's log is `journalctl --user --unit kitman-engine-<runner-id>.service`.
Run these commands with the same `KITMAN_HOME` or `KITMAN_HERDR_ROOT_DIR` as the
Runner's service, if it sets one.

A project that names no image gets Kitman's own: Debian stable with Docker Engine,
buildx and Compose, git, Git LFS, mise, `gh`, `glab`, curl and a resolver for [Egress](#egress), and no project
toolchain. Work in it runs as the user `kitman`, who may use Docker, and starts once Docker answers.
mise fetches the tools a project names in `mise.toml`, `.tool-versions` or another
tool's version file, such as `.nvmrc`, `.python-version` or `.bun-version`. Each
`kitman` release pins that image by digest, and a Runner refuses one named without
a digest. `kitman runner engine status` shows the image. A `kitman` run from a
checkout pins none: it boots `images/environment.tar`, which
`scripts/platform-images.sh archive <path of that file>` builds.

`kitman runner engine remove` stops it, ends any Environment it left running,
and deletes its unit, socket, state and every version, then does the same with
the Runner's Egress. `kitman runner remove` does this too, with everything else
the Runner made.

#### Updates of the Engine and Egress

A `kitman` release pins the Engine's version and carries Egress's program. When a
Runner starts, as it does after its own update, it compares both with those that run,
and takes a new one into use only while no Environment runs on it:

1. It downloads the new version and checks it, beside the one that runs. A download
   that fails is tried again every 10 minutes.
2. It looks every second for a moment without Environments, and claims work as usual
   meanwhile. An Environment paused between two Steps of a Run counts as running. The
   [spare](#loop-programs-in-vm) does not: with nothing else left, the Runner deletes it. When
   the Engine does not list its Environments, the Runner looks for VMs in the cgroups of
   the Engine's unit instead. While one is there it waits on and reports `update_failed`,
   with how to end them.
3. After 24 hours it claims no more work that needs an Environment: its claims carry
   `withoutChecks: true`, and `withoutAgents: true` or `withoutPrograms: true` where its agents or
   Loop programs run in `vm`, as while [Egress](#egress) is down, and it keeps no spare. Checks and agents that an
   earlier process of the Runner left running, and agent Steps it has a paused Environment for, are named in
   `carriesOn`, and Kitman offers those all the same, so they end rather than start over. The 24 hours go on
   through a restart of the Runner. Where it cannot use the Egress that runs, it stops at once.
4. Once none runs, it holds back new Environments, switches the service and has it
   answer at the new version within 60 seconds. It then deletes the older versions,
   starts a test VM, claims that work again and makes a new spare.

If the new version does not answer in time, the Runner puts the old one back and
reports `update_failed`, which names the service, the version and the step. It tries
that version again when it next restarts. A Runner that is stopped in the middle of a
switch ends it when it starts.

While it waits, its heartbeat reports `servicesUpdate`: the versions it will switch to,
since when it waits, when it stops claiming that work, and the Runs whose Environments
it waits for. `kitman runner show <runner>` and the Runner's panel show them. A control
plane from before that field refuses it, and the Runner then sends its heartbeat without.

A Runner from a checkout has no Egress version of its own and leaves the one that runs.

#### Harnesses in Environments

An Environment gets each Harness as its maker ships it, never the one installed on
the machine. Each `kitman` release pins two versions of Claude Code, Codex, Pi,
OpenCode and Antigravity, with the sha256 of each maker's x86_64 and arm64 archive
([`harness-releases.ts`](../../packages/agent-runtime/src/environment/harness-releases.ts)).
The Runner downloads a version when an Environment first needs it, checks it and
unpacks it unchanged into `engines/<runner-id>/harnesses` of its data directory.
Nothing starts a Step's Environment yet, so today only the test suite uses them. A Loop
program's Environment gets the `kitman` program and no Harness.

- **Read-only.** The Harnesses and the `kitman` program that serves a Step's MCP
  are one mount at `/opt/kitman`, which even root in the Environment cannot change.
  A VM of the pinned Engine starts with at most 7 mounts, so they share one: a
  directory of hard links to the unpacked files.
- **No updates.** Each maker's documented setting keeps the Harness from updating
  itself: `DISABLE_UPDATES` for Claude Code, `PI_SKIP_VERSION_CHECK` for Pi,
  `OPENCODE_DISABLE_AUTOUPDATE` for OpenCode, `AGY_CLI_DISABLE_AUTO_UPDATE` for
  Antigravity, and the system settings `/etc/codex/config.toml`, mounted read-only,
  for Codex.
- **Going back.** `kitman runner settings <runner> --harness-version codex=previous`
  gives the next Environment the older of the two versions; `codex=current` undoes it.
  An Environment that exists keeps its own.
- **The maker's site is down.** The version that is there is used: the one the Harness
  is set to, or else the newest one before it, even if only an earlier `kitman` pinned
  it. A Harness set to `previous` never gets the newer one. With none there, the
  Harness is unavailable, and a Step for it waits as `failed_to_start`.
- **Another hash.** Nothing of the archive is unpacked or mounted, and the error names
  both hashes.

A version that `kitman` no longer pins is deleted when the Runner next prepares an
Environment, once a pinned version of that Harness is there, no Environment has the
old one mounted, and none was given it in the last hour. A Runner from a checkout mounts the `kitman`
at `harnesses/kitman-build`; without one, the error gives the command that builds it.

#### Egress

Egress decides every connection out of a Runner's Environments. It listens on
`127.0.0.1` only, where the Engine asks it about each TCP connection, and either
refuses the connection or carries it itself; it never lets the Engine connect
directly.

It is a service of its own, the systemd user unit
`kitman-egress-<runner-id>.service`, in the
[Runner's slice](#priority-and-the-runners-slice) with no dependency on the units
of the Runner and the Engine, so connections go on while either restarts.
`kitman runner engine install`, `status` and `remove` cover it with the Engine, and
a Runner whose Engine was installed before there was an Egress installs one when it
starts. The unit runs `kitman egress serve --runner <runner> --port <port>
--directory <directory>` from its own copy of a `kitman`. After an update of the
Runner's `kitman` it runs on from the old copy until the Runner
[switches it](#updates-of-the-engine-and-egress). A Runner from a checkout
runs it from that checkout.

- **Every start and resume of an Environment goes through it.** The Engine's rules
  hand it all TCP and refuse all UDP. The Runner gives Egress the policy when it
  makes the Environment, holds each VM to it as soon as that has started, before any
  command runs there, and removes it with the Environment. Until then the VM reaches
  nothing.
- **While it is down, every connection is refused.** The Runner starts no new
  Environment and reports `egress_down`, with the command that restarts it. Checks,
  measures and commands set to `vm` wait rather than run in another sandbox: its claims
  carry `withoutChecks: true`, and Kitman offers those no verify Step, measure or command
  but `deploy`. Loop programs set to `vm` wait too, by `withoutPrograms: true`, and Claude Code Steps, by `withoutAgents: true`. What a Step needs is known only once a Runner has read the Repository
  Profile, so one that would run outside an Environment, such as a command with further
  repositories, waits too. Deploys and Steps on another Harness go on; a base sync that has to run
  `after-merge` is given back until Egress answers. A check or measure that fails after
  Egress stopped under it counts for nothing and is offered again, and a command ends
  interrupted. Within a heartbeat of Egress answering again, the Problem clears and the Runner takes
  that work again, after its test VM if it could not try one when it started. systemd
  restarts Egress when it ends on its own, so it stays down only when someone
  stopped it or it cannot start: `journalctl --user --unit
  kitman-egress-<runner-id>.service` shows why.

What it decides:

- **The name decides.** Egress reads it from the TLS server name or the HTTP
  `Host`, waiting up to 10 seconds for it, and refuses a connection that names no
  host, but for one to a listed private address (below). A blocked host is refused
  even where it is also allowed. Egress looks an
  allowed name up on this machine and connects to what it finds, at the port the
  program dialled. The address the program dialled is ignored where there is a name.
- **A refused program is told why.** Where it named a host over TLS or HTTP that is not
  listed, is blocked or has an address it may not reach, Egress answers its request with a 403 and
  sends nothing on. The text names the host, says whether it is not listed or which level
  blocks it, and where a person can allow it. To an agent Step it says instead to ask with
  `request_network_host`, where the Step has it, and go on with other work; the header `Kitman-Blocked-Host` has the
  host. Over TLS, Egress presents a certificate for that host from the Runner's
  authority, the one the Environment was given to trust. A program with a trust store of
  its own sees a certificate error instead. Every other refusal closes the connection.
- **It decides once for each connection**, by the first name in it. A later request
  on the same connection, or a `Host` inside TLS, is not seen, but for a connection to a
  [Secret's host](#secrets-in-an-environment).
- **A changed policy decides the connections after it.** An open connection goes on
  when its host is no longer listed. It is closed, and logged like any other refusal,
  when the new policy blocks its host or address, as are all of a VM's when its policy
  is removed.
- **A changed host list reaches running work.** Kitman signals the Runners that hold
  work the change applies to, and the Runner reads that work's hosts again and gives
  Egress the new policy. Each heartbeat of the work names the revision of its list, so
  a change whose signal was missed applies at the next heartbeat, and a Runner that was
  offline reads the list when it is back. What a `kitman.config.ts` and `checkHosts`
  allow stays as it was when the work began, unless Kitman blocks it.
- **A name with an underscore is refused** as `no_name`, also below a wildcard.
- **Private addresses are refused**, also for an allowed name: private networks,
  loopback, link-local, cloud metadata, this machine's own addresses and its Docker
  networks.
- **A repository can list one private host at a time**, as `{ host, private: true }` in
  `network` of its `kitman.config.ts`. Egress then lets that host, for that
  repository's Environments alone, have an address in a private network; the other
  addresses above stay refused. The base branch and the default branch must both list
  it, since a Run can be given a base no one merged; one only the base lists is logged
  as `private_hosts_not_on_default_branch`. A listed IP address is matched by the
  address and port the program dialled when the connection names no host, as
  PostgreSQL's does, which is the only connection without a name that is let through.
  Egress waits 1 second for a name on such a connection. A connection to a listed name
  has to carry that name, so list the address of a service that speaks neither TLS nor
  HTTP. A Workspace's or Team's block of the name or the address wins.
- **A wildcard lets a name out.** With `*.example.com` allowed, a program can put
  data in a name below it, which this machine then looks up
  ([research](../research/environments/dns.md#wildcard-entries)). List exact hosts
  where you can.
- **UDP is refused** by the Engine's own rules, so HTTP/3 does not work.

It keeps its files in `egress/<runner-id>` of the Runner's data directory, which
only the Runner's user can open:

- `control.sock`: where the Runner gives and removes the policy of each VM: its
  allowed hosts, its private hosts, its blocked hosts with the level that blocks each,
  whose work is in it, the references, values and hosts of its Secrets, and the certificate
  it trusts. It also answers what it refused a VM because of a Secret. A VM without a policy reaches nothing. It names its own version at `/version`,
  so a Runner and an Egress of neighbouring releases work together; one that names none is
  version 1. A Runner that does not know the version leaves that Egress to the Environments that
  run, starts no new one and reports `egress_down` until it has switched it. At
  `/refused/<vm>` it gives the hosts it refused a VM, each once with its reason and when it
  last refused it, never with a path or query. It holds the newest 100 in memory, so a
  restart of Egress forgets them.
- `policies/<vm>.json`: those policies, which a restart reads again. While work that names
  Secrets runs, its VM's file holds their values. One it cannot
  read is logged as `egress_policy_unreadable`, and its VM reaches nothing. The Runner
  removes those of Environments deleted while Egress was down when it starts, and when
  Egress returns.
- `token`: what the Engine shows with each connection. It proves the Engine to Egress
  and not the reverse: while Egress is down, another user of this machine who listens on
  its port could answer in its place, so give a Runner a machine whose users you trust.
  Running VMs hold the token and the port, so both stay over a restart. When install has to give Egress another
  port, because another program took its own, it makes a new token too.
- `versions/<version>/kitman`: the program it runs.

A check's whole output ends with a `network_host_refused:` line for each host its Environment
was refused while it ran. The tail kept in its evidence has one line for each reason, which
names the first hosts and counts the rest, so it still shows why the check failed. A measure,
a command, or a `docker` command that starts the checks' Postgres gets that summary only when
it fails, since what it prints is its result, and a command's `lastLine` stays the last line it
printed itself. A Transcript shows a refused host as a `network_host_refused` entry. Nothing
writes that entry yet: it comes when agent Steps run in Environments.

Each refusal is one line of JSON, with no content of the connection:

```json
{ "event": "egress_refused", "vm": "…", "host": "example.com", "port": 443, "reason": "not_allowed" }
```

| `reason`                                  | Why                                                                       |
| ----------------------------------------- | ------------------------------------------------------------------------- |
| `not_allowed`                             | the host is not listed, or not at that port                               |
| `blocked_by_workspace`, `blocked_by_team` | that level blocks the host, or the address it has                         |
| `no_name`                                 | the connection named no host, one too long, or one servers may read apart |
| `private_address`                         | every address of the host is one of those above, and not listed           |
| `not_found`, `unreachable`                | the host has no address, or none that answers                             |
| `unknown_vm`                              | the VM has no policy                                                      |
| `wrong_token`, `not_the_engine`           | another program connected, not this Runner's Engine                       |
| `secret_refused`                          | a request carried a Secret's reference where it is not swapped            |
| `secret_not_in_header`                    | a connection to a Secret's host was not HTTP                              |
| `no_authority`                            | Egress has no key of the authority the VM trusts, for a Secret's host     |

The two about a Secret name its `reference` too, and are logged once for each VM, reference,
host, port and reason. Egress keeps the latest 200 of each reason for a VM, so one it has
dropped since is logged again.

Inside Kitman's own image every name has the placeholder address `198.18.0.2`, from
a resolver in the Environment, so looking a name up sends nothing out. A program
whose host is refused sees a reset or closed connection, not a failed lookup. An
image a project names itself has no such resolver, and the Engine's own is closed, so
its `/etc/hosts` is given the listed names with that address. A listed wildcard cannot be
in that file: programs there cannot reach its hosts by name, and neither can the
containers of a Docker the image starts reach any listed host by name.

#### Secrets in an Environment

A check, `command` Step or agent Step in `vm` holds each Secret it names as a reference,
`secret://team/API_TOKEN`. Its value never enters the Environment. While that check,
command or Step runs, the Runner gives Egress its references, values and hosts with the VM's policy.

- **Egress opens the TLS of a Secret's hosts alone**, with a certificate of the Runner's own
  authority, which the Environment trusts. Every other connection passes as it is, with the
  host's own certificate.
- A reference in a header, alone or inside a Basic credential, becomes its value in an HTTPS
  request to one of that Secret's hosts. Any other request there with a reference gets 403, and
  nothing of it is sent. That covers one in a URL or over plain HTTP, one of another Secret's
  host, and one the Environment does not hold. The check's output says so when it fails.
- **A reference works only in its own Environment.** Copied to another, it is unknown there. A
  host that no Secret of an Environment is for gets a reference as the text it is.
- References end with the check or command, and with the Environment. The Runner asks Kitman
  before each check or command, and every 30 seconds while it runs, which Secrets were deleted
  or replaced; the next request with one is refused, also on an open connection. Later checks
  of the same Verification are refused it too: a new attempt or Verification gets the new value.
- A plain HTTP connection to a Secret's host carries one request, without an upgrade.
- **A Secret whose traffic is not HTTP cannot be used**, such as a database password. When one of
  its hosts names a port that a common database uses, such as `db.example.com:5432`, the check or
  command fails before it starts, with `secret_not_in_header` and the Secret's name. The same
  holds for an agent Step in `srt` or `docker`. Otherwise the check or command is stopped, and
  fails the same way, at its first connection to the Secret's host that is not HTTP. Outside
  TLS such a connection names no host, and every name has the same address. One made by a name
  counts as the Secret's when the Secret's host names that very port, so name it in `--host`.
  Without it, a connection to a common database's port is refused, but may be for another host:
  the check or command keeps its own outcome, and says so with the Secret's name when it fails.
- Only HTTP/1.1 reaches a Secret's host. A client that insists on HTTP/2, such as gRPC, and a
  WebSocket do not work there.
- **A step of a Docker build gets the certificate as the build secret `kitman_ca`.** As an Environment comes
  to trust the certificate, the Runner puts a `docker-buildx` of its own into `cli-plugins` of the user's Docker
  settings and into `/usr/local/lib/docker/cli-plugins`, for a script that sets `DOCKER_CONFIG` or `HOME`.
  It starts the image's own buildx, to which `/etc/kitman/buildx` leads, and refuses a build argument with a
  reference. A buildx before 0.22.0 cannot add a secret to those of a bake, so its bakes run without `kitman_ca`,
  and say so. An image without Docker or buildx gets none, and neither does the Environment a snapshot or a
  project's image is made in. [The guide](../../apps/web/content/docs/runner-operations.md#docker-builds-that-need-a-secret)
  says what a Dockerfile adds and what goes past it.
- An Egress from before it could swap Secrets takes none. Work that names one is given back until
  the Runner has [switched it](#updates-of-the-engine-and-egress).

#### A build that pushes images

A repository's `build` command with `platforms` runs in an Environment on any Runner that has `vm`,
whatever its sandbox for checks. When the repository names a
[Registry Connection](../../CONTEXT.md#registry-connection), the Runner asks Kitman for a token to push to
its one repository, renews it while the build runs, and gives Egress its reference with the VM's policy.

- The Runner looks at KVM, Egress and its disk before it starts the build. It waits up to 30 minutes for Egress, room on
  the disk, or an update of the Engine or Egress, and refuses the build with the reason when no VM can start.
- Kitman audits each token it issues, renewals too, as `registry_push_issued` on the Run, and each refusal as
  `registry_push_refused` on the Runner. Neither holds the token.
- Docker's config in the Environment holds the reference as `registrytoken`. Neither the credential nor
  the token enters the Environment.
- The build runs only at a commit merged to the default branch, with that branch's command line, or for one
  `platform` with that commit's own, with no `env` from its Loop program, and neither a snapshot nor the shared
  package cache.
- Egress swaps the reference only as the Bearer token of `Authorization`, since a registry may answer with what
  another header held, and only in requests under that repository's `/v2/` paths. Any other request to
  the registry with it gets 403, which names the repository, and a request for a token names what it asked for.
- Egress notes each manifest the registry took. The Runner reads them when the build ends, for the
  command's result. An Egress that restarts during a build forgets those from before.

#### Which builds a Runner gets

A `build` for one `platform` goes only to a Runner that reports `dockerBuild` with the platform's CPU architecture, or,
where the Step says `emulate`, to an x86_64 one for `linux/arm64`. Each Runner with an Engine finds out in the background
as it starts, whatever its sandbox for checks: it builds a small image with the Docker of an Environment of its own, which
needs no network, and deletes that Environment. Its next heartbeat reports what it found.

- A Runner whose test build fails gets no such build. `kitman runner doctor` says why under its table, and as
  `dockerBuildUnavailable` with `--json`. The Runner tries again every 15 minutes, and each minute while it only waits for
  Egress, room on the disk, or an update.
- After its test build worked, each heartbeat looks at what such a build needs, whatever the Runner's sandbox. While KVM
  or Egress is gone, the disk of its Environments is full, or an update holds back new Environments, the Runner reports
  no `dockerBuild` and why, so new builds wait for it or go to another Runner. It reports it again once that has passed.
- A Runner without an Engine reports neither.
- The build writes the digests it pushed to the file `KITMAN_BUILD_DIGESTS` names. The Runner reads it when the command
  exits 0, and fails the Step, saying why, when it is missing, over 256 KiB, or no JSON object from image name to digest.

#### Access to KVM

The Engine needs `/dev/kvm`. Linux sends a change event for it at every VM start
and stop, and udev then sets its owner and mode again, so access given with
`chmod` or `chown` works for the first VM and is then lost. `no_kvm` says which
of these it is: the device is missing, this user may not open it (with the owner,
group and mode found), access was lost after a VM, which needs a udev rule, or the
Engine could not start the VM. Kitman never changes the machine's udev rules.

A Runner makes the same check when it starts, and each heartbeat opens the device
again, so `no_kvm` opens and clears within one heartbeat. While [Egress](#egress)
is down it starts no test VM, and reports `egress_down` instead. Both do so only for a
Runner whose `sandbox` or `checkSandbox` is `vm`. Any other Runner with an Engine tries the
test VM once it has started, and offers `vm` to [one Run](#one-run-in-another-backend) while VMs start.

When it starts, the Runner offers each of Pi, Claude Code, Codex and Antigravity
whose binary (`pi`, `claude`, `codex`, `agy`) is on its `PATH` and which is logged
in, by the Harness's own login file under the home directory or a provider key in
its environment. A Runner whose agents run in `srt` does not offer Codex or
Antigravity, which cannot run there yet, and one whose agents run in `docker` does
not offer Antigravity, so their Steps go to another Runner or the Agent's next
choice. It
runs each other Harness's `--version` in srt, from each binary of that name on its
`PATH` in turn, launches the first that starts and does not offer a Harness none of
whose binaries do, such as a `mise` wrapper that writes `~/.config/mise` first. It
reports what each other Harness lacks, and restarting it picks up a new login. Its default Harness is the one its owner (or, for a shared
Runner, a Workspace admin) chose, else the first of Pi, Claude Code, Codex and
Antigravity it offers; an Agent that names no Harness runs on it. The web's Runner
Operations Guide lists the login files and keys.

Start a configured Runner with its ID:

```sh
kitman runner start <runner-id>
```

The process registers a fresh RunnerReplica, heartbeats its Runner and Replica,
and waits for canonical Work Units. It does not receive a Team or choose a
repository locally. The control plane chooses eligible work and supplies a
frozen, credential-free RepoBinding reference in each Work Unit.

The Runner signs in only with the credential `kitman pair` stored for it, never
with its owner's login, and syncs its Harnesses as itself. Each startup step
(load the Runner credential, first heartbeat, check the sandbox, connect to
herdr-core, register the replica, heartbeat, open the Runner RPC, harness sync) has a time bound, and a
step that times out or fails names itself. Network failures and 5xx answers
are tried again with backoff, up to a minute apart, without exiting. A refused
credential is tried again the same way for three minutes before the Runner
stops on it, since a clock that has not synced yet at boot gets requests
refused.

Runner credentials tolerate a clock up to 30 seconds fast. When Kitman refuses
a request signed by the Runner's own key only because its clock is further off,
it records `clock_skew` on the Runner, naming the offset, rather than
`credential_refused`; turning on time sync fixes it, without pairing again.

On a Runner Problem only a person can fix, the Runner prints the Problem and
its fix and exits 0: no stored credential (`credential_missing`), a refused
credential (`credential_refused`), a removed Runner (`runner_removed`), or a
personal Runner on a host with no sandbox it can run, neither its setting nor another
(`sandbox_missing`, which it also reports in a heartbeat), or a host without a
herdr-core it can use (`herdr_core_missing`, see [herdr-core
sessions](#herdr-core-sessions)). A Runner whose checks can run in VMs reports the last two and
stays up for those checks, without agents. The systemd unit
restarts only on failure, backing off to five minutes, and the launchd agent
keeps alive only a Runner that did not exit successfully, so neither restarts
a Runner that stopped on a Problem.

## Settings

Kitman keeps how a Runner behaves, and the Runner reads it at start and in each heartbeat, every 10 seconds. A
personal Runner's owner or a Workspace admin reads and changes it on the Runner's page, with
`kitman runner settings <runner> [--io-concurrency …] [--compute-concurrency …] [--priority …] [--sandbox …] [--check-sandbox …] [--memory …] [--cpu …] [--environment-disk …]`, or through the
API, SDK and MCP (`runners.updateSettings`; `runners.get` reads it). Each change is recorded with who made it, when, and the old
and new value: `kitman runner settings history <runner>`, `runners.settingsHistory`, or the History on its page.

| Setting                 | What it does                                                                                                                                                                                  | When the Runner applies it                                                     |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `ioConcurrency`         | `io` Work Units each Runner process runs at once: `auto` (default), 12, or any whole number from 1; see [Resource classes](#resource-classes)                                                 | At the next heartbeat; work in flight on a slot it drops finishes first        |
| `computeConcurrency`    | `compute` Work Units each Runner process runs at once: `auto` (default), sized by its cores and memory, or any whole number from 1                                                            | At the next heartbeat; work in flight on a slot it drops finishes first        |
| `priority`              | How readily its work gives way to the rest of its machine: `normal` (default), or `background`, which runs it only on CPU nothing else wants; see [Priority](#priority-and-the-runners-slice) | At the next heartbeat, for the work already running too                        |
| `sandbox`               | Where agents and checks run: `srt`, `docker`, `vm` or `host` (default `srt` for a personal Runner, `docker` else `srt` for a shared one); see [VMs](#vms-for-agents-and-checks)               | For the Steps it starts after the next heartbeat; a running Step keeps its own |
| `checkSandbox`          | Where checks run instead: any value of `sandbox`, or null (default) to follow it                                                                                                              | For the checks it starts after the next heartbeat                              |
| `dockerImage`           | The image `docker` runs agents in, pinned by digest                                                                                                                                           | When the Runner starts                                                         |
| `checkHosts`            | Hosts a sandboxed check may also reach                                                                                                                                                        | For the checks it starts after the next heartbeat                              |
| `checkDockerImage`      | The `docker:*-dind-rootless` image of a pipeline check's own Docker daemon, pinned by digest; does nothing in `vm`                                                                            | When the Runner starts                                                         |
| `checkRegistryImage`    | The `registry:3` image a pipeline check pulls Docker Hub through, pinned by digest; does nothing in `vm`                                                                                      | When the Runner starts                                                         |
| `memoryGib`, `cpuCores` | How much of its machine the Runner may use: `auto` (default) or a number from 1; see [Memory and processor](#memory-and-processor)                                                            | Nothing starts by them yet; it reports what they come to in each heartbeat     |
| `previousHarnesses`     | The Harnesses an Environment gets at their previous pinned version (default none); see [Harnesses in Environments](#harnesses-in-environments)                                                | For the next Environment; one that exists keeps its own                        |
| `environmentDiskGib`    | The GiB of disk its Environments may keep: `auto` (default), a third of the disk, or a number from 20; see [Disk for Environments](#disk-for-environments)                                    | At once when it hears of it; the next heartbeat reports what it comes to       |

### Disk for Environments

`environmentDiskGib` is one budget for everything in the [Engine's directory](#the-engine): snapshots, images, Harnesses,
Engine versions, and the machines and caches of the Engine itself. `auto` is a third of the filesystem that directory is
on, and at least 20 GiB; no budget is above the size of that filesystem. The Runner reports what it comes to as
`appliedSettings.environmentDiskGib`. A Runner without an Engine reports none, and one whose kitman is older than the
setting is not sent it.

At each heartbeat, when what is kept is over the budget, or the disk has as little free as makes it nearly full (15 GiB,
or 5 GiB for each `compute` slot if that is more, but no more than 15% of the disk), the Runner deletes what no
Environment uses until neither is so. It deletes what was used longest ago first, and one kind after another:

1. Snapshots, and the copies the Engine unpacked of them.
2. Images built for a repository, and the copies the Engine keeps of images it booted while there is no Environment.
3. Harness versions and Engine versions this `kitman` no longer pins.

It never deletes what belongs to a repository that has an Environment, also a paused or stopped one, what an Environment
mounts, what was used in the last 5 minutes, or `images/environment.tar`. The [spare](#loop-programs-in-vm) counts as no
Environment here: the Runner deletes it before it makes room, and makes another once there is some. It deletes nothing while the Engine does not
say which Environments there are, or while another process of the Runner works beside it, as during an update. What it
deleted is made or downloaded again when work next needs it. Each deletion is logged as
`unused_environment_files_deleted`.

While the disk is still nearly full, a Runner whose checks run in `vm` claims none, nor measures, `command` Steps or
`after-merge`, and builds no snapshot. One whose agents run there claims no Claude Code Step either. Other agent Steps and deploys go on. It reports `disk_nearly_full` with what it deleted
and what still takes room, and claims again by itself once there is room. A budget that is exceeded only by what
Environments use stops no work.

### Memory and processor

`memoryGib` and `cpuCores` say how much of its machine a Runner may use ([ADR-0127](../adr/0127-start-work-by-its-learned-size-and-the-room-a-runner-has.md)).
They change nothing about what it starts yet: `ioConcurrency` and `computeConcurrency` still decide that, with
[the memory that is free](#memory-for-one-more-environment) for work in `vm`.

- A number applies as it is, up to what the machine has, or its container or cgroup lets the Runner have.
- `auto` leaves room for the machine's other users. Memory is all of it, less 2 GiB or a tenth, whichever is more, less
  what processes outside the Runner's slices use now. Processor is all cores, less those such processes used on average
  over the last minute. Where a limit on the Runner already leaves others memory or cores, only what they use beyond
  that is taken off. When others need more, `auto` falls, and nothing that runs is ended for it.

The Engine and its Environments run in the Runner's slice, so they are not other users; nor are its containers under a
root Docker daemon that puts them in the Runner's slice of the system's systemd. Memory the kernel can take back, such
as page cache, counts as nobody's. Another Runner on the machine is another user. Without a slice, as in a container, on
macOS or without a systemd user manager, the Runner cannot tell others from itself: `auto` then leaves only the 2 GiB or
tenth.

The Runner works both out at each heartbeat and reports them in `appliedSettings.memoryGib`, `appliedSettings.cpuCores`
and, for what others use, `appliedSettings.othersUse`. `kitman runner show <runner>` prints them. A Runner with several
replicas shows what the last one to heartbeat reported, and one that is offline shows none. A Runner whose kitman is older
than these settings is not sent them.

### VMs for agents and checks

`sandbox: vm` runs agents and checks in VMs, and `checkSandbox: vm` checks alone. This kitman runs checks in a VM, with
measures, `command` Steps and `after-merge`, and of the agents those on [Claude Code](#claude-code-steps-in-vm). On a shared Runner `sandbox: vm` also runs its
[Loop programs](#loop-programs-in-vm) there. Work set to `vm` that cannot run there runs in `srt` or `docker` instead, as with any sandbox that is
missing, and the Runner reports `sandbox_missing` with everything that is missing: working [access to KVM](#access-to-kvm),
an [Engine](#the-engine), an image to boot, or for agents `ANTHROPIC_API_KEY` and a Kitman served over HTTPS. A shared Runner reports it too. `capabilities.sandboxUnavailable` lists the same, and
`appliedSettings` the sandboxes it uses. A Runner whose kitman is older than `vm` is sent its default sandbox instead.

#### One Run in another backend

A person can start one Run with `sandbox` `vm` or `current` (`runs.start`, `kitman run start --sandbox`), whatever its
Runner is set to. Its agents and checks, and those of its Child Runs, then run in `vm`, or in the Runner's backend other
than `vm`. So does a Step that applies a change, as a conflict starts an agent. Loop programs, Docker image builds, deploys
and what only reads the repository run where they did, on any Runner that runs them.

- A Runner reports what it offers such a Run in `capabilities.runSandboxes`: for `vm` and `current` the Harnesses it starts
  agents on, and where it runs checks. It offers `current` on the host only when its own settings say `host`. A Runner that
  does not report it, as one whose kitman is older, gets no agents or checks of such a Run.
- It offers `vm` once its test VM has started, and not while KVM or Egress is gone, or for agents without
  `ANTHROPIC_API_KEY` and a Kitman served over HTTPS. While the disk of its Environments is full or an update waits, the Run's work waits.
- What cannot run in `vm` waits in a `vm` Run, and the Run names why: a Harness other than Claude Code, a subscription
  login, an Agent that requires `docker` or a macOS project. A command with further repositories still runs outside `vm`.
- The Run's page and `kitman run show` say what each Step ran in.

#### Checks in `vm`

In `vm`, the checks of one Verification, and their baseline, run in an Environment of their own, deleted when they end:

- It gets the commits the checks need as git data, no tags and no other branch, and no directory of the machine.
- Setup first runs `mise install` where the checkout's version files name tools, then the repository's `setup` or what its
  devcontainer or lockfiles install. As in the other sandboxes, a `bun install` that leaves a dependency unlinked is
  forced once, and the Verification fails when that does not link it.
- A file over 256 MiB that a check leaves in `KITMAN_RUN_FILES_DIR` is not kept; the Runner logs `check_run_file_not_kept`.
- It has the processors and memory one Verification may use, the memory rounded up to whole GiB and at least 2.
- A program may reserve more address space than that memory: every Environment starts with `vm.overcommit_memory` at 1.
  By default Linux refused oxlint's JavaScript plugins their reservation in Environments of 2 and 5 GiB, with over 90% of
  the memory free. A program that uses more than there is still ends for memory.
- It reaches Kitman's API and storage, the RepoBinding's git host, the hosts allowed in Kitman, by `kitman.config.ts` or
  `checkHosts`, and `EnvironmentDefaultHosts`: what [common projects need](../research/environments/project-types.md) to
  install, test and build. `kitman network-host list --defaults` prints that list. A Workspace or Team can block any of it.
  The Engine lists names without ports, so a host listed with a port is open on every port, and a host that a block covers
  in part is closed whole. An address, or `localhost`, is not reached.
- A check that `sandbox.services` gives a Postgres gets one in the Environment's own Docker, on a random `127.0.0.1` port
  there that its `POSTGRES_URL` names. Each checkout gets a fresh one. One that does not start fails the Verification.
- A pipeline check uses that Docker too, with no `DOCKER_HOST` set. The containers, networks, volumes and image tags it adds are
  removed when it ends, so the baseline's checks never meet the head's.
- Nothing is made in the machine's Docker, and `checkDockerImage` and `checkRegistryImage` do nothing. The Environment
  pulls its images itself, without a login. An image from another registry needs that registry's hosts in `network` of
  `kitman.config.ts`; a check that fails on a refused pull names the host in its output.
- When a check needs that Docker and it does not answer within 60 seconds, the Environment counts as lost.
- An Environment that does not start, or ends under a check, is logged as `runner_check_environment_lost`. The Verification
  is offered again, and no check fails for it.
- An Environment starts from the repository's own image when the base branch's `kitman.config.ts` names one in `sandbox.image` or
  `sandbox.dockerfile`. A Dockerfile is built in an Environment of the default image, which is deleted once the image is
  saved. Images are kept by digest in `images/projects/<repo binding>` of the Engine's directory: a build for the same
  base branch files uses the kept one, and a new build removes those beyond the last 3 used that were idle for an hour.
  `images/projects/checked` keeps what each image was found to have, so it is looked at once.
  What a check showed counts only for the image it ran in, so a change of those files has the checks run again.
- An image that lacks what Kitman needs, needs a login, is for another CPU architecture or does not build fails the
  Verification with the reason, and is not offered again. It names no problem of the Runner.
- A Runner that stops or crashes leaves its Environments running. When the same Runner claims the Verification again, it
  follows the checks in the Environment from the start of their output and runs none a second time; a check that finished
  meanwhile counts, unless it ran for longer than it may. The checks keep the commits they began with. They start over
  when what they may reach, or the image or size of their Environment, has changed, and when one of the Runner's notes of
  what ran there is missing, out of order or not signed by it. The signature does not cover a check's output and exit code,
  which a later check in the same Environment can change.
- After a restart of the Engine the Runner reads on. An Engine that does not answer for 60 seconds gives the Verification
  back, and its Environment stays for the next claim.
- A check's Postgres and what its Docker held before a pipeline check carry over too.
- At its start and every minute, a Runner deletes those of its Environments it does not use whose Verification is settled,
  is held by another Runner, which starts it over, or has gone unclaimed for 30 minutes. One whose agent works on is kept
  for as long as the Runner may take the Step again. While Kitman does not answer it
  deletes none of them, and logs `check_environments_not_swept`. The test VM of a Runner's start or of
  `kitman runner doctor` that is still there after 10 minutes is deleted too, and one left of an image's build at once.

A measure, a `command` Step and a base sync's `after-merge` each get such an Environment of their own too, but always from
the default image:

- A measure prepares and samples both revisions in one Environment. Only its metrics and output leave it.
- A `command` Step starts from a clean checkout of its revision, with the tools its version files name and nothing else
  installed. It has no tags, and of origin's branches only the default one and those the Step names.
- `after-merge` starts from a copy of the merged checkout, set up as anywhere else.
- When a command exits 0, what it changed comes back as one patch, without what git ignores, what setup left and
  repositories nested in the checkout, and the Runner pushes it. Commits it made come back as part of that change. A
  command that failed brings nothing back.
- A patch over 100 MiB, or one that does not apply or names a path outside the checkout, changes nothing and fails the
  Step, which names the reason. For `after-merge` no agent starts.
- Work whose Environment does not start, or ends under it, is given back as a Verification is.
- They do not carry on after their Runner stops: it deletes their Environments as it stops, or when it starts again after a
  crash.

Checks and commands that name Secrets [hold references](#secrets-in-an-environment). A `command` Step with further
repositories still runs in the Runner's other sandbox, as does `kitman verify`. A shared Runner with no other sandbox
refuses them. A deploy never runs in a VM.

### Claude Code Steps in `vm`

A Runner whose `sandbox` is `vm`, that starts VMs and has `ANTHROPIC_API_KEY` in its environment runs each Claude Code
Step in an Environment of its own, and lists `vm` in `capabilities.sandboxBackends`. The Environment brings Claude Code, so
the machine needs none.

- The Step holds the key as `secret://runner/ANTHROPIC_API_KEY`, and each Secret it names as a reference too.
  [Egress](#secrets-in-an-environment) swaps the key for `api.anthropic.com` alone.
- `ANTHROPIC_AUTH_TOKEN` and a subscription login do not count as the key: without `ANTHROPIC_API_KEY` the Runner reports
  `sandbox_missing` and runs Claude Code in its other sandbox.
- A Step on another Harness, or of an Agent that requires `docker`, runs in the other sandbox: `srt` or `docker`, as
  this machine has them. A Harness that has none there is not offered, and no Claude Code either while the Runner starts no VMs.
- A Step whose Secrets hold a subscription login never runs in `vm`. Without another sandbox it is refused by name.
- A Step parked in its Environment carries on there, also when the Runner runs new Steps in another sandbox by then. It
  starts again from its last checkpoint, in the sandbox of new Steps, only when it cannot carry on. Its claim is not held
  back for memory.
- A Runner that stops or crashes leaves its agents working in their Environments. Kitman keeps such a Step for that Runner
  until it has not heard from it for 10 minutes. The Runner names the Step in `carriesOn` as it claims again, attaches to
  the same session, and goes on with its Transcript from the last entry Kitman holds. An Output submitted meanwhile waits
  in Kitman, and a steer sent meanwhile reaches the agent then. The Step's credential stays valid for that time.
- After those 10 minutes any Runner that can run it starts the Step from its last checkpoint, as a new attempt. The first
  Runner deletes its Environment when it returns. A Runner that has the Step's Environment no longer, as after a restart
  of the machine, says so in its claim, and the Step starts from its checkpoint without that wait.
- A restart of the Engine or Egress ends no Step. The Runner reads on once the Engine answers, and Claude Code itself
  retries what Egress did not let through.
- About once a minute, and as it is parked or fails, the Runner saves a checkpoint out of the Environment: what the agent
  changed in the checkout, and the Harness's session. Nothing else in the Environment is saved: not running processes, nor
  what git ignores. The agent's files are only copied, never run on the machine. A new link that may lead out of the
  checkout, also through another link, is left out, and what the repository had in its place is kept. Special files such
  as a FIFO are left out too. A change of over 100 MiB is not saved.
- A Step that merges or applies a change starts over from the Runner's merge or apply, with a new session: its checkpoint
  cannot hold a merge that is open.
- When the Environment is lost, or [ran out of memory](#the-engine), the Step is given back and goes on as the same attempt from its last checkpoint, in a new
  Environment, on any Runner that can run it. A lost Runner's Step does so as a new attempt. Neither uses one of the
  Step's attempts, but a Step lost on 3 different Runners, or 20 times, fails. An Output that was submitted before the
  loss and not delivered has to be submitted again. A Step whose Environment did not open, as while the Engine is away, is
  given back too, but that counts as no loss.
- An Agent with `network: 'open'` gets no open network in `vm`. Its Step reaches what any other does, and the first such
  Step of a Run says so in its Transcript.
- A Step reports what it ran in as its Harness starts. The Run's graph has it as the agent's `sandbox`.

#### An agent's access to its forge

An agent in `vm` reads its Step's repository on GitHub or GitLab, and comments there, with `git` and `gh` or `glab`.
Kitman alone pushes, and opens, edits, approves and merges: GitHub itself refuses the agent that with a 403, and at GitLab
Egress does. The Step's brief says so in one line.

GitLab runs a line of a comment that starts with a slash, such as `/approve` or `/merge`, as a quick action with the rights
of the token's user, whatever the token itself may do. So the GitLab reference works only to read, to fetch with `git`, and to
comment on an issue or merge request with `glab issue note`, `glab mr note create --resolvable=false` or `glab api`. The
comment is sent as JSON with a `body` and nothing else, up to 1 MiB, and no line of it starts with a slash, not even in a code
block. A read is of the REST API or of git's refs. GitLab answers a Git LFS batch and `/jwt/auth` with new credentials, so
Egress refuses both, and Git LFS files that the agent's git fetches stay pointers; the files of the Step's own checkout are
there. Egress answers any other request that carries the reference with a 403 that says why, and sends nothing on. An Egress
from before it could do this takes no such reference: that Step is given back until the Runner has
[switched it](#updates-of-the-engine-and-egress).

- The Runner asks Kitman for a token of that one repository: on GitHub with contents, pull requests, checks and actions to
  read and issues to write; on GitLab with `read_project`, `download_code`, `read_merge_request` and `create_work_item`.
  A project image needs `gh` or `glab` of its own; the default one has both.
- The Environment holds [a reference](#secrets-in-an-environment), in `GH_TOKEN` or `GITLAB_TOKEN` and in git's
  configuration for that repository. The Runner asks for the token again as the Environment opens and then every 4 minutes, and
  puts a new one behind the same reference. The reference ends with the Environment. A Secret of the Step's own named `GH_TOKEN` or
  `GITLAB_TOKEN` takes the place of the variable, not of git's configuration.
- There is none on a GitLab older than 19.2, on one that refuses to make the token until a person
  [enters it](forge-apps.md#where-kitman-cannot-make-a-token), on GitHub connected with an access token, or for a GitHub
  App without its [Issues permission](forge-apps.md#github-app-connect-githubcom). The brief then gives the reason, and
  the Step goes on.
- The forge is a Secret's host in such an Environment: a step of a Docker build that reaches it, such as a download from
  `github.com`, needs [the `kitman_ca` mount](../../apps/web/content/docs/runner-operations.md#docker-builds-that-need-a-secret).
- A forge on a private network is reached only where `network` of `kitman.config.ts` lists it with `private: true`. The
  brief says so for a self-managed forge that is not listed. Where the Workspace or Team blocks the forge, the agent gets no
  reference, and the brief says who blocks it.

### Loop programs in `vm`

A shared Runner whose `sandbox` is `vm` runs each Loop program in an Environment of its own, so it needs neither `srt` nor
`docker` for them. While its VMs do not start, as `sandbox_missing` then says, it uses `docker` or `srt` where it has one. A personal Runner's programs stay
a process of its owner.

- The Environment has 1 GiB of memory, or more once a program of the Run ran out of it, and one processor. It starts from the default image, and is deleted when the program ends. It
  has the `kitman` program and the Loop's bundle, both read-only, and no checkout, Snapshot, Docker or Harness. A Runner from a
  checkout needs the [`kitman` built for it](#harnesses-in-environments).
- It reaches Kitman's API and storage and the hosts the Loop declares, through [Egress](#egress). A Loop that opens the network
  is refused by name. The Runner tells Kitman in its heartbeat that its programs run in `vm`, so it is offered no such
  Loop even with a `docker` image: the Run waits for a Runner that runs programs in `docker`, or says why none can. While
  Kitman has not heard of a change of this, the Runner claims no programs.
- The program holds its own credential, which is good for its one Work Unit. An API or storage that is on a private network is
  reached by the name or address the Runner itself uses, which is a name with a dot or an IP address: a program is given back
  with the address in its reason when it is another, such as `localhost` or `http://kitman:3000`.
- The Runner keeps one such Environment started and unused, the spare, so a program does not wait for a boot. A program that
  finds none has one made for it. The spare is used once, and until then it is no Environment that runs: an update does not wait
  for it, and one Environment may always start beside it.
- A program waits for [memory](#memory-for-one-more-environment) as other work in an Environment does: it is expected to need
  1 GiB, or the raised memory of its Run, for which the spare is too small.
- Before work is held back for memory, the Runner deletes the spare and asks Kitman again with the memory that frees. It makes
  another once nothing is held back and there is room for it beside the memory it keeps free. It keeps none while Egress is down, the disk is nearly
  full or its Environments are over their [budget](#disk-for-environments), an update has stopped its claims, or another
  worker of the Runner runs.
- One that ends under its program is reported as a crash of the program, with the end of what it wrote. Kitman offers the Work
  Unit again and the Run goes on from its journal.
- A Runner that starts deletes the Environments its programs left.

### Resource classes

Every Work Unit has a resource class, which says what it mostly uses. A Runner process keeps two separate pools of
slots, so agents waiting on a model never take a slot from checks, and checks never keep an agent from starting.

| Class       | Work that has it by default                                                          | Slots it takes                                        |
| ----------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| `io`        | Loop programs, agent Steps, and Steps that only read git, such as `resolveRevisions` | One of `ioConcurrency`                                |
| `compute`   | `verify`, `command`, `measure` and `runDeploy` Steps                                 | One of `computeConcurrency`, but none for a deploy    |
| `exclusive` | A `verify` Step that asks to run `isolated`, and any Step declared `exclusive`       | One of `computeConcurrency`, with no other one in use |

A Loop, a defined Step or a single Step can declare another class with `resourceClass`. The one nearest the Step applies.

Both settings cap each Runner process, not the Runner: a Runner with several replicas runs up to that many on each
replica. With `auto`, `computeConcurrency` is as many Work Units as fit in 85% of its effective cores and 80% of its
memory when each takes the 3 cores and 6 GiB a full check was measured to need, and at least one: 4 on 24 cores and 31
GiB. The Runner reports the number it applies, so its page shows `auto` with that number. A Runner's
effective cores are those its affinity allows, lowered to the lowest `cpu.max` quota of its own cgroup and those above
it. A Runner running as its service is in its slice (below), so a CPU limit set on the slice counts too.

`exclusive` work is offered only to a Runner that reports the `isolate` capability. The process that claims it claims no
new `compute` work while it waits or runs, and starts it once the `compute` work the process was running ends. `io` work
keeps running and is claimed as usual. Each wait ends at once when its lease is lost, its Run is stopped or the Runner
stops. Other replicas, and other Runners on the same machine, are not held back. Each Verification's result holds the
`environment` it ran in: the cores it may use, the machine's cores, memory and load averages, and the other Work Units its process ran, with how
many of them were `compute`, as they were when it started and when it finished.

A check an agent runs with `kitman verify` waits for a free `compute` slot of its Runner too, unless its own Step is
`compute` and so holds one. While such checks hold slots, the process claims no work for them. Its replica heartbeat names
the agent Step behind each held slot in `telemetry.stepChecks`, so within 10 seconds the Runner's page counts the slot as
taken, and a Run that waits for a `compute` slot names those Steps' Runs among the ones that hold them.

The classes also weigh against each other for a contended CPU. The systemd scope of an `io` Step has `CPUWeight=5`, and
one of `compute` work 500, so a build an agent starts by itself yields to checks. Containers get `--cpu-shares` in the same
proportion. Checks in `srt` run in the Runner's own cgroup, at systemd's default of 100. An idle CPU is held back from
neither.

A `resolveRevisions` Step, such as the `pin` a Review starts with, only reads which commits revisions name, and a
`releaseBuild` Step only a tag and the `kitman.config.ts` at it, so they hold none of these slots. Only a Runner that
reports the `releaseBuild` capability gets the second. A Runner that reports the `resolveBesideSlots`
capability keeps one more claim open per process, as capacity slot `resolve-1`, `resolve-2` and so on, with `resolveOnly: true`: Kitman offers that claim only these Steps,
however many leases the replica holds, and offers its slots none. The process runs up to its `ioConcurrency` of them at
once, and at least 4, since a first clone or an unreachable forge can keep one busy for minutes. Those of one repository
take turns at its clone, and each keeps its place while it waits, so enough of them behind a slow first clone hold back
another repository's until it ends. Neither its slots, CPU pressure nor `exclusive`
work holds them back, and a Verification's `environment` does not count them as other work. Memory pressure, a
low disk and an update hold them like the claims of its slots. A `profileChange` Step, which reads the Repository Profile
at two revisions, is taken by the same claim, from a Runner that also reports the `profileChange` capability. Kitman leaves both out of the leases it counts against
`ioConcurrency` and out of the queue throughput that ages other work. A Runner without that capability takes them in its `io`
slots.

A deploy to a Deploy Target that names its Runners holds none of these slots either. A Runner that reports the
`deployBesideSlots` capability keeps one claim open per process as capacity slot `deploy-1`, with `deployOnly: true`:
Kitman offers that claim only a deploy to a target that names the Runner, whoever started the Run and while the Runner
still serves the repository, and offers such a deploy to no other claim. It runs beside `compute` and `exclusive` work,
and neither CPU nor memory pressure holds it back; a low disk and an update do. An older Runner that does not report
`deployUnderMemoryPressure` holds that claim under memory pressure too, and a deploy that waits for it says so. A target, and a Runner across its
replicas, runs one such deploy at a time. One whose Run was stopped, or whose Runner was lost, holds both until 30 seconds after its
lease ended, since it may still be running, except against the slot that ran it. An older Runner without the capability is
offered none, and the Run says so while it waits. The Runner must report `deployFromRelease` too: it runs the script of a
released tag, whose commit Kitman recorded and the Runner checks, where an older one would run the base branch's. It must report `deploySecrets` as well: an older one would run the script
without the Secrets set for the target. A named Runner that is later removed, or no longer serves the
repository, stays named but is offered none; with no other online, the deploy waits, and says so, until a Workspace owner
or admin names another.

A deploy to a target that names no Runner holds none of these slots either, so it does not wait behind checks. A Runner
that reports the `unnamedDeployBesideSlots` capability claims it as capacity slot `unnamed-deploy-1`, `unnamed-deploy-2`
and so on, with `unnamedDeployOnly: true`, and runs up to its `computeConcurrency` of them at once. Kitman offers that claim
only such deploys, under the same rules on who may run them as before, and offers its slots none. Neither CPU pressure nor
`exclusive` work holds it back; memory pressure, a low disk and an update do. A Runner without that capability takes these
deploys in its `compute` slots. The Runner's page lists every deploy that runs beside the slots, and counts none of them as
filling one ([ADR-0137](../adr/0137-run-every-deploy-beside-a-runners-slots.md)).

A Runner registered with the role `deploy` keeps only the `deploy-1` claim open. It reports no slots, starts neither Harnesses,
herdr-core nor an Engine, checks no sandbox or KVM, and runs the deploy command on its host with its own environment.
It deploys projects of every platform its machine has, macOS ones on a Mac included. Any other named Runner runs a
`command` Step's `deploy` where its checks run, and a `runDeploy` script on its host.

#### The deploys a machine accepts

A Runner with the role `deploy` runs a deploy only once someone on its machine accepted it, whatever Kitman sends. Any
other Runner asks for the same consent when Kitman sends it a deploy as one to a target that names it; it relies on Kitman
to say so, and runs its other work without. `kitman runner deploys accept <repository> <target>` records the consent,
`revoke` takes it back and `list` shows what the machine accepts. `<repository>` names its forge too, as in `github.com/acme/app`, or is an HTTPS or SSH clone address.
The three ask Kitman nothing, and need no restart: the Runner reads the record before each such deploy. Revoking does not
stop a deploy that already runs.

- A deploy may set only the variables its machine accepted by name, whether its Loop sets them (`env`) or they are
  Secrets, those set for the target with `kitman secret set --deploy-target` included: `kitman runner deploys accept github.com/acme/app production --allow NPM_TOKEN,REGION`. Names are exact, with no
  patterns. Accepting again adds names; to drop one, revoke the deploy, which drops them all, and accept it anew.
  `KITMAN_DEPLOY_TARGET` needs no naming, and is refused as a Secret. Kitman chooses the values, so accept no name that
  changes which code runs, such as `PATH`, `BASH_ENV`, `SHELLOPTS` or `GIT_SSH_COMMAND`, unless you trust Kitman with that.
- The record is `~/.config/kitman/accepted-deploys.json` (under `$XDG_CONFIG_HOME` when set): forge host, path, target and
  those names, never Kitman's ids. It holds for every Runner of that user. The Runner accepts nothing while the file does not
  read, or while another user may change it or its directory.
- The Runner compares the work's repository, clone address, target and variables with it. A deploy that does not match runs
  nothing and fails with the reason and the command that accepts it; Kitman does not offer it again.
- A Runner with the role `deploy` also refuses every agent Step, check and Loop program it is sent. The machine remembers
  the role in `~/.config/kitman/deploy-only-runners/<runner-id>`, so it holds though Kitman later reports none. Delete that
  file to let the Runner do other work again.
- Run no other Runner as the same user on a machine whose consent must hold whatever Kitman sends. An agent Step or check
  that another Runner runs on the host can change these files, as any program of that user can.
- Each heartbeat reports what the machine accepts. `kitman runner show` and the Runner's panel show it; nothing in Kitman
  changes it.
- A target that names no Runner needs no consent.

`kitman pair <code> --deploy <repository> <target>` joins a machine with the role `deploy` and accepts that deploy in one
step. The code may be for a new shared Runner, for a Runner that already has the role, or the personal one from **Set up
your machine**, which registers a Runner beside the one that runs your agents, under the same user. What Kitman sends that
other Runner can then rewrite the record, so the consent holds against Kitman only when the deploy Runner has a user or
machine of its own. `--allow` works here too. With `--credential-file`, run
`kitman runner deploys accept` where the Runner starts instead: in a container, keep the config directory on a volume.

Joining, and each start of a deploy Runner, warns when the user can reach a Docker socket whose daemon runs as root. That
user is root on the machine, and so is every deploy it runs, so Kitman reports no sandbox for a deploy Runner.

**When you update:** a Runner that a Deploy Target already names refuses its deploys until its machine accepts them, and
the variables and Secrets they set beside `KITMAN_DEPLOY_TARGET`. The refusal names what is missing.

### Priority and the Runner's slice

Each Runner has its own systemd user slice, `kitman-runner-<runner-id>`, beside the user's `app.slice`. Its unit name is
that name as `systemd-escape` writes it, `kitman\x2drunner\x2d<runner-id with each - as \x2d>.slice`, because systemd
reads a plain `-` in a slice name as nesting, which would put every Runner inside one shared `kitman.slice`. The
service `kitman pair` and `kitman init` write, or `kitman runner install` moves there, runs the Runner in it (`Slice=`), so its own
process and its Verifications are there, and on Linux with a systemd user manager every agent Step scope it starts
(`systemd-run --user --scope --slice=…`) is too, even for a Runner started from a terminal. One place governs
everything the Runner itself starts.

The Docker containers its Steps and checks start, the ones its agents and host checks create through Docker, its
`docker` sandbox's agent containers, and its checks' Postgres and Docker daemons, join the slice where the Docker
daemon can put them there. The Runner finds its daemon as its `docker` does, from `DOCKER_HOST` or the current context,
and asks it with `docker info`. Only a rootless Docker run by the Runner's own user, on a Unix socket that user owns on
the Runner's machine, naming the Runner's machine as its own, with systemd's cgroup driver on cgroup v2, starts a container under the user's systemd manager,
which holds the slice; there the Runner gives each container it starts `--cgroup-parent=<slice>`. Agents, host
checks and deploy scripts reach Docker through the Runner's Docker proxy, which sets the parent on every container they
create, and on the build containers of a build through Docker's classic builder, over any they set, so a kind cluster or a Postgres an agent starts counts against the slice, and what runs inside those
containers, such as a check's Docker daemon's own containers, does too.

A root daemon on the Runner's machine, with systemd's cgroup driver on cgroup v2, cannot use that slice, so the Runner
gives its containers a slice of the system's systemd instead, `system-kitman\x2drunner\x2d<runner-id with each - as
\x2d>.slice`, inside `system.slice`, also over any parent they set, whose limits then do not apply. The Runner only reads that slice's CPU time, to count it as its own under CPU
pressure; Priority and the limits set on its user slice do not reach it.

Each replica reports what its slice does not limit, and why, in `appliedSettings.containersOutsideSlice`, and the
Runner's page shows the reports of its live replicas:

- Under a root daemon, the usual `docker.service` under `system.slice`, a rootless daemon of another user or another
  machine, a daemon reached over TCP or SSH, a driver other than systemd's or cgroup v1, every container stays outside
  the slice.
- Even in the slice, the builds `docker build` runs through Docker's built-in BuildKit run inside the daemon, a buildx
  builder its Steps and checks did not create, one already running or a remote or Kubernetes one, runs its builds
  wherever it was started, and a container made before, or by anything but its Steps and checks, keeps the parent it was created with when one of them
  starts it again.
- A Step or check whose Docker proxy failed to open reaches Docker directly, so the Runner notes that its containers
  may be outside until it restarts.
- While Docker does not answer, it cannot tell where a container goes: it asks again before it starts one and every
  minute, and notes that any container it started meanwhile may be outside until it restarts.

The page marks what the Runner cannot confirm as what may be outside. A stopped replica's report goes when it stops, a
silent one's when another replica next reports, and all of them while the Runner is offline.

Without Docker it reports nothing.

`priority` `background` gives the slice `CPUWeight=idle`: its work runs only on CPU nothing else on the machine wants,
and still on every core while the machine is idle. `normal` resets the weight to systemd's default. The Runner applies a
change within its settings-apply cycle, at the next heartbeat, with
`systemctl --user set-property --runtime <slice> CPUWeight=…`; `--runtime` leaves Kitman's setting the one a reboot
keeps. The weight is on the slice, so it covers the Steps already running. The Runner reports the Priority in effect in
`appliedSettings.priority`, and where it cannot apply it, the reason in `appliedSettings.priorityNotApplied`, with
`normal` when it is not Linux or has no systemd user manager, and when `systemctl` failed, the Priority it last
applied, or none before it applied one; its page shows that. Kitman sets no other property on
the slice.

A Runner that starts as its Kitman-installed service outside its slice, as one installed before the slice was, sets
its unit's `Slice=` itself, keeping the rest of it, reloads systemd and restarts into the slice, without enabling the
unit. It reports the `service_outside_slice` Runner Problem only when that fails or systemd still names another slice,
as a drop-in can: the Problem's fix is `kitman runner install --runner <runner-id>`, which makes the same change, or, for
a drop-in, the `systemctl --user cat` command that shows it. A Runner started from a terminal reports no Problem; its page notes that its own process and
Verifications are outside the slice (`appliedSettings.outsideSlice`), so Priority reaches only its agent Steps.

Memory and IO limits stay with the machine's owner. Set them on the slice; they cover the Runner, its Verifications
and its agents:

```sh
systemctl --user set-property "$(systemd-escape kitman-runner-<runner-id>).slice" MemoryHigh=16G IOWeight=50
```

Kitman sets one memory limit itself, on the systemd scope of each agent Step: together, its processes may take half of
the memory the Runner may use, which is 80% of the machine's or of its own cgroup's limit, and at least 2 GiB. That is
12.8 GB on a machine with 32. Past it, and an eighth of it in swap, the kernel ends the largest command the agent
started. The agent goes on: a note in its terminal tells it, and the Runner logs `agent_command_out_of_memory`.
Without a systemd user manager, or where systemd takes no `OOMPolicy` for a scope (before 253), a Step has no limit,
and the Runner logs `step_memory_unlimited` for the latter as it starts. Agents in `docker` and `vm` have the limits
of their container or Environment.

A Runner from before resource classes speaks an older client protocol. It finishes the work it holds, but claims no new
work and reads no settings until it updates. The upgrade kept its settings: its concurrency became `ioConcurrency`, raised
to at least 8, and its Verification concurrency became `computeConcurrency`.

The Runner reports what it applies in each heartbeat (`appliedSettings` on the Runner), so its page shows where that
still differs from its settings, and why. A shared Runner never takes `host`. A personal Runner whose setting is a
sandbox this host cannot run runs another one it can and reports `sandbox_missing`: at start `srt`, else `docker`, and
after a change the one it runs already, unless that is `host`. It never falls back to `host`: with no sandbox it can
run, it stops at start, and after a change it keeps the one it runs and reports `sandbox_missing`. A shared Runner runs
where it can without a Problem, as it always did.

These stay on the machine, because they start the Runner or protect its host:

- The Runner id, the API URL and the credential file (`KITMAN_RUNNER_CREDENTIAL_FILE`): the Runner needs them to reach
  Kitman at all.
- Consent to run agents on the host, with no sandbox: `KITMAN_RUNNER_ALLOW_FULL_ACCESS=1`. Kitman cannot give it, so a
  compromised or mistaken control plane cannot turn off a machine's sandbox. A personal Runner whose settings say
  `host` on a machine without it runs its agents in `srt` and reports `full_access_refused`. A machine that already
  set `KITMAN_RUNNER_SANDBOX=host` has given that consent while the variable stays.
  On the host an agent's `kitman` commands use its owner's login. A personal Runner set to `host` checks that login as
  it starts and every 5 minutes, renewing one near its expiry, and reports `cli_session_expired` once Kitman refuses it.
  `kitman login` on the machine closes it; a machine with no stored login reports nothing.
- `KITMAN_RUNNER_FULL_ACCESS=1`, which lets the Runner use the machine's own delivery tools and logins (`glab`,
  pushing over the SSH agent, Harness configuration), and `SSH_AUTH_SOCK`.
- `KITMAN_HERDR_ROOT_DIR`, where the Runner keeps its checkouts.

`KITMAN_RUNNER_CONCURRENCY`, `KITMAN_RUNNER_SANDBOX`, `KITMAN_RUNNER_DOCKER_IMAGE`, `KITMAN_RUNNER_CHECK_HOSTS`,
`KITMAN_RUNNER_CHECK_DOCKER_IMAGE` and `KITMAN_RUNNER_CHECK_REGISTRY_IMAGE` are deprecated. A Runner reports the values
they give as it starts, and Kitman adopts each one for a setting nobody has set yet, once, recording it as a change by its
environment variables; `KITMAN_RUNNER_CONCURRENCY` becomes `ioConcurrency`, raised to at least 8. A setting a person chose, even its default, is never adopted; nor is a shared Runner's
`KITMAN_RUNNER_SANDBOX`, which never set its sandbox. A value Kitman would refuse, such as an image not pinned by
digest, is left out. After that the Runner ignores them and prints a warning at each start for each one still set.
Remove them from its service once its settings show what you want. A control plane that keeps no settings refuses a
heartbeat that carries them, so the Runner sends them, and what it applies, only to one whose first answer has
settings; against an older one it still takes them from the environment.

### Thread budget

So that concurrent work does not each size its thread pools to the whole machine, every StepAttempt and Verification
starts with `GOMAXPROCS`, `RAYON_NUM_THREADS`, `UV_THREADPOOL_SIZE` and `VITEST_MAX_WORKERS` set to its thread budget,
on `host`, `srt` and `docker` alike:

```text
agent:        max(2, floor(effective cores / (io concurrency + compute concurrency)))
Verification: max(1, floor(0.85 * effective cores / compute concurrency))
```

A Runner with 24 cores, an io concurrency of 4 and a compute concurrency of 2 gives each agent 4 threads and each
Verification 10. An agent's share counts both, as the agents in `io` slots run beside the checks and start builds and
tests of their own. A Verification runs its checks one at a time, each with its whole budget. The budget is read from the
concurrency in effect as the attempt starts, and stays for that attempt. Kitman's value replaces any the Runner's own
environment sets. A Step whose Secrets, or a `command` Step whose `env`, name one of these variables fails before it starts.

### Package cache

A Runner keeps downloaded packages between Runs, so a second Verification or agent Step with the same lockfile installs
without downloading them again. Each Workspace has its own cache, `cache/<workspace-id>` in the Runner's data directory,
with a directory in it for Bun, npm, pnpm, Yarn, uv and pip. A sandbox lets work read and write only its own Workspace's
cache.

Bun installs from it by copying. The Runner sets `BUN_OPTIONS=--backend=copyfile` for agents and checks, so an edit in one
checkout's `node_modules` changes neither the cache nor another checkout. On a filesystem with reflinks, such as btrfs, the
copies share their disk blocks. A check or script that replaces `BUN_OPTIONS` on the `host` sandbox gets Bun's hardlinks
back.

Where the filesystem has reflinks, a checkout also starts from a copy of an earlier install with the same lockfile, kept
in `bases` in the Runner's data directory. Only what the default branch holds is kept there, never a branch's own install.
When there is none for the default branch's lockfile, the next verification that has to install makes it, in a checkout of
that branch, and takes that much longer once.

`KITMAN_RUNNER_CACHE_MAX_GIB` caps all the caches together, at 15 GiB by default. The Runner removes the oldest packages
once they exceed it and no work is running.

### Baseline captures

A Runner keeps what a [`captureBaseline` Step](../loops/authoring.md#surfaces) captured under `captures/` in its data
directory, so the same review base is brought up once. Each entry is for one Workspace, RepoBinding, commit, Surface
definition, version of each Secret its `prepare` hook names, and set of targets, variants and removed files. It holds no
Secret value: a capture whose file holds one is not kept. Runners share no entries.

`KITMAN_RUNNER_CAPTURE_CACHE_BYTES` caps the entries together, in bytes, at 1 GiB (1073741824) by default. The Runner
removes the least recently used once they exceed it, and `0` keeps none.

### Host pressure

Every 5 seconds the Runner reads its host's memory and CPU pressure, each with an enter and a lower exit level so it
does not flap. It has no setting for either.

Memory pressure holds every new claim but the one for deploys to targets that name the Runner. It is
`/proc/pressure/memory` (`full` avg10 at least 10% or avg60 at least 5%, or `some` avg10 at least 25%), 10% of RAM or
less available, or 15% or less with half the swap used. The Runner claims no other Work Unit and starts no queued Verification, reports its replica `degraded` and `draining`, and resumes once
memory recovers. A deploy mostly waits on another machine, so it does not wait for that: Kitman admits a claim with
`deployOnly: true` from a `degraded` replica that drains, unless the Runner also reports an update or a low disk.

A slot whose claim Kitman refuses, as while its replica still drains, asks again after 1 second, then twice as long each
time up to 30 seconds, and at the latest after the replica's next heartbeat, at most 10 seconds later. An answered claim
starts that wait over.

CPU pressure counts only contention the Runner did not cause. Between two readings it takes the host's busy CPU time
from `/proc/stat` and subtracts the CPU time of the Runner's slice (`usage_usec` in its `cpu.stat`), which holds its
service, its Verifications and its Step scopes, and of its slice in `system.slice`, which holds its containers under a
root Docker daemon. When other processes use at least half of the host's CPU time, and
`/proc/pressure/cpu` `some` avg10 is at least 20% so tasks really wait for it, the Runner runs its `compute` work one
at a time. The limit lifts when other processes use 30% or less, or once `some` avg10 is 5% or less and avg60 10% or
less. CPU pressure never holds a deploy, a `resolveRevisions` Step, which runs no check, or agent Steps: they mostly wait on
their model's API, and the Runner's own checks keeping every core busy is not pressure at all. The load average is not read: it counts the Runner's own work, and
processes waiting on disk, and lags by minutes.

The Runner finds its slice from its own cgroup when its service runs in it, and otherwise beside the systemd user
manager it runs under. Without one, as on macOS or a machine without a systemd user manager, it cannot tell its own
CPU time from other processes', and applies no CPU limit. Docker containers its Steps and checks start outside both
slices, and builds BuildKit runs inside the daemon, count as other processes.

### Memory for one more Environment

A Runner whose checks, agents or Loop programs run in `vm` starts another Environment only when its free memory holds what that work is expected
to need: by its repository and kind of work, or by check, as learned from what the Runner reported it used, and a default
until then. A `command` Step with further repositories waits for it too, though it then runs outside Environments.

- What is free is the host's available memory, less what the running Environments are still expected to take, less 2 GiB
  or a tenth of memory, whichever is more. The Runner sends it with each claim.
- When the first work in line that needs an Environment does not fit, the Runner gets none that needs one, so no smaller
  work goes past it, whichever pool either is of. It still gets the rest, such as a `resolveRevisions` Step. It asks again when an Environment ends,
  and every 10 seconds. A check that runs on in an Environment an earlier process left starts none, so it is not held
  back.
- One Environment may always start while none runs, whatever it is expected to need.
- While the host is under memory pressure, no other Environment starts.
- An `after-merge` waits for memory in the same way. So does the preparation of a snapshot, which also waits while a
  claim is held back. The Runner logs `environment_waits_for_memory` with the reason when one starts to wait.

`ioConcurrency` and `computeConcurrency` apply beside this. While work is held back the Runner reports `memory_short`
with the Step, or the program, and its Run, what it is expected to need and what is free, and the reading `9 GiB needed, 4 GiB free`. It
clears by itself, so nobody is notified. A waiting Run says so too: `Runner "build-box" is online but holds back work
that needs an Environment because the first in line needs more memory than it has free (9 GiB needed, 4 GiB free)`. A Kitman from before this holds nothing back, and a Runner from before it is handed work as before.

### Reported pressure

While either pressure lasts the Runner reports it as a Runner Problem, `memory_pressure` or `host_overloaded`, with
what it measured, such as `9% RAM free` or `other processes use 62% of the host CPU, CPU PSI some=31.0%`. A Run
whose work waits on it says which Runner holds back what, which pressure, and that reading: `Runner "build-box" is
online but holds back compute work because other processes contend for its host CPU (other processes use 62% of the host
CPU, CPU PSI some=31.0%)`. Host pressure notifies nobody: it passes on its own.

That reading is text for people and follows the latest sample. For code, the Problem also carries `measurement`, the
numbers that opened it, which stay the same while it is open:
`{ cpu: { otherProcessesPercent }, memory: { availablePercent }, psi: { cpuSomeAvg10, memorySomeAvg10 } }`, each from
0 to 100. `cpu` is absent when the Runner cannot tell its own CPU time from other processes', and `psi` without both
`/proc/pressure` files. A Problem whose Runner reported no measurement when it opened carries none.

### Projected status

Every read of a Runner carries `projectedStatus`, the one status Kitman computes for it
([ADR-0144](../adr/0144-project-one-status-per-entity-on-the-server.md)); with `--json`, `kitman runner list`, `show`,
`rescope` and `settings` print it whole, and the tables of the first three show its word, reason and open Problems. The
first of these that holds is its `kind`:

| Kind              | When                                                    | `since`                                                                                        |
| ----------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `offline`         | No heartbeat for 120 seconds, whatever Problems are open | The last heartbeat plus 120 seconds                                                            |
| `needs-attention` | A Problem other than host pressure is open              | The oldest such Problem opened                                                                 |
| `slowed`          | Only host pressure is open                              | The oldest pressure opened, or the last Problem of another kind was resolved, whichever is later |
| `online`          | It heartbeats with no open Problem                      | The last Problem was resolved                                                                  |

Every kind but `offline` starts no earlier than the heartbeat that brought the Runner back online. Kitman records that
heartbeat from the release that added it, so `since` is null until the Runner first goes offline and returns. A Runner
that never sent a heartbeat is offline since null. The answers to a Runner's own calls, such as its heartbeat, carry no
`projectedStatus`.

## Lifecycle

Each Work Unit has a lease owner, Replica ID, lease ID, attempt, fencing token,
and capacity slot. The Runner uses that complete tuple for heartbeat,
completion, and release. A failed execution releases its lease; a reported
terminal outcome is not released again.

Lease renewal supervises execution. When the control plane rejects a heartbeat
as a stale lease, or renewal keeps failing, the Runner interrupts the
execution and stops the harness it started; it then neither heartbeats nor
completes that Work Unit. Once the lease expires, another eligible Replica can
claim it with a new fencing token.

Only transient failures (network errors, 408, 429 and 5xx) are retried, with
bounded backoff. A stale lease (409) and a rejected credential (401 or 403)
are not; a rejected credential stops the Runner. A slot that fails backs off on
its own, from one second up to 30 seconds, so one failing slot does not stop
the others.

A `deploy` command must never run twice at once, so its lease works differently. The Runner renews it for 120 seconds
before the command starts, then every 15 seconds, and retries a renewal that cannot reach Kitman each second. When none
is answered until 30 seconds before the lease ends, the Runner stops the command and every process it started. Kitman
ends the attempt as `interrupted` only 30 seconds after the lease ended, and until then no Replica can claim it.

## Updates

A Runner reports its `kitman` version (`kitman --version`) and whether it runs in a container on every heartbeat.
When its control plane serves a stable release (`MAJOR.MINOR.PATCH`) newer than that version, with or without a
protocol change, Kitman sends the replica an `UpdateAvailable` signal when it connects. A release candidate or dev
build is never offered, and neither is an older release, as an API task mid-deploy can serve. A Runner on a release
candidate counts as older than its release, and one on a dev build (`X.Y.Z-N-gSHA`) as newer than X.Y.Z.

On a machine, `kitman runner start` is a small supervisor, and the Runner is a worker process it starts
([ADR-0138](../adr/0138-hand-off-runner-updates-side-by-side-under-a-local-supervisor.md)). An update runs the new version
beside the old one, so it cuts no Step and stops no claims, however full the Runner's slots are:

1. The Runner downloads that `kitman`, checks its sha256 and that it starts, and goes on claiming.
2. Its supervisor starts the new version beside it. Once that one has registered its replica and opened its Runner RPC,
   the supervisor points `~/.local/bin/kitman` at it.
3. The old worker stops claiming and waits for the claims it has open. The new one then claims each slot as it frees up.
   Together they never hold more than the Runner's `io` and `compute` slots, and a check that an old agent Step asks for
   counts against the same limit. Deploys take no slot, so the new one claims them at once, whatever the old one still runs.
4. The old worker exits after its last Step, however long that takes, once its programs have ended or a minute has passed.
   Until then its replica reports `draining` with no capacity, and the Runner shows the new version.

The service's main process stays the same through an update, so systemd counts no restart. Its log names each version
the supervisor starts. Its systemd unit sets `TimeoutStopSec=infinity`, so a stop never kills it while it hands back its
checks and removes their containers; a Runner started as a unit Kitman wrote without it adds it and reloads, without a
restart, whatever slice it runs in, and leaves a unit that sets its own; `kitman init` run again over such a running
unit does the same.

If the new version does not start, is not ready within 10 minutes, or `~/.local/bin/kitman` cannot be pointed at it, the
old one goes on as before and reports an `update_failed` Runner Problem naming the version and the step. It does not try that version again by itself until it
restarts; `kitman runner restart <runner-id>`, "Switch now" and "Update now" try again. If the release it downloads is not
newer than its own, as mid-deploy, it keeps claiming and checks again every 2 minutes. A release offered while an old
worker still finishes updates the Runner again, with a third worker beside the two.

If a worker crashes while another runs, the service goes on. The worker that claims stops what a crashed older one left;
when the one that claims crashes, the supervisor starts another after 5 seconds, and twice as long after each further
crash, up to a minute. A worker that crashes alone ends the service with its exit code, so the service manager restarts it.

A Runner from before the supervisor updates onto it in its own way: it waits for a moment when it holds no Step and no
claim, then exits so that its service restarts. With several busy slots that moment may not come, so press "Switch now" or run
`kitman runner restart <runner-id>` once.

Automatic updates are on by default. A personal Runner's owner, or a Workspace admin, can turn them off on the Runner's
panel. The panel then shows the update and an "Update now" button that signals the Runner once, with `UpdateAvailable`
and `requested`. It then updates as above. While automatic updates are off, or its Workspace's channel no longer offers the
release it has ready, it does not switch by itself; for the channel it looks every 2 minutes for a release that channel
offers. `UpdateAvailable` with `now` starts the new version as soon as the release is ready.

A Runner in a container, or one started from a credential file, never updates itself. Offered a newer release, it
reports an `update_required` Runner Problem naming the release to run its image with, and keeps claiming on its
current version. Its panel names that release too.

A release that raises the client protocol makes Kitman refuse an older Runner with HTTP 426 `client_protocol_outdated`,
records an `update_required` Runner Problem on it, and notifies its owner or the Workspace admins. That Problem
replaces an `update_required` a container Runner reported for a newer release on its protocol. The release that
raises it may list the old protocol in `HeldWorkProtocolVersions` (`packages/live/src/rpc/runner-group.ts`) once it
has checked that it still reads that protocol's replica-group calls and the bodies of its HTTP runner heartbeat
(`POST /v1/runners/:id/heartbeat`), replica heartbeat and replica stop. A Runner on a listed protocol may finish the work
it holds: Kitman takes its runner and replica heartbeats, its replica's stop, and every Runner RPC call but `Claim`,
which it refuses with 426. Those heartbeats keep `update_required` open. Refused a claim, the Runner installs the release `/v1/runner-release` names and
starts it beside itself as above, and finishes the work it holds. A Runner on an unlisted protocol is
refused every call, so it installs that release at once. Its Steps stop at their next lease renewal and go back to
Kitman when their leases expire. While protocol 7 is current the list holds 5 and 6, and not 4, because protocol 5 changed
the work heartbeat's `secrets`. A failed attempt, or a release older than the one the Runner runs (which an API mid-deploy can
serve), keeps it on its current version, and it tries again after 10 minutes. So does a served release its Workspace's
release channel does not offer: on `stable` a release candidate, and on either channel a dev build. A Runner refused as
it starts follows the channel its last heartbeat named, kept under `runner-release-channels/` in its kitman config
directory, or `stable` when it has none. A Runner in a container lets its
work in flight finish for up to 5 minutes (and until any running Verification finishes), then stops on `update_required`. The Problem closes on the first heartbeat on the current protocol.

## Control channel

Claim, heartbeat, completion and release travel over Effect RPC on one
WebSocket, `/v1/runners/rpc`, authenticated with the Runner's AgentCredential.
Registration, credentials and grants stay HTTP. The Replica also opens a
signal stream on that socket, and the control plane pushes to it:

- **Work available:** an idle slot claims only after this signal, so an idle
  Runner makes no claim requests.
- **Lease revoked or settled:** the Runner stops the execution and reports
  nothing.
- **Canceled:** the Runner stops the execution and reports it canceled.

Every (re)connection starts with a work-available signal, so work offered while
the Runner was disconnected is claimed once it reconnects. Postgres triggers on
StepAttempts and control commands raise the notifications; they are hints, and
the claim and lease checks stay authoritative.

Program Runs use the same socket. A Replica sends the digests of the Loop
bundles it carries with each claim, and is offered only orchestration Work
Units of Runs pinned to one of them. A Replica that fetches bundles by digest
is also offered Runs of Loops deployed in Kits. It runs each as a `bun`
process of its own from the Kit's bundle, cached and checked against its
digest. The process gets the Work Unit on stdin and the Loop id, API URL and a
program credential in its environment. That credential is good for that one
lease's program calls only, never for claims, heartbeats, releases or signals.
The Replica heartbeats the lease, kills the process when the lease is revoked,
fails to renew, or the Run is canceled or settles, and releases the lease when
the process exits without settling. Each journal write (an Activity result, a
deferred, a clock, a Question, suspension and completion) is a separate RPC
call that presents the orchestration lease; a write under a lease that was
fenced out is refused, and the Replica then stops that Run without reporting
anything. The worker fires due clocks about once a second, and offers again any
program Work Unit whose lease ran out: an orchestration lease is cleared, and an
agent Step's attempt is retried as a new attempt.

A Replica keeps program Runs' checkouts under its own working directory, as
`runs/<runId>/<stepAttemptId>`, each a worktree of one clone per repository
under `repos/`. They are a cache: a Step starts from the revision Kitman
recorded, which the previous write Step pushed to the Run's branch. When a Run
settles, Kitman pushes `RunSettled` and every Replica deletes that Run's
checkouts; on each (re)connection a Replica also asks which of the Runs it holds
checkouts for have settled, so a missed push leaves nothing behind.

On shutdown, the process stops its Replica. A stopped Replica is distinct from
a disabled Runner: stopping records process lifecycle, while disabling prevents
new scheduling.

## Agent Steps

An agent Step's claim carries its brief (the prompt, ContextPack and the Output's JSON Schema, stored on the
StepAttempt) and a credential scoped to that StepAttempt and lease. The Runner starts the Harness the Agent
selects (claude, codex, pi or opencode) in a herdr-core terminal with auto permissions, connected to Kitman MCP through
`kitman mcp run`, which must be on the Runner's `PATH`. The credential reaches the Harness only as the
`KITMAN_STEP_CREDENTIAL` environment variable. The agent reads its brief with the `step_brief` tool and submits
its Output with `submit_output`; the Runner never reads a result from terminal output. Where that variable is set,
`kitman mcp run` serves the StepAttempt tools alone (`step_brief`, `submit_output`, `session_update`, `ask`,
`skills`, `search_run_files`, `test_failures`, `vision_record`, `check_output`, `run_file`, `attach_file`) and never reads the auth store, so a Step reaches Kitman only with its own credential and has no Code
Mode of Kitman's.

The Runner names the sandbox in `KITMAN_STEP_SANDBOX`, and in `vm` `kitman mcp run` also serves
`request_network_host({ host, reason })`. It answers at once with `requested`, `already_allowed`, `refused`, or `blocked`
and the level, and never parks the Step. Kitman asks a person on the Run, once for each host, and steers the answer to
each agent that asked; a parked one gets it as it goes on. Hosts that overlap count as one, such as `*.example.com` and
`docs.example.com`, or a host with and without a port. A Run has at most 10 such Questions open; Kitman refuses another
with `too_many_network_host_questions`. Kitman answers `not_available` for a Step whose Runner did not report that it started in `vm`, and for one that may
ask nobody.

The answer "This repository" allows the host for the Run and starts an `allow-host` Run as the person who answered, which
adds the host to `network` in the repository's `kitman.config.ts` and opens a ChangeRequest. Only Kitman starts that Loop.
When an unsettled `allow-host` Run or an open ChangeRequest of one proposes the same host for the repository, the
Question links that instead. Its `checked` Step has a Runner read the Repository Profile at the base branch and at the
change: when the change does more than add the host, or touches a file other than the one config that Profile is read
from, the Run deletes its branch, ends `refused` and tells the person what else it did. A repository without a
`kitman.config.ts` gets one that holds the host and the checks and commands its task runner gives already, since a config
replaces those. Where that file would replace a Kit's `kitman.config.ts`, which cannot list hosts, the Run ends `refused`
and says so. The answer is offered only for a Run on a repository where Kitman opens ChangeRequests, and where the Loop
resolves.

OpenCode offers these tools through its own Code Mode, so its session records one `execute` call and nothing of what
the script in it calls until it ends. While that call runs, the Runner's heartbeat says whether the Step waits on a
Question, and two park checks in a row that find one open park the Step, however the script made the call. Once the call
ends, the Transcript shows the Kitman calls OpenCode listed for it; a killed script leaves no list, so only its
`execute` call shows. OpenCode's experimental `full_codemode` ends that call while the script runs on in the background,
which would hide that the Step waits, so the Runner adds `-full_codemode` to `OPENCODE_FLAGS` for each Step. That wins
over the operator's config and variable, and keeps their other flags.

Before starting the Harness, the Runner checks that Kitman MCP answers with the brief; if it cannot, the
StepAttempt fails before any work starts.

On Linux with a systemd user manager, the terminal runs in a systemd user scope of its own,
`kitman-step-<runner>.<attempt>.<n>.scope`, a cgroup that holds every process the agent starts, even one that left
the terminal's process group or session or cleared its environment. The terminal also sets `KITMAN_STEP_ATTEMPT` and
`KITMAN_STEP_RUNNER` to the StepAttempt's and the Runner's ids, which every process the agent starts inherits; a
Runner that runs inside a Step appends its own ids, `:`-separated, to those it inherited. When the attempt ends,
however it ends, the Runner stops every process in its scopes and every process of this user whose environment names
the attempt: `SIGTERM`, then `SIGKILL` after 2 s. It reads `/proc` on Linux and `ps -E` on macOS. A Runner that
starts again stops what any attempt of its own left, as a crash leaves them. A process `SIGKILL` cannot end in time,
such as one waiting on a hung mount, shows as the `processes_unreaped` Runner Problem, with its pid and command, until
it is gone.

The Runner stops an agent whose session gains nothing for 20 minutes, as a hung model request leaves it. It does not
while a command the agent started still runs, and gives the agent the 20 minutes again once the command ends. It takes a
process of the attempt for such a command if it started after the agent's first tool call, unless the Harness runs it for
itself: one with the same command line as a process that ran before that call, such as an MCP server that exited and was
started again, or OpenCode's `opencode-pty`. In the docker sandbox it also asks the attempt's container for its
processes, with `docker exec`, as Docker may run it in a virtual machine the Runner cannot see into. A command that never
ends holds the Step until its `timeout`, or, where its Loop sets none, until someone stops the Run.

Without a scope, a process that starts a session of its own and clears its environment is out of the Runner's reach:
it is neither stopped nor listed. srt on Linux runs the agent in a PID namespace that ends with the Step, docker in
a container and `vm` in a VM, so each still holds it. Where neither holds it, on `host` without a systemd user manager or on srt
outside Linux, the Runner shows the standing `processes_uncontained` Runner Problem. The Runner cannot stop a process of
another user, such as one started through `sudo`. Outside a scope it never lists one; in a scope it lists one as
`processes_unreaped`, to stop with `sudo kill -9`.

A check is held the same way: `KITMAN_WORK_UNIT` lists its Verification's id and the check's own, and where the Runner
runs checks on `host` in a systemd user scope, the scope is named as a Step's is, with the check's id. When a check ends,
however it ends, the Runner stops every process it started, including one whose parent was killed, before the next check
starts. What the setup command started, such as a service the checks use, is stopped once the Verification or
`kitman verify run` ends. A `kitman verify run` outside a Runner finds these processes by their environment alone. A
Runner that starts again after a crash finds what its checks left only through their scopes, so without a systemd user
manager those processes stay, except the checks' herdr-core servers, which it finds as below.

herdr-core runs its core and terminal holders as systemd services, outside the scope of whoever starts them, but they
keep that caller's environment. So a herdr-core session an agent starts for itself, such as one to try a Runner by hand,
is stopped with its programs by the environment.

Each Step and check has a herdr-core session of its own, so `herdr-core server stop` in one ends neither the Runner's
terminals nor its owner's. `HC_SESSION` is `kitman-step-<runner>-<id>`: the first 8 hex digits of the sha256 of the
Runner's id, and the first 12 of the StepAttempt's, Work Unit's or check's. `HC_SOCKET`, which would win over it, is
blank. No server runs in it until something there uses herdr-core. When the attempt or check ends, the Runner runs
`herdr-core server stop` in that session before it stops the processes, which also ends programs the environment does not
find, and again after, as a process may have started a server meanwhile. It then removes the session's directory in
`${XDG_STATE_HOME:-~/.local/state}/herdr-core`. A Runner that starts again after a crash does the same for every session
named for it, which it finds in that directory and in `$XDG_RUNTIME_DIR/herdr-core`. A server that will not stop is logged
as `step_herdr_core_left`, with its session. A `kitman verify run` names its sessions for the Runner whose Step it runs in.
Outside a Step it names them for none, so the servers its checks started stay if it is killed.

A process that unsets `HC_SESSION` still reaches the default session. A personal Runner ignores an `HC_SESSION` it
inherits and uses the default session, except inside a Step or check, where it uses the session that Step or check has.

A Step's temp files go with its attempt's config directory, `kitman-harness-*` in the Runner's temp directory: Claude
Code keeps its own, otherwise `/tmp/claude-<uid>/<workspace>`, there through `CLAUDE_CODE_TMPDIR`. Kitman MCP's Code
Mode gives each sandbox sidecar a temp directory of its own, `kitman-code-mode-sidecar-*`, and removes it with the
sidecar. One a killed process left is removed by the next Code Mode process on the machine once it is 6 hours old.
The check Postgres and docker sandbox containers are removed with their anonymous volumes.

A Claude Code Step loads no plugin from a Claude Code marketplace, so Claude Code cannot stop it to recommend one.
`CLAUDE_CODE_PLUGIN_CACHE_DIR` names a plugins root in the attempt's config directory where no marketplace can be
registered. Plugins the operator installed, and marketplace plugins that repository, local or managed settings enable,
do not load in the Step, nor do their hooks, language servers and MCP servers. The Kit's plugins still load. The
operator's own Claude Code settings and plugins are unchanged, and a `kitman run attach` session keeps their plugins root.

A check Postgres on the machine's own docker ends with the process that started it, however that process ends. The
process holds the stdin of its `docker run` open for as long as the check needs the database. Once that stdin closes, the
container stops and docker removes it. So a killed `kitman verify run` leaves none, with or without a Runner on the machine, and neither does a
`docker rm` that failed. Killing that `docker run` ends the database too.

A check Postgres also names that process in its `kitman.check-postgres-process` label: the machine's boot, the PID
namespace, the pid and when it started. One that is still there though its process is gone, as from an older Kitman, is
removed by the next check Postgres started on the machine, or by a Runner there at its start and every 2 minutes. One
whose process still runs is kept, and so is one from another machine, boot or PID namespace, unless it belongs to a
stopped Replica of the Runner. A `kitman verify run` of Kitman before 0.145.2 left its container without that label.
Such a container is removed at the same times once nothing that may have started it still runs on the machine, whoever's
it is: a `kitman verify run` or a Runner without a supervisor, as old as the container and not known to be of 0.145.2 or
later. It is kept where that cannot be told: from inside a container or sandbox, where `/proc` hides other users'
processes, or when Docker runs on another machine or in a VM, as Docker Desktop and every Docker on macOS do. Remove it
there with `docker rm --force --volumes`.

An agent on `host` gets `DOCKER_HOST` set to a Unix socket of its attempt's, served by the Runner in front of the
daemon its own `docker` reaches (`DOCKER_HOST`, else the current context's; a daemon not on a Unix socket gets no
labelling socket). Each container, network and volume created through it carries the labels
`kitman.step-attempt.<attempt>` and `kitman.step-runner.<runner>`, unless the request already labels it
`kitman.handed-on`, which hands it on past the Step. When the attempt ends, after its processes are stopped, the Runner
removes what carries its attempt label: containers with `docker rm --force --volumes`, then networks, then volumes. A
Runner that starts again removes what carries its runner label. A removal that fails is tried again with each
heartbeat.

On each heartbeat the Runner measures the filesystems holding its work root, its temp directory and Docker's root
directory, and reports `disk_nearly_full` while one has less free than 10 GiB, or a tenth of its size if that is less.
The disk of its Environments has [a budget and a check of its own](#disk-for-environments).

A slot runs one Work Unit, so a replica's capacity counts the slots its live leases fill, however many leases name one,
and a slot asking for work fills none of them with the leases it held before. A claim Kitman has not answered for
20 seconds is sent again under its idempotency key, with the same Verification permit, and again every 20 seconds until
one request is answered; each request is waited for up to 5 minutes, so a slow answer still counts. Kitman reads the
lease a claim already holds under the replica's lock, so of two requests at once one leases work and the other takes the
same lease back. A later answer that still leases other work gives it back as never started: it is offered again as if
never claimed, a command included, with its time budget unspent. While a slot looks for work, the Runner reports `claims_stalled` once Kitman
has granted it none for 3 minutes though it signalled work, because it left the claims unanswered, or though it counted
every slot of the replica as filled. A signal stays open for each kind of work until a claim that takes that kind finds
none waiting. The Problem names the replica it is of, and another replica's heartbeat leaves it open. The Runner logs each claim
Kitman grants (`runner_claim_granted`), counts full (`runner_claim_replica_full`), answers after 10 seconds
(`runner_claim_slow`) or leaves unanswered for a minute (`runner_claim_unanswered`); Kitman logs a claim
still open after 10 seconds (`runner_claim_open`), and how and after how long every claim ended, interrupted ones
included (`runner_claim_ended`).

A slot that lets claimed work go without reporting an outcome logs `runner_work_let_go`, with the Work Unit, its lease,
the slot and the `reason`: `lease_lost` when Kitman refused the lease, `lease_revoked` when Kitman pushed that it ended,
`claimed_again` when another slot of the replica claimed the work since, `settled` when Kitman already had its outcome,
`checks_gone`, `deploy_cut_off`, `deferred` such as for a Step parked on a Question, `runner_stopping`, `failed` or
`claim_answered_late`. A `detail` gives the error, if any. A pushed stop names the lease it is about, so one for a lost
lease never stops the same work claimed again. An attempt starts only once every earlier attempt at its Work Unit in the
replica has ended. A check Runners gave back three times in a row says so on its Run instead of its
place in the queue.

### SandboxBackend

The Runner runs every agent through its Agent Backend, herdr, inside a SandboxBackend. herdr refuses a
StepAttempt whose SandboxBackend it cannot enforce on this host, before anything starts. It enforces `host`
(no sandbox) everywhere, `srt` where the host has what srt needs, and `docker` where the docker daemon answers
and its `dockerImage` setting is pinned by digest. A Runner advertises every SandboxBackend it can run.

- A personal Runner uses its `sandbox` setting, for its agents and its checks alike: `srt` (the default), `docker`
  or `host`, and `host` only with its machine's consent (see [Settings](#settings)). Set to a backend this host cannot
  enforce, the Runner runs another it can and reports `sandbox_missing` with what is missing; on a host with none, it
  refuses to start. On `host` an agent, and a check running code it wrote, runs with its
  owner's access: it can read their Kitman login and every other credential in their home directory, and the API
  cannot tell its calls from theirs.
- A shared Runner never runs an agent on `host`. It uses `docker` where it can, else `srt`; its `sandbox` setting
  can choose `srt`. A shared Runner that can run
  neither advertises no agent Steps, so it is offered none.
- An Agent with `sandbox: 'docker'` requires docker, for Steps that need services or the repository's image. Its
  Steps are offered only to Runners that advertise `docker`, which run them there whatever their default.
- `kitman runner doctor` shows each Runner's SandboxBackends and, for the others, what its host is missing.

#### srt

`srt` is Anthropic's Sandbox Runtime (`@anthropic-ai/sandbox-runtime`, pinned to 0.0.81 with the Runner). The
terminal runs `srt --settings <file> -- <harness argv>`: the Harness may write only its workspace and its own config
directory. It cannot read the home directory, except toolchain installs (`~/.local/bin`, `~/.local/share/mise`,
`~/.bun`, `~/.nvm`, `~/.volta`, `~/.rustup`, `~/.cargo/bin`, asdf's and pyenv's installs, `~/.deno/bin`, `~/go/bin`,
and mise's config in `~/.config/mise`, without which its shims drop every tool from `PATH`; keep secrets out of its
`[env]`),
the directories on the Runner's `PATH`, the `kitman` it starts, and its own Harness's login files: Claude Code's
`~/.claude.json`, and nothing for Pi and OpenCode. Pi and OpenCode run on a copy of their login that the Runner renews,
below, and Claude Code on a key or token from the Runner's environment. SSH keys,
cloud and registry credentials, GPG keys, keyrings, browser profiles, the Kitman login, the Runner's state, other
Harnesses' logins and every Harness's sessions and history are all out of reach. The terminal keeps only `PATH`,
`HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, the locale and `TZ` of the Runner's environment, `TERM` and `COLORTERM`,
the Step's own variables and its Harness's provider keys, by name, so no value reaches a command line; the rest of
herdr-core's environment does not reach the agent. It reaches only:

- the Kitman API;
- its Harness's model providers;
- npm, PyPI, crates.io, the Go module proxy, RubyGems and Maven Central;
- the git host of the Run's RepoBinding;
- the Agent's own `network.hosts`;
- the network hosts the Run's Workspace and Team allow in Kitman (`kitman network-host`, the API, the SDK, or Settings →
  Agent boundaries), and those allowed for the Run or a Run above it that has not settled, which Kitman sends with each
  of their Work Units;
- the `network` hosts of the `kitman.config.ts` at the head of the Run's base branch, but for those marked
  `private`, which only an Environment reaches: the Step's Transcript names the ones `srt` or `docker` ignores, and a
  check or command that fails there names them at the end of its output.

It never reaches a host its Workspace or Team blocks, whichever of these, a repository's `network` or a Runner's
`checkHosts` allows it. A block on `*.example.com` covers every name under it, and one without a port covers every
port. Kitman sends the blocked hosts beside the allowed ones, each with the level that blocks it, and the sandbox's proxy
refuses them. In `srt` and `docker` the list is the one Kitman had when the Step or check started. In `vm` a change
applies from the next connection ([Egress](#egress)). A Runner too old to know blocks gets the allowed hosts without the blocked ones. The `host` sandbox
enforces no network, so it enforces no block either.

Kitman refuses a block that covers its own API or storage host, or a model host of a Harness that the Workspace's Runners
offer, online or not, and says why. A model host of any other Harness can be blocked. A block stays until someone lifts
it, so one made before a Runner offered a Harness holds for that Harness's agents too. When such an agent Step fails in a
sandbox, its failure names the blocked model host and whether the Workspace or the Team blocks it.

Web search is a [Policy](../../CONTEXT.md#policy), not a host: it runs at the model provider, which the sandbox lets
through. Where the Run's Workspace, Team, the Run or its Agent blocks it, Kitman sends the highest level that does with
the Work Unit as `policies.webSearch`, and the Runner adds `sandbox.webSearch` of the `kitman.config.ts` at the head of
the Run's base branch. A Step with no checkout is held to that file too, read with the Runner's own access to the
repository; if it cannot be read, a Harness with web search runs without it and the Runner logs `runner_repository_policy_unread`.
Every sandbox gets the same launch: Claude Code with `--disallowedTools WebSearch`, Codex with `web_search="disabled"` and
Antigravity with a hook that denies `search_web`. Pi and OpenCode have no search of their own, which the Transcript says.
A Runner too old to know policies ignores them.

Signing in with a subscription is a Policy too, `subscriptions`, and Kitman applies it when it offers a Step:

- A blocked Step goes only to a Runner with an API key for its Harness, also when the Runner's owner requested the Run. In
  `vm` that is a key in `harnessWaysInVm`; elsewhere the Runner reports `harnessKeys`, the Harnesses an API key signs in,
  with the providers for Pi. An API key among the Step's own Secrets is enough for Claude Code, for Pi with a model of that
  key's provider, and for Codex where the Agent requires `docker`. A Step of such an Agent gets no key of its Runner's, so
  it needs one of its own. With no such Runner the Run's page names the policy and the level that blocks it.
- On the `host`, Claude Code uses `ANTHROPIC_API_KEY` only once its owner approved it, and until then a stored subscription.
  So the Runner reports that key once `claude`, started by hand with it set, was told to use it. A key among the Step's own
  Secrets the Runner approves in `~/.claude.json` as the Step starts, but for one the owner refused there: that Step fails
  with `subscriptions_blocked`.
- The block is recorded with the Step at the claim. A Step already running on a subscription finishes on it.
- Kitman stores a repository's `sandbox.subscriptions` when a Runner reads the `kitman.config.ts` at the head of the base
  branch. If the first Step after a change reaches a Runner without a key, it fails with `subscriptions_blocked` before its
  agent starts, and Kitman routes the next ones. A block taken out of the file holds until a Runner next reads the file
  there. A verification does so too, and needs no key.
- The Runner leaves `CLAUDE_CODE_OAUTH_TOKEN` out of the Step and account logins out of Pi's copy, keeps Codex to the key in
  its `auth.json`, and starts no agent without a key.
- OpenCode and Antigravity get no blocked Step: OpenCode keeps some plans as keys, so Kitman cannot tell those apart, and
  Antigravity takes no key.
- A Runner from before this policy reports no `harnessKeys`, so outside `vm` it gets no blocked Step until it is updated.

`XDG_CACHE_HOME` points into the config directory, since nothing else in the home directory is writable. Package managers
use their Workspace's [package cache](#package-cache). Claude Code also writes its sessions for the Step's worktree, in
`~/.claude/projects/<worktree>`: the Runner empties that directory before the Step and reads only real files inside
it, so a link the agent leaves there reads nothing. Codex cannot run in srt yet, because it writes all over `~/.codex`:
a Runner whose agents run in srt does not offer it, and a Codex Step that still reaches srt fails before it starts.

A toolchain elsewhere in the home directory is not readable: put its directory on the Runner's `PATH`. A `PATH`
entry that is a link is read at its target, so the link itself is found only where its parent is readable.

srt also refuses Unix sockets, which keeps the agent from the SSH agent, the docker daemon and herdr-core, and
the host's loopback, so a database on the host is out of reach. Tests that need those cannot run in a Step, nor in
a check in srt.

On a 12-core Linux Runner under load, Kitman's own checks in srt with a check's policy and `github.com` added, against
the host, warm caches: `bun install` 2 s, `bun run lint` 9 s both ways, `bun run typecheck` 22 s both ways and
`bun run test` 46 s both ways, all passing. In srt the real herdr-core, installed Pi and installed Codex tests skip, and
without `github.com` the npm-release tests fail to fetch their pinned Kit sources.

Kitman never copies, swaps or renews a Claude subscription login: Anthropic's terms do not allow it
([ADR-0117](../adr/0117-pass-a-claude-subscription-login-unchanged-to-claude-code-alone.md)). To run Claude Code Steps on a
subscription, run `claude setup-token` and set `CLAUDE_CODE_OAUTH_TOKEN` to its token in the Runner's environment:

- A Claude Code Step in srt or on `host` gets the token under the same name and unchanged. Checks, Commands, Loop programs
  and other Harnesses never get it. A check or Command whose Secrets include that name fails before it runs, in every
  sandbox, and so does an agent Step outside docker, with `secret_name_reserved`.
- Pi and OpenCode run on a copy of their login without a Claude subscription. OpenCode on `host` gets no copy: it reads
  the owner's own login in place, so log its Claude subscription out there if OpenCode Steps must not use it.
- The agent can read the token, and so can what it runs. Someone who steals it can spend the subscription until it
  expires, a year after it was made, or is revoked. Use an API key where that is not acceptable.
- In srt, connections to `anthropic.com`, `claude.ai`, `claude.com` and their subdomains pass without TLS termination
  in that Step. The host allowlist still applies.
- With `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` also set, the Step gets only that key, in srt as a reference.
- When the token expires, make another and restart the Runner.

srt denies `~/.claude/.credentials.json`. On Linux, a Runner whose agents run in srt and that has only that file does not
offer Claude Code, nor does one with no login at all: `kitman runner doctor` and the Runners page say it has no login it
can use, and to run `claude setup-token` and set `CLAUDE_CODE_OAUTH_TOKEN` for the Runner. On `host`, Claude Code uses the owner's own login
in place.

#### A login kept on the Runner

`kitman runner login add claude [<runner>]`, on the Runner's machine, puts the owner's own Claude login on their personal
Runner once they accept what it risks. Claude Code Steps of the owner's own Runs in `vm` use it; Kitman mounts it on
the owner's own computer and does nothing else with it.

- The login is in `logins/<runner id>/claude.json` in the Runner's data directory, with mode 0600 in a directory with mode 0700. srt denies the data directory.
- It is the token of `claude setup-token`, or, with `--login-file`, the login in a `.credentials.json` of Claude Code,
  without the MCP servers' tokens that file may hold.
- Kitman's `runner_logins` has the Runner, the kind and when the owner accepted. The login is in no request to Kitman.
- Only the owner, in person, adds or removes one. A shared Runner is refused. The record ends when the Runner changes
  owner or stops being personal; the file stays on the machine until `remove` deletes it there.
- The Runner reports its ways in to `vm` for each Harness, as `harnessWaysInVm`: `api_key` with `ANTHROPIC_API_KEY` set,
  `subscription` with a login in that file, or both.
- Where agents run in `vm`, a claim gives the subscription only to a Run the Runner's owner requested, and only while
  `runner_logins` has the login. Every other Run, one without a requester included, uses the key. With no key it is not
  offered to this Runner, and the Run says that only a subscription stands in the way. A Step with `ANTHROPIC_API_KEY` or
  `ANTHROPIC_AUTH_TOKEN` among its Secrets uses that instead.
- For a setup token, the login's directory is mounted read-only and Claude Code reads `CLAUDE_CODE_OAUTH_TOKEN` straight
  from the file inside the VM, with no copy outside the mount. For a normal login, it is mounted writable and bind-mounted
  at `~/.claude/.credentials.json` so Claude Code itself renews it through to the Runner's single file; all Environments
  on the Runner share that one file under Claude Code's own locking. Egress lists `api.anthropic.com` and
  `platform.claude.com` for the Step and decrypts neither.
- A refused login (`authentication_failed`) puts the Harness on hold and tells the Runner's owner.
- A Step records which way in it used (`api_key` or `subscription`), never anything of the login.
- Whether Anthropic treats mounting a login on the owner's own computer as handling it is a question for the owner to
  ask Anthropic.
- `kitman runner login list` says when the file and the record disagree. `remove` deletes the file first, so it works
  for a Runner Kitman no longer has too, by its id. The login itself works until its owner revokes it at Anthropic.

While a Runner has a login, it looks for the login's text in what each agent Step sends from the machine, as it is, in
base64 and URL-encoded. Text changed in another way is not found.

- In the session and the Transcript it becomes `[login removed]`. So it does in Run Files and the Output, by `kitman mcp`
  of a Step whose Environment has the login mounted.
- A file that holds it is left out of the checkpoint, or stays as the last commit has it. An Antigravity conversation that holds it is not kept.
- A commit that holds it is not pushed: the Step fails and names the file. While the checkout has
  one, a checkpoint goes on the commit the attempt started from instead, with the work as changes that are not committed.
- The Run's Transcript says once that a login was removed, and the Runner's owner is told to revoke it.
- An agent Step fails before its agent starts when the login's file cannot be read. Add the login again, or remove it.
- An Environment gets a setup token by a read-only mount and a normal login by a writable mount so Claude Code itself can
  renew it, never as a copy, and starts from its image: the Engine saves no snapshot of an Environment with a mount. A
  parked Environment's memory, on the Runner's own disk until the Step ends, can hold what its programs read.

#### Secret references in srt

In srt an agent never holds a Secret's value, a Harness provider key from the Runner's environment, or a token from
the operator's Pi or OpenCode login. The one exception is a Claude subscription's token, above. It holds a reference: `secret://team/<NAME>` or `secret://workspace/<NAME>` for a Step's Secrets and its
Kits' MCP Secrets, and `secret://runner/<NAME>` for what the Runner holds. The values go to a registry in
`~/.cache/kitman/step-secrets/<attempt>`, which only the Runner's user may read and the srt settings deny, and the terminal runs
`kitman srt-step --settings <file> --secrets <registry> -- <harness argv>` in place of `srt`. That is the pinned srt,
run as a library: it terminates the sandbox's HTTPS in the Runner's process, with a certificate authority of the
attempt's own that only the sandbox trusts, and asks Kitman's filter about each request.

Pi and OpenCode check their tokens' shape, so their copied logins hold placeholders in place of each provider's token:
the token's own shape, a JWT's header and claims, a GitHub Copilot token's `proxy-ep` endpoint, or a prefix such as
`sk-ant-oat01-`, ending in `kitmanref` and its
reference, `secret://runner/pi-login-<provider>` or `secret://runner/opencode-login-<provider>`, hex-encoded. The
filter swaps the whole placeholder as it does a reference. Each provider's token may go only to that provider's hosts,
such as `chatgpt.com` for Pi's `openai-codex`, or for a provider of the operator's `models.json` to its `baseUrl` host
and its models'. OpenCode sends GitHub Copilot's OAuth `refresh` token itself, so that one is a placeholder too, for
Copilot's hosts and `api.github.com`; every other refresh token is blanked. A provider Kitman knows no hosts for is left
out of the Step's copy, so the Step cannot sign in with it. So is a Claude subscription, an `anthropic` entry of type
`oauth`, which only Claude Code may use; an Anthropic API key stays. Pi's `models.json` keys and header values, on a provider,
on each of its `models` and on each `modelOverrides` entry, become placeholders for the provider's `baseUrl` host, or
a model's own; the provider's, which its models inherit, also for its models' hosts. A `$NAME` or `${NAME}` variable
Pi reads itself stays as it is, in `models.json` and in an `auth.json` key alike. A leading `!command` would run inside
the sandbox, and may hold its key, so it is left out: its `auth.json` provider, or its `models.json` key or header. Any
other value is a literal, with `$$` and `$!` read as `$` and `!`. An
`auth.json` key whose variables its credential's own `env` sets is read with them and held as a placeholder. That `env`
keeps only what configures a provider, such as `CLOUDFLARE_ACCOUNT_ID` or `AWS_REGION`, and never what its key names. A
provider on loopback over plain HTTP, which the proxy cannot swap, gets placeholders held nowhere, models and stored
logins included, so a local server that checks its key refuses the Step; one on any other plain HTTP host loses its
values. The operator's
`~/.pi/agent/models.json` is denied to the sandbox, like the login files. The hosts of every login a Harness can carry,
and of the `models.json` providers, are on the Step's network allowlist.

Claude Code's `/login` with a Console API key keeps the key in `~/.claude.json`, off macOS. In srt the Step reads a
copy instead, in its config directory under `CLAUDE_CONFIG_DIR`, with that key a placeholder for `api.anthropic.com`
(`secret://runner/claude-api-key`), and the operator's file is denied. The copy leaves out the operator's MCP servers,
`mcpServers` and each project's, whose headers and env hold their logins; a Step runs its Kit's. The copy's `projects` links to
`~/.claude/projects`, so the Step's sessions stay where they were, and the Runner records the trust of the workspace, and of the
attempt's config directory when Claude Code is given it with `--add-dir`, in the copy. In srt a Step whose Harness can carry a login always runs under `kitman srt-step`, so a login the operator makes
as it starts is held as placeholders too. A Step on `CLAUDE_CODE_OAUTH_TOKEN` gets no Console key: the proxy does not open
its TLS to Anthropic, so it could not swap the placeholder.

The Runner renews OpenCode's OAuth logins for OpenAI, GitHub Copilot, xAI and OpenCode Console itself, on
the host, 10 minutes before they expire, so a Step outlives its token whether or not the operator uses OpenCode. It
calls the provider's token endpoint as OpenCode does and saves the result where the operator's OpenCode reads it,
rotated refresh token included. The Runner renews one login at a time, so its Steps never spend the same refresh token
twice, and a Step that finds the login renewed since it looked leaves it. OpenCode 2.x keeps its login in `opencode.db`, so where that file sits beside `auth.json` the Runner reads
the login with `opencode auth export --standalone`, and saves a renewal by importing it under a new id with
`opencode auth import`, from a file in OpenCode's data directory, which the sandbox cannot read, activating it and removing the old one with `opencode api`; 2.x's import skips an id it has and
its credential update only renames. 1.x keeps it in `auth.json`, which the Runner replaces whole. The Step's copy
keeps the same placeholder, with an expiry no Step reaches, so its OpenCode never tries to renew; the Runner swaps the
fresh token in behind it.

Some endpoints answer a credential with a new one in the response, which the filter cannot keep from the sandbox. A
request that carries a reference to one of them is refused: GitHub's `/copilot_internal/v2/token`, which exchanges a
GitHub token for a Copilot token; Copilot's `/auto` on `*.githubcopilot.com`, whose answer holds a session token;
and Anthropic's `/api/oauth/claude_cli/create_api_key`. The path is compared decoded, in lower case and without its
query or repeated slashes. The Runner makes the Copilot exchange itself, outside the sandbox. srt's filter cannot
rewrite a response, so no placeholder can stand in for `/auto`'s session token: a Step on Copilot's `auto` model runs on
Copilot's chat fallback model instead, as OpenCode does whenever `/auto` fails.

- A request whose headers carry no reference passes as before, and the filter reads nothing.
- A reference in a header, alone or inside a Basic credential, is swapped for its value when the request goes over
  HTTPS to one of that Secret's hosts (`kitman secret set --host`; a provider key's are its own provider's, such as
  `api.anthropic.com` for `ANTHROPIC_API_KEY`). The value travels only on srt's verified connection upstream.
- Anything else is refused with 403 and nothing is sent: a host the Secret does not name, plain HTTP, a reference in the
  URL, or a reference the registry does not hold, which is how an unknown or revoked one reads. One bad reference
  refuses the whole request. The Runner logs `secret_reference_refused` with the reference, host and reason, and the
  Step's Transcript records the same. Neither ever holds a value.
- A tunnel the filter cannot see into, a SOCKS connection or a CONNECT that carries no TLS, is refused and logged the
  same way, without a reference. So SSH through the proxy, such as `GIT_SSH_COMMAND`, does not work in these Steps. A
  Step on `CLAUDE_CODE_OAUTH_TOKEN` is the exception: srt cannot refuse such tunnels for some hosts only, so there they
  reach the hosts on its allowlist. A reference in one is never swapped.
- Each refusal is recorded once per reference, host and reason, and the log is read a last time as the attempt ends.
- Every 30 seconds the Runner sends Kitman, with the Work Unit's heartbeat, each Secret the Step holds and the version it
  was given. Kitman answers those whose version was deleted or replaced, even if other Steps of the Run have the new one,
  and the Runner removes them from the registry and logs `secret_references_revoked`.

srt's own debug log, which would show forwarded headers, is switched off for these Steps. The registry is deleted when
the attempt ends; a Runner that crashed leaves it, readable only by its user, until that attempt runs again. A Step
whose Harness signs in with none of these and names no Secret runs under plain `srt`, as before.

The Runner protocol is 5: Kitman answers a Runner older than this change, which would put values in the sandbox, with 426.

Limits: a client that pins certificates or brings its own trust store, rather than the `SSL_CERT_FILE`,
`NODE_EXTRA_CA_CERTS` and like variables srt sets, cannot reach HTTPS from such a Step. A placeholder is swapped only
in a header, so a Harness that sends its token in a request body cannot sign in that way. A `docker` Step's references
are swapped by the same filter; see [docker](#docker).

On macOS, Claude Code usually keeps its login only in the Keychain. Without a key or token in the Runner's environment,
the Step uses that login in place, which Claude Code shares between sessions under its own lock.

If a Harness loses its login while a Step runs anyway, the Runner stops it and Kitman starts the Step again from its
last checkpoint. The Runner sees this in Claude Code's session (an `authentication_failed` API
error) or on a screen asking to `/login`. The failed attempt says `The Harness lost its login while it ran, so Kitman
started the Step again:` followed by what the Harness said. A Step starts again this way 3 times at most, with the same
`CLAUDE_CODE_OAUTH_TOKEN` or key where it signs in with one. On the next loss the Step passes the choice over, as one
whose login was refused, and starts on the Agent's next choice, failing once it has none left. In docker, where the Step signs in with its own Secrets, the Step passes the
choice over at the first loss.

An Agent with `network: 'open'` cannot run in `srt`, which has no unrestricted network; its Step is refused
rather than run with less network than it asked for.

OpenCode writes its database, logs and state under the home directory, so in `srt` and `docker` each attempt keeps
them in its config directory (`XDG_DATA_HOME`, `XDG_STATE_HOME`). It also stops at once if `$XDG_CONFIG_HOME/opencode`
(`~/.config/opencode` when the variable is unset) is missing and it cannot create it, so before an `srt` Step the
Runner creates that directory, empty, on the host, and hands the Step the same `XDG_CONFIG_HOME`. The sandbox still cannot write to it. A Step loads the operator's
OpenCode config from there, and its agent can read that config, but not the operator's `~/.local/share/opencode`, whose `auth.json` and 2.x `opencode.db` hold their login. A `docker` Step keeps
its own `XDG_CONFIG_HOME` unset, so OpenCode makes its config directory in the attempt's writable home.

The agent can replace anything in its config directory, so the Runner never opens that database on its own thread.
Each read of the Transcript runs in a short-lived process with none of the Runner's environment. That process refuses
a link, a FIFO or a hard link in the database's place, reads with SQLite's schema trust off and a heap limit, and is
killed after 3 seconds or at 16 MiB of output. The process is not sandboxed, so it runs with the Runner's filesystem
access, and a file swapped in after its check is limited only by the query, which reads the session id the database
gave.

In `srt` the attempt gets a copy of the operator's login without its refresh tokens, its tokens as placeholders, and
the Runner renews it on the host, as above.

A `docker` attempt gets no copy, so it
uses the model providers its Secrets give it.

A Linux host needs:

- `bubblewrap` (`bwrap`), `socat` and `ripgrep` (`rg`) on the Runner's `PATH`;
- unprivileged user namespaces. Ubuntu 23.10 and later restrict them through AppArmor; allow them with
  `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`, and persist it in `/etc/sysctl.d/`. Elsewhere
  check that `kernel.unprivileged_userns_clone` is not `0`.

The Runner checks by starting `bwrap --unshare-user`. A macOS host needs Seatbelt (`sandbox-exec`, built in) and
`ripgrep`.

#### docker

The `dockerImage` setting names the image agents run in, pinned by digest
(`registry.example.com/agents@sha256:...`); a tag alone is refused. The image needs the Harnesses the Runner
offers, `kitman` (for Kitman MCP), `sh` and `sleep`.

Each StepAttempt gets its own container, running as the Runner's user with the workspace and the Harness's
config directory mounted at the same paths. The terminal runs `docker exec` into that container with the
Harness argv; the terminal's environment reaches the container by name (`-e <name>`), never on a command line. Containers and networks carry the labels `kitman.runner` and `kitman.step-attempt`. Settling,
canceling or revoking the StepAttempt removes them, and a Runner removes its own leftovers when it starts.

A Step's container sits on a docker network with no route out (`--internal`) and no address of the host's. Its only way
out is an egress proxy container on that network and the bridge (`kitman-egress:3128`, Bun pinned by digest), which
forwards HTTP and tunnels HTTPS (`CONNECT`) to the same allowlist as `srt` and refuses everything else; the container's
`HTTPS_PROXY` and `HTTP_PROXY` point at it. An allowlisted name that resolves to a link-local or cloud metadata address
is not connected to.

An Agent with `network: 'open'` goes through the proxy too, which then sends to every host but those its Workspace or
Team blocks and the Runner's own machine: loopback, link-local and cloud metadata addresses, the Runner's addresses and
the subnets of its docker networks, by address or by name. A Kitman or a git host that runs on that machine stays
reachable on its own port. Other machines on the Runner's network are reachable. Only what speaks through an HTTP proxy
works.

A docker Step with Secrets holds references, as in srt: its environment, and the files the Runner writes in its home
such as Codex's `auth.json`, hold `secret://team/<NAME>` or `secret://workspace/<NAME>`, and the values stay in the
registry under `~/.cache/kitman/step-secrets/<attempt>`, which no container mounts. The Runner then serves srt's
TLS-terminating proxy, with Kitman's filter, from its own process on `proxy.sock` in that directory, and the egress
container, on the attempt's internal network alone, only relays `kitman-egress:3128` to that socket, so the proxy's
requests leave from the Runner's host. They never go to that host itself: the proxy refuses loopback, link-local and
cloud metadata addresses, the Runner's own addresses and the subnets of its docker networks (`docker0`, Swarm's
`docker_gwbridge` and the `br-<id>` bridges, which the host routes to though docker keeps containers apart; a bridge
renamed through `com.docker.network.bridge.name` is not recognised), and any name that resolves to one, whatever the
network. The agent's container trusts the attempt's certificate authority through `/kitman/trust.pem` (read-only) and
`SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS` and the other variables srt sets. The proxy sends only to the Step's allowlist,
swaps a reference only over HTTPS toward one of its Secret's hosts, and refuses and records everything else, as
described under [Secret references in srt](#secret-references-in-srt), including a tunnel it cannot see into, so only
HTTP and HTTPS work. Such a Step goes through the proxy even when its Agent opens the network, and the proxy then sends
to any host but the Runner's own and its docker networks'. The docker daemon must be able to mount a Unix socket from
the Runner's filesystem; when the Runner cannot serve it, or the egress container cannot connect to it, the Step fails
with `secret_proxy_unavailable` before its Harness starts.

The attempt's home directory is `home` in its config directory, empty at the start and gone with the attempt, so a
login baked into the image's home is not seen and no operator login reaches it. A Harness logs in with the Step's
Secrets:

- Claude Code: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or `CLAUDE_CODE_OAUTH_TOKEN`. The Runner writes
  `.claude.json` there, which takes Claude Code past its first-run screens, trusts the workspace and the config directory and approves an
  `ANTHROPIC_API_KEY`.
- Codex: `OPENAI_API_KEY`, which the Runner writes to `.codex/auth.json` there, readable only by the Runner's user. Codex
  ignores a key that is only in its environment. Without a Secret it stops at its sign-in screen, and the Step fails
  with `harness_launch_timeout`. A Step with none of its Harness's Secrets then holds nothing on the Runner: it starts
  again on its next choice, and fails once it has none left. A start failure with one holds the Harness, as elsewhere.

The Harness writes its session under that home, and the Runner reads the Transcript and checkpoints the session from
there. The agent can replace anything in the home, so the Runner refuses a link, a FIFO or a hard link in a session's
place, as it does for Pi. It looks for a session through real directories only, and only as far as a home with a few
sessions needs. OpenCode's database stays in the config directory, and one elsewhere in the home is not read.

The Runner's user must be able to use docker (the `docker` group, or rootless docker).

### herdr-core sessions

Each agent StepAttempt runs as one herdr-core terminal, labelled `kitman.runner=<runner id>`, `kitman.run=<run id>`
and `kitman.attempt=<attempt id>`. Labels and the terminal's name hold no secret; the StepAttempt credential is only
in the terminal's environment. The Runner follows the terminal's status events: the brief goes in once the Harness
reports ready, and a Harness that reports no status within 120 seconds fails its launch. While herdr-core refuses the
brief because the terminal's output has not settled, the Runner sends it again until 2 minutes have passed, longer the
more runnable tasks each core has, up to 6; it then starts the Harness once more in a fresh terminal, and when that one
does not settle either, the Step fails with `terminal_unsettled` and the error class `HerdrCoreRpcError`, a failure
of the Runner's infrastructure. A Claude Code folder trust
prompt, trust prompt for an added directory or Code Mode prompt on the launch screen fails the launch at once with `harness_setup_prompt`, which starts the Step again
and holds no Harness. Cancel, a revoked lease and
shutdown press the terminal's stop key, kill it if it is still there, and remove it.

- A personal Runner uses its owner's default herdr-core session, so `hc ls` shows its agents beside the owner's
  own terminals, and `hc attach <terminal>` watches one and types into it. With herdr-app open, each Run is a space
  (`kitman-<run id>`) and each Step a tab in it; without herdr-app the agents run all the same. The Runner never
  stops this core.
- A shared Runner uses a session of its own, so its agents never appear among a person's terminals. The session
  is `kitman-` and the first 16 hex digits of the sha256 of the Runner's id
  (`printf %s <runner-id> | sha256sum | cut -c1-16`); `HC_SESSION=kitman-<digest> hc ls` lists its terminals. It
  stops that core when it exits.

To find one Runner's agents, run `hc ls --label kitman.runner=<runner id>`; add `--label kitman.run=<run id>` for one
Run. When it starts, a Runner removes the terminals labelled with its own `kitman.runner` id, which a crash leaves
behind, and touches no other terminal.

herdr-core runs its core and each terminal as their own user services where a user manager exists, so restarting
the Runner's service leaves the terminals running. When the core restarts under a running StepAttempt, the Runner
reconnects within 30 seconds and carries on; one that cannot reconnect in time fails the attempt.

Every start of a Runner's service first runs `herdr-core update` in the Runner's session, which moves herdr-core to its latest
release within the same protocol generation and keeps terminals running. A `kitman` that an update starts beside a
worker does so only when the herdr-core that runs cannot serve it, so herdr-core otherwise follows Kitman when the
service next starts. If the update fails or takes longer than 60 seconds, the Runner keeps claiming on
the installed herdr-core and reports an `update_failed` Runner Problem naming herdr-core, the version it stays on and
herdr-core's reason. For a herdr-core a package manager installed (Homebrew, Nix, mise or a system package
manager), update it through that package manager; otherwise check that the machine reaches
`https://releases.herdr.dev`. Then run `kitman runner restart <runner-id>`. The Problem clears at the next start
whose update succeeds.

A Runner that cannot use herdr-core reports `herdr_core_missing` and stops, unless its checks run in VMs: it then goes on
with those and offers no Harness until it restarts with one it can use. Its message names the case:

- `herdr-core` is not on the Runner's `PATH`: install it with
  `curl -fsSL https://releases.herdr.dev/core/install.sh | sh` (pairing does this), then restart the Runner.
- herdr-core lacks a method or feature Kitman uses: run `herdr-core update`, then restart the Runner.
- herdr-core speaks another protocol generation: update Kitman to a release that speaks it.

A program's agent Step is claimed as an `agent_step` Work Unit, by any Replica whose Runner advertises the
Agent's Harness. The agent records SessionUpdates with the `session_update` tool; a retry on another Runner gets
them as handoff. Once its Output is accepted, a Step with a write checkout is completed by the Runner after it
pushes the work to the Run's branch, with the pushed revision.

## Diagnose pickup

Separate claim pickup, environment preparation, execution startup, and
completion when measuring pickup. Investigate claim latency in the control plane; do not
add a Runner polling timer.

## Verifications

A program's `verify` Step is claimed as a `verification` Work Unit by any Replica. The claim carries the
revision; the Replica reads the checks from the kitman.config.ts at the head of the base branch, or the
conventional task runners when it has none, so nothing in the revision under check adds to them. The Replica checks out the revision and the baseline, the commit where it left the base branch, under
`runs/<runId>/`, asks Kitman (`KnownEvidence`) which checks those trees already have evidence for, and runs
the rest, and again those whose evidence is of a check that could not start or of a checkout set up by another
`setup` command. They run with `sh -c` in the checkout (or the check's working directory), each with a 30-minute limit, in the
Runner's SandboxBackend: a personal Runner's `sandbox` setting, `srt` unless set, and a shared Runner's
`docker`, else `srt`. A check in srt reads what an agent there reads, but no Harness login, gets the same few variables
of the Runner's environment and its own, writes only its checkout and caches, and reaches
Kitman, the package registries, the RepoBinding's git host, the network hosts allowed in Kitman for the Run and its Workspace and Team, those the repository's kitman.config.ts names, and the hosts in its Runner's `checkHosts` setting (Kitman's own checks
fetch pinned Kit sources from `github.com`), less the hosts its Workspace or Team blocks. A sandboxed check has `KITMAN_CHECK_SANDBOX` set to
its backend, so a repository's tests can skip what needs the operator's own machine; Kitman's skip the real
herdr-core and the installed Pi and Codex. A repository whose kitman.config.ts declares `sandbox: { services: [{ kind: 'postgres', checks: [...] }] }`
gets a disposable Postgres per checkout for the checks it names: the Replica starts `pgvector/pgvector:0.8.7-pg16`, pinned by digest as
CI pins it, with docker on its host, published on a random `127.0.0.1` port, and removes it once that
checkout's checks have run. The checks connect as a role that owns the `kitman` database but is not a superuser, so
they cannot run programs or open connections from the database's container; the Replica makes `vector` first, as
only a superuser can. On the host a check's `POSTGRES_URL` names that port. In
srt on Linux the policy allows `127.0.0.1:<port>` alone, and the check runs behind a socat tunnel on the sandbox's own
`127.0.0.1:5432`, which reaches that port through srt's HTTP proxy, because srt lets no socket out of its network
namespace and database clients know no proxy. srt on macOS shares the host's loopback, so there the Replica serves
`<dir>/.s.PGSQL.5432`, forwarding to that port, the policy allows that directory's sockets alone, and `POSTGRES_URL`
names it with `host=<dir>`. In docker the database joins each check's internal network as `kitman-postgres`. Before the
checks run, srt's route must reach Postgres itself, so a tunnel that cannot open fails the verification once, with
socat's reason, instead of every check. A Replica removes the check databases of Replicas that are stopped or have
not beaten within 120 seconds when it starts and every 2 minutes after, never those of a live Replica of the same
Runner. A Runner without docker fails
such a verification and says why. A check `sandbox.services` names that fails at the head on that Postgres, with
each failed test passing at the baseline, runs once more in a clean checkout of the head's commit, on a fresh Postgres of its own. A failed test counts as the environment's only when
its JUnit report shows it passed there, or, named only in output, when that run passed with no report. When every one
did, the evidence passes and keeps the first run's exit code, output end and those tests as `tests.environmentFailure`,
with any test that failed only the second time after passing the first as `retryFailedTests`; otherwise the tests that
did not pass again, and any that failed the second time having never run the first, fail it as before. A fresh Postgres
that will not start fails the verification. A failure stored before a fresh Postgres judged it runs again at the head,
and the baseline runs again for the outcome of each test: only the files that hold the failed and skipped tests, for a
check that ran its `affected` command. A baseline that passed without a report counts as passing each of them,
which only has them run again. On the fresh Postgres such a check runs only the files that hold those tests too,
and all that its `affected` command chooses, on another one, when those files' reports do not tell of each. A check that
ran out of time keeps what it printed, followed by `Timed out` and by how many tests its reports show had finished. An
unfinished run says nothing of the rest, so the check runs neither at the baseline nor on a fresh Postgres,
and what Kitman holds of the whole check at the baseline is kept to judge it. A failed check, with or without services, whose JUnit report
shows a suite failed with its tests skipped, as vitest reports a suite whose setup hook failed or timed out, also runs
once more in such a checkout, unless the baseline ran showed that suite failing too or skipped all its tests, so a
suite new at the head runs again. That run judges only those suites: one with a test passing there and none failing is
the environment's, listed under `tests.environmentFailure`, and its
tests no longer count as skipped; any other failure of the first run is still charged. Where the baseline's evidence is
reused, the check runs once more whatever the baseline showed. A check that skipped tests at the head which the baseline
ran, and no other check ran at the head, runs once more too, even when it passed: a test that passes there no longer
counts as skipped, one that fails there fails the check, and `tests.skippedRerun` lists those it failed or skipped
again, or says that the run could not run them. A failure of the first run that no test names stands, whatever that run
shows. Evidence Kitman already holds for the head is held to the same: when it skipped a test the baseline ran and no run
again settled that skip, the check runs once more, and the result is recorded over what Kitman held. A new test the head
skips, or a skip the baseline shares, causes no rerun. It
reports one result per check and tree: status, exit code, duration and the last 4,000 characters of output
with credentials redacted. A verification whose lease runs out is claimed again under a new lease.

A check that goes 10 minutes, or as long as its longest run on that Runner took, with no output and no CPU time is ended as
stalled, and the verification is offered again. The Replica gives back what the checks that finished came to, so the next
try runs only those without a result. A failure on a shared service that no fresh one judged still runs again. The Run
page, `kitman run show` and `runs.show` say which check stalled, for how long and on which try. A check that stalls on
5 tries fails the Step, which names it; resuming the Run gives it 5 more. Each try keeps its own log of a check, and the Run's
files show the try from the second on.

In [`vm`](#vms-for-agents-and-checks) the Postgres and a pipeline check's Docker are the Environment's own; what follows is
of the other sandboxes. A check marked as the pipeline (`pipeline: true`, such as `scripts/check.sh`) never reaches the
host's Docker: srt still blocks `/var/run/docker.sock`, and the check's `DOCKER_HOST` names a rootless Docker daemon of
its own instead. The Replica starts it with docker on its host from the `checkDockerImage` setting, a
`docker:*-dind-rootless` image pinned by digest, unprivileged, with no capability added, no device but the
`/dev/net/tun` its rootless network needs, and no host path mounted:
gitlab-ci-local copies the checkout into its job containers with `docker cp`. Each check's daemon starts with an empty
data root, removed with it, so nothing a check tags, stores or leaves running reaches a later check. It pulls Docker
Hub's images through a pull-through registry mirror from the `checkRegistryImage` setting, a `registry:3` image
pinned by digest. The mirror's cache is the Runner's `kitman-check-registry-cache-<runner>` volume, kept between checks,
so CI downloads an image's layers once; a check cannot push to the mirror, and the mirrors of several
checks and Replicas share the volume with expiry off. Delete the volume to reclaim its space. Unless the check's
network is open, the daemon's network is internal: the mirror is its way to Docker Hub, which it reaches directly,
and an egress proxy holding only the check's own allowlist is the way out for its pulls from other registries and for
the containers it runs, which the check's Docker CLI config sends through that proxy. The containers can also read
Docker Hub's images from the mirror, which gives them nothing the check cannot already pull through its daemon. A forwarder publishes the daemon's API on a random
`127.0.0.1` port. In srt on Linux the check reaches it through a tunnel on the sandbox's own `127.0.0.1:2375`, on
macOS through a socket the Replica serves, and in docker as `kitman-docker` on the check's network. Each of these keeps
a connection's reply open once the client stops sending: a Docker client attached to a job, as gitlab-ci-local's is,
closes its side before the job prints anything. srt's proxy closes a connection as soon as its client does that, so on
Linux the tunnel is the half-close relay (`half-close-relay.ts`, run by the Runner's Bun). Its encoder in the sandbox
never stops sending: it frames what the client sends and marks the client's end with an empty frame. Its decoder on a
random `127.0.0.1` port of the Replica's, the only one the check's policy allows for the daemon, turns that frame back
into the end of the connection to the forwarder. gitlab-ci-local copies the checkout into each job's container, `.git`
included, so before a pipeline check runs, its checkout stops being a worktree of the Replica's clone, whose path the
container lacks. It becomes a repository of its own at the checked revision, with a copy of the clone's objects,
never a link to them, the clone's branches, and `origin/HEAD` on the target branch. Its `origin` is the URL the clone
stores, not the Runner user's `insteadOf` rewrite of it, which may hold a credential. A pipeline check runs on the head alone: the baseline runs a verification's other checks without it. The API has no TLS: the mirror, the proxy and the forwarder join the daemon's network from a bridge of the
check's own, with inter-container traffic off, so no other container on the host reaches it. The daemon's environment
holds only its proxy, and the check's `DOCKER_CONFIG` and `GCL_HOME` are empty directories of its own, so neither the
Runner user's registry logins nor its `~/.gitlab-ci-local/variables.yml` reach the daemon or its containers; on the
host the check also loses the Runner's `DOCKER_*`, `GCL_*` and `SSH_AUTH_SOCK`. The Replica removes the daemon and its
containers and networks once the check has run, however it ends. Docker refuses to remove a network a container is still
attached to, so when it cannot remove the check's containers at once it tries again, every 2 seconds for up to 3 minutes,
until it has removed the networks. It sweeps those of stopped Replicas as it sweeps their databases. When docker has no free address pool
for the check's networks, the verification fails saying so, and names the host's networks that no container is
attached to, which are likely left behind, for you to remove with `docker network rm`. A daemon that does not start
fails the verification with its exit state and the end of its logs. A Runner without both images fails a pipeline
check's verification and says why.

The pipeline check's allowlist is the check's own, so the hosts its jobs reach must be on it. This repository's
CI installs Debian packages and herdr, and its tests build Kits whose skills come from GitHub, so its
Team or its `kitman.config.ts` allows `deb.debian.org`, `security.debian.org`, `releases.herdr.dev` and `github.com`. The job's
containers reach the internet only through the check's egress proxy, so a test there must not look up a public name
itself. The opt-in
`packages/agent-runtime/src/platform-quality.test.ts` runs it at the checkout's `HEAD` in real srt through
`dockerCheckDaemon`, taking many minutes:

```sh
KITMAN_TEST_CHECK_DOCKER_IMAGE=docker:28-dind-rootless@sha256:<digest> \
KITMAN_TEST_CHECK_REGISTRY_IMAGE=registry:3@sha256:<digest> \
KITMAN_TEST_CHECK_HOSTS=deb.debian.org,security.debian.org,releases.herdr.dev,github.com \
bun run test:vitest packages/agent-runtime/src/platform-quality.test.ts
```

Set `KITMAN_TEST_CHECK_REVISION`, such as to `origin/master`, to check that revision instead of `HEAD`, and tell a
failure the change brings from one already on the target branch. A failure lists the lines of the job's log that name
failed tests and errors before the end of the log; set `KITMAN_TEST_CHECK_LOG` to a file to keep the whole log there.
Set `KITMAN_TEST_CHECK_ROOT` to a directory on the Runner root's filesystem, such as under `$HOME`, to make the test's root there rather than in the temporary directory, as a Runner whose `/tmp` is a tmpfs has it.

Each check's `KITMAN_RUN_FILES_DIR` is an empty directory the sandbox may write to. After the check exits,
the Replica uploads its redacted full output as `<check>.log`, and the regular files the check left there,
through `CreateRunFile` under the verification's lease, which Kitman records as made by the check. Only the
Replica's own credential holds that lease; a program credential is refused. An upload that fails or is
refused is logged as a warning and leaves the check's result unchanged. The Replica also reads the JUnit XML
reports among those files, any whose name contains `junit` and ends in `.xml`, and reports with the check
how many of its tests passed, failed and were skipped, the skipped tests' names, and a digest of each test
that ran, so Kitman can tell a test the head skipped from one the baseline also skipped. With a failed check it also
reports up to 50 failed tests by name, from those reports and from the check's whole output, where it knows the lines
vitest, `bun test`, jest, pytest, go, cargo and TAP print for one.

A Step's agent reads its failed checks with the `check_output` tool, on its step credential: those of its Run, and of
the Runs in its lineage that work on the same branch, such as the Build a rebuild fixes or the Run whose
ChangeRequest it continues. The tool downloads the kept log
to the agent's temp directory and shows its end, and Kitman audits each presigned URL it issues for one. A log that is
no longer kept leaves the recorded end of the output.

With `run_file` the agent saves a Run File, by its id, to the same temp directory, under its own name and decompressed,
whichever SandboxBackend it runs in. The file may belong to any Run under the same root Run: its own, one above or below
it, or a sibling and its Child Runs, settled or not. Every reader of the Step's Run must be able to read that Run. Any
other id answers as not found, and a file that expired, was evicted or was removed answers with that reason. The step
credential authorizes the read while its lease is live, and Kitman audits it as it does a log's.
