# Retry a Step its Runner lost outside its attempts

- Status: Accepted
- Date: 2026-12-15
- Amends: [ADR-0079](0079-lease-every-work-unit-from-the-work-units-table.md) (what an expired agent Step or verification lease does)

## Context

An expired agent Step or verification lease used up one of the Step's three attempts, and the third failed the Step with "ran out of attempts". On 2026-12-15, 0.123.1's lease bug (KIT-915) made one Runner lose its Steps for four hours. Six Builds outside any Mission failed and sat failed for hours, with the Runner idle, until a person retried them. The PM retries a failed Build only inside its Missions, and spends its one retry on such a failure as if it were the Build's own.

Lease expiry cannot tell a Runner that stopped from a Step whose own work stops it, such as an agent or check that exhausts its host's memory. Without a limit, such a Step would be offered again forever and take down each Runner in turn.

## Decision

- An expired agent Step or verification lease is a lost Runner, not the Step's own failure, so it uses none of the Step's attempts. The Step is offered again from its checkpoint, inside a Mission or not.
- Each lost lease is recorded in `runner_losses` with the Runner and the Step's deferred.
- A Step lost on 3 different Runners fails, saying it may be what stops them, and so does one lost 20 times on any Runners, as on a lone Runner it keeps taking down. Either is reported like any failure of the Step.
- An agent Step's lost Environment counts as a lost Runner does: it uses none of the attempts, is recorded in `runner_losses` and has the same limits. The Runner is there to give the Step back, so the same attempt goes on from its checkpoint, on any Runner that can run it. An Output submitted from the lost workspace is dropped, as the checkpoint may lack what it speaks of. An Environment that never opened for the agent, as while the Engine is away, is no loss: it says nothing about the Step.
- A Runner that loses a second lease in a UTC day tells its people once that day: a personal Runner's owner, or a shared Runner's Workspace owners and admins. That is one notice naming the Runner, not one per Run.

## Consequences

- A Runner outage of hours heals without a person or the PM, unless one Step is lost 20 times.
- An outage that stops several Runners at once can fail a Step lost on 3 of them.
- `runner_losses` gains a row per lost lease. Its rows go with their Run.

## Not doing

- Telling a lost Runner from one whose Step stopped it.
- Retrying a Step that failed because its workspace was removed.
