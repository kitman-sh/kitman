# Release when the line drains

- Status: Accepted
- Date: 2026-12-24, amended 2026-12-30 (a merged Conductor ships, KIT-1662)
- Amends: [ADR-0106](0106-ship-merged-work-before-builds.md) (what ships merged work)
- Task: KIT-1460

## Context

Under `merge` each ChangeRequest that lands starts a Release. Conductor lands up to eight as one train ([ADR-0130](0130-land-changerequests-from-a-line-with-conductor.md)), so one train starts eight Releases, which queue behind the repository's release claim and each gate, draft notes and deploy. All but the first few find nothing to release. `milestone` and `mission` batch by plan, not by what landed, and hold a fix back for days.

## Decision

A fifth release trigger, `drain`: one Release for the merges that wait, once nothing lands on the repository's default branch any more.

**A merge that falls under `drain` is recorded as waiting**, in the transaction that records the merge, whoever merged it. It falls under the landing Run's own `releaseTrigger` when that Run was given one, else its Task's Mission's, its Team's or the Workspace's.

**One reader decides when they go**: the worker, every five seconds, over the repositories with waiting merges. It starts the Release when no active Run is landing work on that branch: a Conductor of a ChangeRequest into it, or a Run holding its merge turn. A Build that works on an open ChangeRequest holds nothing until it calls Conductor to land it. Deciding in the transactions instead, as each merge is recorded and each Run settles, lets a merge and the last Run's end miss each other, and the merges would wait out the ceiling for nothing.

**A merged Conductor ships while merges wait.** It has let go of the merge turn, but the Release still waits for its last Steps. So while merges wait for a Release of the default branch, a Conductor whose ChangeRequest merged into it, and its Child Runs, rank as shipping merged work ([ADR-0106](0106-ship-merged-work-before-builds.md)) and take the next free slot ahead of overdue Builds. One that has not merged holds the Release and ranks as any Conductor.

**The wait has a ceiling**, `maxWaitMinutes`, set with the trigger on the same layer and two hours when left out, so a line that never goes quiet still releases. It is fixed for each merge as it lands.

**A running Release holds the rest, ceiling or not.** It has the repository's release claim, so another could only wait for it. This also keeps Releases that wait for a person from piling up.

**It is a `release.due`**, with `drain: true` and the ChangeRequests that waited, one for the repository whatever Teams and Missions they came from. A new Event type would have every fork, Input Default and page that knows `release.due` learn a second one. It names no Mission, so the version comes from the Version Scheme's fallback, the tags.

Merges a Release already holds, as when a person released meanwhile, and merges whose trigger has changed since, are dropped.

## Consequences

- A Conductor waiting for a person's review holds the line until the ceiling, as Kitman cannot say when that person answers. A Team with long reviews sets a shorter one.
- A Release that fails starts no other by itself: the next merge does, and ships both.
- A Kit built before `drain` cannot read it as a release trigger and has no When Clause for it. The Kit is deployed again before a layer sets it.
- A merge Kitman first hears of after it happened does not wait. The next one ships it.

## Not doing

- A quiet period after the last merge: work that is ready already has a Run landing it, so an empty line is the signal.
- Draining branches other than the default one: `merge` releases nothing from those either.
