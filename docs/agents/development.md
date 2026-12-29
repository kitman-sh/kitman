# Development guidance

Use the root and affected workspace `package.json` files as the source of truth for scripts, dependencies, and exports. Run commands from the repository root unless stated otherwise.

## Package boundaries

Internal packages expose Effect-native APIs. The public SDK offers both `@kitman-sh/sdk/effect` and a Promise adapter at `@kitman-sh/sdk`; see [the boundary decision](../adr/0003-effect-native-package-boundaries.md).

`@kitman-sh/sdk/loop` holds what an author writes a Loop, Step, Kit or test with. The engine's internals that the program host, the Runner and the repository's own tooling need, such as `executeLoop`, `takeStep` and the `*Deferred`s, are in `@kitman-sh/sdk/loop/internal`, which is not published; export a new internal there, not from `loop/index.ts`.

The Runner starts git only through [`checkout-git.ts`](../../packages/agent-runtime/src/checkout-git.ts), and a test fails for any other call. An agent or a check writes to a checkout while the Runner works in it, so `gitAt` names the repository the Runner noted when it made the checkout (`settleCheckout`), and offers only git commands that never start git in a repository nested in it. `git add`, `git status` and `git merge` do start one: use `stageAll`, `nothingStaged` and `mergeInto`.

