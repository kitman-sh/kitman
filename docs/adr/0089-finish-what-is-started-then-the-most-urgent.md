# Finish what is started, then the most urgent

- Status: Accepted
- Date: 2026-11-08
- Amends: [ADR-0085](0085-finish-the-oldest-run-first.md) (the claim order, and its "not doing" of priorities)
- Amended by: [ADR-0098](0098-age-queued-work-so-no-run-starves.md) (queued work gains priority as it waits), [ADR-0106](0106-ship-merged-work-before-builds.md) (Runs shipping merged work go first), [ADR-0124](0124-claim-overdue-runs-ahead-of-runs-in-progress-every-other-claim.md) (overdue Runs go ahead of Runs in progress at every other claim)

## Context

ADR-0085 ordered claims by the age of a Run's root alone. A new Run is as old as its admission, so a Build admitted early took a slot ahead of the review Step of a Build admitted later, and a Shepherd Run there only to merge a ready, tested ChangeRequest waited over 25 minutes behind three new Builds. An urgent Task's Build queued behind older normal ones. Nobody could see why a Run waited or how far back it was.

## Decision

- A claim orders Work Units by rank, then by the Task's priority, then by the age of the Run at the top of the tree, then by the order they were queued:
  1. work of a Run already in progress: any Work Unit but a top-level Run's first orchestration, so every Step, check, Child Run and later program turn;
  2. a new Run that finishes a ChangeRequest: its Input names one (`changeRequestId`) or Kitman continues one (`continuing`), as a Shepherd does;
  3. any other new Run.
- `work_units.claim_rank` stores the rank when the orchestration is inserted, and a lease sets it to in progress, so a program that crashed or was released keeps its place among started work. Both claim indexes include it after their scope columns.
- The priority is the Run's Task's, urgent first and none last, with no Task counting as none. It is read at the claim, not stored, so changing a Task's priority reorders its queued work at once. A Child Run carries its parent's Task.
- `compareClaimOrder` in `@kitman/core/run-queue` and `claimOrderBy` in the application are the same order, in TypeScript and in SQL.
- A Run's `waiting` lists each of its Work Units that wait for a slot as `queue`, with its place among the queued work of its Team and the other Runs with work ahead of it, by kind: Runs in progress, Runs finishing a ChangeRequest, Runs of more urgent Tasks, or Runs queued earlier. Another person's dev-version work does not count, as only their personal Runner takes it. A place counts Runs, so a Run with three Steps queued is one Run ahead. A queued Run's display summary leads with it.
- A completed Run's Judgement still comes after all of this, as in ADR-0085.

## Consequences

- A place counts the queue of the Run's Team, so it is the order claims follow, not a promise of which Runner takes the work or when. A Runner of every Team also serves other Teams' work, which a place leaves out.
- A Work Unit already in the queue when this ships keeps the age-only place it had, apart from a new Run's never-claimed first orchestration, which the migration ranks.
- Reading the priority at the claim adds a correlated lookup per candidate to the claim's sort. The candidates are the Workspace's queued Work Units, which are few.
- A long-running Run that keeps producing Steps can still hold a one-slot Runner while new urgent Tasks wait; finishing it first is the intent.

## Not doing

- Preempting a Work Unit that holds a slot.
- Holding a slot for any Run.
- Ranking by Loop name: a Run ranks as finishing by what its Input says it works on.
