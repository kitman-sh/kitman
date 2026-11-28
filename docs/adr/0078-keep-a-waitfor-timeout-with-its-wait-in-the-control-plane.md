# Keep a `waitFor` timeout with its wait in the control plane

- Status: Accepted
- Date: 2026-10-25
- Supersedes: [ADR-0045](0045-use-effect-workflow-for-loop-durability-and-authoring.md) where a Durable Wait races a `DurableDeferred` against a `DurableClock` with `DurableDeferred.raceAll`

## Context

ADR-0045 asked for a durable race, so that an external Event can win before a wait expires. It planned that race as `DurableDeferred.raceAll` over the Event's deferred and a `DurableClock`.

What shipped is different. `waitFor` launches an `AwaitEvent` Activity and awaits one deferred. `AwaitEvent` records a `run_event_waits` row with the wait's filter and its expiry, measured from the control plane's clock. Event intake locks the open waits an Event matches and settles each with the Event. The worker settles each wait past its expiry by failing its deferred with `WaitTimedOut`. Both paths set the row's `settled_at` under its lock, so exactly one outcome wins and an Event before expiry wins.

A race in the program would still need that row, because only the control plane matches Events against filters and Workspace and Project scope. The program would then also have to cancel the open wait after its clock won. Without that cancellation a later Event would resolve a deferred the program no longer awaits. A race adds a clock, a second deferred and another capability call, and solves nothing the row does not already solve.

## Decision

- `waitFor` is one `DurableDeferred`. Its `AwaitEvent` launch registers the wait and its expiry, and the control plane settles it once: with the first matching Event that arrived after the wait started, or with `WaitTimedOut` when the expiry passes.
- Neither the SDK nor the control plane races a deferred against a `DurableClock` for a `waitFor`.
- A wait's expiry is fixed when it is first registered. A replay that calls `AwaitEvent` again keeps the original expiry.
- `DurableClock` and `ScheduleClock` remain for an author's own durable sleeps.
- Stopping a Run leaves its waits registered, and a matching Event or the expiry can still settle one while the Run is stopped. Nothing wakes a stopped Run, so its waits need no cancellation outcome. A Run explicitly resumed after a stop keeps each wait's original expiry and replays any outcome settled while it was stopped.

## Consequences

- One row decides a wait's outcome, which is what makes "an Event before expiry wins" hold.
- A wait's timing follows the control plane's clock, not the Runner's.
- An open wait of a stopped Run stays in the open-wait index until its expiry passes, and settling it then resumes nothing.

## Not doing

- `DurableDeferred.raceAll` in `waitFor`.
- A cancellation result type for a wait.
