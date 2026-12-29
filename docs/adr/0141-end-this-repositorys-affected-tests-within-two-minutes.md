# End this repository's affected tests within two minutes

- Status: Accepted
- Date: 2026-12-29
- Amends: [ADR-0128](0128-verify-in-an-inner-and-a-gate-tier.md) (what `affected` covers in this repository)

## Context

`test`'s `affected` command ran every test that imports a changed module. Following imports, a merge since 22 December affected about 2,400 of the 3,100 recorded seconds of Vitest's files at the median, so a Build round took 21 to 25 minutes with half a Runner slot, and rounds waited for each other. GitHub runs the whole suite on each pull request and again in the merge queue, so a Build round does not have to prove everything.

## Decision

- `bun run test:affected` runs the changed Vitest files, whatever they take. After them it runs the nearest others by imports, as many as its workers finish in time: 60 recorded seconds for each. A file that takes longer than that alone runs only when it changed.
- Direct importers come first but have no guarantee: in 87 of 206 merges the changed tests and direct importers together were more than six workers finish in time.
- The choice depends on the change, the tree and the number of workers alone. The output says how many files were left out, and names the nearest.
- `bun.lock`, the root `package.json`, `tsconfig.base.json` and `vitest.config.ts` no longer run all of Vitest's files. They choose among all of them, some of each package. A workspace's manifest reaches that workspace and what imports it. With any of these the other suites, which are quick, run whole.
- After 110 seconds the run is stopped with its results kept. It passes when a test file finished, none failed, and each changed test and each other suite finished.

This is a choice for this repository, made in its own script. Kitman sets no limit on a repository's checks and doesn't choose their tests.

## Consequences

- A Build round can miss a failure in a test further from its change. CI finds it before the merge, and Shepherd fixes it then.
- The recorded seconds in `scripts/vitest-shard-sequencer.ts` now also decide what a Build runs, so they must stay current.
