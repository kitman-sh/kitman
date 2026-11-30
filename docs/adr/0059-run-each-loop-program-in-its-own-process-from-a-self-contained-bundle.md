# Run each Loop program in its own process from a self-contained bundle

- Status: Accepted
- Amended by: [0077](0077-split-the-runner-rpc-into-replica-journal-and-capability-groups.md) (what the versioned protocol covers and how it may change) and [ADR-0104](0104-run-a-loop-an-agent-wrote-inside-the-run-that-made-it.md) (which programs run in a sandbox, that the program of a Loop an agent wrote holds no Secret value, and the launch record that comes before some programs start)
- Date: 2026-10-12
- Supersedes: [ADR-0050](0050-run-loops-as-effect-programs-on-runners.md) where a RunnerReplica imports a Loop module into its own process and serves the SDK and its Effect version to it

## Context

A RunnerReplica imports each Loop bundle into its own process to run or check it. The Loop's code shares memory with the Runner's credential, which can claim any work the Runner may take, and with every other Run on the replica. Loops are about to get any npm dependency and the Secrets they declare ([ADR-0061](0061-keep-secrets-in-kitman-under-an-envelope-keyring.md)), so one Run could read another Run's Secrets or act with the Runner's credential.

A bundle also leaves the SDK and Effect for the Runner to provide. A Run pinned to a bundle therefore depends on whichever Runner version replays it, and a Run can wait for weeks.

## Decision

- A Package's bundle is self-contained: it includes the SDK, Effect and every dependency. Its entry is the SDK's program host, which runs one of the Package's Loops on Effect Workflow, given a Loop id and a lease.
- For each orchestration Work Unit, the RunnerReplica starts the bundle as a child process with `bun`. It passes the lease, a credential scoped to that lease, and the Secrets the Loop declares. The program connects to Kitman over the fenced Runner RPC with that credential, writes its own journal and asks for its own Steps. The control plane refuses any call outside the lease.
- The RunnerReplica supervises the process. It stops the process when the lease is revoked, settled or canceled, or when renewal fails. It releases the lease when the process exits without settling.
- The contract between a bundle and Kitman is the versioned Runner RPC protocol. Each bundle records the protocol version it speaks. Kitman keeps serving a version for as long as a Run is pinned to a bundle that speaks it.
- The program process is not sandboxed. A Loop may reach any network and use any Secret it declares. The process boundary and the lease-scoped credential protect the Runner and the other Runs on it.

## Consequences

- A Run keeps working across Runner upgrades, because its bundle carries the code it was built with.
- The Runner's credential never reaches Loop code, and a Run's Secrets live only in its own process.
- Every resume starts a process and opens a connection. That costs tens of milliseconds with Bun, against a Run's waits measured in minutes.
- Bundles grow by the size of the SDK and Effect. Each is stored once per digest.
- The Runner RPC protocol must stay backward compatible while old bundles have Runs pinned to them.

## Not doing

- Running Loop programs inside `srt` or `docker`. Add it when a shared Runner needs it.
- Proxying the program's RPC through the Runner process.
- Running programs in worker threads of the Runner process.
