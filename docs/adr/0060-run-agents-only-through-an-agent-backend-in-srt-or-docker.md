# Run agents only through an Agent Backend, sandboxed by srt or docker

- Status: Accepted
- Amended by: [ADR-0125](0125-run-every-run-in-a-microvm-of-its-own.md) (a fourth SandboxBackend, `vm`)
- Amended by: [ADR-0088](0088-keep-a-steps-agent-to-its-own-credential.md) (a personal Runner uses `srt` unless set otherwise, for its agents and its checks)
- Date: 2026-10-12
- Supersedes: [ADR-0010](0010-use-kit-backed-agent-environments-and-user-hosted-sandboxes.md) where `secure-exec` is the first verified sandbox backend, and the SandboxBackend set of `just-bash`, `secure-exec`, `docker`, `k8s-agent-sandbox` and trusted runner profiles

## Context

herdr runs every agent Step: the Harness runs in a terminal pane, where people can watch and steer it. The `LoopStepRuntime` seam in front of it accepts a sandbox, but nothing sets one:

- The `just-bash` backend sets `/bin/bash` as the pane's shell, and advertises no filesystem or network isolation.
- The docker session wrapper was deleted with the old Herdr runner loop and never wired back in.
- As a result, personal Runners run agents on the host, and shared Runners fail every agent Step with `sandbox_required`.

The `just-bash` package and `secure-exec` cannot fill that gap. just-bash interprets bash with its own TypeScript commands, and secure-exec runs JavaScript in a virtualized runtime. Neither can start a Harness binary, git, or a project's toolchain.

Other agent paths exist only as types and tests: `k8s-agent-sandbox`, the Pi just-bash fast lane (which would have run Pi in-process, outside herdr), agent runtime kinds, and Code Mode and package Step capabilities.

## Decision

- Agent work runs only through the **Agent Backend** port. The port runs one StepAttempt's Harness inside a SandboxBackend and observes it until the agent submits its Output or stops.
  - The request carries the resolved SandboxBackend and AgentSandboxPolicy.
  - A backend advertises the SandboxBackends it can enforce and refuses a StepAttempt whose sandbox it cannot enforce.
  - herdr is the only Agent Backend. `LoopStepRuntime` becomes this port.
- **The herdr session.** Each Run is a herdr workspace, and each of its agent StepAttempts is a tab in it.
  - A personal Runner uses its owner's default herdr session, so the owner finds every Run's agents beside their own work and can watch or steer them there. The Runner starts the default session when it is not running. It never stops that session, and touches only the workspaces and tabs it made.
  - A shared Runner keeps a named session of its own, which it starts and stops.
- There are three SandboxBackends:
  - `host`: no sandbox. Only a personal Runner runs agents on `host`.
  - `srt`: Anthropic's Sandbox Runtime, pinned to one version. It uses bubblewrap on Linux and Seatbelt on macOS. The pane runs `srt --settings <policy> -- <harness>`, so the Harness and the machine's own toolchain run inside it, writing only to the StepAttempt's workspace and the Harness's config directory.
  - `docker`: one container per StepAttempt, from the Runner's image pinned by digest, with the workspace mounted, set as the pane's shell.
- **Choosing the backend.**
  - A personal Runner uses `host` unless it is configured otherwise.
  - A shared Runner uses `docker` when it has an image, else `srt`, and never runs an agent on `host`.
  - An Agent may require `docker`. Only Runners that have it take that Agent's Steps.
- **Network.** In `srt` and `docker` the network is closed except to the Kitman API, the Harness's model provider, package registries, and the repository's git host. An Agent widens it with more hosts, or opens it; the shipped researcher Agent opens it, because it browses. Both backends enforce the list through the same egress proxy.
- **Environment.** The sandbox's environment holds only the StepAttempt's credential, the Harness's configuration, and the Secrets the Step names ([ADR-0061](0061-keep-secrets-in-kitman-under-an-envelope-keyring.md)).
- **Deleted:**
  - the `just-bash` backend and `KITMAN_RUNNER_JUST_BASH_BIN`;
  - `secure-exec`, `k8s-agent-sandbox` and `trusted_runner_profile` from the SandboxBackend and Runner capability types;
  - the Pi just-bash fast lane;
  - agent runtime kinds, and the Code Mode and package Step capabilities.

  Code Mode keeps `secure-exec` privately for its scripts, inside the MCP server.

## Consequences

- Shared Runners can run agents, each in a real sandbox.
- A Linux Runner that offers `srt` needs `bubblewrap`, `socat` and `ripgrep`, and must allow unprivileged user namespaces.
- `srt` is a research preview. It is pinned, and an upgrade is a deliberate change.
- `srt` sets no CPU or memory limits. A Step that needs limits, services, or its own image requires `docker`.
- A second Agent Backend implements the same port and honours the same SandboxBackends and policy.

## Not doing

- Kubernetes pod sandboxes.
- `just-bash` or `secure-exec` as SandboxBackends.
- Images per Project, or Dev Container support; those belong to DevelopmentEnvironment.
- Running agents outside an Agent Backend, including in-process agent frameworks.
