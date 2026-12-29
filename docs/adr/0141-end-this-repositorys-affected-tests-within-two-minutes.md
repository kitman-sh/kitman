# End this repository's affected tests within two minutes

- Status: Accepted
- Date: 2026-12-29
- Amends: [ADR-0128](0128-verify-in-an-inner-and-a-gate-tier.md) (what `affected` covers in this repository)

## Context

`test`'s `affected` command ran every test that imports a changed module. Following imports, a merge since 22 December affected about 2,400 of the 3,100 recorded seconds of Vitest's files at the median, so a Build round took 21 to 25 minutes with half a Runner slot, and rounds waited for each other. GitHub runs the whole suite on each pull request and again in the merge queue, so a Build round does not have to prove everything.

## Decision

- `bun run test:affected` starts the changed Vitest files first, whatever they take. After them it runs the nearest others by imports, as many as its workers finish in time: 40 recorded seconds for each, less what the other suites take. A file that takes longer than that alone runs only when it changed.
- Direct importers come first but have no guarantee: in 87 of 206 merges the changed tests and direct importers together were more than six workers finish in time, even at 60 recorded seconds each.
- The choice depends on the change, the tree and the number of workers alone. The output says how many files were left out, and names the nearest.
- `bun.lock`, the root `package.json`, `tsconfig.base.json` and `vitest.config.ts` no longer run all of Vitest's files. They choose among all of them, some of each package. A workspace's manifest reaches that workspace and what imports it. With any of these the other suites are affected whole.
- The other suites count too. Each has the processor seconds it took alone recorded, and those a change affects run beside Vitest, the shortest first, within half of the time at most. One whose own test file changed always runs; the rest are left to CI and named.
- After 110 seconds the run is stopped with its results kept. It passes when a test file finished and no test failed, also not in a file that did not finish. What did not finish is named and left to CI, a changed test file too: some take longer than the limit on a busy Runner, so a Build that changed one could never pass. Only a suite other than Vitest's whose own test file changed must finish.
- `test`'s whole command, `bun run test:proven`, also ends in the affected tests when a person or an agent runs it with `kitman verify run` on work that is not a clean commit of `master`. Without `--changed`, such a run took a Runner's check slot for up to 30 minutes. Kitman keeps no result of a `kitman verify run`.
- A Verification always gets the whole suite from `test:proven`, or the merge queue's proof, on a feature branch too. Kitman keeps its result by tree and command, and a Release accepts one of the last day from any branch, so a short run there could release code whose whole suite never ran. A run that `test:proven` cannot place counts as a Verification.

This is a choice for this repository, made in its own script. Kitman sets no limit on a repository's checks and doesn't choose their tests.

### Why 40 seconds

The first Runs with 60 seconds for each worker were stopped at the limit. In seven test reports of five Builds on a busy Runner, 75 test files took 1.2 times their recorded seconds at the median and 2.1 times at the 90th percentile. A whole report took 1.25 to 1.7 times as long. At 1.7 times, 40 recorded seconds take 68, which leaves room for the start and the database migration.

## Consequences

- A Build round can miss a failure in a test further from its change, or in a changed test file that did not finish. CI finds it before the merge, and Shepherd fixes it then.
- The recorded seconds in `scripts/vitest-shard-sequencer.ts` and of the suites in `scripts/test-affected.ts` now also decide what a Build runs, so they must stay current.
