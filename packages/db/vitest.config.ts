import { defineConfig } from 'vitest/config'

export default defineConfig({
  // Seeding and applying a migration takes seconds under full-suite load. A hook also waits while other suites build the
  // templates of their scratch databases, over two minutes with several suites on one host, so its limit only ends a hang.
  test: { hookTimeout: 600_000, testTimeout: 60_000, globalSetup: ['./src/migration-test-global-setup.ts'] }
})
