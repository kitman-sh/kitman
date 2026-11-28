import { defineConfig } from 'vitest/config'

export default defineConfig({
  // Executor tests drive real git, srt and docker processes, which slow down many times over on a busy host.
  test: { testTimeout: 30_000 }
})
