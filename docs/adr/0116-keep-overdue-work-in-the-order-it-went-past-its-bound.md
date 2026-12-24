# Keep overdue work in the order it went past its bound, and promise a slot only once the Runs ahead have had theirs

- Status: Accepted, amended by [ADR-0124](0124-claim-overdue-runs-ahead-of-runs-in-progress-every-other-claim.md) (overdue new and finishing Runs also move work in progress back, and a slot counts the claims of Runs in progress between them)
- Date: 2026-12-19
- Amends: [ADR-0115](0115-age-queued-work-past-more-urgent-tasks-at-a-throughput-bound.md) (when work is overdue, and what a place says aging gives it)

## Context

On 2026-12-19, in a Workspace whose Runner has 4 slots, DOO-127's verify Step queued at 09:04. At 10:15 its place said it was #7, behind 3 overdue Runs, and that aging gave it a slot in 12 min, after the 6 Runs overdue before it; at 10:47 it was #10, behind 6 overdue Runs, with a slot in 9 min. After more than 100 minutes it had not started.

ADR-0115 read each Work Unit's bound from the queue as it stood at every claim. Work queued after a Run made the queue longer, so the Run's bound moved later as work arrived, and a Run already past its bound could fall back under it and behind more urgent Tasks. Its place gave the time the Run would be overdue as the time of its slot, though the Runs overdue before it still had to have theirs first.

## Decision

- A Work Unit's bound counts only the queued Work Units queued no later than it: work queued after it never moves its bound later.
- Once queued work is past its bound, the worker records when, in `work_units.overdue_since`, about every 10 s (`recordOverdueWork`). Only work queued for a slot is recorded: a paused Run's work, or an agent Step parked on a Question, is not, and its bound is read again once it queues. The recorder reads the times without a lock and then locks only rows no claim holds, so a claim never passes over overdue work for it. The recorded time never changes, however the bound moves after. Until it is recorded, a claim reads the time from the bound, though never before the latest time recorded among its Workspace's queued work that every reader of it may read, which its place reads too, and a recorded Work Unit goes ahead of one not yet recorded at the same time. So overdue work goes in the order it went past its bound, and work that goes past it later goes behind all of it.
- The slot aging gives a waiting Run (`slotByAgingAt`, and "aging gives it a slot in …") is no sooner than when it is overdue, and no sooner than when every Work Unit then ahead of it has had a slot at the queue's release rate: one slot per `ThroughputWindowHours` divided by the Work Units served in that window. While nothing was served, it is the time the Run is overdue.

## Consequences

- A place moves back only behind work of a higher rank, or behind a more urgent Task's Run while it is not overdue, or behind work that goes past its bound first. Within a Team and what its readers may read, that is work queued before it. Work queued after it can go past its bound first only when its bound is shorter: its Team ages work faster, or fewer may read it, so it counts less of the queue.
- The slot a place promises counts the Runs that go first, so it moves later while Runs keep going ahead of it rather than staying a few minutes away.
- A reader sees the slot counted from the work they may read; a Runner may also claim work they cannot see first, which their place already says.
