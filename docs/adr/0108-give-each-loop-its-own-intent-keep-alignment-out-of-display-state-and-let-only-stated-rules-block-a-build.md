# Give each Loop its own Intent, keep Alignment out of a Run's display state, and let only stated rules block a Build

- Status: Accepted
- Date: 2026-12-03
- Amends: [ADR-0096](0096-keep-a-completed-runs-judgement-out-of-its-outcome-and-live-work.md), its sentence that the Run's Alignment still counts; the partial definition in [ADR-0072](0072-draw-a-run-as-the-steps-it-reached.md); and the routing rule of [ADR-0053](0053-manage-tasks-in-teams-with-triage.md) that a Task an unattended Run created lands in Triage

## Context

From 2026-11-26 to 2026-12-03, 80 of 160 Builds succeeded, 56% with manual stops excluded. KIT-546, KIT-585, KIT-562 and KIT-332 landed with every criterion met and show partial, because a `not_aligned` verdict made them so. KIT-593's blocking findings went 9, 11, 17 across its rounds, as reviewers held the change to the Promise and the description as well as its criteria.

Oversight seeded every top-level Run's Intent from its Task, whatever the Loop. A Release linked to KIT-599 was judged on "a Runner with concurrency 40 runs 40", which is that Task's criterion and not a Release's job.

## Decision

1. **Intent per Loop.** A Loop's definition declares its `intent`: `task`, for a Loop that does its Task's work, or a goal and a done-when list. Building a Kit writes it into every Loop's manifest; a Loop that declares none gets the goal `Run the <id> Loop` and an empty done-when list, and a blank goal fails the build. A top-level Run of a `task` Loop takes its goal from the launch words or else the Task, and its done-when list from the Task's acceptance criteria. Any other Loop's Run takes the declared goal and list, and nothing of the Task; launch words replace the goal and leave the list empty. A manifest with no `intent` at all comes from a Kit built before this decision and is seeded from the Task as before, so a Workspace on an older Kit, or a fork built with an older SDK, keeps Build's Intent. A Child Run is known by its parent Run, not by its parent's Intent: it is held to the work its parent's call asks for, quotes its parent's current goal, and has an empty done-when list. A Child Run whose parent has no Intent record quotes nothing, takes nothing of its Task and inherits no constraint.
2. **One judge per question.** For a Run whose own review judged its Task's scope, the final Judgement covers the goal, the constraints and open Drift Reports, and leaves the done-when list to that review. Its goal question is whether the Run delivered the Task's work at all; a part of the work left undone is the review's to decide. A Loop declares that it reviews scope, and the declaration alone is not enough, nor is a scope in the Run's Output: the Output must hold the review's own record that its scope seat judged, on the head the Run delivered, the criteria Kitman gave it, and that list must hold every done-when item. Kitman gives a review a Task's criteria only for a Workspace-visible Team's Task. Any other Run is judged on its done-when list.
3. **Alignment is a badge.** A `not_aligned` verdict never makes a Run partial. Partial means unsettled items, failed Steps or checks, or Child Runs that did not complete. A top-level `not_aligned` Run still goes to Needs you in My Teams and still tells its owner once.
4. **After-merge criteria.** The implementer's `after_merge` answer is the mark, and Build's scope review confirms it by the code. A confirmed one never counts as unmet, and only a confirmation or a met verdict settles one: a waiver does not. When the Build lands, it files one "Show: <criterion>" Task per such criterion, related to the Task, in Backlog and in no Project. The Task carries no mark of its own.
5. **Review severity.** A finding is a blocker or a major only when it names a stated acceptance criterion, a rule a file of the repository states, or behaviour that worked before (a regression or a security problem). The Promise and the description are not acceptance criteria: a part of them that no criterion states is a gap, reported as a minor. Which lines are a Task's acceptance criteria is Kitman's to say, at each review, so a criterion a person has since removed blocks nothing. A failing check still holds a change, as Kitman's verification, and is called a regression only when its pass on the base is recorded. Every blocker and major is still fixed. Anything else is a minor: never fixed in the Build, and listed in one follow-up Task per built Task, in Backlog and in no Project, which a later Build of the same Task adds to.
6. **Follow-up Tasks.** A Task a Run files to follow up its own Task (a "Show:" Task, the Task of a Build's minors, a split-off Task) is placed by that Run and does not land in Triage, also when nobody launched the Run. It is never filed in the triage state, so no Triage Rule moves it. A split-off Task is filed only for the split proposal a person last approved in that Run, with exactly the acceptance criteria that proposal lists; no criterion goes to two split-off Tasks; and nobody answering is never an approval, of a split or of a plan whose reviewer holds that a ticket has a criterion of another promise.

## Not doing

- A mark on the Task's criterion saying it is shown only after merge.
- One follow-up Task per finding.
- A separate intake judge.
- Showing the final Judgement a top-level Run's Input.

## Consequences

- A Release, Tidy or other Loop that does not do its Task's work is no longer judged on its Task's criteria; until each declares its own goal, it is held to `Run the <id> Loop`.
- ADR-0096's sentence that the Run's Alignment still counts, and ADR-0072's `not aligned` clause of partial, no longer hold: Alignment shows beside the display state.
- ADR-0053's rule that a Task an unattended Run created lands in Triage no longer covers a Task a Run files to follow up its own Task.
- Runs admitted before this decision keep the Intent they were seeded with.
