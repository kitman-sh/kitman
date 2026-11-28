import { defineConfig } from 'vitest/config'

export default defineConfig({
  // Contract tests build whole Workspaces on one Postgres that every test file shares.
  test: { testTimeout: 30_000 }
})
