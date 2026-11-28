import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { runShell, shellOutputTailChars } from './command'

describe('runShell', () => {
  it.effect('keeps only the end of a long output', () =>
    Effect.gen(function* () {
      const ran = yield* runShell(`head -c ${4 * shellOutputTailChars} /dev/zero | tr '\\0' x; echo; echo the end`, {
        cwd: '.',
        timeout: '1 minute'
      })

      expect(ran.exitCode).toBe(0)
      expect(ran.output).toHaveLength(shellOutputTailChars)
      expect(ran.output.endsWith('x\nthe end\n')).toBe(true)
    }).pipe(Effect.provide(BunServices.layer))
  )
})
