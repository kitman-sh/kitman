# Run every deploy beside a Runner's slots

- Status: Accepted
- Date: 2026-12-27
- Task: KIT-1575
- Amends: [ADR-0133](0133-give-work-a-resource-class-and-a-runner-a-pool-for-each.md) (a deploy takes no slot whatever its resource class, runs beside `exclusive` work, and CPU contention does not hold it back)

## Context

ADR-0133 made `runDeploy` Steps `compute`. Only a deploy to a target that names its Runners ran beside the slots; any other took a compute slot. Checks that agents run in their Steps with `kitman verify` take the same compute permits, so two agents that each ran a whole test suite kept a Release's deploy waiting while Kitman showed free slots.

A deploy mostly waits on another machine. It is also what a Release and the Runs behind it wait for, so holding it behind checks costs more than the CPU it uses.

## Decision

- A Runner claims a deploy to a target that names no Runner beside its slots too, with a claim of its own (`unnamedDeployOnly`). The deploy takes no slot and no compute permit, whatever its resource class.
- It starts beside `exclusive` work, and CPU contention does not hold it back. Memory pressure, a low disk and an update still do.
- One process runs at most `computeConcurrency` such deploys at once. A target that names its Runners keeps its own limit: one deploy at a time for the target, and for the Runner.
- A Runner says it does this with the `unnamedDeployBesideSlots` capability. One without it still takes these deploys in its compute slots.
- The Runner's page lists every deploy the Runner runs, and counts none that runs beside the slots as filling one.
- Checks that agents run keep their compute permits. The Runner reports the Steps behind them, so its page and a waiting Run name what holds the slots.

## Consequences

- A deploy never waits behind checks, an agent's or Kitman's.
- A process may run up to `computeConcurrency` deploys on top of as many checks. A deploy that builds on the Runner competes with them for the CPU.
- A deploy can disturb a benchmark that runs as `exclusive` work.

## Not doing

- A setting for how many deploys run at once: nothing yet needs another bound than `computeConcurrency`.
- Reserving a compute slot for deploys: it would stand idle most of the time.
