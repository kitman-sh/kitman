import { defineConfig } from 'vitest/config'

export default defineConfig({
  // Its tests change nothing global, and in a process each they spend more time on imports than on themselves.
  test: { isolate: false }
})
