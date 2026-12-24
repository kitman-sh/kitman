import { defineConfig } from 'vitest/config'
import { bunTestWorkspaces } from './scripts/test-workspaces.ts'
import { threadBudget } from './scripts/thread-budget.ts'

// `vitest` alone starts under `node`, which is Bun in the CI image and real Node on a Runner, so a test could pass one and fail the other.
// Bun workers also load a root `.env`, whose POSTGRES_URL is a dev database, not the disposable one the tests may drop tables in.
if (!('Bun' in globalThis) || !process.env.BUN_OPTIONS?.includes('--no-env-file'))
  throw new Error('Run the tests as CI does: bun run test:vitest')

// Under a Kitman check, a JUnit report tells Kitman which tests ran, so a skipped new test is not read as passing.
const runFiles = process.env.KITMAN_RUN_FILES_DIR

// One run over every workspace shares one worker pool, rather than each workspace waiting on its dependencies' tests.
// Workers are capped: one per core (23 on the 24-core operator machine) takes ~15 GB beside its kind clusters and
// starves the test Postgres into refused connections and timeouts.
export default defineConfig({
  test: {
    maxWorkers: threadBudget(process.env.VITEST_MAX_WORKERS) ?? 8,
    projects: [
      'apps/*',
      'packages/*',
      '!packages/npm-release',
      '!packages/loop-docs',
      // scripts/test.ts runs these under bun test.
      ...bunTestWorkspaces.map(dir => `!${dir}`)
    ],
    ...(runFiles === undefined || runFiles === ''
      ? undefined
      : { reporters: ['default', 'junit'], outputFile: { junit: `${runFiles}/vitest-junit.xml` } })
  }
})
