import { defineConfig } from 'vitest/config'

export default defineConfig({
  // A test here takes under a second alone, but the suite also runs on a Runner beside other Steps' work: one took
  // 22 seconds at a load average of 48 on 24 cores. Removing the Engine of `environments.test.ts` took over 10 there.
  test: { testTimeout: 60_000, hookTimeout: 60_000, setupFiles: ['@kitman/mcp/code-mode.test-setup'] }
})
