import { BunServices } from '@effect/platform-bun'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as PlatformError from 'effect/PlatformError'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's FileSystem cannot name a file that is not UTF-8
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { tempDirectoryScoped } from './temp-directory'

describe('tempDirectoryScoped', () => {
  it.effect('removes the directory when the scope closes', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* Effect.scoped(tempDirectoryScoped(fs, { prefix: 'kitman-test-' }))

      expect(yield* fs.exists(directory)).toBe(false)
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('removes the directory with the read-only directories and links left in it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-test-outside-' })

      yield* fs.chmod(outside, 0o555)

      const directory = yield* Effect.scoped(
        Effect.gen(function* () {
          const scoped = yield* tempDirectoryScoped(fs, { prefix: 'kitman-test-' })

          yield* fs.makeDirectory(`${scoped}/locked/deeper`, { recursive: true })
          yield* fs.writeFileString(`${scoped}/locked/deeper/file`, 'left')
          yield* fs.symlink(outside, `${scoped}/locked/outside`)
          yield* fs.chmod(`${scoped}/locked/deeper`, 0o555)
          yield* fs.chmod(`${scoped}/locked`, 0o555)

          return scoped
        })
      )

      expect(yield* fs.exists(directory)).toBe(false)
      expect(((yield* fs.stat(outside)).mode & 0o777).toString(8)).toBe('555')

      yield* fs.chmod(outside, 0o700)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('removes the directory with a read-only directory whose name is not UTF-8 left in it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const directory = yield* Effect.scoped(
        Effect.gen(function* () {
          const scoped = yield* tempDirectoryScoped(fs, { prefix: 'kitman-test-' })
          const locked = Buffer.concat([Buffer.from(`${scoped}/locked-`), Buffer.from([0xff, 0xfe])])

          mkdirSync(locked)
          writeFileSync(Buffer.concat([locked, Buffer.from('/file')]), 'left')
          chmodSync(locked, 0o555)

          return scoped
        })
      )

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
