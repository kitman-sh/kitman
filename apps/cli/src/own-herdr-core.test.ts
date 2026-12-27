import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { herdrCoreProgram } from './own-herdr-core.test-support'

/** A folder that holds a `herdr-core` with `content`, which may be run. */
const folderWith = (content: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const folder = yield* fs.makeTempDirectoryScoped()
    yield* fs.writeFileString(`${folder}/herdr-core`, content, { mode: 0o755 })

    return folder
  })

const guard = '#!/bin/sh\nexec /opt/herdr-core "$@"\n'

const foundOn = (...folders: readonly string[]) =>
  herdrCoreProgram.pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { PATH: folders.join(':') } }))
  )

describe('the herdr-core program of this machine', () => {
  it.effect('is the first real program on the PATH, not a script of that name before it', () =>
    Effect.gen(function* () {
      const script = yield* folderWith(guard)
      const program = yield* folderWith('\u007FELF and the rest')
      const later = yield* folderWith('\u007FELF of another version')

      expect(yield* foundOn(script, program, later)).toBe(`${program}/herdr-core`)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('is not installed when the PATH has only a script of that name', () =>
    Effect.gen(function* () {
      const script = yield* folderWith(guard)

      expect((yield* Effect.flip(foundOn(script))).message).toBe('herdr-core is not installed')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
