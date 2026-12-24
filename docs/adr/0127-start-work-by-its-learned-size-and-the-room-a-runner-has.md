# Start work by its learned size and the room a Runner has

- Status: Accepted
- Date: 2026-12-23
- Amends: [ADR-0097](0097-keep-runner-settings-in-the-control-plane.md) (a Runner that works in Environments is set by memory and processor, not by a number of Runs and checks), [ADR-0115](0115-age-queued-work-past-more-urgent-tasks-at-a-throughput-bound.md) (on such a Runner, work may pass the claim order where this decision says)

## Context

A Runner runs a set number of Work Units at once, and a set number of checks among them. The numbers are guesses about size, and size varies too much for one guess. On mk-desktop since 16 December, for work of 20 s or more, 102 agent Steps had a peak memory of 1.1 GB in the median, 7.3 GB at the 90th percentile and 13.5 GB at most, and used 0.18 cores in the median; 189 checks had 3.1 GB, 5.3 GB at the 90th percentile, and used 2.7 cores. So a number that is safe for large work leaves the machine idle with small work, and the kind of work alone does not tell its size.

In an Environment ([ADR-0125](0125-run-every-run-in-a-microvm-of-its-own.md)) each piece of work has a machine of its own, so what it uses can be measured, and limited, exactly.

## Decision

- **The owner sets memory and processor, or leaves them on `auto`.** In the end there is no number of Runs or checks to set. `auto` leaves room for the machine's other users and takes less when they need it. Disk stays one budget of its own.
- **Sizes are learned.** Peak memory, processor time and duration are recorded for each Environment, by Runner, repository and kind of work, or by check. Work is expected to need the 90th percentile of its last 20 sizes. A new repository starts from a careful default.
- **One queue, in today's claim order**, with checks before agent Steps that have not started when both could start. Smaller work passes a big job at the front only when the big job starts no later for it.
- **Memory is reserved, processor is shared.** What work is expected to need is reserved, and its hard limit is higher. Processor may be promised more than once where checks can be given more weight than agents, and once where they cannot.
- **Agents cannot lock out checks.** Before an agent Step starts, room stays free for the largest check a running agent may wait for.
- **Out of memory is not a failed check.** It is reported as what it is, the learned size goes up, and the work runs again with more. A `command` Step is not run again by itself, since it may have had effects outside.
- **Model usage is the third limit**, as far as the maker reports it. Usage nobody reports counts as left.
- **A deploy keeps its own slot.**
- **It says why.** A waiting Run names what it waits for: memory, processor or model usage.
- **It comes in three steps.** Sizes are recorded from the first Environment on. Then Kitman shows what `auto` would have started beside what the set numbers did, and starts nothing by it. It switches over only after `vm` is the default and the owner has said yes to that comparison. Until then the set numbers apply unchanged.

## Consequences

- One function decides, so what is shown before the switch is what happens after it.
- A Runner that works in `srt`, `docker` or on the host keeps its set numbers, since nothing is learned there. Their values stay stored for every Runner, so the switch can be undone.
- A big job at the front can hold back work behind it until it fits.
- A learned size can be too low. The hard limit above it, and running again with more, are what catches that.
- A paused Environment uses disk and no memory, so pausing an idle one makes room for other work, and deleting a paused one makes none.

## Rejected alternatives

- **Better set numbers, or one per kind of work.** The largest agent Step needed twelve times the median one.
- **One queue for checks and one for agents.** Room kept for one kind stands empty while the other waits.
- **Starting whatever fits next.** A big job would wait for as long as small work keeps arriving.
- **Switching over as soon as it is built.** Whether learned sizes keep a busy Runner from running out of memory is not tested, and the comparison shows what they would have reserved before any work depends on it.
