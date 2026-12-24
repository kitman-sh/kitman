import { defineConfig } from 'vitest/config'

export default defineConfig({
  // Real-Postgres tests take seconds each when Runners verify several Builds on one host.
  // A hook that makes a scratch database also waits while other suites build theirs, so its limit only ends a hang.
  test: { testTimeout: 30_000, hookTimeout: 600_000, globalSetup: ['@kitman/db/migration-test-global-setup'] }
})
