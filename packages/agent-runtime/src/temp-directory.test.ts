import { BunServices } from '@effect/platform-bun'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as PlatformError from 'effect/PlatformError'
import { tempDirectoryScoped } from './temp-directory'

describe('tempDirectoryScoped', () => {
  it.effect('removes the directory when the scope closes', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* Effect.scoped(tempDirectoryScoped(fs, { prefix: 'kitman-test-' }))

      expect(yield* fs.exists(directory)).toBe(false)
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('keeps the scope succeeding when the directory cannot be removed', () =>
    Effect.gen(function* () {
      // As on 2026-11-19, when removing a finished Build's harness directory failed and so failed the Step.
      const refusing = FileSystem.makeNoop({
        makeTempDirectory: () => Effect.succeed('/kitman-test-refused'),
        remove: path =>
          Effect.fail(
            PlatformError.badArgument({ module: 'FileSystem', method: 'remove', description: `EACCES: ${path}` })
          )
      })

      const exit = yield* Effect.exit(Effect.scoped(tempDirectoryScoped(refusing, { prefix: 'kitman-test-' })))

      expect(exit._tag).toBe('Success')
    })
  )
})
