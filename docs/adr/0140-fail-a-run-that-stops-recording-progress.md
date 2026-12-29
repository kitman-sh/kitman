# Fail a Run that stops recording progress

- Status: Accepted
- Date: 2026-12-29
- Task: KIT-1461

## Context

GitLab answered 502 and 503 for a few minutes, and two Conductors got stuck. One held its branch's merge turn for 26 minutes, with an empty summary, until a person stopped it.

- **The first crash.** Kitman waited durably only when a forge write went unanswered. A read, such as a pipeline's status, crashed the program.
- **The silence after it.** The API tells a Runner that it lost a lease, but named only the Work Unit. When the same Runner had already leased the unit again, that signal ended the new lease: the program was stopped, nothing was logged or released, and the lease ran out after 60 seconds. The next claim then did the same to the lease after it.
- **No limit applied.** Only a reported crash counts towards the five after which a Run fails.

## Decision

- **A Step that asks the forge waits for it**, whether it reads or writes: the same recorded clocks an unconfirmed write already had, about three hours in all. The Run shows the Step and when it asks again. It reuses the `effect_unconfirmed` answer, so the programs of Kits already published wait too. Resuming a Run that failed on it asks the forge again, with those waits renewed.
- **A revocation names its lease**, and a Runner applies it to that lease alone.
- **The Runner asks Kitman whether the Work Unit settled** when its program exits, whatever the exit code. Anything but a yes is logged and counted as a crash.
- **Leases that run out with nothing recorded are counted**, apart from crashes. The count starts again when the program records an Activity, a deferred or a new clock, and when a lease ends otherwise: given back, or cut short because its Runner no longer serves the Run. At five in a row Kitman fails the Run, says so in its failure summary, and names the last entry in its journal.
- **Claims with nothing recorded are counted too, however each lease ended** (KIT-1666). A pm-mission Run was claimed every 60 seconds for 29 minutes with no error, and none of the limits above need apply when its leases are given back. At ten in a row Kitman records `run.idle` for the Run, whatever else it waits on, and `runs.recover` offers its program afresh. Any new journal entry starts the count again, and so does suspending, which settles the Work Unit: a program that waits on purpose is never counted. Ten is more than the five after which Kitman fails a Run by itself, so such a Run is not reported first. It is reported rather than failed, as nothing says its program is at fault.
- **A Run whose program died lets go its merge turn.** Its other claims, such as a deploy target, are still kept for a takeover. The migration frees the merge turns that dead Runs kept before this.

## Why

- **The Run fails, rather than only losing its turn.** Its journal says it holds the turn, so a later replay could merge beside the next holder. A person can resume the failed Run, and its replay claims the turn again.
- **A merge turn needs no takeover.** Its next holder reads the branch and the ChangeRequest as they stand, and Kitman looks up a merge before it makes it again. A deploy cut short can leave its target half changed, so someone should look first.
- **Lapsed leases are not crashes.** A laptop that sleeps loses its lease with nothing wrong in the program, so a lease that recorded something does not count.

## Consequences

- A stuck Run ends about five minutes after its last progress, at the default 60-second lease.
- A Runner from before this ignores the lease a revocation names, so it can still end a later lease in silence. The limit on lapsed leases fails such a Run.
- A forge that is down for more than about three hours fails the Step.
