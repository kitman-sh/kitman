import { createHash } from 'node:crypto'
import { availableParallelism, tmpdir } from 'node:os'
import { join } from 'node:path'
import { configDefaults, defineConfig } from 'vitest/config'
import { KeptJUnitReporter } from './scripts/vitest-kept-report.ts'
import { RecordedTimesReporter } from './scripts/vitest-recorded-times.ts'
import { WeightedShardSequencer } from './scripts/vitest-shard-sequencer.ts'
import { workersToStart } from './scripts/vitest-workers.ts'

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
// Vitest hands the root's `maxWorkers` to no project, and each would take one worker per core; this variable reaches all.
const workers = workersToStart(process.argv, process.env.VITEST_MAX_WORKERS, availableParallelism())

if (workers !== undefined) process.env.VITEST_MAX_WORKERS = String(workers)

export default defineConfig({
  test: {
    fsModuleCache: true,
    fsModuleCachePath,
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
    reporters: [
      ...(runFiles === undefined || runFiles === ''
        ? configDefaults.reporters
        : ['default', new KeptJUnitReporter(`${runFiles}/vitest-junit.xml`)]),
      // In the merge queue a slower host would fail the changes of others for a file that just passed.
      ...(process.env.GITHUB_EVENT_NAME === 'pull_request' ? [new RecordedTimesReporter()] : [])
    ]
  }
})
