# ADR-0032: Separate AgentRunner ownership, Project access, and execution routing

## Status

Accepted. Amended by [ADR-0053](0053-manage-tasks-in-teams-with-triage.md): Project access is Workspace membership, not ProjectTeam membership, and a Runner that serves the whole Workspace also runs Runs without a Project. Amended by [ADR-0068](0068-let-owners-manage-their-personal-runners.md): a personal Runner also has `all` or `selected` Project access, which its owner manages.

## Date

2026-07-12

## Context

`AgentRunner` is a Workspace-bound logical runtime installation or fleet. The
existing registry and RunnerReplica lease protocol already provide the
canonical control-plane and fencing boundary, but they do not distinguish who
owns a runner from which Projects may route work to it or who may authorize
the work. That ambiguity makes it possible for a shared runner registration,
runner labels, or a management permission to be mistaken for Project access or
AgentIdentity authority.

Foreground work also needs a durable promise to remain on one developer's
interactive runner. It must not silently enter the background pool when the
developer's runner is unavailable. Herdr is an execution backend that may
provide interactive observability; it is not an authorization principal,
scheduler, or canonical runtime-state store.

## Decision

Extend the existing `agent_runners` registry with one immutable-shape
ownership discriminant:

- `workspace` ownership is either `all` Projects in the Workspace or
  `selected` Projects represented by normalized `AgentRunnerProjectGrant`
  rows;
- `project` ownership is restricted to its owning Project;
- `personal` ownership is bound to one Workspace user.

Persist selected Project grants in a separate constraint-backed table. All
runner, grant, Project, AgentIdentity, and owner references must remain inside
one Workspace. Existing runners migrate to `workspace` plus `all`, without
changing their AgentIdentity memberships or capability grants. Omitted scope
in the current registration contract has the same compatibility default, and
responses expose normalized scope explicitly.

Runner access is only a routing gate. The bound `AgentIdentity` retains an
independent ProjectTeam and capability intersection. A personal runner is
eligible only when the authenticated scheduling actor is its owner or a
durable delegation attributable to that owner, the owner can access the
target Project, the bound AgentIdentity has explicit authority for that
Project and operation, and the normal runner/replica requirements pass.
Workspace administrators may manage a personal runner's lifecycle and health
but may not schedule work on it or inspect its interactive session merely by
being administrators.

Execution routing is immutable intent on canonical AgentRun/LoopStep Work Unit
admission snapshots:

- `background` considers all eligible runners without ownership-scope
  priority;
- `foreground` records the requesting human, one exact personal runner, and
  observable interaction, and can only be claimed by that runner;
- unavailable foreground work remains visibly waiting rather than falling
  back; conversion to background is an explicit, audited new routing
  revision after admission is re-run and no active lease exists.

Discovery is advisory. Listing, diagnostics, admission, and the atomic claim
transaction use the same fail-closed eligibility model, and claim-time
revalidation re-reads mutable grants, memberships, AgentIdentity authority,
health, drain state, capacity, and routing target while retaining the existing
lease ID/attempt/fencing tuple. Heartbeats, labels, capabilities, Project IDs,
and Herdr output cannot change ownership, grants, routing, or authority.

Herdr may return only a bounded opaque interaction reference plus its backend
kind. Socket paths, pane/tab/workspace identifiers, transcripts, local paths,
credentials, and terminal output remain runner-local.

The canonical AgentRun projection includes that safe reference only for the
authenticated personal owner of the foreground routing intent. Other Project
readers and Workspace runner operators receive health, routing mode, and
waiting state without an interaction reference or session-resolution path.

## Alternatives Considered

### Use labels or heartbeat payloads as scope

Rejected. Runner-provided labels, capabilities, heartbeats, and Project IDs are
untrusted runtime observations and can only narrow technical matching. They
cannot broaden a server-owned access or authorization decision.

### Duplicate one runner registration per Project

Rejected. A shared Workspace runner must be one logical AgentRunner with
selected Project grants. Duplicating registrations loses fleet identity,
complicates RunnerReplica health, and creates inconsistent credential and
lease ownership.

### Inherit the scheduling human's authority for the AgentIdentity

Rejected. `AgentIdentity` is the authorization and audit principal. Human
access, delegation, runner access, ProjectTeam membership, and capability
grants remain separate gates.

### Make Herdr the scheduler or ownership boundary

Rejected. Herdr is an interchangeable backend. Canonical scheduling, waits,
leases, fencing, audit, and safe interaction references belong to Kitman
control-plane state and application services.

### Route foreground work to a background runner when the target is unavailable

Rejected. That would violate the user's observable-interactive intent. The
only allowed change is an explicit, attributable foreground-to-background
conversion that creates new routing intent and re-runs admission.

## Consequences

- The registry gains normalized ownership fields and a selected-Project grant
  relation, with database checks and same-Workspace foreign-key validation.
- Public operations, SDK, MCP/Code Mode, CLI, and web surfaces must consume
  the same application services rather than reimplementing scope logic.
- Diagnostics can expose stable safe reason codes, but foreign Project and
  personal-runner data remains undisclosed.
- Existing registrations keep workspace-wide routing posture while their
  identity authority remains unchanged.
- Personal-runner operations require separate management and scheduling
  permissions, and interactive references require owner-only resolution.
- A later implementation may add a concrete interactive backend adapter, but
  it must conform to the safe opaque-reference contract and cannot expand the
  authorization model.
