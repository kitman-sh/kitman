import { defineConfig } from 'vitest/config'

export default defineConfig({
  // A test here takes under a second alone, but the suite also runs on a Runner beside other Steps' work: one took
  // 22 seconds at a load average of 48 on 24 cores.
  // Stopping the Engine's and Egress's services after their last test also slows down there, so a hook's limit only ends a hang.
  test: {
    testTimeout: 60_000,
    hookTimeout: 600_000,
    setupFiles: ['@kitman/mcp/code-mode.test-setup'],
    globalSetup: ['./src/shared-images.test-global-setup.ts']
  }
})
