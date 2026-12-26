# Verify in an inner and a gate tier

- Status: Accepted
- Date: 2026-12-24
- Task: KIT-1456
- Amends: [ADR-0112](0112-describe-a-repository-to-kitman-with-define-repository.md) (what a check declares)

## Context

Every `verify` that named no checks ran all of them, the repository's pipeline included. A Build verifies in each round of its rally, so one Build ran the whole pipeline several times, and Shepherd ran it again before the merge. Most of a round's wait was for checks whose answer only matters once, on the head that lands. The test suite also ran whole in each round, though a round's fix touches a few modules.

## Decision

- A check has a `tier`: `inner` checks run in every round of the work, `gate` checks once, before the change lands. A check with `pipeline` or `readsTarget` is `gate` when it declares none, and every other check is `inner`. A pipeline check cannot be `inner`.
- `verify` takes `tier`: `inner`, `gate` or `all`. `all` is the default and does what `verify` did before.
- `rallied`, and the Steps of Build before it, verify with `inner`. A pipeline check an agent names there does not run.
- A check may give `affected`, the command an `inner` verify runs in its place, which covers only what the change affects. The Runner gives the head's checks the baseline commit in `KITMAN_BASE_REVISION`.
- The baseline never runs `affected`: nothing is affected there, so it would pass and charge every old failure to the change. It runs the whole `command`, and only when `affected` failed or skipped a test at the head.
- Evidence is keyed by the command that ran. A whole check's evidence at a tree also answers for `affected` there. Evidence of `affected` never answers for the whole check.

## Consequences

- A Build round costs what its change affects, and the pipeline runs once.
- A failure only the pipeline shows is found after the Build, by Shepherd, and fixed there.
- A test that `affected` wrongly leaves out is not run in a Build. Only a `gate` check, or a forge pipeline, that runs the whole suite finds it, so a repository that gives `affected` needs one.
- A repository whose only checks are `gate` checks gives a Build no evidence of its own. The implementer's suggested checks run instead, and with none the Build says that no check ran on its head.

## Not doing

- Columns for `tier` and `affected` on the checks approved in Kitman: `kitman.config.ts` is where a repository describes its checks. An approved check gets its tier from its two flags.
- Reusing `changedCommand` as `affected`: it compares with uncommitted changes, such as `vitest --changed`, and a Runner's checkout has none, so it would run nothing.
