import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { runSmoke } from '../smoke-support'

describe('TUI Task collaboration components', () => {
  it.live(
    'render thread entries, question answering, assignment, and links',
    () =>
      Effect.gen(function* () {
        expect(yield* runSmoke('src/tui/components/collaboration.smoke.tsx')).toContain('TUI collaboration smoke ok')
      }),
    60_000
  )
})
