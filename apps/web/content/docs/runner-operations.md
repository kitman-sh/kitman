---
title: Runner Operations Guide
description: Operator guide for runner setup, health, leases, capabilities, and recovery.
---

# Runner Operations Guide

Runners execute StepAttempts in user-controlled environments. A runner advertises labels, harnesses, config writers, sandbox backends, delivery tools, resource limits, and Loop execution capabilities.

## Your machine's Runner

Pairing a machine (see [Set up your machine](/docs/start/machine)) or `kitman init` registers your personal Runner and keeps it running as a user service:

- On Linux, a systemd user unit `kitman-runner-<runner-id>.service`. Check it with `systemctl --user status kitman-runner-<runner-id>`. Its unit sets `TimeoutStopSec=infinity`, so systemd never kills a Runner that is still handing back its checks as it stops; a Runner started from a unit without it adds it. `systemctl --user stop` stops one gracefully, waiting for it to hand its checks back; `systemctl --user kill --signal=SIGKILL kitman-runner-<runner-id>` forces it to stop at once and loses its running work.
- On macOS, a launchd agent `dev.kitman.kitman-runner-<runner-id>` in `~/Library/LaunchAgents`. Check it with `launchctl print gui/$(id -u)/dev.kitman.kitman-runner-<runner-id>`.

`kitman runner doctor` shows each Runner's service state on this machine. It also shows the delivery the Runner's Team works under, `gated` or `auto` for full auto, and what that makes its provider actions: under `gated`, approve, merge and release are `gated`, for a person to decide. A Runner that serves more than one Team shows `per_team`, for its delivery and for those actions, until `--team` names one; `--team` leaves a Runner owned by one Team on that Team. When Kitman cannot read the Team's delivery, the row shows `unknown` and `deliveryUnknownBecause` says why. On Linux it also tests whether this machine can start VMs for each Runner it runs, by opening `/dev/kvm`, starting and stopping one small VM if the Runner has an Engine, and opening the device again. `vms` then says `ready`, `not tried:` with why, such as `no Engine`, or `no_kvm` with what is wrong and its fix: a machine without virtualisation, a user who may not open the device, or access that a VM's start or stop took away, which only a udev rule keeps. It says `egress_down` while Egress, the service every connection out of the Runner's Environments goes through, does not run: they then reach nothing, and the Runner starts no new one until the command in the fix has restarted it. Personal Runners run on Linux and macOS, on x86_64 or arm64.

### Runner settings

Kitman keeps how your Runner behaves, so you change it on the Runner's page in the **Runners** tab, or with `kitman runner settings <runner>`, without touching its service. Its owner, or a Workspace admin, may change it; each change is in its History with who made it, when, and the old and new value (`kitman runner settings history <runner>`).

