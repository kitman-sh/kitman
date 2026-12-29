import * as BunServices from '@effect/platform-bun/BunServices'
import { expect, it } from '@effect/vitest'
import { engineFilesIn } from '@kitman/agent-runtime/environment/engine-files'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { installKeptEngine, keptEngineArchive } from './engine-downloads.test-support'

it.live('installs the Engine from the archive kept for it, and checks its hash like a download', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-kept-engine-' })
    const files = engineFilesIn(`${directory}/engine`)

    yield* Effect.gen(function* () {
      const kept = yield* keptEngineArchive
      yield* fs.makeDirectory(path.dirname(kept), { recursive: true })
      yield* fs.writeFileString(kept, 'not the archive')

      // Its content shows that it came from the kept file: a real download has the pinned hash.
      expect((yield* Effect.flip(installKeptEngine(files))).message).toContain('does not match its pinned sha256')
      expect(yield* fs.exists(files.versions)).toBe(false)
    }).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ XDG_CACHE_HOME: `${directory}/cache` })
      )
    )
  }).pipe(Effect.provide(BunServices.layer))
)
