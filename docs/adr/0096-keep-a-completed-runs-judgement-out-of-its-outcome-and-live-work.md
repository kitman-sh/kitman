# Keep a completed Run's Judgement out of its outcome and out of live work's way

- Status: Accepted
- Date: 2026-11-14
- Amends: [ADR-0085](0085-finish-the-oldest-run-first.md) (a completed Run's Judgement), [ADR-0072](0072-draw-a-run-as-the-steps-it-reached.md) (the display state)
- Amended by: [ADR-0108](0108-show-a-runs-alignment-beside-its-display-state.md) (the Alignment no longer counts toward the display state) and by [ADR-0108](0108-give-each-loop-its-own-intent-keep-alignment-out-of-display-state-and-let-only-stated-rules-block-a-build.md) (a Run's Alignment no longer counts toward its display state)

## Context

A completed Run's final Judgement is a StepAttempt created when the Run completes. ADR-0085 claims it after all work that moves a Run forward, but once a Runner claims it, it keeps the slot until it ends. Two Builds that had completed and opened ChangeRequests each got a `judge:1` Step. Each waited about two hours, took a slot while live Runs came in, failed when the Harness hit its weekly limit, and turned its finished Run from succeeded to `partial: judge:1 failed`.

## Decision

- A Run's display state leaves out every Step whose first attempt started at or after the Run settled. Such a Step did none of the Run's work, so its failure or its retries do not make the Run partial or retried. The Run page still shows the Step. The Alignment the final Judgement sets shows beside the display state and never changes it (ADR-0108).
- A completed Run's running Judgement gives its slot up to live work. At each heartbeat of its lease, Kitman checks whether the Runner's replica has no room left and work that moves a Run forward waits for this Runner. If both are true, it cancels the Judgement. The heartbeat then tells the Runner the Work Unit is settled, the Runner stops the judge, and the freed slot claims the live work. The Judgement is skipped, so the Run's Alignment is `unverified`.
- A Judgement of a Run still going does not yield, as ADR-0085 keeps its Run's place.

## Consequences

- A completed Run can stay `unverified` when its Runner is busy, instead of being judged late.
- Kitman cancels the Judgement when live work is offered to this Runner, even if another Runner with a free slot takes that work first. The Judgement is lost then, though no live Run would have waited for it.
- A replica with no `maxConcurrentRuns` always has room, so its Judgements never yield.
- Each agent Step heartbeat makes one more indexed read, to tell a completed Run's Judgement from other Steps. The claim reads run only for that Judgement.

## Not doing

- Running the final Judgement before the Run settles. That would hold the Run, and its delivery, on the judge.
- Offering a yielded Judgement again later. It would keep coming back after the Run's outcome is settled.
