# Verify in an inner and a gate tier

- Status: Accepted
- Date: 2026-12-24
- Task: KIT-1456, KIT-1590
- Amends: [ADR-0112](0112-describe-a-repository-to-kitman-with-define-repository.md) (what a check declares)

## Context

Every `verify` that named no checks ran all of them, the repository's pipeline included. A Build verifies in each round of its rally, so one Build ran the whole pipeline several times, and Shepherd ran it again before the merge. Most of a round's wait was for checks whose answer only matters once, on the head that lands. The test suite also ran whole in each round, though a round's fix touches a few modules.

## Decision

- A check has a `tier`: `inner` checks run in every round of the work, `gate` checks once, before the change lands. A check with `pipeline` or `readsTarget` is `gate` when it declares none, and every other check is `inner`. A pipeline check cannot be `inner`.
- `verify` takes `tier`: `inner`, `gate`, `landing` or `all`. `all` is the default and does what `verify` did before.
- `rallied`, and the Steps of Build before it, verify with `inner`. A pipeline check an agent names there does not run.
- A check may give `affected`, the command an `inner` or `landing` verify runs in its place, which covers only what the change affects. The Runner gives the head's checks the baseline commit, where the head left its base branch (KIT-1490), in `KITMAN_BASE_REVISION`.
- A landing verifies with `landing` when the forge must pass its own checks before it merges into the target. That runs the `inner` checks and the `gate` checks, but not a pipeline check, and runs `affected` for each check that gives it, whatever its tier. So a `gate` check the forge does not run still runs once before the change lands, and no check that gives `affected` runs its whole `command` at the head. A landing's checks of the target, at its head and on a train, follow the same rule; at the target's own head they run whole, as nothing is affected there.
- `pipelineStatus`, asked with `forgeChecksRequired: true`, says whether the forge must, from the target's branch rules, or from "Pipelines must succeed" on GitLab. Only what is about to verify a landing asks, since it costs forge calls. The landing uses the evidence a Build stored for the tree, and still leaves a test that never ran to a person. When the forge requires no checks, or Kitman cannot tell, the landing verifies with `all`.
- A Release's gate always verifies with `all`.
- `kitman verify run --changed`, which an agent runs on its work before it submits, leaves `gate` checks out and says so. It runs one it is given by name.
- When `affected` failed at the head on tests its JUnit report names, the baseline is asked only of the files that hold them, and those it skipped, in the way the next point describes (KIT-1614). A failure a fresh service may judge asks this though the whole check's evidence is stored, since stored evidence lacks each test's outcome. The failure is pre-existing when every failed test fails there too, which one new at the head does not. Kitman says the check passed there only when each of them ran and passed there. A settled verification keeps what it found, though a later one compares the same evidence with another baseline. The baseline runs the whole `command` when a failure names no test, when 50 or more failed, or when those files cannot tell. A plain `affected` would run nothing there, pass, and charge every old failure to the change. A fresh service that judges those failures runs only those files too, at the head. A check that ran out of time is asked of no baseline and no fresh service: its report names only the tests it reached, and asking would cost that time again.
- When `affected` passed at the head but skipped tests, the baseline is asked only whether those ran there (KIT-1578). The Runner gives the baseline's checkout a history whose last commit added the files that hold them, changing no file, and runs `affected` against the commit before it. Evidence of the whole check stored there does instead when it names the tests that ran; a pass that left no report does not. It runs the whole `command` when a test's report names no file, when that run's reports tell nothing of a skipped test or its file, or when a rerun at the head then fails one. The narrowed run's evidence has a key of its own, and the head's evidence holds the comparison.
- Evidence is keyed by the command that ran. A whole check's evidence at a tree also answers for `affected` there. Evidence of `affected` never answers for the whole check.

## Consequences

- A Build round costs what its change affects, and the pipeline runs once.
- A failure only the pipeline shows is found after the Build, by Shepherd, and fixed there.
- The Runner and the forge do not both run the whole suite for a landing, so landings hold a Runner's slots for as long as a Build round does.
- A test that `affected` wrongly leaves out is not run in a Build, nor by the Runner in a landing the forge must pass. Only a `gate` check without `affected`, or a forge pipeline, that runs the whole suite finds it, so a repository that gives `affected` needs one.
- A repository whose only checks are `gate` checks gives a Build no evidence of its own. The implementer's suggested checks run instead, and with none the Build says that no check ran on its head.

## Not doing

- A setting for what a landing runs: the forge's own rules already say whether it must pass its checks.
- Columns for `tier` and `affected` on the checks approved in Kitman: `kitman.config.ts` is where a repository describes its checks. An approved check gets its tier from its two flags.
- Reusing `changedCommand` as `affected`: it compares with uncommitted changes, such as `vitest --changed`, and a Runner's checkout has none, so it would run nothing.
