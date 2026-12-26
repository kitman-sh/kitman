import { defineConfig } from 'vitest/config'

export default defineConfig({
  // A test file re-importing the app's module graph in a fresh worker spent more time on imports than on its tests.
  // Real-Postgres tests take seconds each when Runners verify several Builds on one host.
  // A hook that makes a scratch database also waits while other suites build theirs, so its limit only ends a hang.
  test: {
    isolate: false,
    testTimeout: 30_000,
    hookTimeout: 600_000,
    globalSetup: ['@kitman/db/migration-test-global-setup'],
    setupFiles: ['@kitman/mcp/code-mode.test-setup']
  }
})
