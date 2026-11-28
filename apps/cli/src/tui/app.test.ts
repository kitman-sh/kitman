import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { runSmoke } from './smoke-support'

describe('KitmanTuiApp', () => {
  it.live(
    'renders and handles quit through the Bun OpenTUI preload path',
    () =>
      Effect.gen(function* () {
        expect(yield* runSmoke('src/tui/app.smoke.tsx')).toContain('KitmanTuiApp smoke ok')
      }),
    60_000
  )

  it.live(
    'refreshes near-expiry OAuth sessions before TUI MCP setup',
    () =>
      Effect.gen(function* () {
        expect(yield* runSmoke('src/tui/runtime-refresh.smoke.tsx')).toContain('KitmanTuiRuntime refresh ok')
      }),
    60_000
  )

  it.live(
    'clears degraded live state after the next successful sync',
    () =>
      Effect.gen(function* () {
        expect(yield* runSmoke('src/tui/live-state-recovery.smoke.tsx')).toContain('KitmanTuiApp live recovery ok')
      }),
    60_000
  )
})