- **IO concurrency**: how many Work Units that mostly wait it runs at once, such as agent Steps waiting on their model. By default, `auto`, it's 12. Set a whole number from 1 to choose it yourself.
- **Compute concurrency**: how many Work Units that keep the CPU busy it runs at once, such as the Verifications that test a Step's work. By default, `auto`, it runs as many as your machine has room for at the 3 cores and 6 GiB of memory a full check takes, leaving 15% of the cores and 20% of the memory free: 6 on 24 cores with 64 GiB, 4 with 32 GiB, and always at least 1. The cores are those the Runner may use, so a container or pod with a CPU limit of 4 counts 4. The Runner's page shows the number it applies, such as "auto (6 on this machine)". Each check is also told to use about the cores divided by this number, and each agent the cores divided by this and the IO concurrency together, but at least 2 (through `GOMAXPROCS`, `RAYON_NUM_THREADS`, `UV_THREADPOOL_SIZE` and `VITEST_MAX_WORKERS`); tools that read none of these size their own pools.
- **Priority**: `normal` (the default) or `background`. In the background, your Runner's work runs only on CPU nothing else on your machine wants, so your desktop stays responsive while Builds run, and it still uses every core while you are away. It applies a change within about 10 seconds, without a restart, to the work already running too. See [Your Runner's slice](#your-runners-slice).
- **Sandbox**: `srt` (the default), Docker (`docker`), Virtual machine (`vm`) or Host (`host`). The page disables one your Runner reports it cannot run, and says what is missing. A shared Runner set to `vm` also runs each Loop program in a virtual machine of its own; a personal Runner's programs run as you, whatever the sandbox. In `vm`, agents on Claude Code each work in a virtual machine of their own, when `ANTHROPIC_API_KEY` is set for the Runner. They never see the key. With `git`, and `gh` or `glab`, they can read their Step's repository on GitHub or GitLab and comment there, by a reference that only stands for a token; Kitman alone pushes, and opens, approves and merges. No line of a comment on GitLab may start with a slash, since GitLab could run it as a quick action such as `/merge`. On a GitLab older than 19.2 they have no such access. A Docker build step there that downloads from that forge needs the [`kitman_ca` mount](#docker-builds-that-need-a-secret). Kitman saves an agent's changes and its conversation about once a minute, so when its virtual machine is lost, or its Runner is gone for 10 minutes, the Step goes on from there, on another of your Runners if need be. A Runner that restarts sooner finds the agent still at work and follows it on. What git ignores and programs still running are not saved. Agents on another Harness, or on a subscription login, run in `srt` or `docker` instead. New Steps and checks use a change; a running Step keeps its own, and so does one that waits for an answer in its virtual machine. An agent or Loop program whose virtual machine runs out of memory goes on in one with at least twice as much, up to three times in all; after that, the agent's Step or the program's Run fails with `out_of_memory`.
  To try `vm` on one Run first, start it with `kitman run start <loop> --sandbox vm`; `--sandbox current` runs one in the sandbox your Runner has besides `vm`. That changes no setting. In such a `vm` Run, an agent that cannot run in `vm` waits instead of running in another sandbox.
- **Checks run in**: a sandbox for checks alone, or **Same as agents**, the default; with the CLI, `--check-sandbox`, where `none` is the same as agents. `vm` runs a Verification's checks, a measure, a `command` Step and a base sync's `after-merge` each in a new virtual machine, which sees nothing of your machine; what a command that succeeds changed comes back to be pushed. Checks that use Postgres or Docker get both inside it. Checks and commands that name Secrets get a reference in place of each value, which becomes the value only in the header of an HTTPS request to one of the Secret's hosts, and only from that virtual machine. A Secret of a database cannot be used so: the check fails with `secret_not_in_header`. Commands that have further repositories still run in another sandbox. Deploys never run in a virtual machine. When your machine cannot run `vm`, all of these run in another sandbox too, and the `sandbox_missing` Runner Problem says what is missing, such as KVM.
- **Docker image**: the image `docker` runs agents in, pinned by digest. It applies when the Runner restarts.
- **Check hosts**: hosts every check this Runner runs, for any Team, may also reach.
- **Memory** and **processor**: how much of its machine your Runner may use, set with `--memory` in GiB and `--cpu` in cores. By default, `auto`, it leaves room for the machine's other users: 2 GiB or a tenth of the memory, whichever is more, and whatever other processes use now, so it falls when they need more. A number applies as it is, up to what the machine has. They change nothing about what your Runner starts yet; IO and compute concurrency still decide that. `kitman runner show <runner>` prints what it may use now, and what others use. For a Runner that uses `vm` it also prints how many Environments its last 200 such Runs used and lost, and to what: `engine`, `vm_exited`, `out_of_memory`, `machine_restarted` or `unknown`; `--since <time>` counts every such Run that began after that time instead. It also lists the virtual machines your Runner wants or runs now for `after-merge` or to prepare a snapshot or image, with the repository and since when; for a repository you may not see, it only counts them.
- **Harness versions**, with the CLI: each `kitman` release pins two versions of Claude Code, Codex, Pi, OpenCode and Antigravity for work in VMs, and downloads them from their makers. `--harness-version codex=previous` gives the next VM the older one, for when a new version misbehaves; `codex=current` undoes it. Work outside a VM uses the Harness installed on your machine. No version of kitman runs agents in a VM yet, so this changes nothing until one does.
- **Disk for virtual machines**, with the CLI: how many GiB the snapshots, images and Harnesses of your Runner's virtual machines may take together, set with `--environment-disk`. By default, `auto`, it's a third of the disk; a number must be at least 20. Over it, or when the disk is nearly full, your Runner deletes what no virtual machine uses, what it used longest ago first, and makes or downloads it again when work needs it. When that is not enough, it takes no checks for virtual machines and shows the `disk_nearly_full` Runner Problem with what still takes room, until there is room again.
- **Checks' Docker image** and **checks' registry image**: for a pipeline check's own Docker daemon (below), each pinned by digest. They apply when the Runner restarts, and do nothing for checks in `vm`.

```sh
kitman runner settings <runner> --io-concurrency 4 --check-hosts github.com
kitman runner settings <runner> --priority background
kitman runner settings <runner> --memory 24 --cpu auto
kitman runner settings <runner> --environment-disk 120
kitman runner settings <runner> --harness-version codex=previous
```

The Runner's page shows where what the Runner applies differs from its settings, and why.

A few things stay on your machine, because they start the Runner or protect it: the Runner's id, the API URL and its credential, `KITMAN_RUNNER_FULL_ACCESS`, and your consent to run agents with no sandbox, `KITMAN_RUNNER_ALLOW_FULL_ACCESS=1`. Kitman cannot give that consent, so nobody who can change the Runner's settings, nor a compromised control plane, can turn off your machine's sandbox: a Runner set to `host` on a machine without it runs its agents in `srt` and shows the `full_access_refused` Runner Problem. A Runner set to `host` on a machine with it runs agents that use your own `kitman` login. When Kitman refuses that login, the Runner shows the `cli_session_expired` Runner Problem: run `kitman login` on the machine.

Before Kitman kept these, they were the environment variables `KITMAN_RUNNER_CONCURRENCY`, `KITMAN_RUNNER_SANDBOX`, `KITMAN_RUNNER_DOCKER_IMAGE`, `KITMAN_RUNNER_CHECK_HOSTS`, `KITMAN_RUNNER_CHECK_DOCKER_IMAGE` and `KITMAN_RUNNER_CHECK_REGISTRY_IMAGE`. The first time a Runner starts on a version with settings, Kitman adopts the values they give, once, for each setting nobody has set yet (a shared Runner's sandbox excepted); `KITMAN_RUNNER_CONCURRENCY` becomes the IO concurrency, raised to at least 8; after that the Runner ignores them and warns at each start that each one still set is deprecated. Remove them from its service when its settings look right. While `KITMAN_RUNNER_SANDBOX=host` stays set, it counts as your consent to run agents on the host.

#### Your Runner's slice

On Linux, your Runner, its Verifications and every agent Step it starts run in a systemd user slice of their own, `kitman-runner-<runner-id>`, beside your desktop's apps. Priority works on that slice: `background` gives it systemd's idle CPU weight (`CPUWeight=idle`). It needs a systemd user manager; on macOS, or where `systemd-run --user --scope true` fails, the Runner's page says Priority is not applied there, and why.

A Runner installed as a service before it had a slice moves itself into it when it next starts, such as after an automatic update: it sets the slice in its service, keeping everything else you set there, such as its `Environment=` lines, and restarts. It never enables a service you disabled. Only when it cannot, for example when it cannot write the service's file or a drop-in sets another `Slice=`, does it show the `service_outside_slice` Runner Problem, whose fix says what to do; usually that is `kitman runner install --runner <runner-id>` on its machine, which makes the same change and restarts it. A Runner you start from a terminal puts its agent Steps in its slice anyway; its page notes that its own process and Verifications are outside it.

Kitman chooses no memory, IO or CPU limit for your Runner. To set one, set it on the slice: it then covers the Runner, its Verifications and its agents. systemd writes the slice's name with each `-` as `\x2d`, which `systemd-escape` does for you:

```sh
systemctl --user set-property "$(systemd-escape kitman-runner-<runner-id>).slice" MemoryHigh=16G IOWeight=50
```

A CPU limit on the slice, such as `CPUQuota=800%`, also lowers the cores `auto` compute concurrency counts.

Docker containers your Steps and checks start, such as a Postgres, a kind cluster or a check's Docker daemon, join the slice when your Runner's own user runs [rootless Docker](https://docs.docker.com/engine/security/rootless/) on the Runner's machine, reached through a Unix socket that user owns, with systemd's cgroup driver on cgroup v2, and the Runner reaches that user's systemd user manager, so Priority and the slice's limits cover them too. Under the usual Docker daemon, which runs as root in `system.slice/docker.service`, or a daemon reached over TCP or SSH, even one on the same machine, they cannot. Under a root daemon on the Runner's machine with systemd's cgroup driver on cgroup v2, the Runner still counts their CPU time as its own, so its Docker-backed checks do not hold back its other checks. Even in the slice, `docker build`'s builds through Docker's built-in BuildKit run inside the daemon, a buildx builder your Steps and checks did not create runs its builds wherever it was started, and a container made elsewhere keeps its cgroup when a Step starts it again. The Runner's page says, for each of its replicas, which containers its slice does not limit, and why.

### The sandbox

Your Runner runs each agent Step, and the checks that test its work, in `srt`, an operating-system sandbox. Inside it your home directory is hidden, apart from toolchain installs, the directories on the Runner's `PATH` and the login files of the Step's own Harness, such as Claude Code's `~/.claude.json`, not its sessions or history. Pi and OpenCode Steps get a copy of their login, and Claude Code Steps a key or token from the Runner's environment, so neither `~/.claude/.credentials.json` nor anything of `~/.pi` or OpenCode's directories is readable. The agent and its checks get only `PATH`, `HOME`, the user, shell, locale and time zone of the Runner's environment, their own variables and, for the agent, its Harness's own provider keys; nothing else of the Runner's or herdr-core's environment. So the agent, and the code it writes, cannot read your Kitman login, SSH keys, registry tokens, GPG keys, keyrings, browser profiles, other Steps' transcripts or tokens exported in your session. It reaches only Kitman, its model provider, package registries, the repository's git host, the hosts its Agent declares and the network hosts allowed for its Workspace, Team, repository or Run, less those its Workspace or Team blocks (below). The agent reaches Kitman only with the credential of its own Step, through the Step's tools. A machine without what `srt` needs (bubblewrap, socat and ripgrep on Linux, ripgrep on macOS) shows the `sandbox_missing` Runner Problem with what to install. The Runner then runs its agents in `docker` if it can, and stops if it cannot.

Kitman never copies, swaps or renews a Claude subscription login. To run Claude Code Steps on your subscription, run `claude setup-token` and set `CLAUDE_CODE_OAUTH_TOKEN` to its token in the Runner's environment. Only Claude Code Steps get it, unchanged, and in `srt` their connections to Anthropic are not opened. A check or command whose Secrets include `CLAUDE_CODE_OAUTH_TOKEN` fails before it runs. The agent can read that token, so someone who steals it can spend your subscription until the token expires, a year after you made it, or is revoked. With `ANTHROPIC_API_KEY` set, a Step gets only the API key instead, which a sandboxed agent holds as a reference and cannot read. A sandboxed agent cannot read `~/.claude/.credentials.json`, so on Linux a Runner with only that login does not offer Claude Code while its agents run in `srt`. In the `host` sandbox, and on macOS, where Claude Code keeps its login in the Keychain, a Step uses your own login in place. An OpenCode Step in the `host` sandbox also reads your own OpenCode login in place, with any Claude subscription in it. If a Step loses its login while it runs, Kitman starts it again from its last checkpoint, up to 3 times, and says why in the Run.

#### Keep a Claude login on your Runner

You can put your Claude subscription login on your personal Runner itself. Claude Code Steps of your own Runs in `vm` use it: Kitman mounts the login on your own computer and does nothing else with it. On the Runner's machine:

```sh
kitman runner login add claude <runner>
```

Kitman first says what that means, and stores nothing until you answer yes:

- The code of a project the Runner works on can read the login, and could send it to any address on the list of hosts that work may reach.
- A thief could use your subscription until you revoke the login.
- It gives them nothing else of Kitman or of your computer.

Then paste the token that `claude setup-token` prints. That login is made for scripts, and cannot open the connections to your mail and files that your Claude account has. A normal login works too: name Claude Code's own file with `--login-file ~/.claude/.credentials.json`.

Your login is for your own work only: Kitman never gives it to a Run a teammate requested, or to one nobody requested. Those use the Runner's API key, or wait for another Runner if it has none, and the Run says why.

The login stays in a file that only your user reads, on your own computer. For a setup token, Kitman mounts it read-only and Claude Code reads `CLAUDE_CODE_OAUTH_TOKEN` from it inside the virtual machine, with no copy outside the mount. For a normal login, Kitman mounts it writable and bind-mounts it at `~/.claude/.credentials.json` so Claude Code itself renews it through to the Runner's single file; all virtual machines on the Runner share that one file under Claude Code's own locking. Egress lists `api.anthropic.com` and `platform.claude.com` for the Step and decrypts neither. Kitman gets that the Runner has one, its kind and when you accepted, never the login, and does not copy, swap or renew it. Whether Anthropic calls mounting your login on your own computer handling it is a question to ask Anthropic. If Claude refuses the login, Kitman puts the Harness on hold and tells you. `kitman runner login list <runner>` shows the kind and date. `kitman runner login remove claude <runner>` deletes the file and Kitman's record, and says how to revoke the login at Anthropic, which deleting it does not do. If a Step's agent writes the login into its work, the Runner replaces it with `[login removed]` in the Transcript, Run Files and Output, and does not push a commit that holds it: the Step fails and names the file. Kitman then tells you to revoke the login. It finds the login as it is, in base64 and URL-encoded, not changed in another way. A shared Runner takes no subscription login: use an API key there.

#### What the sandbox cannot reach

`srt` cannot reach Unix sockets or the host's loopback, so tests that need docker, an SSH agent or a database on your machine cannot run in a Step or a check, apart from the Postgres a repository's `kitman.config.ts` gives its checks (below). Checks run with `KITMAN_CHECK_SANDBOX` set, so a repository's tests can skip those. A Runner offers no Codex while its agents run in `srt`.

In `srt` and `docker` a check reaches Kitman, package registries and the repository's git host; in `vm` it reaches [more](#what-a-virtual-machine-reaches). Where a Team's agent Steps and checks need another host, such as a git dependency on `github.com`, allow it to that Team, or to the whole Workspace, in **Settings → Agent boundaries → Network hosts**, which lists every allowed and blocked host with its level, who approved it and when. The CLI does the same:

```sh
kitman network-host add github.com --team <team>   # or --workspace
kitman network-host list --team <team>
kitman network-host remove github.com --team <team>
```

To allow a host for one Run and its Child Runs only, name the Run. This takes a person who may answer the Run's Questions: who requested it, whom one of its open Questions is addressed to, or a Workspace owner or admin. The allowance stops counting when the Run settles, stays listed for that Run, and counts again if the Run is resumed.

```sh
kitman network-host add docs.example.com --run <run>
kitman network-host list --run <run>
kitman network-host remove docs.example.com --run <run>
```

An agent Step in `vm` can ask for a host it was refused, with a reason, and goes on with other work. Its Run then shows a Question that only a person can answer: allow the host for this Run, this Team or this Workspace, by the rules above, or refuse it. **This repository** allows it for this Run and opens a pull request that adds it to `network` in the repository's `kitman.config.ts`, for later Runs once a person merges it. The Question closes when the Run settles.

A Workspace or a Team can also block a host, in the same settings or with the CLI. A block wins over every allowance: a Run's, a repository's, an Agent's own hosts, a Runner's check hosts and an Agent with an open network. `*.example.com` blocks every name under it, and a host without a port is blocked on every port. A block holds for the name, not for the addresses behind it. Neither a repository nor a Run can block. Kitman's own hosts can't be blocked, nor can the model hosts of the Harnesses your Runners offer: Kitman refuses and says why. For a Harness that works with many model providers, such as Pi, that is every provider Kitman supports in it. Remove a block of a model host before you add a Harness that needs it.

In `srt` and `docker`, a change to what Kitman allows or blocks holds from the next Step or check on. Work that runs in `vm` has it from its next connection: a connection that is already open goes on when its host is removed, and is closed when its host is blocked.

```sh
kitman network-host block evil.example --workspace   # or --team <team>
kitman network-host unblock evil.example --workspace
```

An Agent with an open network runs behind a proxy that refuses what is blocked and the Runner's own machine, so only HTTP and HTTPS work there. The `host` sandbox enforces no network, so blocks do not hold there. In `vm` no Agent gets an open network: it reaches the hosts [below](#what-a-virtual-machine-reaches) and those you allow, and its Run's Transcript says so once.

A repository names its own hosts in the `network` list of the `kitman.config.ts` at the head of a Run's base branch, such as `network: ['github.com']`, so they are versioned and reviewed with its code. The Runner reads that file as each agent Step, check, command or measure starts, and adds its hosts to the ones Kitman allows the Step's Workspace and Team. A branch that changes `network` widens nothing until it merges, for the checks a sandboxed agent runs itself with `kitman verify run` too, and a file that does not evaluate fails the Step with its error.

To let its virtual machines reach one host on your private network, a repository marks it: `{ host: '10.0.0.4:5432', private: true }`, or a name such as `db.internal`. Ranges, wildcards and an address without a port are refused. It counts only where the default branch lists it as well as the Run's base branch. Every other private address stays refused, and so do loopback, link-local, cloud metadata and the Runner's own addresses, whatever the file lists. Only the `vm` sandbox reaches it: with `srt` or `docker`, a Step's Transcript and the output of a check that fails name the hosts it ignored.

A plain host is a name, `name:port` or `*.domain`. A host kept in Kitman is reached only by that Workspace's, Team's or Run's Steps and checks, on any Runner, and each change to it is in the audit log; one in `kitman.config.ts` changes as the file merges. A member of the Team, or a Workspace owner or admin, may change a Team's hosts; the Workspace's own take an owner or admin. Only a person can change them: Kitman refuses an agent. A host never opens the network: only an Agent that declares `network: 'open'` does.

#### What a virtual machine reaches

With nothing set, work in `vm` reaches Kitman's API and storage, the repository's git host, and the hosts below, which common projects need to install, test and build. An agent also reaches its model's hosts; a check does not. Nothing else is open.

```sh
kitman network-host list --defaults
```

A Workspace or Team can block any host in this list, such as `kitman network-host block conda.anaconda.org --workspace`. A host for usage data is never in it. One that anyone with an account can upload to is in it only where a kind of project can't install without it. So `ghcr.io`, `pkg-containers.githubusercontent.com`, which serves its image layers, and `registry.yarnpkg.com` are not: if your images need them, allow them, or list them under `network` in `kitman.config.ts`.

<!-- Generated by `bun packages/loop-docs/scripts/generate-default-hosts.ts` from EnvironmentDefaultHosts; do not edit. -->

**Registries and their file hosts**

- `registry.npmjs.org`, which takes uploads: npm, pnpm and Bun install packages from it
- `pypi.org`
- `files.pythonhosted.org`
- `proxy.golang.org`
- `sum.golang.org`
- `index.crates.io`
- `static.crates.io`
- `repo.maven.apache.org`
- `plugins.gradle.org`, which takes uploads: Gradle installs plugins from it
- `plugins-artifacts.gradle.org`
- `api.nuget.org`
- `repo.packagist.org`
- `rubygems.org`, which takes uploads: Bundler installs gems from it
- `index.rubygems.org`

**Docker Hub and other public image registries**

- `registry-1.docker.io`, which takes uploads: Docker pulls the services of a Compose project from it
- `auth.docker.io`
- `production.cloudfront.docker.com`
- `docker-images-prod.s3.dualstack.us-east-1.amazonaws.com`
- `mcr.microsoft.com`
- `*.data.mcr.microsoft.com`

**Debian and Ubuntu packages**

- `deb.debian.org`

**GitHub downloads**

- `github.com`, which takes uploads: mise installs tools from its releases
- `api.github.com`, which takes uploads: Composer installs packages from it
- `codeload.github.com`
- `release-assets.githubusercontent.com`

**Toolchain downloads**

- `mise-versions.jdx.dev`
- `mise-java.jdx.dev`
- `tuf-repo-cdn.sigstore.dev`
- `nodejs.org`
- `deb.nodesource.com`
- `dl.google.com`
- `sh.rustup.rs`
- `static.rust-lang.org`
- `services.gradle.org`
- `dot.net`
- `builds.dotnet.microsoft.com`
- `getcomposer.org`
- `conda.anaconda.org`

<!-- End of the generated list. -->

#### Docker builds that need a Secret

A check or command that runs in `vm` holds a [Secret](/docs/reference/config#a-check) as a reference, such as `secret://team/NPM_TOKEN`. Kitman swaps it for its value on the way to the Secret's hosts, which then show a certificate of your Runner's own authority. The virtual machine trusts it, but the image a `docker build` starts from does not. So a step that needs such a host has to mount two build secrets: the certificates, which Kitman offers to every build as `kitman_ca`, and the reference, which you pass yourself:

```dockerfile
RUN --mount=type=secret,id=kitman_ca,target=/etc/ssl/certs/ca-certificates.crt,mode=0444 \
  --mount=type=secret,id=token,env=NPM_TOKEN \
  curl -fsS -H "Authorization: Bearer $NPM_TOKEN" https://packages.example.com/
```

```sh
docker build --secret id=token,env=NPM_TOKEN .
```

The first mount is the one line to add. Outside a virtual machine nobody offers `kitman_ca`, and the mount is skipped. The image keeps neither the certificates nor the reference, unless the step itself copies them.

- It works with `docker build`, `docker buildx build`, `docker buildx bake` for every target, `docker compose build` and `docker compose up --build`, in the default image and in a project's own image that has Docker with buildx. There, a bake takes buildx 0.22.0 or later, and Compose builds take that and Compose 2.37.0 or later.
- **Without the mount** the step fails on the certificate. When a build fails, its output ends with the mount to add.
- **A reference in a build argument is refused**, and the build does not start: it would stay in the image's history. The output names the argument, whether it came from the command line, a variable, a bake file or a Compose file. Use a build secret, as above.
- curl, cargo, Go, apt and pip from 24.2 need only that mount. npm in the `node` images reads its own certificates, so name the file too: `NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt npm ci`.
- An older pip, an image without `ca-certificates`, and a step that installs that package cannot use the mount as it is. Leave out its `target`, so that the file is `/run/secrets/kitman_ca`, and name that in the client's own variable, such as `PIP_CERT` or `CURL_CA_BUNDLE`, but only if the file exists.
- Images based on Fedora, RHEL or openSUSE keep their certificates elsewhere, and were not tried.

What goes past Kitman gets no `kitman_ca`, so its steps fail at such a host. Its build arguments are not checked either:

- `DOCKER_BUILDKIT=0`, the legacy builder. It also refuses any `RUN --mount`.
- Programs that call Docker's API themselves instead of running `docker`.
- A buildx that a script calls by its path, or installs in `~/.docker/cli-plugins` itself.
- Compose that builds without buildx: before 2.37.0, unless `COMPOSE_BAKE=true` is set, and before 5.0.0 with `COMPOSE_BAKE=false`.

A bake or Compose build through a buildx before 0.22.0 runs as it would without Kitman, and gets no `kitman_ca` either. Its output says so, though Compose shows that only when the build fails. Its build arguments are still checked. Update buildx in the image, or use `docker build`, which works with older ones too.

#### Switch web search off

A Workspace, a Team, a repository or a Run can switch off web search for the agents of its own Runs. One that blocks it is enough, and nothing below can switch it on again:

```sh
kitman policy block webSearch --workspace   # or --team <team>, or --run <run>
kitman policy show --run <run>              # each level that blocks it
kitman policy unblock webSearch --workspace # lifts the Workspace's own block only
```

The Workspace's takes an owner or admin, a Team's whoever may change its network hosts, and a Run's whoever may answer its Questions. Only a person can change them, never an agent, and each change is in the audit log. A change holds from each Run's next Step on, and a Team's or a Run's block holds for the Runs that its Runs start too, in any Team. A repository sets `sandbox: { webSearch: 'blocked' }` in its `kitman.config.ts`, which Kitman reads from the head of the Run's base branch, so a branch neither adds nor lifts the block until it merges. `kitman policy show` does not list a repository's block; `kitman validate` prints it. For a block of a Team or Run you can't see, it names only the level. An Agent declared with `webSearch: 'blocked'` has none in its own Steps.

The Runner switches off the search built into Claude Code, Codex or Antigravity with that Harness's own setting. Pi and OpenCode have none, so their Steps start as before and the Run's Transcript says so. An agent can still open pages on the hosts its sandbox reaches: block those as network hosts. A Runner too old to know policies ignores them, so update your Runners first. In `kitman run attach`, your own session follows the Workspace's, Team's, Run's and Agent's blocks, but not a repository's.

#### Switch subscription logins off

The same levels can keep their Runs off subscriptions, such as a Claude or ChatGPT plan, so that agents sign in with API keys only:

```sh
kitman policy block subscriptions --workspace   # or --team <team>, or --run <run>
```

A repository sets `sandbox: { subscriptions: 'blocked' }` in its `kitman.config.ts`. The same people may change it, and the same rules hold as for web search.

Kitman then offers a Step only to a Runner with an API key for its Harness, and the Step uses that key, also on your own Runner for your own Run. In the `host` sandbox, and in `kitman run attach`, Claude Code's `ANTHROPIC_API_KEY` counts only once you approved it: start `claude` once with the key set and choose to use it. An Agent that requires `docker` needs a key among its own Secrets. OpenCode and Antigravity get none of these Steps. When no Runner has one, the Run says which policy stops it and at which level. A Step already running on a subscription finishes. Update your Runners first: one too old to report its API keys gets none of these Steps unless its agents run in `vm`. In `kitman run attach`, your own session follows the block too.

Where every check one Runner runs needs another host, add it to the Runner's check hosts (see [Runner settings](#runner-settings)). Every check this Runner runs, for any Team, can then reach those hosts. Kitman's own checks need `github.com` there, because its release tests fetch pinned Kit sources from GitHub:

```sh
kitman runner settings <runner> --check-hosts github.com
```

A repository whose tests need a Postgres names the checks that use it in its `kitman.config.ts`:

```ts
export default defineRepository({
  checks: { test: 'bun run test' },
  sandbox: { services: [{ kind: 'postgres', checks: ['test'] }] }
})
```

The Runner then starts a fresh PostgreSQL 16 with pgvector for each checkout it verifies, with docker on its host, and gives each of those checks its `POSTGRES_URL`, for a role that is not a superuser. The check reaches that one database and nothing else on your machine: on Linux through the sandbox's proxy, on macOS through a socket the Runner serves for it, and in docker on the check's own network. The Runner needs docker for this. Without it, or when the checks cannot reach the database, the verification fails and says why, rather than letting the tests skip.

In `vm` the database runs in the virtual machine's own Docker instead, and nothing is made in your machine's.

A repository can state the image it runs in and the system it needs, under `sandbox` in its `kitman.config.ts`:

```ts
import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  sandbox: {
    image: 'ghcr.io/acme/dev@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d',
    platform: 'linux'
  }
})
```

- `image` is an OCI image pinned by digest, `name@sha256:…`. A tag alone is refused, since it can move.
- `dockerfile` is the path of a Dockerfile inside the checkout, from the directory of the repository's `kitman.config.ts`, also when a config it extends names it. Name `image` or `dockerfile`, not both.
- `platform` is `linux`, `macos` or `windows`, and `linux` when left out.

Where a Runner runs checks in `vm`, a Verification's virtual machine starts from that image; without one, from Kitman's default image. Agents, measures, `command` Steps, a base sync's `after-merge`, the checks that `vm` does not take yet, and the other sandboxes do not use it.

- Kitman reads both from the Run's base branch, never from the change. It builds the Dockerfile in a virtual machine of the default image, with the base branch's files, from the repository's root, as its context. The build reaches Docker Hub and the hosts a check may reach; `network` adds others, such as another registry. When it fails, the verification does too, with the build's last lines.
- The image needs glibc, a shell, git, a CA store and a normal user (uid 1000 or higher) that it runs as, and `tar`, `setsid`, `find`, `awk`, `sed` and `grep`. A repository with Git LFS files also needs `git-lfs`. When any are missing, the verification fails and names them all, with the lines to add to a Dockerfile.
- An Alpine or other musl image is refused. Run it as a container in the default image instead: leave it out of `sandbox`, and start it with `docker run` in the checks that need it.
- An image in a registry that needs a login, or one for another CPU architecture than the Runner's, is refused by name.
- The image needs no Docker. A check whose command runs `docker` itself then fails by name before any check starts, unless the command looks for it first, as with `command -v docker`. So does a pipeline check, or one that `sandbox.services` gives a Postgres. One that runs it from a script fails when it gets there.
- Programs in the image reach the hosts a check may reach by name, but not those that only a wildcard such as `*.example.com` allows.
- Version files install their tools only where the image has `mise`.
- Before any work starts, Kitman adds the certificate of the Runner's own certificate authority to the image's CA store, and to its Java's. It also sets the variables that Node, Python, Ruby, Go, Rust, curl and git read, such as `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` and `GIT_SSL_CAINFO`. The default image gets the same, and the Docker of either trusts it for pulls and pushes. A check that sets one of these variables itself has to name that certificate too, which is in `/etc/kitman/trust.pem` with all the others.
- The authority's key stays on the Runner's machine, in its data directory. `kitman runner engine remove` deletes it, and the Runner renews it by itself.
- The Runner keeps a built image and uses it again until the base branch's files change. Checks then run again in the new image.

A repository's first virtual machine starts from that image. Meanwhile the Runner prepares a snapshot of the default branch in the background: it checks the branch out, runs `setup`, starts the Postgres of `sandbox.services` and saves the running virtual machine. The next ones start from it, with the tools, packages and Postgres there already.

- `setup` runs again in each, on top of the files and Docker images the default branch's left, so a change with another lockfile installs only the difference. Containers, networks, volumes and processes that `setup` left are not kept. When it fails there, it runs once more in a virtual machine that starts from the image, and that result counts. Nothing of a change is ever saved.
- The Runner builds a new snapshot when `setup`, a lockfile at the repository's root, a version file such as `mise.toml`, `sandbox.services` or the image changes on the default branch, and when its Engine or processor does. So it does when your checks name other Secrets. A lockfile in another directory builds none: `setup` installs what it changed in each virtual machine. A build that failed, as when a registry was away, is tried again after an hour, or once the default branch changes. Until it is ready, and when one cannot be started from, work starts from the image as before. One that three virtual machines in a row could not work from is replaced.
- A snapshot belongs to one repository of one Workspace on one Runner, and is never used for another.
- It never holds a Secret. A `setup` that names one, by a `secret://` reference or by a name your checks have a Secret by, gets no snapshot, and the Runner's log says so. Nor does one that leaves files in the checkout that git neither ignores nor can delete, such as those of a container that ran as root.
- `command` Steps and measures start from it too, in a checkout of their own without what `setup` left. A `command` Step with further repositories does not. With an `image` or `dockerfile` they do not: the snapshot is then of that image, and they run in the default one. A base sync's `after-merge` always starts from the image.

With `extends`, the config's own keys win over inherited ones, and an `image` replaces an inherited `dockerfile`, as a `dockerfile` does an `image`. `kitman validate` prints what they resolve to and where each comes from. As with the rest of the file, a ChangeRequest that changes them needs a person's approval.

A project's Steps and checks go only to a Runner that runs its `platform`:

- A Linux project runs on Linux, and on a Mac.
- A macOS project runs only on a Mac that has `srt`. It always runs in `srt` there, whatever the Runner's sandbox setting and even when its Agent requires `docker`, which is weaker isolation than a VM; its Run says so. A Harness that does not start in `srt` is passed over, and a Mac where none starts there takes no macOS projects. A Runner that started before this release takes no macOS projects until you update it.
- A Windows project is refused when its Run starts.
- A Loop that checks nothing out runs on any Runner, whatever its repository's `platform`, until it verifies or runs a command there.

While no online Runner runs the project's platform, the Run says so. Kitman keeps the platform its Runners last read at the head of the repository's default branch. Until one has read it, any Runner may be offered the work: one that cannot run the project fails the Step and says why, and a retry goes to a Runner that can. No Run starts in a Windows project, so none reads the file again: once it names another platform, add the repository again with `kitman repo add`.

A check marked as the repository's pipeline, such as one running `gitlab-ci-local`, gets a rootless Docker daemon of its own, never your machine's: the sandbox still blocks `/var/run/docker.sock`, and the check's `DOCKER_HOST` points at its own daemon. Set the Runner's checks' Docker image to a `docker:*-dind-rootless` image, and its checks' registry image to a `registry:3` image, each pinned by digest, then restart it. The Runner starts that daemon with docker on its host, unprivileged, with none of your files mounted and an empty image store each time, and lets its containers reach only the check's allowed hosts. It pulls Docker Hub's images through a registry mirror whose cache it keeps between checks, in the `kitman-check-registry-cache-<runner>` volume, which no check can push to. Neither your Docker logins nor your `~/.gitlab-ci-local/variables.yml` reach it. Without both settings, a pipeline check's verification fails and says why.

In `vm` a pipeline check uses the virtual machine's own Docker, and neither setting does anything. What the check leaves there, such as containers and tagged images, is removed once it ends. Images come from Docker Hub or Microsoft's registry without a login. For an image from another registry, such as `ghcr.io`, list that registry's hosts under `network` in `kitman.config.ts`; a check that fails on a refused pull names the host in its output.

When it starts, a Runner whose agents run in `srt` runs each detected Harness's `--version` there, trying each binary of that name on its `PATH` in order, and launches the first that starts. A launcher that writes to your home directory or downloads first, such as a `mise use -g` or `mise x tool@latest` wrapper, cannot start in `srt`, so put the installed binary's directory on the Runner's `PATH` as well. A Harness none of whose binaries start is not offered, and the Runners tab and `kitman runner doctor` say which binaries were tried. Each binary that does not start adds up to 10 seconds to the Runner's start.

To run agents and checks without a sandbox, set `KITMAN_RUNNER_ALLOW_FULL_ACCESS=1` in the Runner's service on your machine, restart it, and set its sandbox to `host` in its settings. An agent then acts with all your access, and Kitman cannot tell its calls from yours.

### herdr-core

Your Runner runs each agent Step in a [herdr-core](https://herdr.dev) terminal, which pairing installs when `herdr-core` is missing. A personal Runner uses your own herdr-core, so `hc ls` lists its agents next to your terminals and `hc attach <terminal>` lets you watch one and type into it; `hc ls --label kitman.runner=<runner-id>` lists only that Runner's. If you run herdr-app, each Run is a space and each Step a tab in it. A shared Runner uses a herdr-core session of its own, so its agents never appear among your terminals. Each Step and check also gets a herdr-core session of its own for the `herdr-core` commands it runs, so `herdr-core server stop` in one does not end your terminals, and your Runner stops that session's server when the Step or check ends, or when it starts again if it crashed meanwhile.

When a Step ends, your Runner stops every process its agent started, including one it detached into a session of its own, such as a test that launched another `claude`. A process it cannot stop shows as the `processes_unreaped` Runner Problem with the command that stops it. Where your Runner cannot hold every process an agent starts, on `host` without a systemd user manager or on srt outside Linux, it shows the `processes_uncontained` Runner Problem and how to fix it.

When a check ends, every process it started is stopped too, before the next check starts, whether a Verification or `kitman verify run` ran it. What the setup command started keeps running for the checks and is stopped after the last one. A process that starts a session of its own and clears its environment is out of reach where your Runner's host has no systemd user manager, and for a `kitman verify run` outside a Runner.

An agent on `host` reaches Docker through a socket of its Step's, set as its `DOCKER_HOST`, which labels each container, network and volume it creates with the Step. When the Step ends, your Runner removes them, each container with its anonymous volumes, and a Runner that starts again removes what its crashed Steps left. To keep one past its Step, create it with the `kitman.handed-on` label, such as `docker run --label kitman.handed-on=review …`. When a disk that holds the Runner's checkouts, its temp directory or Docker's data has less free than 10 GiB, or a tenth of its size if that is less, your Runner shows the `disk_nearly_full` Runner Problem, before checks fail on it.

When Kitman serves a release on your Workspace's release channel newer than your Runner's, your Runner installs it and moves to it by itself, also while queued Runs keep all its slots full. It starts the new version beside the old one. The old one finishes the Steps and Verifications it runs, and the new one takes queued work on each slot as it frees up, so no Step is cut and no queued Run waits for the update. Together they never use more than your Runner's slots, though the machine runs two Runner processes until the last old Step ends. Your Runner's page shows the new version as soon as it takes work. If the new version does not start, your Runner stays on its version, keeps taking work and shows the `update_failed` Runner Problem. With automatic updates off, press "Update now" on its panel to update it the same way.

A Runner on a release from before this still waits for a moment when no Step runs on it. If Runs keep all its slots full, press "Switch now" on its panel once: it switches at once, and the work it still runs goes back to the queue for a Runner to take. A Runner in a container cannot update itself, so it shows the `update_required` Runner Problem with the release to run its image with, and keeps working on its current version.

### Release channel

A Workspace's release channel decides which releases its Runners update themselves to:

- `stable`, the default: only stable releases, such as `0.12.0`.
- `next`: release candidates Kitman serves too, such as `0.12.0-rc.5`.

A Runner on `stable` never installs a release candidate, even one Kitman serves: offered a release, or refused for its client protocol, it checks the release Kitman serves before installing it, keeps its own version while that is a candidate or a dev build, and checks again later. Dev builds are never installed this way on either channel. A Runner refused as it starts follows the channel its last heartbeat named, or `stable` when it never had one.

Kitman at kitman.sh runs only stable releases. A release candidate is published to npm under `next` and never deployed, so its Runners only ever receive stable releases, and `next` brings candidates to unpinned npm Kits. A control plane you run yourself and deploy a candidate to offers it to Runners on `next` only. A Workspace admin sets the channel in Settings → General → Release channel, with `kitman workspace channel next` or `kitman workspace channel stable`, or with the SDK's `updateWorkspace(workspaceId, { releaseChannel })`. Changing it offers each connected Runner the release it now makes due. The same channel decides what its unpinned npm Kits follow; see the [Kits guide](/docs/kits#release-channel).

Moving back from `next` to `stable` never downgrades a Runner: one on a release candidate keeps running it until Kitman serves a stable release newer than it. The Runners page and `kitman runner status` show the channel each Runner follows.

When a Kitman release raises the protocol its Runners speak, Kitman gives an older Runner no more work and shows it with the `update_required` Runner Problem. The Runner installs the release Kitman serves and starts it by itself. If the release still reads the older protocol's work calls, the old version finishes its running work beside the new one. Otherwise its running Steps stop and go back to Kitman once their leases expire. A Runner in a container cannot update itself: it lets its running work finish, for up to 5 minutes (and until any running deploy command finishes), then stops. Run it from an image with the release Kitman serves.

A Run waiting on a forge pipeline, an approval or another Event holds no slot of your Runner, and takes one again once it has work to do. The checks agents run with `kitman verify run` share the compute slots with the work Kitman queues. When all of them are busy, each that frees goes to whichever began to wait first: an agent's check, or your Runner's next claim of queued work. Your Runner serves Runs already in progress before it starts new ones, but a new Run or a Conductor that has waited past its bound, about twice as long as the queue takes to drain, goes ahead of them at every other claim, so it starts however many Builds a Plan keeps starting. A queued Run shows its place in the queue, what is ahead of it and when its bound takes it ahead of Runs in progress, and so does a Run waiting on a queued Run it called, such as a Build on its Review; while every Runner that could run it has all its slots taken, it also names the Runs that hold them, such as "the 3 io slots of Runner "studio" are held by 3 Runs: KIT-12 build, KIT-15 build and 1 other Run". A Run you cannot see is counted but not named. A queued Verification counts the same way, by the compute slots of the Runners that could run it; a check an agent runs with `kitman verify` takes one of those slots too, and names its Run. A deploy takes no slot, so it does not wait for them.

A Runner checks each Verification it holds against the processes its checks run, every 30 seconds and as soon as it gets its connection to Kitman back after losing it. A Verification is given back to Kitman to run again, freeing its compute slot without restarting the Runner, when it should be running a check yet runs no process for it, or when it has run no check for 5 minutes, as one stuck before its first check or after its last, and in either case still is 30 seconds later. A Verification that only resolves revisions, reads versions, compares revisions or deploys runs no check, so it is never given back for that.

A Runner's slot runs one piece of work at a time, so Kitman counts a Runner's capacity by the slots its work fills, and never counts a slot that is asking for work as filled. A claim for work that Kitman has not answered within 20 seconds is asked again beside the unanswered one, and again every 20 seconds until Kitman answers, so one lost answer keeps no free slot from taking work. When Kitman has signalled work for a Runner with a free slot and for 3 minutes grants it none, because it leaves the Runner's claims unanswered or counts every slot as filled, the Runner shows the `claims_stalled` Runner Problem until a claim is granted or finds no work waiting.

Some work needs a Runner new enough to run its kind, such as a Release's deploy, a benchmark or resolving revisions. While no online Runner that serves such work can run it, its Run says so instead of its place in the queue, and names the Runners that serve it and the Kitman version each runs. Within a few minutes, busy or not, each such Runner's owner, or the Workspace admins for a shared one, is told once per piece of work, with how to update it. An agent Step that no online Runner serving it can launch, for want of its Harness or sandbox, or because the Runner takes no agent Steps, says so the same way. A check that Runners claimed three times in a row and gave back unfinished each time says that too, instead of its place; the Runner's log gives the reason each time, as `runner_work_let_go`.

Every start of a Runner's service updates herdr-core to its latest release within the same protocol generation, keeping your terminals running. A Kitman update of a running Runner updates it too when the new version needs that. An update that cannot happen, such as on a machine that is offline or a herdr-core a package manager installed, leaves the Runner working on the herdr-core it has and shows the `update_failed` Runner Problem with its fix.

A Kitman update can also bring a new version of the two services beside a Runner that runs work in VMs: the Engine, which runs them, and Egress, which decides their connections. Your Runner downloads the new version, then switches at a moment when no VM runs, so no work is cut. It keeps claiming work for up to 24 hours while it looks for that moment. After that it claims no more work that needs a VM until it has switched. While it waits, its panel and `kitman runner show` give the new versions, the Runs it waits for and when it stops claiming that work. If the new version does not answer within a minute, your Runner puts the old one back, goes on working and shows the `update_failed` Runner Problem with how to try again.

A Runner without a herdr-core it can use shows the `herdr_core_missing` Runner Problem and stops. One whose checks run in virtual machines goes on with those and runs no agents. What to do:

- herdr-core is not installed: run `curl -fsSL https://releases.herdr.dev/core/install.sh | sh`, then restart the Runner.
- herdr-core lacks something Kitman needs: run `herdr-core update`, then restart the Runner.
- herdr-core speaks a newer protocol generation than this Kitman: update Kitman.

### Harnesses

When it starts, the Runner offers each of Pi, Claude Code, Codex and Antigravity that is installed and logged in:

| Harness     | Installed when        | Logged in when                                                                                                                               |
| ----------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Pi          | `pi` is on `PATH`     | `~/.pi/agent/auth.json` exists, or `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` or `OPENROUTER_API_KEY` is set                    |
| Claude Code | `claude` is on `PATH` | `~/.claude/.credentials.json` exists, `~/.claude.json` records an `oauthAccount`, or `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` is set |
| Codex       | `codex` is on `PATH`  | `~/.codex/auth.json` exists, or `OPENAI_API_KEY` or `CODEX_API_KEY` is set                                                                   |
| Antigravity | `agy` is on `PATH`    | `~/.gemini/antigravity-cli/cache/onboarding.json` records a finished onboarding, which `agy` writes once you sign in with Google             |

On Linux, while its agents run in `srt`, the Runner offers Claude Code only when `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or `CLAUDE_CODE_OAUTH_TOKEN` is set, or `~/.claude.json` holds a Console API key.

For each Harness it does not offer, the Runner reports what is missing, and the Runners tab under **Agents** and `kitman runner doctor` show it. After you install or log in to a Harness, restart the Runner's service so it is detected. OpenCode is never detected; an Agent that names it still launches it on a Runner that offers it.

Each attempt of a Step runs in a directory of its own, a worktree or a scratch directory, so mise trusts no `mise.toml` in it. Where mise is installed beside the Harness, on your machine or in the `docker` image, the Runner starts the Harness with `MISE_TRUSTED_CONFIG_PATHS` set to the paths mise trusts there, from `trusted_config_paths` in its `config.toml` or that variable, with the attempt's directory added. The Runner asks `mise` on the Harness's `PATH` for that setting, or the mise that a shim of the Harness links to, as `mise activate --shims` sets up; where it finds neither, it adds the attempt's directory to the variable the Harness inherits. The variable replaces the setting, so the Runner carries it over, and a mise shim of the Harness, or of the tools the agent runs, does not stop to ask. mise reads the variable as a colon-separated list, so the Runner refuses a `KITMAN_HERDR_ROOT_DIR` with a colon in it, and leaves the variable as it is when a path mise trusts has one.

If a Harness reports no status within 120 s of its launch and its screen ends at a question or menu that waits for an answer, such as another tool's confirmation or a login choice, the Step fails with that prompt as its reason. The Runner neither holds the Harness nor starts the Step again, and the Step keeps its saved session, so a Retry after you answer the prompt on your machine, or set the tool up so that it does not ask, resumes it. A screen that ends at anything else is held and started again like any other launch that timed out.

A Claude Code Step runs in Claude Code's experimental Code Mode: its agent writes JavaScript that calls its tools in one `REPL` call, instead of calling them one at a time. The Runner records Code Mode's caveats as accepted in the Step's `.claude.json`, so the Step never stops at its opt-in question. It starts Claude Code with `CLAUDE_CODE_SANDBOXED=1`, so Claude Code takes the Step's directory as trusted and never shows its folder trust prompt, even when another Claude Code session on the machine saves `~/.claude.json` over the trust the Runner recorded. If a Step still stops at that prompt, Kitman starts it again, twice at most. Code Mode turns Claude in Chrome off, so a Step whose Agent has the `browser` capability runs without it.

An Antigravity Step runs only in the `host` sandbox, because your Google login is in the OS keyring, which neither `srt` nor `docker` gives the agent. A Runner whose sandbox is `srt` or `docker` does not offer it, and says so. Antigravity keeps all its config under `~/.gemini` and has no setting that moves it, so a Step runs with its config directory as `HOME`. That home links to each entry of yours, such as `~/.gitconfig` and `~/.ssh`, except `~/.gemini` and `~/.agents`, and except one the Step writes itself, such as `~/kitman-skills` for the Kit skills its Agent does not list: the Step gets the Run's Kit setup in those, not your skills, plugins, MCP servers or rules. It gets a copy of the onboarding `agy` records, so it skips the first-run setup, and settings that trust the worktree, run commands outside Antigravity's own terminal sandbox and never wait for a person to review a plan. Its Transcript and tokens come from the conversation's `transcript_full.jsonl`. When an attempt fails, the Runner keeps the conversation `agy` resumes once no process of the attempt runs: its database with its WAL, `conversation_summaries.db` and the conversation's `brain` directory, leaving out any file there over 1 MiB, such as a command's whole output. The retried attempt resumes it with `--conversation`, unless the Step starts again because Antigravity stayed in its error state. A checkpoint taken while `agy` runs, such as one before the Step parks on a Question, keeps the conversation kept before it, and so does a failed attempt whose conversation the Runner cannot keep: one that `agy` or a process it started outlived the attempt, one too large to keep, or one whose `brain` directory holds more than 8,192 entries, directories included, or cannot be read whole. An attempt with no conversation kept starts a new one.

### Default Harness

A Pi Step does not load the skills, extensions, MCP servers or `AGENTS.md` in `~/.pi/agent`, or a repository's `.pi` files: it uses your Pi login, a copy of your model lists, your default model, per-model thinking levels and `httpProxy`, and the Kit setup of its Run. A Step in the `docker` sandbox gets none of your Pi files, only the Kit setup. A `host` or `srt` Step can read that `httpProxy` in its copy, and a `host` Step can read `~/.pi/agent/settings.json` itself, so do not put a password there that the agent should not have.

The Step's copy of your login leaves out a Claude subscription, which only Claude Code may use, and keeps an Anthropic API key. It has no OAuth refresh tokens, and a sandboxed agent cannot read `~/.pi/agent/auth.json`. Before each attempt, and every minute while it runs, the Runner refreshes any token with under 15 minutes left, using your own `pi` under its usual lock, and updates the Step's copy, so a Step can run longer than its token lasts. A sandboxed agent cannot write that copy. A token that lasts under 15 minutes is renewed every minute. If a renewal fails, the Runner logs `harness_login_near_expiry` with the login's provider and tries again a minute later. A Step can fail once its token has under 5 minutes left, because Pi then tries to renew the Step's copy itself and cannot, so the token may not have expired yet when you look. That leaves the Runner about 10 minutes to renew it, and a token that lasts under 5 minutes cannot run a Step at all. If your login was revoked, log in again with `pi`, then retry the Step.

The Runner renews every OAuth login in `~/.pi/agent/auth.json` but a Claude subscription, not only the one a Step uses, so the warning can name a login that Step does not need. Once a token has expired, each Step tries it less often, down to once an hour. Remove a login you no longer use with `/logout` in `pi`.

A Pi agent can write its own session file, so the Runner limits what it takes from one. The Transcript leaves out a session line of 8 MiB or more, and the Runner logs `runner_transcript_line_passed_over` the first time. A tool call shows up to 200,000 characters of its arguments, and a longer value in them shows as a note of its length. The Runner stops reading a session while 16 MiB of its Transcript is unsent, and reads on once Kitman takes it. A session that gzips to more than 32 MiB, well above real ones, keeps its last checkpoint, and the Runner logs `runner_session_unread`.

An Agent that names no Harness or model, which includes the shipped ones, is routed by its role over the Harnesses and models your Workspace enables. By default Gemini Neon plans, Claude Opus designs, builds, releases and reviews plans, and Claude Sonnet reviews code, each falling back to other models; no review goes to a Google model unless an override names one, and design work waits for a flagship model instead of taking a cheaper one. `kitman routing` prints each role's whole order, and an admin changes it under **Settings → Model routing**.

Kitman routes no Step to a provider that trains on what it is sent until a Workspace admin accepts its terms, whatever names it: an override, a custom model or an Agent. The Google AI Ultra plan in OpenCode is one, because Google logs prompts, code, tool calls and responses to improve its models, including through human review. `kitman routing` lists each such provider, its terms and whether your Workspace accepts it, and marks the choices left out as not accepted.

The claiming Runner's default Harness runs a Step whose choice names no Harness, or one for which the Workspace leaves no model, except design work, and reviews left with only Google models, which then fail. The default is the one chosen for the Runner, else the first of Pi, Claude Code, Codex and Antigravity the Runner offers. Choose it under **Agents → Runners** with **Default Harness**: the owner chooses for a personal Runner, a Workspace admin for any other. An Agent that names a Harness runs only on Runners that offer it.

## Scope and scheduling boundaries

Every runner has one normalized ownership shape: workspace-wide (`all` Teams), workspace-selected (only its explicit Team grants), Team-owned, or personal (one owner user). The runner's effective Team access is only an access filter. It never creates AgentIdentity authority, capabilities, or a lease.

People reach Teams through Workspace membership: every member of a Workspace can see its Teams and start Runs in them. A Runner's Team access decides only which Runs it may serve.

A Run without a Team can be served only by a Runner that serves the whole Workspace, or by its requester's personal Runner. A Runner limited to selected Teams, or owned by one Team, never takes it. When no such Runner is online, the Run's Delivery Owner hears in their Inbox that it is waiting for one.

Workspace operators may register, re-scope, and manage selected-Team grants. Personal foreground execution is owner-only: the owner selects one personal runner and the server snapshots the exact target. Administrators can manage runner health and lifecycle without receiving workload or interactive-session access.

### Your Runner in another Workspace

Your personal Runner belongs to the Workspace you paired it in. To use the same machine for your work in another Workspace you are a member of, attach it there:

```sh
kitman runner attach <workspace-id> --runner <runner-id>
kitman runner attachments --runner <runner-id>
kitman runner detach <workspace-id> --runner <runner-id>
```

Run these from the Runner's own Workspace. Only you can attach your Runner; you or an admin of its own Workspace can detach it. It stays one Runner, with its identity, Team access and slots: in an attached Workspace it serves only the Runs you start there, in no Team or a Team you can read, and its slots are shared across every Workspace it serves. Another member's Runs there never run on it. Once you detach it, leave that Workspace or remove the Runner, it takes no more work there, and the work it holds there goes back on offer for another Runner.

Team members do not need the operator inventory to choose their own foreground runner. The owner-scoped foreground-candidate read returns only personal runners owned by the authenticated human/delegating actor whose bound AgentIdentity is active in that Team's Workspace; admission still revalidates every gate.

Use the Runners page to answer why a Step is not being picked up. Start with the Runner's state (online, offline since its last heartbeat, or needs attention with its Runner Problems), visible leases, expired leases, capability compatibility, sandbox backend availability, and recent failure diagnostics.

Recovery should match the failed gate. Fix a Runner's open Runner Problems before retrying work, release or wait out expired leases, update missing capabilities or labels, and keep sandbox policy fail-closed when requirements are unavailable.

Foreground work never silently enters the background pool. Offline, busy, unhealthy, drained, or stale personal runners leave the Run waiting with `waiting_for_personal_runner`. The owner may explicitly convert waiting work to background only after the server rechecks eligibility and confirms that no lease is active; the conversion is audited and idempotent.

Browser state should expose summaries and safe diagnostics only. Do not surface secrets, raw logs, private credentials, or source snapshots in operator views.

An owner may see a bounded Herdr interaction status/reference for a foreground run. Runner-management views show health, ownership, effective Team access, and safe diagnostics only; they never show herdr-core sessions, terminal identifiers, transcripts, terminal output, worktree paths, or connection details.

### Embedders

Runners compute embeddings locally or through their own OpenAI-compatible `/v1/embeddings` endpoint. Set `KITMAN_RUNNER_EMBEDDERS_FILE` to a JSON file listing your embedder entries (with `label`, `endpoint`, `model`, `revision`, `maxInputs`, and optional `apiKeyEnv`). Set `KITMAN_RUNNER_EMBEDDING_CONCURRENCY` to control how many embedding units run at once (default `1`). Embedding Work Units take no Run capacity slot (`io`, `compute`, or `exclusive`).

Inspect each replica's reported embedders, routes, dimensions, and availability with `kitman runner embedders <runner>` or under **Embedders** on the Runner's page. See [Finding related work](/docs/finding-related-work) for configuration examples, privacy routes, blue/green switching, failures, and offline behavior.

## Flight deck admission evidence

The Flight Deck separates runner **readiness** from WorkUnit **claimability**. A healthy heartbeat or accepting replica is not enough to claim work: the runner also needs a current signed profile, artifact/certification evidence, canonical preflight acceptance, environment snapshot, and current lease fence.

Environment diagnostics show the selected backend posture, materialization mode, cache hit/miss evidence, and safe blocker codes without exposing checkout paths or command output. Quota evidence is authoritative only when it is fresh and provider-backed; unknown or stale quota is never rendered as available. Cleanup remains unknown or blocked until the runner can account for owned resources.

Enrollment, key rotation, revocation, drain, update, and rollback controls show their safe lifecycle posture and disabled reason. Updates and rollbacks must use exact certified digests and new fenced replicas; existing run snapshots are never changed in place.