Find existing implementations and tests in the [source map](../../CONTEXT-MAP.md#source-navigation) before adding a pattern. The app (`apps/web`) and the public site (`apps/site`) use Nuxt/Vue and draw Kitman from `packages/brand`; the CLI's interactive UI uses OpenTUI/Solid.

For Effect API questions, inspect the installed version and the pinned source checkout in `.repos/effect`. If that checkout is missing, run `bun run effect:prepare`. The [preparation script](../../scripts/prepare-effect.sh) owns the pinned revision; it requires a clean checkout and may fetch from the network.

## Verification

- Kitman uses unit tests only. Do not add end-to-end, browser, or Playwright suites.
- Use workspace scripts for focused checks, for example `bun --filter @kitman/core typecheck` and `bun --filter @kitman/core test`. Inspect that workspace's test script before forwarding test-runner flags.
- Root `bun run typecheck` covers all workspaces; use it when the change crosses package boundaries. Check the tests with `kitman verify run --changed`, or one file with `bun run test:vitest <path>`. Agents never run the whole suite by hand with `bun run test`, as CI runs it before the merge.
- Typecheck needs Bun 1.5.0 or later as the first `bun` on `PATH` after Bun's own directory, because `bun run` removes that directory from `PATH` for nested commands. Older versions reject `bun check --no-script` or `--runExternalCode`. Keep `--no-script`: without it, a package's `check` script replaces the type check, and a passing script hides type errors.
- `tsc --noEmit` fails at once here and names `bun check --no-script -p <workspace>`, which finds the same errors in a fraction of the memory. [`scripts/guard-tsc.ts`](../../scripts/guard-tsc.ts), which `bun install` runs, puts that in place of the installed `tsc`. Any other `tsc` command still runs, such as the declaration emit in `packages/npm-release`; a script that needs the compiler itself for a type check runs `realTsc`, as `scripts/benchmark-checks.ts` does.
- `tsconfig.vue.json` in `apps/web` and `apps/site` extends `.nuxt/tsconfig.app.json` with the `vize` TypeScript 7.1 content mapper so `bun check --no-script --runExternalCode` checks `.vue` scripts and templates directly without breaking `oxlint` on `.nuxt/tsconfig.app.json`. Declaration emit in `packages/npm-release` stays on `tsc`.
- Root `bun run test` runs vitest under Bun everywhere, as CI does: `vitest` alone starts under whatever `node` is, and `vitest.config.ts` refuses that at the root. For a focused root run use `bun run test:vitest <path>`. It also stops Bun loading a root `.env` into the workers, so the real-Postgres tests only ever use a `POSTGRES_URL` set in the shell: point that at a disposable database, because they drop tables. A workspace's own `test` script still runs under Node on a machine with real Node, so a pass there does not speak for the release gate.
- `bun run test:affected` runs, within two minutes, the tests nearest a change since the merge base with origin's default branch, uncommitted changes included. Of Vitest's test files it takes the changed ones, the shortest first, then the nearest others by imports ([`scripts/test-distance.ts`](../../scripts/test-distance.ts)): direct importers first, and the changed packages' own before others. It takes as many as the workers in `VITEST_MAX_WORKERS` end within 80 seconds on a busy Runner. Before it starts, it names each changed test file that does not fit: run each one you worked on with `bun run test:vitest <path>`. The same change always chooses the same files, and it prints how many it left to CI, which runs them all before the merge ([ADR-0141](../adr/0141-end-this-repositorys-affected-tests-within-two-minutes.md)). A test file that takes longer than that alone never runs here, even when it changed itself, so split one that grows that long. The other suites of `bun run test` follow the imports with `--changed` and run beside Vitest while they end in the same time: those whose own test file changed first, then the shortest. Those left out are named. When nothing the change affects ends in time, it runs no test, says so and passes. [`scripts/test-affected.ts`](../../scripts/test-affected.ts) lists each suite's seconds on a busy Runner and the files it reads without importing them, which run that suite whole; any `package.json`, `bun.lock`, `tsconfig.base.json` and the root `vitest.config.ts` run each of them whole, within the same time. For Vitest, a workspace's `package.json`, or another file of it that isn't code, counts as close to all of that workspace's tests; `bun.lock`, the root `package.json`, `tsconfig.base.json` and `vitest.config.ts` choose among all tests. It follows a relative path in quotes, but not a path a test puts together, such as the SQL and snapshots the migration-history tests read, so after editing one, run the test that reads it with `bun run test:vitest <path>`. As a safety net, a run that isn't done after 110 seconds is stopped: it passes with the results so far, unless a test failed, no test file finished, or a suite other than Vitest's did not finish though its own test file changed. It names what did not finish, changed test files first: CI runs those, so there is nothing to fix. Without a merge base it runs every test. A Build's verify runs it as `test`'s `affected` command, against `KITMAN_BASE_REVISION`; the gate runs `test`'s whole command.
- Under a Kitman check, Vitest writes its JUnit report after every test file ([`scripts/vitest-kept-report.ts`](../../scripts/vitest-kept-report.ts)), and names each failed test as it fails, so a run stopped at its time limit keeps the results of the files it finished and the failures in the others. `bun test` writes its reports only as each run ends.
- A pull request's CI runs the Vitest tests its change may affect, chosen by [`scripts/test-pull-request.ts`](../../scripts/test-pull-request.ts): the changed ones, those that read files of the whole repository instead of importing them, then the nearest others by imports, on at most 4 shards. The merge queue runs every test, so a test left out can still stop the merge there. A change to the dependencies, the test setup or `ci.yml` runs them all. A new test that reads files all over the repository belongs in that script's `wholeRepositoryTests`, as no import leads to it.
- `bun run test:proven` is the whole `test` check of `kitman.config.ts`, which a baseline, a landing and a Release run. The merge queue already ran the whole suite on each commit that became `master`'s head, so there it asks GitHub whether the required check `platform` passed on exactly that commit, says so and ends. A `kitman verify run` of work that is not a clean commit of `master` gets `bun run test:affected` instead, as Kitman keeps no result of it. A Verification never does, whatever it has checked out: Kitman keeps its result for the tree, and a Release takes that as proof. It runs `bun run test` instead when the checkout has uncommitted changes, when the merge queue shows no such pass, and when GitHub cannot be asked. A pull request's run is no proof, because it tested the branch merged with its target. It remembers nothing between runs: what a check may write to that outlasts it, an agent may write to as well, and Kitman already keeps a check's result for each tree.
- Without `POSTGRES_URL` the real-Postgres tests skip, and `bun run test` says so at the end of its output. With it, `bun run test` and `bun run test:vitest` migrate that database first, so one real-Postgres test runs alone, as a Build's reproducing check does with `partOf: 'test'` (KIT-1613). `kitman.config.ts` asks a Runner for a disposable Postgres in `sandbox.services`, so a Build's checks run them, as CI does; a Runner that cannot start one fails the verification instead. It names `test` as the check that uses it, so a `test` failure whose tests pass at the baseline runs once more on a fresh one before it is charged.
- Before any test, the global setup of `packages/db`, `packages/application` and `apps/api` saves the template that scratch databases are copied from, which replays every migration: 4 s on a check's Postgres in memory, over a minute on a busy disk (KIT-1445). Set a suite's shared state up in `beforeAll` too, not in its first test: a hook has 10 minutes, a test 30 seconds, and later tests need what the first one would have made.
- Contract tests share that database and run side by side, so none may write a row that stops the others, such as an `admission_holds` row, which holds every Run admission: use `databaseBefore` from `@kitman/db/migration-test-support`, as `admission-hold.contract.test.ts` does. A suite whose `beforeAll` meets such a hold fails with `AdmissionsHeld`, and vitest reports each of its tests as skipped though `POSTGRES_URL` is set (KIT-1013).
- `bun run test:environments` holds the pinned Engine to `engineSuite` with real VMs, run as the service `kitman runner engine install` writes beside an Egress run the same way, and fails where it cannot start one. It needs KVM, a systemd user manager, unprivileged user namespaces, `openssl`, `herdr-core`, Docker and the network; it downloads the Engine, and the pinned Harnesses, once, into `$XDG_CACHE_HOME/kitman-test-environments`, and its images each time, and builds [Kitman's own Environment image](#the-environment-image) with Docker. Once every case has passed, it writes `environment-suite.json` beside the pin, which a unit test compares with it; [raising the Engine's version](#raising-the-engines-version) says how to use that. A failed or skipped case, or a machine without KVM or Docker, ends it with a non-zero exit code and writes nothing. `--check` runs the same cases, two files at a time, and writes nothing in the checkout; `--job 'engine egress'` does so for the files it names. `bun run test`, `test:vitest` and `test:affected` never start a VM: they leave these files out and say so at the end. CI's `environments` jobs run all of them in the merge queue when the change touches what the tests reach through imports, or what `alsoCovered` in [`scripts/real-vm-jobs.ts`](../../scripts/real-vm-jobs.ts) lists, and on a pull request only when it changes one of these test files or `ci.yml`. So a change to the Runner can pass its pull request and fail in the queue: run the files it concerns here first. Otherwise CI skips them, so a merged commit or a Release has not always passed them. No Kitman check starts a VM. `realVmJobs` there divides the files among the jobs: a command of files must end within two minutes on GitHub's runners, so split a file that takes longer. A new file needs no entry there: it gets a command of its own, so changes that each add one do not conflict. The job puts `/tmp` on btrfs, which clones the disks a snapshot copies. A file that saves a snapshot leaves it for the file that starts from it, the next command of its job; that one makes its own when there is none, as in a run here. A runner there has 4 processors with nested virtualization, and a first VM of Kitman's image starts at once only because the job makes the image's disk beforehand (`apps/cli/src/share-images.ts`). To look into a failure, run `bun run test:environments --job '<file>'` here. Its cases are in `apps/cli/src/environments-*.test.ts`, each file on an Engine of its own, and share one build of Kitman's image; a new test that starts a VM goes in a file of that name, and `scripts/test-environments.test.ts` fails for one elsewhere. `test:environments` runs the files in `measuringFiles` there after the others, each alone, since their times hold only on a machine that is not busy. Other packages test against `makeInMemoryEngine`, which the same suite holds to the same behavior.

- Root `bun run lint` includes code lint, Vue template lint, and formatting checks. Formatting currently covers `apps`, `packages`, `scripts`, and selected root configuration files, not root Markdown or `docs`.
- The formatter is oxfmt, configured in `.oxfmtrc.json`; the linter is oxlint. Format the files you changed with `node_modules/.bin/oxfmt <paths>`, or everything with `bun run format`. Never run prettier: it wraps at 80 columns, and oxfmt keeps the objects it expanded, so the diff spreads over whole files.
- `bun run lint:code` runs `scripts/lint-code.ts`: oxlint's six shards, two at once with a budget (`GOMAXPROCS`) of 4 or 5 and three at most, sharing the machine's cores where no budget is set, each diagnostic printed as one `file:line:col: error rule: message` line wherever it runs, so a failure reads the same in a job log, a Step's check output and a terminal. `bun scripts/lint-code.ts <paths>` lints just those paths the same way.
- `bun test ./scripts/busy-machine.test.ts` runs the tests that once failed on a busy machine, with their core shared or with their processes, file calls and Web Crypto answering late. It takes about four and a half minutes and no gate runs it, because it loads the machine. Run it after changing one of those tests or how it moves the test clock.
- `bun scripts/benchmark-outline.ts` fails when reading the shipped Loops' outlines takes 2 seconds of CPU time or 20 seconds or more. No gate runs it, because contention on a busy Runner slows the read. Run it after changing the outline reader or a shipped Loop.
- For documentation-only changes, check relative links, heading anchors, and `git diff --check`; application builds and tests are unnecessary unless executable examples or behavior changed.
- `bun scripts/measure-large-repository.ts <https URL or directory>` measures how a repository behaves in an Environment, beside a worktree on the machine. No gate runs it: for a very large repository it takes hours and tens of GB. [Its results](../research/environments/large-repositories.md) are for smolvm 1.45.0, so run it again when a new version may change them.

## Raising the Engine's version

Kitman runs one version of smolvm, pinned with the sha256 of each architecture's archive in [`engine-release.ts`](../../packages/agent-runtime/src/environment/engine-release.ts). A version may only be pinned once `bun run test:environments` has passed on it. [`environment-suite.json`](../../packages/agent-runtime/src/environment/environment-suite.json) records that, and `environment-suite.test.ts` fails, with or without KVM, while the version or a hash differs from the record.

1. Read smolvm's release notes since the pinned version, for changes to its HTTP API, its mediated egress and its checkpoints.
2. In `engine-release.ts`, set the version and both hashes, from the release's own checksums.
3. Run `bun run test:environments` on a Linux machine with KVM. It takes a few minutes and downloads the new version.
4. Commit `environment-suite.json` with the pin. Never edit it by hand: when a case fails, keep the old version, or change Kitman for the new one and run it again.

The record names the one architecture the suite ran on. The other architecture's archive is only held to its hash when it is installed.

If smolvm stops being released or can no longer be used, the way out is microsandbox: it passed the same first tests ([ADR-0125](../adr/0125-run-every-run-in-a-microvm-of-its-own.md)). It would replace smolvm behind the `Engine` interface and be held to the same suite; Kitman never keeps two Engines.

## Raising a Harness's version

A Runner fetches Claude Code, Codex, Pi, OpenCode and Antigravity for its Environments at the versions pinned in [`harness-releases.ts`](../../packages/agent-runtime/src/environment/harness-releases.ts), each with a `current` and a `previous` one.

1. Read the maker's release notes since the pinned version, for changes to its archive, its arguments and the setting that switches off its updates.
2. Move `current` to `previous`, and set the new version and the sha256 of its x64 and arm64 archives. Compare each hash with the digest the maker's release page gives.
3. Run `bun run test:environments`. It runs every Harness from its mount and has Codex, Pi and OpenCode fix a test with a fake model. Only the archives of the machine's own architecture are downloaded, and of the previous versions only Codex's.

An Environment's Harnesses and `kitman` share one mount, because the pinned smolvm starts no VM with more than 7.

## Benchmark

[`scripts/benchmark-gate.ts`](../../scripts/benchmark-gate.ts) measures the quality gate in about a minute, with no network, Docker or Postgres. Run `bun scripts/benchmark-gate.ts --sources` once per Runner, and again after a Kit's pinned source changes: it mirrors the Kit sources into `$XDG_CACHE_HOME/kitman-benchmark` and is the one command here that uses the network. Then run `bun scripts/benchmark-gate.ts --prepare` once per checkout, and again after changing tracked files, and `bun scripts/benchmark-gate.ts` for each sample. Its last line is the metrics. `--prepare` refuses to run while a source is missing from the mirror.

Four lanes run side by side: `bun run lint` then `bun run typecheck`; the npm-release tests; the web build and its bundle check; the API image's compile step for x64 then a sixth of vitest. The lanes share the machine, so a step takes longer than it does alone. `gate_ms` adds up the steps, and `target_ms` adds up the ones to lower: npm-release, vitest, the web build and the compile step. Lint and typecheck are near their floor, and their share of `gate_ms` would hide a gain in the others.

The npm-release lane fetches each Kit source from the mirror through a `git` wrapper, which counts the fetch in `kit_source_fetches` and sleeps 0.4 s as a stand-in for the network. A real fetch took about 1.46 s; the delay is scaled down to fit the minute, so `npm_release_ms` shows the direction of a fetching change, not its size in the real gate. Its temporary directory is empty for each sample, because a cache that outlasts a sample would not outlast a job.

`peak_anon_kb` is the largest step's anonymous memory, sampled every 200 ms, because the gate runs those steps in turn. `instructions` counts user-space instructions across every process and varies far less than time.

It leaves out what it cannot reach or fit, so a gain in these needs its own measurement:

- The real-Postgres tests, which skip here, and five sixths of the other vitest files.
- Job setup, and anything that only pays across jobs, such as vitest's module cache.

## Checks benchmark

[`scripts/benchmark-checks.ts`](../../scripts/benchmark-checks.ts) measures the checks a Build runs, each alone, so contention from another lane cannot hide a gain. A sample takes about 45 seconds, with no network, Docker or Postgres. Run `mise exec bun@1.5.0 -- bun scripts/benchmark-checks.ts --prepare` once per checkout, and again after changing tracked files, then the same command without `--prepare` for each sample. Its last line is the metrics. It refuses any Bun but the gate's, which is the version of `bun-types`, and a Runner's own Bun can be older.

A sample runs `bun run typecheck`, `bun run lint`, `bun --filter @kitman/core typecheck` and the npm packages' declaration emit in turn. `checks_ms` adds up typecheck and lint, as a Build runs them one after the other. Each `_peak_anon_kb` is that step's anonymous memory, sampled every 100 ms. `typecheck_instructions` and `lint_instructions` count user-space instructions and vary far less than time.

`--prepare` proves the checks still check, and fails if one does not. It plants a type error in every area `bun run typecheck` covers, including a `.vue` script and template; an Effect violation and a floating promise in each `lint:code` shard; and a type error for the focused check and for the plain `tsc` an editor uses. Each must be reported by file, so a tool that passes without checking cannot read as a gain. These runs take over a minute, so they are in `--prepare`, which Kitman runs on each side of a measurement; `seeds_caught` reports how many passed. The seeds leave the tree when it ends, but a killed run can leave `benchmark-seed-*` files, which then fail the next sample.

It measures a machine with real Node, not the CI image, where `node` is Bun.

`declaration_files` and `declaration_bytes` hold the published `.d.ts` output steady. Their medians are what count: the patched `tsc` sometimes exits 0 with about 63 of the SDK's files missing, and it also orders one file's union members differently between runs, which is why the output is not compared by hash. A change that only reorders output goes unseen here. The step runs `bun x tsc` with `pack.ts`'s options, so it does not follow a change to `pack.ts`'s own command.

It leaves out the web build, npm-release tests and vitest, which `benchmark-gate.ts` holds, and what the editor's language server does.

## Loop Runs benchmark

[`loop-runs-benchmark.main.ts`](../../packages/application/src/loop-runs-benchmark.main.ts) times the Loop page's three Runs reads through `RunOperations.list`. Run it from the repository root:

```sh
bun --no-env-file packages/application/src/loop-runs-benchmark.main.ts
```

Each run creates a fresh database and seeds it with the same rows: 10,000 top-level Runs of other Loops and 500 Builds, each with the journal in `packages/application/fixtures/build-journal.json`, which the Build Loop wrote under `testLoop` with scripted Outputs over two review rounds, and its two Review Child Runs. It creates the database on the server `POSTGRES_URL` names, or else starts a Postgres with Docker and removes it afterwards. After 20 warm-up rounds it times 60 rounds of all three reads.

Its last line is the metrics. `recent_ms`, `week_ms` and `typical_ms` are medians. `recent_queries`, the statements the recent read sends, does not vary between runs; an index does not lower it, a read left out does. The times depend on the machine, so alternate runs of the two commits you compare. It leaves out HTTP, authentication and the browser.

## Runner benchmark

[`scripts/benchmark-runner.ts`](../../scripts/benchmark-runner.ts) measures one Runner's CPU under a batch: 8 Verifications of a pinned commit of this repository, each running `bun run typecheck`, `bun run lint` and `bun run test` with its disposable Postgres, beside 8 idle StepAttempts. It calls no model. Run it from the repository root on the Runner's machine:

```sh
bun scripts/benchmark-runner.ts              # the Runner may use every CPU
bun scripts/benchmark-runner.ts --cpus 8     # the Runner and what it starts on the first 8 online CPUs
```

It needs Linux with systemd and cgroup v2, `systemd-run --user`, and a Docker daemon for the checks' Postgres. Stop other Runners and jobs on the machine for a clean baseline: they add to the load and to `other on the machine`, and it prints what the machine was doing before the batch so a busy one shows. The load average is the whole machine's, so a batch that shared it with other work cannot attribute its load or wall-clock to the Runner; report such a comparison as inconclusive.

At most `--compute-concurrency` Verifications run at once, so the batch runs in waves and takes many minutes; it loads the machine, and the Verifications' `bun install` needs the network. These change the batch:

- `--verifications` (at least 1) and `--steps`: how many of each.
- `--compute-concurrency` (`auto`, the default, or a whole number from 1; `auto` is sized by the machine's cores and memory, as on a Runner): how many Verifications run at once, and so each check's thread budget.
- `--io-concurrency` (a whole number from 1): how many StepAttempts run at once. It must be at least `--steps`, as the StepAttempts hold their slots until the batch ends.
- `--checks typecheck,lint,test` and `--commit <rev>`: each check must be a script of `package.json` at that commit; the commit defaults to `78ea2ffc2`, resolved to its full id in this checkout, so batches on different checkouts verify the same tree and differ only in the Runner's code.

The report prints `io_slots`, `compute_slots`, the thread budget and `verifications_peak`, the most Verifications that ran at once. `--before 15`, `--sample-every 10`, `--session-mib 8` and `--harness-every 10` set the seconds it watches the machine before the batch, how often it samples during it, the size of each fake session, and how often a fake Harness adds a line to it. A session that grows every few seconds is checkpointed in full each minute, as a real one is; the seeded session is relayed as the StepAttempts start, so the Runner's first minute costs more than the rest.

It drives the Runner's own code, `superviseReplica` with `verificationExecutor` and `agentStepExecutor`, against an in-memory control plane, so each StepAttempt runs its transcript relay, checkpoints and polling loops. Its Harness is `scripts/benchmark-runner-harness.ts`, which writes a Claude Code session and adds a line every few seconds; a StepAttempt counts as started once its session is written, polls for its Output every 10 s as the herdr-core backend does, and settles once the last Verification has finished. It starts itself again, without the checkout's `.env`, in a systemd user scope with `Delegate=yes`, and splits that scope's cgroup into `runner`, `checks` and `agents`, so every process is counted in its layer, including the ones that ended. `--cpus` sets the scope's `AllowedCPUs` where the user manager delegates cpuset, and otherwise pins it with `taskset`; it then checks the CPUs the kernel lets it use and stops if they are not the ones asked for. The containers Docker starts are not limited either way, as they are not for a real Runner.

Every number covers one window: from the batch's start until the last Verification's outcome is recorded. It prints the load average and busy cores over the seconds before the batch, with the processes that spent the most then, so a busy machine shows; the wall-clock time of the window; the load averages at its start, every `--sample-every` seconds and at its end; CPU seconds by layer; the commands that spent the most, from a look at every process at each sample, so one that started and ended between two looks is missing there though not from its layer; and each Verification's checks, with the failed tests a failed check's evidence names. A process is named by its `comm` only, never its command line, which can hold a credential. Its last line is the metrics as JSON. The layers are:

- `checks`: every process a Verification starts: git, `bun install`, the checks and the `docker` CLI.
- `runner`: the Runner process and what it starts for its StepAttempts, such as checkpoint pushes, plus the benchmark's own sampling.
- `fake harnesses`: the fake Harness processes.
- `other on the machine`: the machine's busy CPU that none of these account for, including Docker's daemon and every container, the checks' Postgres among them.

A batch is a valid sample when every Verification ran each requested check, whether the check passed or failed, and every fake Harness was live from its start until the last Verification finished. Otherwise it prints what went wrong under "Not a valid sample", reports `"valid":0` in the JSON and exits non-zero. Stopping it, with Ctrl-C or SIGTERM, ends its scope and removes its work directory under `$XDG_CACHE_HOME/kitman-benchmark/runner`. A Postgres a check started is removed by the check. One left after SIGKILL is removed when a later check on the machine starts its Postgres, or by a Runner within 2 minutes.

It leaves out what it does not run: Kitman's API, so the RPC calls the Runner makes are answered in memory and their serialization and network cost is missing; herdr-core, the real Harness and its `kitman mcp` processes; srt and docker sandboxes, since it runs checks on the host as a personal Runner does; uploads of logs and checkpoints; and baseline checks, since each Verification's baseline is its head.

## Environments benchmark

[`scripts/benchmark-environments.ts`](../../scripts/benchmark-environments.ts) says whether checks in Environments give the results they give in the Runner's sandbox today, in at most 1.3 times the time, which [ADR-0125](../adr/0125-run-every-run-in-a-microvm-of-its-own.md) asks for before `vm` becomes the default. Run it from the repository root on an x86_64 Linux machine with KVM, with the Bun of `.github/actions/platform` first on `PATH`:

```sh
bun scripts/benchmark-environments.ts
```

It needs what [`bun run test:environments`](#verification) needs to start a VM, what `srt` needs, a systemd user manager that delegates memory, and Docker, which builds the VMs' image and runs the sandbox's Postgres. It takes from one to several hours, starts an Engine and an Egress of its own as systemd user services, and removes both and their files when it ends or is stopped. [The record](../research/environments/checks.md) holds no valid run yet, only what trials showed. Run it again when a new version of smolvm or a change to how checks run may change the result.

It drives the Runner's own `superviseReplica` and `verificationExecutor` against an in-memory control plane. Each check of the `kitman.config.ts` at the pinned commit runs at least three times in `srt` and three times in `vm`, in turn, and the setup that goes first changes each round. Each run is a Verification of its own, sized as one of a Runner's `--compute-concurrency`. Pipeline checks and checks with Secrets are left out, as they do not run in both.

- `--rounds 3`: samples of each check in each setup, at least 3.
- `--checks lint,test`: only these checks. A verdict is then about them alone.
- `--compute-concurrency auto`: how many Verifications the Runner would run at once, which sets each one's workers and its VM's processors and memory.
- `--quiet-within 30`: the minutes each sample waits for other work on the machine to end.
- `--retakes 3`: how often a sample that was not valid is taken again.
- `--repositories <file.json>`: other repositories, in place of Kitman's own. The file is an array of `{ "name", "source", "commit", "branch", "dockerfile" }`: `source` is an https URL or a directory, `commit` a full id, `branch` the default branch, and paths are relative to the file. The optional `dockerfile` builds the VMs' image `FROM` the build argument `ENVIRONMENT_IMAGE`, which is [the default image](#the-environment-image); the directory it is in is the build's context, so it can `COPY` only what is beside or below it.

Kitman's own checks run in [`kitman-checks.Dockerfile`](../../docker/environment/kitman-checks.Dockerfile), which adds Bun, jq, make and herdr-core to the default image. CI pins herdr-core for x86_64 alone, so it builds nowhere else. A test holds its versions to those CI installs, so raise them together. The script stops when `bun --version` differs between the two setups.

The report gives each check's results, median time, ratio, highest memory and setup time in both. Only the check's own time counts for the ratio. Setup, which is the rest of its Verification, is given apart: the checkout, the VM's start, the install and the check's Postgres. Memory is not measured alike: in `srt` it is what the check's processes and its Postgres hold, without the file cache, and in `vm` what the Engine reports of the whole VM.

The verdict is `pass` when the total of the medians in `vm` is at most 1.3 times that in `srt` and every sample of a check has the same status, exit code and tests: those that failed, those that ran and those that were skipped. Otherwise it is `fail`, and each check that differs is named with the tests that differ and the first lines of its whole output that only one setup printed. A sample is not valid when other work kept more than a tenth of the machine's processors busy while it was taken, or its Verification ended before the check ran. When a sample still is not valid after `--retakes`, the run stops with the verdict `invalid`. It also stops so when a repository cannot be compared, such as when its image does not build; the report still has what was compared before. The last line is the metrics as JSON, and only `pass` exits with 0.

## The Environment image

[`docker/environment`](../../docker/environment/Dockerfile) is the image of a project that names none. [`scripts/platform-images.sh`](../../scripts/platform-images.sh) builds it:

- `scripts/platform-images.sh archive <file.tar>` builds it for this machine as a gzipped archive, which a start from a snapshot reads several times. A Runner from a checkout boots the one at the path `kitman runner engine status` shows, and `bun run test:environments` builds its own.
- `scripts/platform-images.sh publish <repository> <directory>` builds it for amd64 and arm64 and pushes it by digest. For a release tag, [the image build](../../.github/workflows/build-images.yml) first builds each architecture with `publish-arch` and joins them with `merge`, and gives the digest to the API image's build, which compiles it into the Runner binaries through `released-environment-image.ts`. It also writes the `environment` artifacts, for both architectures, that `scripts/platform-release.ts` needs in its build metadata, as it does those of the other components.

An image that has `kitman-environment-ready` on its `PATH` is started only once that program exits with 0; the Engine runs it before any work.

## The release images

[`build-images.yml`](../../.github/workflows/build-images.yml) builds the release images for amd64 and arm64, joins the architectures and smokes the result. [`images.yml`](../../.github/workflows/images.yml) calls it for a release tag and publishes the images. [`ci.yml`](../../.github/workflows/ci.yml) calls it, without the publish, for a pull request or merge queue entry that changes what [`scripts/affects-images.sh`](../../scripts/affects-images.sh) lists: the released Dockerfiles, the image workflows, the scripts they run, and the manifests and lockfile the images install from. The required `platform` check waits for that build and fails with it. A change to application source alone does not start one.

- A check pushes to `ghcr.io/kitman-sh/ci/<component>`, build cache included, and never to a released image's repository. Nothing deploys from there, and its images can be deleted at any time.
- Put a new image job or action in `build-images.yml`, not in `images.yml`, so that it runs before it merges.
- The repository allows only GitHub's own actions and `oven-sh/setup-bun`, each pinned to a commit. `scripts/images-workflow.test.ts` holds every workflow to that list; change both together.

## Addresses of project types

[`scripts/project-type-hosts.ts`](../../scripts/project-type-hosts.ts) finds which addresses a type of project needs to install, test and build in that image. `bun scripts/project-type-hosts.ts <type>` runs the project [`scripts/project-types.ts`](../../scripts/project-types.ts) names for the type in fresh VMs, and writes its file in `docs/research/environments/project-types` and [the page of all types](../research/environments/project-types.md). It needs what `bun run test:environments` needs to start a VM, and takes 10 to 20 minutes, or an hour or more for Rust, Rails and Compose. With `page` for the type it only writes the page, as after a change to its text. To add a type, add its project there; the script stops at an address that has no class there yet. `bun run test:project-type-hosts` fails while the page differs from its files.

`EnvironmentDefaultHosts` in [`agent-sandbox-policy.ts`](../../packages/core/src/agent-sandbox-policy.ts) is the list every Environment reaches with nothing set. The same test holds it against those files: each address they need, but for one that takes uploads and that no install needs, or that only serves such a registry's image layers, and those a note says a change to a project's dependencies needs. After changing it, regenerate the guide's list with `bun packages/loop-docs/scripts/generate-default-hosts.ts`, then the docs index.

## Docs index

The CLI and Code Mode search a docs index built from `apps/web/content/docs` and the SDK's Kit, Agent and Loop types, generated into `apps/mcp/src/docs/docs-index.generated.ts` with a line for each line of a guide, so git merges changes to different ones. After changing either, regenerate it with `bun apps/mcp/scripts/generate-docs-index.ts`; `docs-search.test.ts` fails while it is out of date. The site renders the same guides at `/docs/<slug>`, and the app at `/knowledge/docs/<slug>`; a section's link is its heading's id there.

## The public site

[`apps/site`](../../apps/site) is kitman.sh, made of files at build time ([ADR-0136](../adr/0136-give-the-public-site-an-app-of-its-own.md)). `bun --filter @kitman/site dev` runs it on port 3020, and `bun --filter @kitman/site build` follows every link to a page and fails on one that leads nowhere.

- A new page is a file in `app/pages` that calls `usePage({ title, description })`. The sitemap, `llms.txt` and its share image follow from that.
- A new guide is a Markdown file in `apps/web/content/docs` and a line in `docs-groups.ts`. `apps/site/test/guides.test.ts` checks that each guide is in the list, parses whole and shows every way, and that every link, file and anchor is there.
- An inline script runs only if it is in the HTML the build made: the page's Content-Security-Policy names it by hash. One that a component adds later, in the browser, is refused.
- The site's tests read guides, pages and the brand's colours as files, so `bun run test:affected` does not run them for a change to one: run `bun run test:vitest apps/site`.
- Share images are drawn by the build alone. The development server answers 404 for them.

## Scripts in the app

`apps/web` sends a Content-Security-Policy as a header with each page it renders, and it names only Nuxt's own inline scripts (`apps/web/server/plugins/content-security-policy.ts`). Put code in a module; an inline script, an `on…` attribute or a script from another address does not run. An HTML Run File runs its scripts in `/html-preview`, a page with an origin of its own.

## SDK Steps index

The outline reader carries the outlines of the Steps the SDK defines with `step`, such as `level`, in `packages/sdk/src/build/outline/sdk-steps.generated.ts`, for Kits built against the bundled SDK. After changing the SDK's `src/loop` modules, regenerate it with `bun packages/sdk/scripts/generate-sdk-steps.ts`; `sdk-steps.test.ts` fails while it is out of date.

## Authoring guide examples and the shipped Steps page

Every TypeScript block in [the authoring guide](../loops/authoring.md) and in `apps/web/content/docs` is a `// #region` of a module in `packages/loop-docs/examples`, which that package typechecks and tests; `packages/loop-docs/src/docs.test.ts` fails when a block is not one. Change an example there and copy the region into the page. [Shipped Steps](../loops/steps.md) and `apps/cli/src/shipped-steps.generated.json`, which `kitman loop fork` reads, are generated from the Step manifests and the shipped Loops' outlines: after changing a Step the SDK or the software-engineering Kit defines, or which Steps a shipped Loop calls, regenerate them with `bun packages/loop-docs/scripts/generate-steps-page.ts`. The same test fails while they are out of date. `bun run --filter @kitman/loop-docs test` also runs the scaffolds `kitman init --kit` and `kitman loop fork` write, so a change to the guide's first example goes into `apps/cli/src/scaffold-files.ts` too.

## Token report

[`scripts/token-report.ts`](../../scripts/token-report.ts) reads the tokens each agent Step attempt recorded from Kitman's API and prints Markdown. Run it as `KITMAN_TOKEN=<access token> bun scripts/token-report.ts --workspace <id> [--start 2026-11-21] [--end 2026-11-25] [--days 7] [--assume-model claude=claude-opus-5-5] [--team <id>] [--limit 15]`. `KITMAN_API_URL` picks the API. It reads every reporting attempt's Transcript, so a busy week takes a while.

It takes the top-level Runs created from `--start` to `--end`, both whole days in UTC, with their Child Runs at any depth and everything they spent, whenever they spent it. Without `--start` it takes the `--days` days up to `--end`, which is today by default.

It prices the tokens at the list prices in [`scripts/token-report-cost.ts`](../../scripts/token-report-cost.ts): in total, by Harness and model, by Step kind (a Step's Loop and its name before the colon, so every round of a fix is one kind), and by Task with a column per Harness. A Task's cost holds its Runs and their Child Runs, also a Child Run on another Task, so Task rows can overlap. Update the table when a price changes, or when Claude Code's `opus`, `sonnet` or `fable` names a new model. A model that is not in it is listed as unpriced.

Some of what a price needs is not recorded:

- Cache writes are counted in input, so a cost is a range: the low end prices all input as fresh, the high end as the provider's dearest cache write.
- An attempt records the model its launch named. One that left the Harness its default has no model and is unpriced, unless `--assume-model <harness>=<model>` says what the Harness ran.
- Subagents' tokens are added to their attempt's, so they are priced at its model.
- A prompt's length is not recorded, so OpenAI's long-context prices are left out, and Claude Haiku 5.5 is unpriced.
- An attempt retried before KIT-522 was deployed left its tokens on its retry too, as if the retry spent them on its own Harness and model. KIT-523's migration cleared the copy from each retry that never reported itself. Which of the others hold one is not recorded, so a Run's totals count them, and the report prices them as they are and says how much may be counted twice. That covers November 21-25, 2026.
- OpenCode attempts from before KIT-1299 recorded no tokens. The report counts the attempts that reported none.

It also ranks the Runs by tokens per Loop, Step, Agent and Run, `--limit` rows each, and estimates the Kitman MCP share against KIT-273's 8%: each attempt's tokens are weighted by the share of its Transcript's characters that Kitman calls and their results take. A Transcript holds no tool definitions, so the estimate leaves them out.

## API contract generation

When changing API contracts, inspect [the contract generator](../../apps/api/scripts/generate-code-mode-contracts.ts) and regenerate with `bun --filter @kitman/api generate:code-mode-contracts`. Include generated changes with their source change. The API test script checks generated contract freshness before running tests.

`packages/sdk/src/openapi-operation-contracts.generated.ts` holds each operation's schemas spelled out, one value per line, so git merges two branches that change different operations or fields. A clean merge can still lack what the merged sources need, such as one branch's new field in an operation the other added. The freshness check fails then. Regenerate the file, as [after merging the target branch](#after-merging-the-target-branch) says; do that for a conflict in it too, and don't settle it by hand.

Database commands are separate: `db:generate` generates migrations, while `db:migrate` applies them to the configured database. Select the command that matches the requested work.

## QA Workspace

`bun run db:seed:qa` fills a migrated, empty database with the QA Workspace: people, Tasks, Missions, Runners, the software-engineering Kit of this checkout, Runs in every display state, notifications, Review items and evidence. It needs `POSTGRES_URL` and `QA_PASSWORD`, the password of `qa@kitman.test` and `qa-member@kitman.test`. It refuses a database that holds any other Workspace, and running it again changes no row. It stores the evidence images where the API at the same `KITMAN_ASSET_*` settings reads them, so give both processes the same absolute `KITMAN_ASSET_LOCAL_DIR`. The first seed fetches the Kit's pinned git sources into `kitman-qa` in the user's cache directory; later ones reuse them.

The Workspace's Runners stop reading as online 120 seconds after the seed, and its running and queued Runs with them. `bun run db:seed:qa:keep-alive` renews their heartbeats and leases until interrupted, every `KITMAN_QA_KEEP_ALIVE_INTERVAL_MS` milliseconds (30000 by default, and less than 120000). It can start before the seed, waits while the database cannot be read, leaves the offline Runners offline, and stops with an error at a database that holds another Workspace.

## Error-class catalog

`packages/core/src/kitman-error-classes.ts` lists every tagged error in the tracked sources under `packages`, `apps`, `kits` and `scripts`, so bug evidence can name the error class it carries. Adding, renaming or removing a tagged error makes it stale, and `kitman_error_classes` in `packages/core/src/bug-evidence.test.ts` fails until you regenerate it with `bun --filter @kitman/core generate:error-classes` and keep the result with the change. Don't edit it by hand.

## After merging the target branch

Each migration's `snapshot.json` names its parent, so a branch's migration generated before another branch's landed forks the chain, and the next `db:generate` diffs against a schema that lacks the other branch's changes. For a branch that adds a migration, `packages/db/src/migration-history.test.ts` fails when its newest snapshot does not build on every other one, or on the target branch's newest. It fails any branch whose snapshots are not all drizzle-kit's current format. The target is `origin/HEAD`, or the ref in `MIGRATION_TARGET`; the test fails when that ref does not resolve, and `MIGRATION_TARGET=none` skips comparing with a target. An empty value counts as unset.

After merging the target branch into a branch that adds a migration, run `bun run db:rebase -- --target origin/<target>`. It deletes the branch's own migration folders and generates one migration on top of the target's under the newest one's name. Then it works out from the old snapshots what drizzle-kit had generated for them, and keeps everything a person changed: a statement drizzle-kit did not generate, such as a backfill, goes back after the statement it followed, and a generated statement that was edited or deleted, such as `ADD COLUMN ... NOT NULL` split around a backfill, stays out. It prints the statements it kept. It stops without writing when drizzle-kit no longer generates a statement the branch had edited, or when the result would create the same column, table, index, constraint or type twice; settle the migration by hand then. When drizzle-kit asks about a rename, pass the answer after `--` as `--hints`. If it fails or is interrupted, the old folders are put back. Once it succeeds, the root `db:rebase` also regenerates the API contracts, so a sync that runs it leaves them matching the merged sources.

After merging the target branch into a branch where either side changed API contracts, regenerate them with `bun --filter @kitman/api generate:code-mode-contracts`, as [API contract generation](#api-contract-generation) says, so the generated files match the merged sources.

After merging the target branch into a branch where either side changed `apps/web/content/docs` or the SDK's Kit, Agent and Loop types, regenerate the docs index with `bun apps/mcp/scripts/generate-docs-index.ts`.

After merging the target branch into a branch where either side changed the SDK's `src/loop` modules, regenerate the SDK Steps index with `bun packages/sdk/scripts/generate-sdk-steps.ts`, as [SDK Steps index](#sdk-steps-index) says.

After merging the target branch into a branch where either side added, renamed or removed a tagged error, regenerate the error-class catalog with `bun --filter @kitman/core generate:error-classes`, as [error-class catalog](#error-class-catalog) says.

After merging the target branch into a branch where either side changed a Step the SDK or the software-engineering Kit defines, or a shipped Loop, regenerate the shipped Steps page with `bun packages/loop-docs/scripts/generate-steps-page.ts`, as [Authoring guide examples and the shipped Steps page](#authoring-guide-examples-and-the-shipped-steps-page) says.

After merging the target branch into a branch where either side changed `EnvironmentDefaultHosts`, regenerate the guide's list with `bun packages/loop-docs/scripts/generate-default-hosts.ts`, then the docs index with `bun apps/mcp/scripts/generate-docs-index.ts`.

This repository's `kitman.config.ts` declares `db:rebase` as its `after-merge` command: `'after-merge': 'bun run db:rebase -- --target'`. A base sync (`syncBase`, as in Build and Conductor) runs it on the Runner after a clean merge, with the target commit it merged as its argument, and pushes what it regenerated with the merge, with no agent session. On a branch that adds no migration, and whose merge left the API contracts current, it changes nothing. When it fails, or the merge conflicts, as it does when both sides changed the same part of the generated contracts, the sync's agent starts and runs it, as [`after-merge`](../loops/authoring.md#after-merge) says, so the contracts are regenerated rather than settled by hand. The other generators above are not part of it, so a merge that changed the docs or the SDK's `src/loop` modules leaves them for the next Step or check to catch. Migration folders never conflict as text, so a ChangeRequest can fall behind a target that gained a migration and still read as mergeable. Set the GitLab project's merge method to merge commit with semi-linear history: GitLab then refuses to merge a ChangeRequest that is behind its target until it is brought up to date, and the updated head's pipeline runs the history test. Conductor takes that refusal as behind: it syncs, the new head's pipeline runs and its approval is carried or reviewed again, and it merges again.

Kitman reuses a check's evidence at a tree, but the history test's result holds only for the target it read. `kitman.config.ts` declares it as a check of its own with `readsTarget: true` (`migration-history`): its pass is reused only while the target's head is the one it read, so it runs again once the target moves. While a ChangeRequest waits for a person to merge it, Conductor runs such checks once at its head, then again each time a merge Event or a six-hourly read shows the target moved, and syncs when they fail, so the head a person merges builds on the target's migrations. `pipelineStatus` names the target's head on every read while such checks are declared, so a push straight to the target shows whatever the merge method.

## Row lock order

Program Run transactions take row locks in one order, so two of them never wait on each other:

1. a Child Run's parent Run;
2. a Run's StepAttempts and verifications, by id, each followed by its Work Unit, and then the Harness Hold an attempt's Runner reported;
3. the Run, `FOR NO KEY UPDATE`, so inserts of rows that reference it are not held off;
4. its orchestration Work Unit;
5. its Questions and steers.

A claim locks its RunnerReplica's row, `FOR NO KEY UPDATE`, before any of these, and takes its Work Unit `SKIP LOCKED`. A claim of a Run's program finds the Work Unit without a lock, then locks its Run and then the Work Unit; it waits only for the first Run, and passes over any later one that is locked. That lock serialises the claims of one replica so they count its leases one at a time, and it does not conflict with the key-share lock a lease's foreign key takes.

A resource's claim lock, the advisory lock in [`program-run/claims.ts`](../../packages/application/src/program-run/claims.ts), comes after the Run, and a Run settling takes its resources' locks in name order. A hand-on then locks the waiting Run it would grant the resource to, after the resource's lock, and passes over one that has settled, so a Run settling at the same time is never granted anything. Two Runs that settle at once, each waiting for a resource the other holds, can wait on each other there; Postgres breaks that deadlock and the transaction runs again.

Opening a Question in a Run of a Mission or Vision—through `putQuestion`, `openQuestion`, `askFromStep` or `submitProgramOutput`—takes the Workspace's Event waits lock before the Run (and before `step_attempts` when parking an Output refusal), as an Event's delivery and a `nextEvents` read do. It then takes its Mission's PM Run `FOR SHARE` before recording `run.question_asked`, which can wake the pm-mission Child Run, and that Child Run `FOR SHARE` after it, so the parent comes before its Child and a pause or settle that ends the PM's turns waits for the Question, or the Question sees the PM stopped. A PM claiming a Mission for a Child Run takes the Event waits lock before its own Run, then the Questions it gives that Child Run the turn on by `id`, as each records `run.question_asked` again; it takes that Child Run `FOR SHARE` before them. A Run withdrawing its own Question through `withdrawQuestion` takes the Event waits lock, then itself, then the Question. Answering a Question that `openQuestion` opened—whether through `pmAnswer`, `answerQuestion` or `answerDueDefaults`—takes the Event waits lock first too, as settling it records `question.settled`, and so does a person's reply through `replyToQuestion`, which records `question.replied`; answering, handing on or passing as the PM takes the asking Run before the PM's own. A PM Run or its Child that settles or pauses while a Question opens takes the Event waits lock after its Runs, as recording `run.idle` does, and Postgres breaks that deadlock.

Marking read PM turns (`startReadPmTurnsIn`) runs in a transaction of its own after `readEvents` releases Event waits and the Run, locking only `questions` rows by `id`; `endPmTurnsHeldByIn`, `endLapsedPmTurnsIn` and `cancelOpenQuestionsIn` also lock `questions` rows by `id`, so concurrent reads, lapses, pauses and cancellations never invert `questions` locks or `Event waits`.

A Task's row comes after all of these, `FOR NO KEY UPDATE`. Release locks the Tasks a finished blocker holds, by id, after writing the blocker and before admitting its Event; `blocks` edges have no cycles, so these locks wait in one direction. It has to come before the Event, because moving one of those Tasks takes its row and then Event admission's Workspace lock. Release reads their blockers after the lock, which is what lets the last of two blockers finishing together release a Task. Event admission's Workspace lock also serialises those moves today, and release does not rely on it.

Stopping the Builds of a Task that moved to Done or Canceled ([`task-closes-builds.ts`](../../packages/application/src/task-closes-builds.ts)), and pausing or resuming a Task's Builds as its blockers change ([`task-blocked-builds.ts`](../../packages/application/src/task-blocked-builds.ts)), run with `afterCommit` from [`@kitman/db/pg`](../../packages/db/src/pg.ts), in a transaction of their own after the Task's change commits, so they never lock a Run after that Task's row. Pausing locks every dependant's Builds in one query, newest first, before it pauses any, so a Run's Questions are never locked before another Run.

Recording `run.idle` ([`run-idle.ts`](../../packages/application/src/run-idle.ts)) runs just before commit, after a transaction's own locks, and takes the Workspace's Event waits lock after the Run's. Releasing or sweeping an orchestration lease locks the Run before its Work Unit, as it records when the Run entered its display state ([`run-display-record.ts`](../../packages/application/src/run-display-record.ts)). Claiming one for the tenth time or more with nothing recorded checks the Run in a transaction of its own, after the claim commits. Where Event delivery holds the Event waits lock and waits on the same Run, Postgres breaks the deadlock and the transaction runs again.

A Workspace's storage ledger row in [`workspace-storage.ts`](../../packages/application/src/workspace-storage.ts) comes after all of these and after any lifecycle case, so a transaction changes its bytes last. A Run File's reservation first tries the ledger in a savepoint, so a refusal leaves no lock on it, even one Postgres took re-checking a row another transaction changed. Past the quota it takes the Workspace's pruning advisory lock, so one transaction prunes a Workspace at a time, then, in a savepoint per attempt, locks the `storage_disposals` rows of files retention expired by `id`, then the available `run_files` it expires by `id`, then the ledger, which it changes once to free what it pruned and hold the reservation. An attempt that cannot make room rolls back, expiring nothing; one the Workspace changed under, as an upload that needed no pruning can, tries again a few times. Deleting a Workspace locks its `organizations` row first and then its lifecycle cases, before any other row.

Two more transactions take the pruning advisory lock, so no file is pruned or expired while a Task starts keeping it. `createTasks` with evidence takes it after the Run, its Work Unit and the Mission gate locks, then locks the evidence `run_files` `FOR SHARE`, before any Task row; an upload slot locks the Run before the advisory lock too, so the two never wait on each other. Age retention (`expireRunFiles`) takes it in a transaction of its own per Workspace, before the `run_files` it expires.

Read a row's ids without a lock to find what comes earlier, as [`requireRunLease`](../../packages/application/src/program-run/shared.ts) and `answerQuestion` do. Real-Postgres tests in `program-run.store.contract.test.ts` and `verification.store.contract.test.ts` hold one of these locks and take the next under a short `lock_timeout`. They cover every step except steers and the Harness Hold. Sweeping expired holds is a transaction of its own, so it locks no other row, and so is waking Runners at quota resets, which locks only Work Units. `claim-order.contract.test.ts` does the same for the replica's lock.

A Workspace's Mission completion lock, the advisory lock in [`mission-completion.ts`](../../packages/tasks/src/infrastructure/mission-completion.ts), comes after the Task and Release rows a transaction writes and before any Mission row it writes. Every evaluation of a Mission's done-when, and every change that can make one hold, takes it before reading, so the second of two such transactions sees the first's commit. It takes the Workspace's Event waits lock first, which a Task change already holds from Event admission and recording `mission.completed` needs. A Task change or a ChangeRequest's delivery change takes it just before commit, a Mission edit of its status, gate Task, lead or target date, or a Milestone's deletion after its Tasks are re-planned, before it saves. A PM setting a Mission active takes both before its own Run, so it never holds that Run while an Event's delivery holds the Event waits lock and waits on it.

Writing a live event takes the global live events commit lock, which every other live writer then waits on until COMMIT. Write live events last: queue the write with `beforeCommit` from [`@kitman/db/pg`](../../packages/db/src/pg.ts), as the tasks outbox does, so a caller's transaction that runs a command doesn't hold the lock for its own later work. What a before-commit effect queues in turn runs after everything already queued.
