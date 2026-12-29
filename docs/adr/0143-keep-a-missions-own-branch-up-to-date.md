# Keep a Mission's own branch up to date

- Status: Accepted
- Date: 2026-12-29
- Task: KIT-1709

## Context

A Mission, a Milestone or an epic can merge its work into a branch of its own. Nothing took the default branch into it. After three days two such branches were 699 commits behind with 70 and 87 conflicts, and 13 Builds started from them at once, with checks that had been replaced since.

## Decision

- **Kitman looks at each branch once an hour, and never merges itself.** The control plane compares the two heads through the forge and records `branch.behind`. A Loop on a Runner does the merge, so it works for every forge with ChangeRequests.
- **A clean merge is pushed to the branch directly.** It needs no agent, ChangeRequest or check run: the next Build's own checks see it.
- **A conflict is settled away from the branch.** `settle-branch` works on a branch of its own, and its ChangeRequest lands through the repository's checks and Conductor. The branch never holds a half-settled merge.
- **Work waits rather than starts old.** A Run whose base branch was last synced over an hour ago is held before its first Step, for up to a week, as a person may take days. It is held also when no deployed Loop starts on `branch.behind`, and says so, as starting anyway is the fault this removes.
- **A person is asked once.** A conflict left to them is not tried again until their merge is in the branch, or a PM is turned on or the Mission is active again.
- **A syncing Run stands beside the others on its branch.** It never force-pushes, holds the branch from nobody, and is never taken for the Run that made it.

## Consequences

- A branch may be up to an hour behind when a Build starts.
- A repository that always squashes loses the merge's ancestry, so a settled conflict can come back at a later sync.
- A Kit that replaces the software-engineering Kit needs a Loop for `branch.behind` before its Missions use branches of their own.

## Not doing

- Syncing a Task's own target branch, such as a maintenance line, or the integration branch a Plan makes and catches up itself.
- A setting for the interval, or to turn it off.
