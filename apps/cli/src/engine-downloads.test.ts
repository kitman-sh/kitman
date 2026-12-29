import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { engineFilesIn, engineProgram } from '@kitman/agent-runtime/environment/engine-files'
import { EngineRelease } from '@kitman/agent-runtime/environment/engine-release'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { installKeptEngine, keptEngineArchive } from './engine-downloads.test-support'
import { archiveOf, archiveServer, sha256 } from './fake-engine-release.test-support'

const version = '1.45.0'

/** Installs an Engine whose archive is `kept`, when given, beside a release page that has the real one. */
const installed = (kept?: 'its archive' | 'another file') =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-kept-engine-' })
    const files = engineFilesIn(`${directory}/engine`)
    const archive = yield* archiveOf(directory, version)
    const server = yield* archiveServer(archive)
    const pinned = { url: server.url, sha256: sha256(archive) }

    return yield* Effect.gen(function* () {
      if (kept !== undefined) {
        const file = yield* keptEngineArchive
        yield* fs.makeDirectory(path.dirname(file), { recursive: true })
        yield* fs.writeFile(file, kept === 'its archive' ? archive : new TextEncoder().encode(kept))
      }

      const refusal = yield* installKeptEngine(files).pipe(
        Effect.as(undefined),
        Effect.catchTag('EngineInstallError', error => Effect.succeed(error.message))
      )

      return { refusal, isThere: yield* fs.exists(engineProgram(files, version)), downloads: server.downloads() }
    }).pipe(
      Effect.provideService(EngineRelease, { version, archives: { x64: pinned, arm64: pinned } }),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ XDG_CACHE_HOME: `${directory}/cache` })
      )
    )
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer))

describe('the Engine of the real-VM tests', () => {
  it.live('is installed from its kept archive, without a download', () =>
    Effect.gen(function* () {
      expect(yield* installed('its archive')).toEqual({ refusal: undefined, isThere: true, downloads: 0 })
    })
  )

  it.live('is downloaded when no archive is kept', () =>
    Effect.gen(function* () {
      expect(yield* installed()).toEqual({ refusal: undefined, isThere: true, downloads: 1 })
    })
  )

  it.live('is not installed from a kept file with another hash', () =>
    Effect.gen(function* () {
      expect(yield* installed('another file')).toEqual({
        refusal: expect.stringContaining('does not match its pinned sha256'),
        isThere: false,
        downloads: 0
      })
    })
  )
})
