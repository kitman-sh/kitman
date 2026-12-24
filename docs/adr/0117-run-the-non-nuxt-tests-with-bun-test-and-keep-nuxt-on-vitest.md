# Run the non-Nuxt tests with bun test, and keep the Nuxt app on Vitest

- Status: Accepted
- Date: 2026-12-19

## Context

The workspace's tests ran with `bun --bun vitest run`: one Vitest run over every project, with a JUnit report under a Kitman check, and `--sinceLastRun` for `test:affected`. A few suites already ran under `bun test` (`apps/api`'s `provider-webhooks.bun_test.ts`, `packages/npm-release`, `packages/loop-docs`, the scripts' tests). Bun 1.5.0's `bun test` provides a built-in `vitest` module, runs files in parallel worker processes with `--isolate=modules`, reads a file list with `--files-from` and writes JUnit XML.

## Decision

- **`apps/api`, `apps/cli`, `apps/mcp`, `apps/worker` and every `packages/*` suite run under native `bun test`**, through its built-in `vitest` module, with `@effect/vitest` kept as the test API. One test runner serves them all, `provider-webhooks.bun_test.ts` becomes an ordinary test file, and a Kitman check still gets a JUnit report.
- **`apps/web` stays on Vitest.** Its tests need Nuxt's Vite environment (`@nuxt/test-utils`), which `bun test` does not provide.
- **`test:affected` hands `bun test --files-from` the test files a change affects**, replacing Vitest's `--sinceLastRun` cache.

## Consequences

- Two test runners remain, split by app: a Vitest-only API in a non-Nuxt suite has to be rewritten, not kept.
- `@effect/vitest`'s `it.each` throws under `bun test`'s `vitest` module (`Expected this to be instanceof ScopeFunctions`). It is fixed once, in a `bun patch` of `@effect/vitest`, not in each test file; drop the patch when `@effect/vitest` or Bun fixes it.
- The Vitest dependency cache scripts (`scripts/vitest-dependencies.ts`, `scripts/forget-vanished-test-dependencies.ts`) go with `--sinceLastRun`.
