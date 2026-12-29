# Keep a Mission's own branch up to date

- Status: Accepted
- Date: 2026-12-29
- Task: KIT-1709

## Context

A Mission, a Milestone or an epic can merge its work into a branch of its own. Nothing took the default branch into it. After three days two such branches were 699 commits behind with 70 and 87 conflicts, and 13 Builds started from them at once, with checks that had been replaced since.

## Decision

- **Kitman looks at each branch once an hour, and never merges itself.** The control plane compares the two heads through the forge and records `branch.behind`. A Loop on a Runner does the merge, so it works for every forge with ChangeRequests.
- **A clean merge is pushed to the branch directly.** It needs no agent, ChangeRequest or check run: the next Build's own checks see it.
- **A conflict is settled away from the branch.** `settle-branch` works on a branch of its own, and its ChangeRequest lands through the repository's checks and Conductor. The branch never holds a half-settled merge. A clean merge the forge refuses to have pushed, as on a protected branch, goes the same way.
- **A forge that squashes, or takes no merge commits, still gets the base's commit.** Conductor brings that ChangeRequest to approved and green, `settle-branch` merges it, and `sync-branch` then merges the branch it was settled on into the kept branch. Without that commit the same conflicts come back.
- **A refused merge is tried again before a person is asked.** The forge may refuse that merge because the kept branch moved or a check restarted, so Conductor brings it to approved and green again, five times at most. A merge held back twice at one head is one the forge does not take. Where the branch has a merge queue, Conductor lands it, as only it works the queue. A Run of these that fails is asked about like a conflict it could not settle.
- **A branch is up to date only against a base that is.** Each sync records when it read its base. A Milestone's branch level with a Mission's branch that has since been synced is looked at again, so work waits for the whole chain.
- **Work waits rather than starts old.** A Run whose base branch was last synced over an hour ago is held before its first Step, for up to a week, as a person may take days. So is one given a kept branch as `branch`, and one that first makes its integration branch from one. It is held also when no deployed Loop starts on `branch.behind`, and says so, as starting anyway is the fault this removes.
- **A person is asked once.** A sync that failed three times in a row, or whose Run was stopped, is left to them too, with the reason on the Mission's page. What is left to them is not tried again until their merge is in the branch, or a PM is turned on or the Mission is active again.
- **A kept branch belongs to whoever names it.** Its record holds no Mission or Milestone: two Missions that name one branch share its sync, both show it, and the lead of the one made first is asked.
- **A syncing Run stands beside the others on its branch.** It never force-pushes, holds the branch from nobody, and is never taken for the Run that made it.

## Consequences

- A branch may be up to an hour behind when a Build starts.
- Where a repository squashes and the branch also takes no pushes, the branch never holds the base's commit, so a settled conflict can come back once the base moves.
- A Kit that replaces the software-engineering Kit needs a Loop for `branch.behind` before its Missions use branches of their own.

## Not doing

- Syncing a Task's own target branch, such as a maintenance line, or the integration branch a Plan makes and catches up itself.
- A setting for the interval, or to turn it off.
