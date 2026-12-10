import { defineConfig } from 'vitest/config'

export default defineConfig({
  // Repository config tests start a registry, git and a QuickJS evaluation each, which a loaded suite slows past 5 s.
  test: { testTimeout: 30_000 }
})
