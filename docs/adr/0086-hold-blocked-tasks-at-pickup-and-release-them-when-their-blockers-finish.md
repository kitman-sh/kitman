# Hold blocked Tasks at pickup, and release them when their blockers finish

- Status: Accepted
- Date: 2026-11-06
- Amends: ADR-0057 (agent pickup also fires when a held Task's last blocker finishes, and Performance joins the Task Types) and ADR-0009 (a dependency is satisfied only by a completed blocker; a start can override it, and nothing is waived)

## Context

`blocks` edges said a Task should wait, but nothing checked them. Pickup fired only when a Task entered a pickup state, so a Task with open blockers started at once, and a blocker finishing started nothing. Work could not chain itself: a Hillclimb could not follow a renovation unless someone was watching.

## Decision

- **Hold.** Every top-level start of a Run on a Task is refused while the Task has an open blocker: "Start run", When Clauses, Schedules, offers and requested changes as well as pickup. One check in admission does it, whether the start names the Task, or a Loop Input names it by id or key, so no route can miss it. Requested changes make the same check before they record the review, so a refused request leaves nothing to record twice. A Task held at pickup stays in its state and shows what it waits on.
- **What finishes a blocker.** Its Task is in a completed state. A finished Run, an open ChangeRequest, or a Task in review releases nothing. A canceled or duplicate blocker stays open: its dependants wait until someone removes the edge or overrides.
- **Release.** When a Task enters a completed state, or a `blocks` edge from an unfinished blocker is removed, Kitman re-runs pickup for each Task it held that sits in a pickup state with no other open blocker. It is event-driven, through the same launch as pickup, with no polling or sweep.
- **Two blockers finishing together.** Release locks its dependants' rows, in id order, before admitting its Event, and reads their blockers after the lock. The second transaction to get the lock therefore sees the first's commit, so the last blocker always releases.
- **No double start.** Release starts nothing for a Task that left the pickup state, or one with an unsettled Run, Child Runs included. Admission takes the same row lock, so a release sees an override's Run. The other way round, every manual Build start (`runs.start`, an offer taken through `runs.action`, and assigning Build) takes the Task's row lock too and returns the Task's unsettled Build as `reused` unless the start asks `fresh`, so "Start anyway" just after a release returns the released Build instead of starting a second agent. A `fresh` start, or a retry, of a Build that writes the Task's branch is still refused with `task_run_unsettled` while another Build on that Task is unsettled, so one Task never has two Builds writing its branch. Other Loops start beside their unsettled Run, since their starts on one Task differ by what they ask.
- **Owner.** A release has no human mover, so its Run belongs to the Task's assignee, else its human creator. With neither, the Task stays held and its Team gets a Start Notification, or the Workspace's admins if the Team has no members.
- **Override.** A manual start may ask to override: `runs.start`, `runs.action`, `teamTasks.assignLoop`, `teamTasks.createForLoop`, requested changes, the CLI's `--override-blockers` and "Start anyway" in the web app. It applies to that one start. The edge stays and nothing is waived. The Run's trigger and the audit trail (`run.blockers_overridden`) record who overrode and which blockers were open.
- **Who can override.** A person and their delegated agent. Autonomous agents are refused even when no blocker is open; system actors and Runner and Step credentials have no route that takes it. Automatic starts never ask: pickup, release, When Clauses and Schedules. A When Clause or Schedule that hits a blocked Task records why it started nothing.
- **Child Runs are never held.** Plan builds each ticket once its blockers are merged into an integration branch, so a ticket's blockers can be merged there while their Tasks are not done.
- **A change on another plan's branch (KIT-1212).** A plan completes a Task when its change is merged into the plan's own integration branch, so a dependant can be released before its base has that change. The Run waits rather than admission: its first Step asks the forge whether its base contains the merge, and goes on once it does. Only the forge's history answers that, and a Child Run has the same gap though it is never held. The merge that counts is the one that delivered the change, or a later one of a branch that has it: another ChangeRequest naming the blocker, as for its docs, says nothing of the change, so a blocker built anew elsewhere needs its relation removed. A Run that starts from an earlier Run's branch or a commit is held to that commit, and merges its target in once the target has the change. A plan whose base branch got the change merges that branch into its integration branch first. Starting over blockers, or removing the edge and steering the Run, skips the wait.
- **Blockers a reader cannot see.** A refusal, a preview and the Task's "Waiting on" name a blocker in a private Team only as a count. The audit trail keeps its key.
- **Performance Task Type.** Every Workspace gets one, with the performance Outcome and Hillclimb as its default Loop, so pickup can start Hillclimb. Build refuses performance work.

## Consequences

- People chain work by adding `blocks` edges and moving Tasks to a pickup state.
- A Run retried or continued on a Task that gained an open blocker needs an override, as any other start does.
- A Task held with no owner, or whose Loop misses a choice when released, asks in the Inbox as pickup does.

## Known limit

An agent in a Run reaches Kitman through its Step's MCP tools, and the override is kept out of that surface: a Step has no Code Mode, and the CLI refuses the override where `KITMAN_STEP_CREDENTIAL` is set. That is not a security boundary on a personal Runner whose owner sets `KITMAN_RUNNER_SANDBOX=host`. The agent runs as the Runner's OS user, so it can read that user's stored login and call the API directly as the person. [Keep a Step's agent to its own credential](0088-keep-a-steps-agent-to-its-own-credential.md) runs a personal Runner's agents in srt by default, which keeps the agent from the login.

## Not doing

- Waiving a dependency. An override is one start, and the edge stays.
- A sweep that finds Tasks a missed event left held. Removing the edge, or moving the Task out and back, starts it.
- Releasing on a blocker's merged ChangeRequest directly. A merge reaches the Task through the Team's `milestoneMapping.merged`.
