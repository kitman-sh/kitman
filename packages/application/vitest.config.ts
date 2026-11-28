import { defineConfig } from 'vitest/config'

export default defineConfig({
  // Real-Postgres tests take seconds each when Runners verify several Builds on one host.
  test: { testTimeout: 30_000, hookTimeout: 60_000, globalSetup: ['@kitman/db/migration-test-global-setup'] }
})
