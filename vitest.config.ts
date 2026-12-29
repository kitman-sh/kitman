import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineConfig } from 'vitest/config'
import { threadBudget } from './scripts/thread-budget.ts'
import { KeptJUnitReporter } from './scripts/vitest-kept-report.ts'
import { WeightedShardSequencer } from './scripts/vitest-shard-sequencer.ts'

// `vitest` alone starts under `node`, which is Bun in the CI image and real Node on a Runner, so a test could pass one and fail the other.
// Bun workers also load a root `.env`, whose POSTGRES_URL is a dev database, not the disposable one the tests may drop tables in.
if (!('Bun' in globalThis) || !process.env.BUN_OPTIONS?.includes('--no-env-file'))
  throw new Error('Run the tests as CI does: bun run test:vitest')

// Under a Kitman check, a JUnit report tells Kitman which tests ran, so a skipped new test is not read as passing. A run
// that is stopped at its time limit leaves the results of each test file it finished.
const runFiles = process.env.KITMAN_RUN_FILES_DIR

// Keep the transform cache outside the shared node_modules so concurrent worktrees never clear each other's cache.
const fsModuleCachePath = join(
  tmpdir(),
  'kitman-vitest-cache',
  createHash('sha256')
    .update(import.meta.dirname)
    .digest('hex')
    .slice(0, 12)
)

// One run over every workspace shares one worker pool, rather than each workspace waiting on its dependencies' tests.
// Workers are capped: one per core (23 on the 24-core operator machine) takes ~15 GB beside its kind clusters and
// starves the test Postgres into refused connections and timeouts.
export default defineConfig({
  test: {
    fsModuleCache: true,
    fsModuleCachePath,
    maxWorkers: threadBudget(process.env.VITEST_MAX_WORKERS) ?? 8,
    sequence: {
      sequencer: WeightedShardSequencer
    },
    projects: [
      'apps/*',
      'packages/*',
      '!packages/npm-release',
      '!packages/loop-docs',
      {
        extends: false,
        test: {
          name: 'scripts',
          include: ['scripts/vitest-*.test.ts', 'scripts/test-proven.test.ts']
        }
      }
    ],
    ...(runFiles === undefined || runFiles === ''
      ? undefined
      : { reporters: ['default', new KeptJUnitReporter(`${runFiles}/vitest-junit.xml`)] })
  }
})
