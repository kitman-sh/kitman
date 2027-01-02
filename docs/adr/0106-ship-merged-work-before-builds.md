# Ship merged work before Builds

- Status: Accepted
- Date: 2026-12-01
- Amends: [ADR-0089](0089-finish-what-is-started-then-the-most-urgent.md) (the claim order's ranks)
- Amended by: [ADR-0132](0132-release-when-the-line-drains.md) (a merged Conductor a `drain` Release waits for ships too)
- Amended by: [ADR-0144](0144-release-a-missions-backlog-as-runner-slots-allow.md) (a Conductor whose ChangeRequest is in the merge queue ships too)

## Context

A Release has no Task, so it claimed at the lowest priority. On 2026-11-30, with Runner concurrency 4, two Milestone Releases waited hours behind every Build, as new Runs behind Builds in progress and then behind Runs of more urgent Tasks. Merged fixes did not ship until a person stopped both and tagged and deployed by hand. A Shepherd holding a branch's merge turn ranked by its Task like any Build, though every other Shepherd of that branch waits for it to let go.

## Decision

- A new rank, shipping, comes before work in progress: every Work Unit of a Run that ships merged work. That is a Run whose role is `release`, a Run holding a merge turn (a claim on a `merge:` resource), or a Child Run under either, such as a Release's deploy.
- Shipping is read at the claim, not stored. A Run takes and lets go of a merge turn while its Work Units wait, so `claim_rank` keeps the other three ranks (`StoredClaimRanks`), and `claimShips` in the application decides shipping in SQL as `claimRankOf` does in `@kitman/core/run-queue`.
- Within shipping, the order is the same as within any rank: aged urgency, then the age of the root Run, then the order queued.
- A queue place counts Runs shipping merged work ahead of it as their own kind ("behind 2 Runs shipping merged work").

## Consequences

- A Release takes the next free slot ahead of every Build, including a Build's queued Steps. It only ships work already merged and ends, so Builds wait at most as long as the Releases ahead of them run.
- A Shepherd waiting for the turn still ranks as finishing. Only the one holding it ships, so the turn is let go sooner.
- The claim's sort reads each candidate's Run lineage and its merge-turn claims. The candidates are few, as ADR-0089 says.

## Not doing

- Ranking by Loop id: the `release` role is what a Release is, so a fork or a Loop of another id with that role ships too.
- Storing shipping in `claim_rank`, which would need writing every waiting Work Unit of a Run each time it takes or lets go of a turn.
