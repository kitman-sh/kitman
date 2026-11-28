# Orchestrate work and let trackers own issues

- Status: Accepted; partly superseded by [ADR-0053](0053-manage-tasks-in-teams-with-triage.md), which makes Kitman where Tasks live and removes Work Sources and tracker sync, by [ADR-0055](0055-replace-the-board-with-a-personal-inbox.md), which replaces the Board with a personal Inbox of Notifications, and by [ADR-0057](0057-choose-default-loops-by-task-type.md), which brings back default Loops through Task Types
- Date: 2026-10-08
- Supersedes: ADR-0023; ADR-0044 where TaskProfile selects a default Loop; ADR-0008 and ADR-0009 where they make Kitman the authoritative home of issues
- Amends: ADR-0033, ADR-0046 (its retained vocabulary loses Inbox and Source)

## Context

Kitman has been building an issue tracker: Tasks with placements, views, profiles, Project Boards, keys, tags and relations. The teams Kitman is for already have one, in Linear, GitLab or GitHub, and will not move their issues to a second. Competing with Linear spends effort where Kitman is unlikely to win.

What nobody else does well is the part around the issue: running agent work end to end, showing what it is doing, proving what it produced, and authoring, reusing and sharing the workflows that do it. Collie, a smaller tool built on the same ideas and the same Effect foundation, is more usable at exactly that part today, because it treats the issue as where work comes from and puts everything into the work itself.

## Decision

- Kitman is a work orchestrator. Its core is Runs, the agents doing their Steps, the evidence behind a result, and the Loops people author, reuse and share: agent-driven development, release and monitoring, end to end. Issue tracking is not part of the product.
- A Task is the piece of work Runs are for. It comes from one Work Source: an issue in a tracker connected through a Connection, a ticket a plan wrote, or the words given at launch. The Work Source stays authoritative for the Task's title, description, acceptance criteria, status and relations. Kitman keeps a synced copy of that content beside what is its own: the Runs, their Sessions, evidence, delivery and audit.
- Kitman writes progress back to the Work Source: the status transitions its Connection is configured to make, a link to the Run, and the ChangeRequest. It does not edit an issue's own content.
- Trackers connect through Connections, and their changes arrive as Events, so a When Clause can start work from a tracker, for example an issue labelled for agents. Linear comes first, then GitLab and GitHub issues.
- A plan stores its spec and tickets in Kitman as records of its Run, never in files or the repository. Run records are indexed for retrieval, so later Runs and agents find them through ContextPacks. The plan offers to file its tickets in the tracker, and filed tickets become Tasks through the same sync.
- TaskDependency remains as build order only: a blocking edge read from a tracker relation or a ticket's `Blocked by` line, which holds a build until its blockers are done and orders a plan's fan-out into waves.
- Which Loop runs is chosen at launch or by a When Clause. What a Run has to prove is its Outcome.
- The Board replaces Today Projection, the Inbox and the Project Board. It shows one card per Task with its Runs, in Needs you, Waiting on you, Working and Finished, and is derived from canonical state each time it is read. Inbox and Source leave the product vocabulary ADR-0046 kept.
- Retired with a hard cutover (prelaunch, as ADR-0037 allows): Project Board, TaskPlacement, TaskView, TaskRelation, Task Tag, TaskProfile, TaskLoopSetting, TaskExecutionEligibility, and creating or editing issues in Kitman as a product surface.
- Kept: Workspaces, Projects, Teams and their access rules, Kits and AgentEnvironment sync, Runners and Work Units, code-host delivery, Memory, Decisions, ContextPacks, Schedules, Events and Connections.

## Consequences

- Kitman's own work moves to its tracker. Dogfooding means Kitman orchestrating issues from that tracker.
- Existing Task rows are not migrated. Prelaunch data is reseeded from the tracker.
- Board, placement, view and profile code, routes and UI are deleted rather than kept beside the new model.
- Teams without a tracker can still run work, from a plan or from the words given at launch.
- A Connection's health becomes part of whether work can start, and the Board says when a Work Source is out of sync.

## Not doing

- Editing an issue's own title, description or relations from Kitman after the issue exists.
- Boards, sprints, cycles, estimates or roadmaps.
- Keeping native issue tracking as a second mode beside synced Tasks.
