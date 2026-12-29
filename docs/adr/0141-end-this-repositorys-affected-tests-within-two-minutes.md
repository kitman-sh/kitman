# End this repository's affected tests within two minutes

- Status: Accepted
- Date: 2026-12-29
- Amends: [ADR-0128](0128-verify-in-an-inner-and-a-gate-tier.md) (what `affected` covers in this repository)

## Context

`test`'s `affected` command ran every test that imports a changed module. Following imports, a merge since 22 December affected about 2,400 of the 3,100 recorded seconds of Vitest's files at the median, so a Build round took 21 to 25 minutes with half a Runner slot, and rounds waited for each other. GitHub runs the whole suite on each pull request and again in the merge queue, so a Build round does not have to prove everything.

## Decision

- `bun run test:affected` chooses, before it starts, the Vitest files that its workers end within 80 seconds on a busy Runner. First the changed ones, the shortest first so that most of them run. Then the nearest others by imports.
- A changed test file that does not fit, or that alone takes longer than that, is named before the run and left to CI. The output tells the agent to run each one it worked on with `bun run test:vitest <path>`.
- Direct importers come first but have no guarantee: in 87 of 206 merges the changed tests and direct importers together were more than six workers finish in time, even at 60 recorded seconds each.
- The choice depends on the change, the tree and the number of workers alone. The output says how many files were left out, and names the nearest.
- `bun.lock`, the root `package.json`, `tsconfig.base.json` and `vitest.config.ts` no longer run all of Vitest's files. They choose among all of them, some of each package. A workspace's manifest reaches that workspace and what imports it. With any of these the other suites are affected whole.
- The other suites have the seconds they take on a busy Runner recorded. Those a change affects run beside Vitest while they end in the same 80 seconds: first those whose own test file changed, then the shortest. The rest are left to CI, and one whose own test file changed is named as such.
- When nothing the change affects ends in time, no test runs, the output says so and the check passes. A check that ran one too long file would be stopped each time, and its Build could never pass.
- The limit of 110 seconds is a safety net: it stops a run only when files take longer than expected. A stopped run keeps its results. It passes when a test file finished and no test failed, also not in a file that did not finish. What did not finish is named and left to CI, a changed test file too: some take longer than the limit on a busy Runner, so a Build that changed one could never pass. Only a suite other than Vitest's whose own test file changed must finish.
- `test`'s whole command, `bun run test:proven`, also ends in the affected tests when a person or an agent runs it with `kitman verify run` on work that is not a clean commit of `master`. Without `--changed`, such a run took a Runner's check slot for up to 30 minutes. Kitman keeps no result of a `kitman verify run`.
- A Verification always gets the whole suite from `test:proven`, or the merge queue's proof, on a feature branch too. Kitman keeps its result by tree and command, and a Release accepts one of the last day from any branch, so a short run there could release code whose whole suite never ran. A run that `test:proven` cannot place counts as a Verification.

This is a choice for this repository, made in its own script. Kitman sets no limit on a repository's checks and doesn't choose their tests.

### Why 80 seconds, and what a file costs

Every worker first had 60 recorded seconds, then 40, and changed files had no limit. Runs were still stopped at 110 seconds: one had 42 changed files and finished 11. Recorded seconds left out two things. Vitest takes about 3 seconds to start each file on a busy Runner, and some files that start real processes took up to seven times what CI recorded.

So a file now costs 3 seconds plus 1.4 times its recorded test seconds, or the most it was seen to take on the Runner for the 13 worst. The files are laid out over the workers in the order they start, and the last must end within 80 seconds. About 12 seconds pass before the first test, so such a run ends within 100.

This was checked on 19 runs of 29 December 2026, most of which the numbers were fitted to. The 15 that were stopped come out at 104 seconds or more. The 4 that ended took no longer than it says.

## Consequences

- A Build round can miss a failure in a test further from its change, or in a changed test file that was left out or did not finish. CI finds it before the merge, and Shepherd fixes it then.
- The recorded seconds in `scripts/vitest-shard-sequencer.ts`, those of the slowest files in `scripts/test-distance.ts` and of the suites in `scripts/test-affected.ts` now also decide what a Build runs, so they must stay current.
