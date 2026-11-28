# Show a blocked Task in a started Blocked state, and let a person move it out

- Status: Accepted
- Date: 2026-11-14
- Amends: ADR-0053 (a Run can be blocked, and a Team maps that milestone to a state like the others)

## Context

When a full-auto Build reaches its rebuild cap with findings still standing, it posts a `blocker` thread entry on its Task and fails the Run. The Task stayed In Review, so the board said it waited on a review when it waited on a person. Kitman had no state for that. Two choices were open: the state's category, and how a Task leaves it.

## Decision

- **A `blocked` milestone.** It joins the Run milestones (`started`, `completed`, `failed`) as a `TaskMilestone` and a write-back milestone. A Team maps it to a state like any other milestone, and leaving it unmapped moves nothing.
- **A Blocked state in the `started` category.** The default workflow puts it after In Review, with no agent pickup, and maps `blocked` to it. Work on the Task has started and has not ended, so `started` keeps it in the Active view, counts it as not yet completed in a Project's progress, and lets later milestones move it. A seventh category would change the fixed category order, the Project progress rules and every view that groups by category, for a state that behaves as started in all of them.
- **Existing Teams.** A migration gives each Team without a state named Blocked one at the end of its started states, and maps `blocked` to the Team's Blocked state where the Team has no `blocked` mapping. A mapping a Team already has stays.
- **Build at the cap.** It posts the `blocker` thread entry, writes back `blocked`, then fails the Run, which sends the Delivery Owner the `run_failed` notice. It does not also write back `failed`, so a Team that maps `failed` still sees the Task as Blocked.
- **Leaving Blocked.** A person moves the Task when they have dealt with the blocker, as with any other state. Kitman does not move it back by itself: a `blocker` thread entry has no cleared state to react to, and the state the Task came from may no longer fit what the person decided. A new Run's `started` milestone moves it on, as from any started state. A Run retried in place applied `started` already, since a source applies each milestone once, so the Task stays Blocked until a person moves it.

## Consequences

- The board shows a Task Build gave up on as Blocked, apart from Tasks waiting on review.
- Another Loop can mark its Task blocked by writing back `blocked`.
- A Team that renames or removes Blocked keeps that choice. Removing it remaps `blocked` to the replacement state, as for any mapped state.

## Not doing

- A `blocked` category, for the reasons above.
- Moving the Task back when its blocker is answered. That needs a resolvable blocker, which is its own decision.
- Tying Blocked to `blocks` relations. A Task held at pickup by an open blocker stays in its pickup state ([ADR-0086](0086-hold-blocked-tasks-at-pickup-and-release-them-when-their-blockers-finish.md)).
