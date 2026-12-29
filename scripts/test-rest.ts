// Runs every non-Vitest test suite and check in parallel, capping concurrency when a thread budget is set.
import * as Effect from 'effect/Effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { runScript } from './script'
import { threadBudget } from './thread-budget'

export const restCommands: readonly string[] = [
  'bun apps/api/scripts/generate-code-mode-contracts.ts --check',
  'bun packages/agent-runtime/scripts/generate-kitman-skill.ts --check',
  'bun run --filter @kitman-sh/software-engineering test',
  'bun run --filter @kitman/npm-release test',
  'bun run --filter @kitman/loop-docs test',
  'bun run --filter @kitman/api test:bun',
  'bun run test:lint-code',
  'bun run test:token-report',
  'bun run test:test-affected',
  'bun run test:test-pull-request',
  'bun run test:test-rest',
  'bun run test:guard-tsc',
  'bun run test:kitman-deploy',
  'bun run test:platform-images',
  'bun run test:images-workflow',
  'bun run test:repository-config-evaluator',
  'bun run test:benchmark-runner',
  'bun run test:benchmark-environments',
  'bun run test:test-environments',
  'bun run test:measure-large-repository',
  'bun run test:project-type-hosts'
]

/** Bounds `test:rest` when sharing a Runner slot with `test:vitest`; stays unbounded on CI's dedicated job. */
export const restConcurrency = (env: NodeJS.ProcessEnv = process.env): number | 'unbounded' => {
  const budget = threadBudget(env.VITEST_MAX_WORKERS ?? env.GOMAXPROCS)

  return budget === undefined ? 'unbounded' : Math.max(1, Math.min(budget, 2))
}

const runRestCommand = (command: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const child = yield* spawner.spawn(
      ChildProcess.make('sh', ['-c', command], {
        stdin: 'inherit',
        stdout: 'inherit',
        stderr: 'inherit',
        detached: false
      })
    )

    const exitCode = yield* child.exitCode

    if (exitCode !== 0) yield* Effect.sync(() => (process.exitCode = exitCode))
  }).pipe(Effect.scoped)

const main = Effect.forEach(restCommands, runRestCommand, { concurrency: restConcurrency(process.env), discard: true })

if (import.meta.main) runScript(main)
