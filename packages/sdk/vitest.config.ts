import { defineConfig } from 'vitest/config'

export default defineConfig({
  // Its tests change nothing global, and in a process each they spend more time on imports than on themselves.
  // Repository config tests start a registry, git and a QuickJS evaluation each, which a loaded suite slows past 5 s.
  test: { isolate: false, testTimeout: 30_000 }
})
