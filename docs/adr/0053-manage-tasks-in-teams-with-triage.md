# Manage Tasks in Teams with Triage

- Status: Accepted; amended by [ADR-0057](0057-choose-default-loops-by-task-type.md) (Task Types choose default Loops, and agent pickup starts them) and [ADR-0076](0076-let-the-workspace-or-a-team-own-work-context-and-keep-private-work-to-its-members.md) (a Team can be private), and by [ADR-0108](0108-give-each-loop-its-own-intent-keep-alignment-out-of-display-state-and-let-only-stated-rules-block-a-build.md) (a follow-up Task a Run files for its own Task does not land in Triage)
- Date: 2026-10-12
- Supersedes: ADR-0049 where it makes trackers authoritative for issues, removes issue tracking from the product, keeps Work Sources and the Linear Connection's issue sync, and rules out boards and roadmaps
- Amends: ADR-0032 (Project access is Workspace membership, and a Runner that serves the whole Workspace runs Runs without a Project), ADR-0037 (this cutover migrates existing Task rows instead of reseeding them)

## Context

ADR-0049 made Kitman an orchestrator of issues held in other trackers. One Board of Runs per Workspace became the only view of work. That does not fit how companies are organised. Work belongs to teams, and each team has its own intake, its own process and its own priorities. Agent-driven work also needs a home where a plan's tickets, Runs and their evidence meet the Task they serve.

Linear's model fits: issues are owned by teams, each team has a workflow whose states fall into fixed categories, each team has a Triage inbox, and initiatives span teams. Kitman's earlier tracker did not follow it. It had global statuses, placements, views and profiles, and that was heavier than the job needs. Kitman also had two overlapping group concepts: a functional Team for Kit defaults, and a ProjectTeam that gated Project access.

We do not yet know how companies will organise themselves in Kitman. So the model holds only the structure work needs, and no permissions, roles or link rules that guess at it.

## Decision

- **Kitman is where Tasks live.** A Task's title, description, Acceptance Criteria, Workflow State, Priority, Outcome, assignee, Labels, relations and planning belong to Kitman. Its Runs, evidence and delivery belong to it as well.
  - Kitman does not sync Tasks with external trackers. The Linear Connection's issue sync, its webhooks and its write-back are removed, and Work Source leaves the vocabulary.
  - A plan files its tickets as Tasks. Launching from words creates a Task. Events may create Tasks.
- **There is one Team concept.** The Better Auth team that was a ProjectTeam becomes the Team.
  - A Team owns its Tasks, a key, Workflow States, Triage and default Kits.
  - Every Workspace member sees every Team and its Tasks, can change its settings, and can join or leave it. There are no private Teams and no Team roles.
- **Projects are open to the Workspace.** Every Workspace member sees every Project. ProjectTeam, ProjectTeamMembership and ProjectTeamGrant are retired, and Projects are not linked to Teams.
- **Neither a Task nor its Runs need a Project.** A Task may name any Project. A Run has a Project only when it works in one of that Project's repositories, and Loops without one resolve from the Workspace.
- **Each Team has its own workflow.** Its Workflow States are ordered within fixed categories: triage, backlog, unstarted, started, completed, canceled and duplicate. The Team adds, renames, reorders and removes states freely, and one state is the default for new Tasks.
  - A Team maps milestones (a Run started or failed, a ChangeRequest opened or merged) to the states they move its Tasks to. ChangeRequest milestones count for any ChangeRequest associated with the Task, whether a Run or a person opened it. This mapping replaces tracker write-back.
- **Triage is per Team.**
  - Routing: while Triage is enabled, a Task lands there when a non-member created it, when an Event or an unattended Run created it, when a non-member moved it in while it was open, or when it was created from the Triage view. A Task filed held from pickup, as `createTasks` does with `hold`, does not land there: it goes to the Team's first backlog state with agent pickup off.
  - Actions: accept, decline, mark as duplicate, snooze and move to another Team.
  - Triage Responsibility assigns each incoming Task round-robin across chosen members.
  - Triage Rules run in order and may move a Task to another Team, whose rules then run. No Team's rules run twice for one intake.
- **A TaskKey is a Team's key plus a number in that Team.** It changes when the Task moves or when the Team's key changes. Every previous key keeps resolving in URLs, search, branch names and ChangeRequest markers.
- **Moving a Task to another Team** gives it a new key, and maps its state to the destination's first state of the same category, or the destination's default when there is none. An open Task moved in by a non-member goes to the destination's Triage when the destination has it enabled. Everything else stays.
- **Relations:** `blocks` (a TaskDependency, never cyclic), `related` and `duplicate`. Each Task has at most one parent, the parent chain is never cyclic, and a sub-task may belong to another Team.
- **Labels** are shared by the whole Workspace.
- **Initiatives and Saved Views:**
  - An Initiative with ordered Milestones covers both Linear's projects and its initiatives, in a single level. A separate concept is needed because Project already names Kitman's repository and context boundary.
  - A Saved View stores a typed query (filter, grouping, ordering, and a list or board layout) for one person, one Team or the Workspace.
- **Handing a Task to agents means starting a Run for it.** That happens from the Task, or through a When Clause on a Task Event: created, state changed, labelled, assigned, entered Triage or left Triage. Tasks have no agent assignee, so ADR-0033 stands.
- **Migration is part of the cutover.**
  - Each existing ProjectTeam becomes a Team. It keeps its members, gets a key derived from its name and the default workflow, and has Triage enabled.
  - Each existing Task joins its Project's former ProjectTeam and gets a new number there. Its old key is kept as a previous key. Its Workflow State is mapped from its synced status name, and its labels become Labels.
  - Work Source columns and sync state are dropped, and Linear Connections are removed.

## Consequences

- Kitman takes on the job of a tracker for the companies that use it. A company on Linear moves its work into Kitman; there is no live sync to fall back on.
- Every Project-scoped access check becomes a Workspace membership check.
- Orchestration accepts Runs without a Project: Runner selection, live delivery, ContextPacks and Event admission work at the Workspace level when a Run has none.
- Branch and ChangeRequest association resolve TaskKeys through each Task's previous keys.

## Not doing

- Private Teams, Team roles, Team-scoped Labels and label groups, and rules about which Projects a Team may use. Add them when a company needs them.
- Cycles, estimates, sub-teams, SLAs, auto-close and auto-archive, triage suggestions, notify-only Triage Responsibility, and Initiative updates or health.
- Syncing with external trackers, or importing from them beyond migrating the rows Kitman already holds.
- An agent assignee on Tasks.
- Bringing back global statuses, TaskPlacement, TaskProfile or TaskView.
