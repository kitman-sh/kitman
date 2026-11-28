import { defineConfig } from 'vitest/config'

export default defineConfig({
  // A scratch database's first build replays every migration; seeding and applying one takes seconds under full-suite load.
  test: { hookTimeout: 60_000, testTimeout: 60_000, globalSetup: ['./src/migration-test-global-setup.ts'] }
})
