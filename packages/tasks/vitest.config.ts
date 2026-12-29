import { defineConfig } from 'vitest/config'

export default defineConfig({
  // Its tests change nothing global, and in a process each they spend more time on imports than on themselves.
  // Contract tests build whole Workspaces on one Postgres that every test file shares.
  test: { isolate: false, testTimeout: 30_000 }
})
