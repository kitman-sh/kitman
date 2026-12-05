# Show a Run's Alignment beside its display state

- Status: Accepted
- Date: 2026-12-05
- Amends: [ADR-0072](0072-draw-a-run-as-the-steps-it-reached.md) (what makes a Run partial), [ADR-0096](0096-keep-a-completed-runs-judgement-out-of-its-outcome-and-live-work.md) (the Alignment counting toward the display state)

## Context

ADR-0072 made a completed Run partial when its alignment verdict was `not_aligned`, and ADR-0096 kept that rule. A Run that landed its change with every Step and check passing then read as partial on the final Judgement's say alone, so its display state no longer told whether its work finished.

## Decision

- A Run's Alignment never changes its display state. A completed Run is partial only when a Child Run failed or was skipped, an agent Step or check failed and was caught, or its output or a Run below it lists `unsettled` items. With nothing missing it shows succeeded, whatever its verdict.
- `runDisplay`, the Run list's state filter and the Run page's partial banner follow this rule.
- The Alignment stays a badge beside the display state on the Run page, in `kitman run show` and on its card in My Teams.
- A top-level completed Run that is `not_aligned` still goes to Needs you and tells its owner once.

## Consequences

- A succeeded Run can be `not_aligned`. Its badge and Needs you card are where the verdict shows.
- Runs that settled before this decision are not re-labelled; their display state is computed again on read and follows the new rule.
