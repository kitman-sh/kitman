import { defineConfig } from 'vitest/config'

export default defineConfig({
  // Each Code Mode execution boots its own secure-exec sandbox.
  test: { testTimeout: 30_000, setupFiles: ['./src/code-mode.test-setup.ts'] }
})
