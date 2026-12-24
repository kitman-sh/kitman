# Claim overdue Runs ahead of Runs in progress, at every other claim

- Status: Accepted
- Date: 2026-12-23
- Amends: [ADR-0098](0098-age-queued-work-so-no-run-starves.md) ("Aging never crosses ranks"), [ADR-0115](0115-age-queued-work-past-more-urgent-tasks-at-a-throughput-bound.md) (overdue work goes first only within its rank), [ADR-0116](0116-keep-overdue-work-in-the-order-it-went-past-its-bound.md) (what moves a place back, and the slots counted before the one aging gives), [ADR-0089](0089-finish-what-is-started-then-the-most-urgent.md) (the claim order's ranks)

## Context

A claim ordered by rank first, and priority, aging and the overdue bound ordered work only inside a rank. A Plan's tickets rank as in progress, and a large Plan starts its next wave as the last one merges, so on a busy Runner that rank never empties. On 2026-12-22, with two Plans building, a new Plan Run (KIT-1247) had not started nine hours after it was queued, whatever priority a person gave it, and a Shepherd with the fix for a Runner that stopped claiming waited over five. Their places said they had waited past their bound, which took them ahead of nothing in another rank.

Letting overdue work go ahead of everything would bring back what ADR-0089 fixed. In an overload every new Run becomes overdue, so all of them would start before a Run in progress got its next slot, and Runs would start and not finish.

## Decision

- A new or finishing Run past its bound is claimed ahead of work in progress that is not past its own. Overdue work of every rank but shipping goes in the order it went past its bound (ADR-0116).
- Once a claim takes such a Run, the RunnerReplica's next claim goes to work in progress, if any it can run waits. So overdue Runs start at every other claim at most, and Runs in progress keep at least half.
- `runner_replicas.claim_turn` stores what the replica's next claim takes first: `overdue` or `in_progress`. A claim reads and passes it on under the lock it already takes on the replica's row, so claims racing on its slots alternate too: one that finds the replica on another turn than its order of kinds was read on reads the order again (`claimInOrder`). Each replica keeps its own turn, so a Runner that serves only one Team cannot have its turn used up by another Runner's claims.
- Only work in progress gives the turn back. Shipping work goes first on either turn and leaves it as it is, as do a completed Run's Judgement and a `resolveRevisions` Step claimed beside the slots.
- `compareClaimOrder` and `nextClaimTurn` in `@kitman/core/run-queue` and `claimOrderBy` in the application are the same order, in TypeScript and in SQL.
- The place of a new or finishing Run behind Runs in progress says when its bound takes it ahead of them ("in 2 h 40 min its bound takes it ahead of Runs in progress not past theirs") and, once past it, that it goes ahead at every other claim. It also says when aging gives it a slot, counting the claims of Runs in progress between the overdue Runs before it, and the one a Run in progress has first when the turn is `in_progress`.

## Consequences

- A new Run or a Shepherd starts at its bound, at most five of its Team's periods, or later by two claims for each overdue Run before it, however many Builds Plans keep starting.
- Raising a Task's priority still does not take its new Run ahead of a Run in progress before its bound.
- A Run in progress can wait one claim more than before for each overdue Run started.
- With several replicas, a place reads the turn as `in_progress` only when every replica that could take the work is on it, so it can be off by one claim.

## Not doing

- Taking all overdue work ahead of all work that is not: an overload would start every new Run before finishing one.
- Three claims of work in progress for each overdue Run: a backlog of overdue Runs would wait far past its bound.
- Holding a slot for overdue work, which would idle while none waits.
