# Run every Run in a microVM of its own

- Status: Accepted
- Date: 2026-12-23
- Amends: [ADR-0060](0060-run-agents-only-through-an-agent-backend-in-srt-or-docker.md) (a fourth SandboxBackend, `vm`, which later replaces `srt` and `docker` for Linux projects), [ADR-0090](0090-give-a-step-secret-references-and-swap-the-values-outside-its-sandbox.md) and [ADR-0094](0094-swap-a-docker-steps-secret-references-in-the-runners-proxy.md) (in `vm`, references are swapped by Egress and bound to one Environment; a subscription login is never a reference), [ADR-0112](0112-describe-a-repository-to-kitman-with-define-repository.md) (what `sandbox` holds)

## Context

A Runner works only on a machine someone has prepared: the project's toolchain, bubblewrap or a Docker image, and every Harness installed and logged in. `srt` hides files but shares the machine's kernel, ports and Docker; `docker` shares the kernel and gives a project no Docker of its own. Checks run where the agent's changes can reach them, and what a Step may reach is the sum of several lists that can only grow.

smolvm 1.45.0 was measured on 2026-12-22: a VM starts from a snapshot in 1.5 to 3.4 s, Docker runs inside it, its Steps outlive a restart of its server, and its mediated egress names the VM behind every connection.

## Decision

- **An Environment is one microVM** for a Run, or for one set of checks. A Run's agent Steps use it one after another; a Step that starts while it is busy gets a fresh one from the snapshot, with the Run's checkout. The Harness runs inside it, unmodified and with all its own tools. The SandboxBackend is called `vm`. A Runner setting chooses it, for checks alone or for agents too, and it is off until the comparison below passes.
- **Three programs, three lifetimes.** The Runner restarts at each update. The Engine (smolvm, one pinned version, checked by hash) and Egress are services of their own, so a Runner's restart cuts off no work, download or model answer. An update of either waits until no Environment runs.
- **The wall is outside the Harness.** Everything out is refused unless it is listed, and Egress looks up the name and connects itself. A Harness update can therefore not widen what an agent may do. There is no open network in `vm`: an Agent that asks for one gets its own hosts, and its Run says so once.
- **Allowed adds up, blocked wins.** A Workspace, a Team, a repository and a Run can each allow an address. A Workspace or Team can block one, and nothing below opens it. An agent may ask; only a person approves, and chooses the level.
- **No key in the VM.** An API key and Kitman's own access are references, bound to that Environment, which Egress swaps for their values.
- **A Loop program holds its own credential as a value.** On a shared Runner set to `vm`, each program runs in an Environment of its own, and its credential for Kitman is no reference: it travels inside the WebSocket to Kitman and not in an HTTP header, so Egress cannot swap it. It is good for this one Work Unit only, no agent runs beside it, and Egress passes that connection on undecrypted. The program opens the connection again when it is lost.
- **A subscription login is the exception for agents.** Its maker forbids Kitman to handle it, so the owner's own login is mounted into the owner's own Runs. It is never swapped, renewed, uploaded or part of a snapshot. Teams use API keys.
- **Checks never run where the agent worked.** They run in a new Environment, from the base branch's snapshot and check definitions plus the pushed commit.
- **Snapshots come from the base branch only**, and are never shared between repositories or Workspaces.
- **It becomes the default only after a comparison** of the same real Tasks in both setups. Go back if checks take more than 1.3 times as long, results differ without a reason, or more than one Environment in 200 Runs is lost. The comparison is 10 Tasks, each built once in each setup, and passes if at most one fewer is finished in `vm`.

## Consequences

- A Linux project needs nothing on the machine but KVM and `kitman`. Without KVM a Runner says `no_kvm`, and can only hold a deploy Runner.
- The kernel decides who may open `/dev/kvm` again at every VM start and stop, so access is proven by starting and stopping a VM and opening it once more, not by reading its mode.
- Data can still leave to an address that is listed, so the list is short.
- A project's code can read a subscription login. Its owner accepts that when adding it.
- A Secret that travels outside an HTTP header cannot be used in `vm`; Kitman refuses it by name. A program's own credential, above, is no Secret.
- A shared Runner set to `vm` keeps one Environment started for its next program, which takes up to 1 GiB. It gives way to any other work, and to an update of the Engine or Egress.
- macOS projects keep `srt` on a Mac, which is weaker, and Kitman says so. Environments on a Mac are not built yet, so Linux projects there stay in `srt` too.

## Rejected alternatives

- **Live copies of a working Environment for parallel Steps.** A copy carries running programs, and its source cannot be paused while a copy lives.
- **The smolvm SDK in the Runner's process.** Its first copy after a restart fails, and VMs would share the Runner's lifetime.
- **Egress inside the Runner.** Every update would cut running downloads and model answers.
- **Replacing a Harness's own tools with Kitman's.** Each Harness update could bring a tool Kitman does not know.
- **Keeping microsandbox beside smolvm.** It passed the same first tests and is the way out if smolvm stops, but two Engines are twice the suite.
