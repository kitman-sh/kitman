# Let owners attach their personal Runner to other Workspaces

- Status: Accepted
- Date: 2026-11-09
- Amends: [ADR-0032](0032-separate-agentrunner-ownership-access-and-execution-routing.md) (a Runner's references stay in one Workspace) and [ADR-0068](0068-let-owners-manage-their-personal-runners.md)

## Context

A personal Runner belongs to the Workspace it was paired in. A person who is a member of two Workspaces could only use one machine in one of them: discovery, claims and every lease check compared the work's Workspace with the Runner's, and `work_units` required its lease replica to be in the Work Unit's Workspace. Pairing the machine again would register a second Runner with its own identity and slots, so two Workspaces' work could overrun one machine.

## Decision

- **An owner attaches their personal Runner to another Workspace.** A `runner_workspace_attachments` row names the Runner and the Workspace. Only the Runner's owner attaches it, and only to a Workspace they are a member of; the owner or an admin of the Runner's own Workspace detaches it. Shared and Team Runners are not attached.
- **The Runner stays one Runner.** Its Workspace, identity, credential, ownership, Team access and grants do not change. Its replicas' slots count leases in every Workspace it serves, so capacity is shared.
- **In an attached Workspace it serves only its owner's Runs.** It takes a Run its owner requested, in no Team or in a Team the owner can read there, not a private Team they are not a member of. Another member's Run there never runs on it, as they cannot select it. Its Team access mode and grants apply only in its own Workspace.
- **The attachment holds only while the owner is a member there.** Discovery and admission diagnostics read it with the owner's membership. Claims, a claim retried for the lease it holds, every lease check, a Step's credential and the worker's lease sweep read the attachment, the membership, the Run's requester and the Team in the statement that uses them, never a list read beforehand.
- **Revoking it ends the leases it holds there.** Detaching locks the Runner's replicas, as a claim does, so no claim waiting on a slot leases there after it, and then takes back its leases there at once. A lease there whose owner left the Workspace, or can no longer read the Team, is refused from its next call, and the worker's sweep takes it back as it does one that ran out.
- **A lease replica may be in another Workspace.** `work_units.lease_runner_replica_id` references `runner_replicas.id` alone.
- Attaching and detaching are audited in both Workspaces and wake the Runner, so it claims at once.

## Consequences

- One machine serves its owner in several Workspaces without a duplicate registration.
- An admin of an attached Workspace does not manage the Runner, and does not see it in that Workspace's Runner list.
- A dev version still runs only on a personal Runner of the Workspace it was deployed in.
