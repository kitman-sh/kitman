# Give work a resource class and a Runner a pool for each

- Status: Accepted
- Date: 2026-12-24
- Task: KIT-1455
- Amended by: [ADR-0137](0137-run-every-deploy-beside-a-runners-slots.md) (every deploy runs beside the slots, `exclusive` work and CPU contention)
- Amends: [ADR-0097](0097-keep-runner-settings-in-the-control-plane.md) (the `concurrency` and `verificationConcurrency` settings), [ADR-0124](0124-claim-overdue-runs-ahead-of-runs-in-progress-every-other-claim.md) (one claim turn for each replica), [ADR-0096](0096-keep-a-completed-runs-judgement-out-of-its-outcome-and-live-work.md) (what a Judgement yields its slot to)

## Context

A Runner had one `concurrency` for all its work and `verificationConcurrency` as a cap inside it. An agent Step mostly waits on its model, while a Verification keeps several cores busy, yet both took the same slots. A Runner with room for many agents either ran too many checks or needed the second cap. A Runner with few slots left its CPU idle while its agents waited. The kind of a Work Unit also decided its cost: an agent Step that runs a benchmark, or a check that only calls a service, had no way to say so.

## Decision

- Every Work Unit has a resource class: `io`, `compute` or `exclusive`. `work_units.resource_class` stores it. Programs, agent Steps and Steps that only read git are `io` by default. `verify`, `command`, `measure` and `runDeploy` Steps are `compute`.
- A call, a defined Step or a Loop can declare another class. The nearest to the Step applies. `isolated: true` on a `verify` is `exclusive`.
- A Runner has two pools, set by `ioConcurrency` (`auto` is 12) and `computeConcurrency` (`auto` is sized by the machine's cores and memory). Neither limits the other. A claim names the pool of its slot, and each pool has its own claim turn.
- `exclusive` work takes a compute slot. The process that claims it stops claiming `compute` work, waits for what is running to end, and then runs it alone. `io` work keeps running and is claimed as usual.
- The systemd scope of `io` work has `CPUWeight=5`, and that of `compute` work 500. Checks in `srt` run in the Runner's own cgroup, at the default of 100. Containers get shares in the same proportion.
- Host pressure acts on classes: memory pressure holds all claims but the one for deploys to targets that name the Runner (KIT-1565), and CPU contention runs `compute` work one at a time.
- The settings, the claim and the Work Units change shape, so the Runner's client protocol goes from 5 to 6. A Runner on 5 finishes the work it holds and is refused new work until it updates.
- The migration turns a stored `concurrency` into `ioConcurrency`, raised to at least 8, and `verificationConcurrency` into `computeConcurrency`. A setting nobody stored stays unset, and so becomes `auto`.

## Consequences

- Agents waiting on a model never hold back checks, and checks never hold back agents.
- `computeConcurrency` is no longer capped by the other setting. A Runner that was held to one Work Unit in all by `concurrency` 1 can run more `compute` work after the upgrade, unless its Verification concurrency was set too.
- An agent that starts a heavy build by itself still uses the CPU, but yields to checks that want it.
- `exclusive` no longer waits for agent Steps to end, so an agent's own commands can still disturb a benchmark, at a hundredth of its CPU weight, or a twentieth in `srt`.
- A benchmark waits for the longest `compute` work its process is running.

## Not doing

- A class for each resource, such as memory or disk: nothing yet needs more than the two pools.
- Stopping `io` work for `exclusive` work: a killed agent Step loses paid model work.
- Keeping the old settings as aliases: Kitman is on 0.x, and the migration carries the values over.
