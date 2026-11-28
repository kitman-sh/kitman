# Quality benchmark

Times what CI verifies — lint, typecheck and every test, including the real-Postgres ones — on this
machine, from the checkout's root:

```
bun tools/bench/quality.ts prepare   # once per tree: pulls the Postgres image, CI's `bun install --force`
bun tools/bench/quality.ts quality   # one sample: fresh Postgres, then lint, typecheck, test in CI's order
bun tools/bench/quality.ts gates     # the other CI gates: closure check, web build, bundle size
```

Each prints one JSON object as its last stdout line. `quality` exits non-zero when lint, typecheck or the migration
fails, or when any command of the root `test` script, or any package its `--filter` tests, does not finish, reports a
failed suite or an unhandled error, or exits non-zero without reporting a failing test. Failing tests are counted in `failures` rather than voiding the sample,
because the merge base has flaky tests (`oauth-tokens.real-postgres`). Stage logs go to
`node_modules/.cache/kitman-bench/<time>/`.

- Each `quality` sample starts its own `pgvector` container, matching `docker-compose.yml`, on a random
  `127.0.0.1` port with CI's service settings (`max_connections=400`, `fsync=off`,
  `full_page_writes=off`), migrates its database with
  `bun run db:migrate`, and removes it when done, so every sample builds its migration templates from scratch, as a CI
  job does. `postgres_start_ms` and `db_migrate_ms` are reported apart from `aggregate_ms` (lint + typecheck + test).
- vitest's module and results caches are deleted before each sample, since a CI job starts without them.
- `prepare` also installs herdr-core afresh into the stages' `HOME`, as CI does, for the real-core contract
  tests, and fails if the download does.
- Stages run with only bun, that herdr-core and `/usr/local/bin:/usr/bin:/bin` on `PATH`, `CI=true` and an otherwise
  empty `HOME` under `node_modules/.cache/kitman-bench/home`, as in CI's container: tests that look for `pi` or `codex`
  skip there too, and a developer's git `insteadOf` rules can't turn the suite's anonymous GitHub fetches into SSH ones.
  `tests_skipped` and the `*_skipped` counts report every skip.
- Load is recorded with each sample (`host_load1_*`, `host_free_mb_*`, `host_cpus`); Postgres' own CPU, peak memory and
  WAL bytes come from its container (`pg_*`), outside the stages' process tree.
- A stage running over 20 minutes is killed with its process group, and the sample fails.
- If the harness itself is killed with SIGKILL, its container `kitman-bench-pg-<pid>` stays up; remove it with
  `docker rm -f -v kitman-bench-pg-<pid>` (`docker ps --filter label=kitman-bench=quality` lists them).

## Judging on a shared machine

This machine's other tenants move CPU-bound wall times by several percent within minutes, more than a 2% tolerance, so
a calibration of the base against itself held none of the times. Each is reported still, and [`plan.json`](plan.json)
judges it by a low-variance count of the same work:

| Reading                              | Judged by                                                                             |
| ------------------------------------ | ------------------------------------------------------------------------------------- |
| `aggregate_ms` (primary)             | `aggregate_instructions`: user-space instructions retired by lint, typecheck and test |
| `wall_ms`, `cpu_ms`                  | `instructions`: the same, plus the migration                                          |
| `lint_ms`, `typecheck_ms`, `test_ms` | `lint_instructions`, `typecheck_instructions`, `test_instructions`                    |
| `db_migrate_ms`                      | `db_migrate_wal_bytes`: WAL the migration writes                                      |

Instructions are counted with an inherited `perf_event_open`, so they need hardware counters and
`kernel.perf_event_paranoid` <= 2.

Three guardrails have no such count, and stay judged as they are:

- `pg_peak_kb`, the Postgres container's `memory.peak`, is mostly page cache whose high-water mark moves with when the
  suite's scratch databases come and go. Its peak processes (`pg_pids_peak`, the backends plus Postgres' own) and a
  polled anon + shmem peak varied as much (105-123 and 437-638 MB over the same samples): they follow how many test
  files hold connections at once.
- `peak_kb`, the largest process's peak RSS, is oxlint's, and moves with its threads' timing (4.3-4.8 GB).
- `failures` holds only while no test flakes under load. A flaky failure also ends its test file early, which cut
  `test_instructions`, and the totals with it, by up to 3.5%, so those hold only in a calibration without flakes.
