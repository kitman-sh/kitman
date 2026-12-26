# Age queued work past more urgent Tasks at a bound read from throughput

- Status: Accepted, amended by [ADR-0116](0116-keep-overdue-work-in-the-order-it-went-past-its-bound.md) (when work is overdue), [ADR-0124](0124-claim-overdue-runs-ahead-of-runs-in-progress-every-other-claim.md) (overdue work crosses ranks) and [ADR-0127](0127-start-work-by-its-learned-size-and-the-room-a-runner-has.md) (on a Runner that starts work by its size, which work may pass this order)
- Date: 2026-12-18
- Amends: [ADR-0113](0113-never-age-queued-work-past-a-more-urgent-task.md) (what aging may take work past), [ADR-0098](0098-age-queued-work-so-no-run-starves.md) (the guarantee that no Run starves)

## Context

ADR-0113 ordered claims by the Task's priority before aged urgency, so a Run with no priority waited behind more urgent Tasks for as long as they kept arriving. On 2026-12-18, KIT-937's Shepherd, with no priority, waited at its verify Step for more than seven hours on a Runner of 4 slots, between 7th and 11th in the queue, while new high-priority Bugs kept going ahead of it. Its place said only that it was behind Runs of more urgent Tasks.

## Decision

- A queued Work Unit is overdue once it has waited `OverdueDrainMultiple` (2) times as long as its Workspace's queue takes to drain at its observed throughput: the Workspace's live Work Units queued for a slot (running, unpaused Runs, excluding agent Steps parked on an open Question and completed Runs' Judgements), divided by those that completed or failed in the `ThroughputWindowHours` (6) before. Both counts include only Work Units of Runs every reader of the queued Work Unit may read (its own Run, plus Workspace-visible Runs and its own Team's Runs without a private Mission or Vision). The bound is at most as long as work with no priority takes to age to urgent and one period more, five of its Team's `hoursPerPriorityLevel`, which is also the bound while nothing was served. `overdueAfterMillis` in `@kitman/core/run-queue` and `claimOverdueSince` in the application are the same, in TypeScript and in SQL, and reader-facing queue reads use the same counts as claims, so `slotByAgingAt` and visible queue order match the claim order while preserving ADR-0076's privacy boundary.
- Within a rank, overdue work goes first, the earliest overdue first, then the more urgent Task, then the most aged urgency, then the older Run, then the order queued. The bound does not depend on priority, so overdue work of one Team goes in the order it was queued.
- Every kind of Work Unit is overdue alike: a Shepherd's verify waits as a Build's Step does, and a Run with no Task as one with no priority.
- A place in the queue counts overdue work ahead of it as "Run that waited past its bound". While another Run of its rank is ahead of it, it is not yet overdue, and no higher-rank (or lower stored `claimRank`) work stays ahead of it at its bound, its reason says when aging gives it a slot ("aging gives it the next free slot in 2 h 40 min", or "a slot …, after the 2 Runs overdue before it"), and `slotByAgingAt` gives the time. From then on no work queued after it goes ahead of it, however urgent; work of a higher rank still can.

## Consequences

- A Run with no priority gets a slot within about twice its queue's drain time, whatever more urgent work arrives meanwhile.
- A more urgent Task's Run can wait behind overdue work, at most for the work that is overdue when it is queued, as all later work becomes overdue after it.
- Each claim reads its candidates' Workspace throughput from `work_units`, through `work_units_served_idx` on settled Work Units.
- Aging never crosses ranks: a new Run still waits behind every Run in progress and every Run finishing a ChangeRequest.
