# Age queued work so no Run starves

- Status: Accepted, amended by [ADR-0113](0113-never-age-queued-work-past-a-more-urgent-task.md), which orders by Task priority before aged urgency, and [ADR-0124](0124-claim-overdue-runs-ahead-of-runs-in-progress-every-other-claim.md), which lets overdue work cross ranks
- Date: 2026-11-14
- Amends: [ADR-0089](0089-finish-what-is-started-then-the-most-urgent.md) (the priority a claim orders by)

## Context

ADR-0089 orders claims by the Task's priority before age. A Run with no priority waited from about 01:40 to past 04:30, because each urgent or high Task started after it went ahead. Its queue place said why, but nothing ever moved it up.

## Decision

- A queued Work Unit claims at its aged urgency: its Task's priority, one level more urgent for each period it has waited since it was queued, up to urgent. `agedUrgency` in `@kitman/core/run-queue` and `claimUrgency` in the application are the same, in TypeScript and in SQL, and the claim reads both at its `now`.
- The period is the Team's `hoursPerPriorityLevel`, a Team delivery setting from 1 to 168 hours, and 1 for a Team that has not set it. A Team cannot turn aging off.
- Among Work Units of equal aged urgency the older Run goes first, as before, so a Run that has waited long enough goes ahead of every newer Run of its rank.
- A queue place says when waiting first takes it ahead of all the work of a Run now ahead of it, as `movesUpAt` and in its reason ("moving up in 2 h as it waits"). The time assumes no new work arrives and nothing ahead is claimed first.

## Consequences

- Work ages from when its Work Unit was queued, not from when its Run was created: a Run's later Step starts at its Task's priority, but it ranks as in progress, ahead of all new Runs.
- Aging never crosses ranks: a new Run still waits behind every Run in progress and every Run finishing a ChangeRequest.
- An urgent Task's Run can wait behind older Runs of any priority once they have aged, at most four periods after they were queued.
