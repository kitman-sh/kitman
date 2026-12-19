# Never age queued work past a more urgent Task

- Status: Accepted, amended by [ADR-0115](0115-age-queued-work-past-more-urgent-tasks-at-a-throughput-bound.md), which lets overdue work go ahead of more urgent Tasks
- Date: 2026-12-15
- Amends: [ADR-0098](0098-age-queued-work-so-no-run-starves.md) (what aging may take work past)

## Context

ADR-0098 let queued work age up to urgent and then go ahead of an urgent Task's Run by the age of its root Run. A Run's later Step ages from when it was queued, so it rejoins the queue at its Task's priority. With a Team aging every hour, KIT-899, an urgent Task, waited more than three hours for its verify Step behind no-priority and low-priority Shepherds and Builds that had aged to urgent, and its place said only that they were queued earlier. Ordering by Task priority only among equal aged urgency fixed that for urgent Tasks alone: a no-priority Run aged to urgent still went ahead of a fresh high-priority one.

## Decision

- Within a rank, the more urgent Task goes first, then the most aged urgency, then the older Run, then the order queued. `compareClaimOrder` and `claimOrderBy` read the Task's priority before aged urgency.
- Aging orders only work of one Task priority: work queued earlier, or in a Team that ages queued work faster, gains levels first and goes ahead of an older Run's later Step until that Step has aged to its level.
- A place in the queue counts work of a more urgent Task as "Run of a more urgent Task", work of its priority as "Run queued earlier", and work of its priority that went ahead only because its Team ages queued work faster, though queued later, as "Run whose Team ages queued work faster". A less urgent Task's work is never ahead of it within its rank.

## Consequences

- A Run is never passed by a less urgent Task's Run of its rank; a rank, such as a Run already in progress, can still put one ahead of it, and its place names that rank.
- ADR-0098's guarantee that no Run starves no longer holds across priorities: a Run with no priority waits behind more urgent Tasks of its rank for as long as they keep arriving.
