import { defineConfig } from 'vitest/config'

export default defineConfig({
  // Its tests change nothing global, and in a process each they start for longer than many of them run.
  // Seeding and applying a migration takes seconds under full-suite load. A hook also waits while other suites build the
  // templates of their scratch databases, over two minutes with several suites on one host, so its limit only ends a hang.
  test: {
    isolate: false,
    hookTimeout: 600_000,
    testTimeout: 60_000,
    globalSetup: ['./src/migration-test-global-setup.ts']
  }
})
