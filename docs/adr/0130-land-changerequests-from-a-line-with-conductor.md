# Land ChangeRequests from a line with Conductor

- Status: Accepted
- Date: 2026-12-24
- Task: KIT-1458

## Context

Shepherd saw one ChangeRequest to merge and held its target's merge turn while it caught up, waited for that head's pipeline and merged. ChangeRequests into one branch therefore landed one pipeline apart, however many were ready. It also ran nothing through a forge's own merge queue, and a check that reads the target could run against a target that had moved since.

## Decision

Shepherd is replaced by Conductor, with no alias. `conductor_rename` moves settings; Runs already going finish on the Kit they started with.

**One conducts for each branch.** Each ChangeRequest keeps a Conductor Run of its own, so its approvals, its caller, its release and its outcome stay its own. The claim `merge:<repository>:<target>` is the line: every Run waits in it, and only the one that holds it lands anything. A Run that dies leaves the claim to the rules every claim has, so no other process watches over the line.

**Health is off the turn.** Fixing a pipeline, settling a conflict and answering review threads happen beside whichever Run is landing. A branch that is only behind is not caught up early, as the next merge would undo that.

**The forge's queue goes first.** Where the target has a GitHub merge queue, or its GitLab project merge trains, Conductor enqueues the head, gives the turn on and watches. It builds no train and runs no check there. It takes the turn to enqueue so that a person's hold on the branch keeps holding. A head the queue refuses was not thrown out: Conductor tries it again after a wait, and stops for a person at the fifth refusal. A head taken out for a conflict was not either: Conductor merges the target in and enqueues again. When the conflict is with an entry ahead in the queue, it first waits for the target to show it, tries the queue again now and then in case that entry left without merging, and stops for a person after about four days. GitHub marks an entry that conflicts `UNMERGEABLE` at once, but takes it out only on its turn, and refuses pushes to its branch until then. So Conductor takes such an entry out itself, and waits outside the queue until the target shows the conflict or all that was ahead of it has left. Each look asks the queue before it pushes or waits, as the ChangeRequest may have been queued before the Run began or by a person. It leaves an entry whose checks failed or were canceled there to the queue, which names them as it takes it out.

**What failed there is fixed before it queues again.** A repository may run more in its queue than on a branch, so merging the target in need not show the failure. Once the branch's own pipeline passes with the target merged in, Conductor reads what the failed checks printed on the queue's commit. A check that also fails on the commit the queue built on, which is the entry ahead or the target, is not this ChangeRequest's, and starts no fix. A check of the same name that passes on the branch proves nothing, as it may run less there, so it does not decide. Everything else goes to the ci-fix, within its limits. Its agent runs what failed, and may answer that nothing here is at fault, which queues the ChangeRequest again unchanged. A second failure at the same head, or a third at any, stops for a person as before. GitLab gives no output of its merge trains' failures here, so nothing changes there.

**Otherwise a train.** A Run waiting for the claim offers its approved, green head. The holder:

1. merges at once when nobody else is ready;
2. else merges its head and up to seven others, in line order, on `kitman/train/<target>`, and has them checked once;
3. when they pass, merges its own ChangeRequest and hands the rest of the train on with the turn. Each next Run merges its own, provided the target's head is the one the last merge left. If anything else moved the target, the train is dropped and another is built.

A train is as large as the line is long, so load sets its size and no setting does.

**Each check runs in one place.** Where the forge runs CI, Conductor watches its pipeline on the train's branch and never runs those checks on a Runner. Only a check that reads the target and that the forge did not run under the same name goes to a Runner, once. Where the forge runs no CI, a Runner runs the repository's checks once for the train.

**A failing train is diagnosed before anyone is blamed.** The failed checks run once more, for a flake, then at the target's own head, for a red target, which is waited out and raised as before. Otherwise Conductor halves the train until it has the first ChangeRequest that breaks it. Those before it land, those after it ride the next train, and it gets the evidence as a comment and merges the target in, so that what broke shows in its own pipeline. The same head thrown out twice, or three heads in all, stops for a person.

**A stop reaches someone.** A Conductor that stops for good leaves the landing to the PM that drives its Task. When none does, it asks a person itself, also when another Run called it, because it knows the reason and can try again, while a caller that forgot to ask would leave the landing to nobody. A held or unattended one leaves it to the Loop waiting on it.

## Consequences

- With eight ready, one passing check lands eight; finding one that breaks them takes three more.
- "One Conductor for each repository and branch" means one that conducts. The Runs page shows a Conductor for each ChangeRequest.
- The forge must run its CI on branches under `kitman/train/`. Where it runs none there, Conductor says so to the rest of the line and each lands alone.
- Halving assumes that a train that fails keeps failing as it grows. On a Runner only the failed checks run for each half, as every other check passed on the whole train.
- GitLab sends no Event when a merge train drops an entry, so Conductor reads the queue again on the ChangeRequest's next Event, or after 30 minutes.
- A ChangeRequest told to merge only level with its target rides no train.

## Not doing

- One long Run for each branch that lands every ChangeRequest: approvals, release triggers, epics and Plan's calls all belong to one ChangeRequest, and a crash would stop the whole branch.
- Pushing the train's own branch to the target: the forge would not show the ChangeRequests as merged, and branch protection may refuse it.
- A setting for the size of a train.
