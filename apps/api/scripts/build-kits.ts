import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import { buildKit } from '@kitman-sh/sdk/build'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { kitFiles, writeBuilt } from './kit-builds'

/** Builds each official Kit at the release's version, for the migrate step to store as that npm version. */
Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const files = yield* kitFiles
  // npm publishes a release tag without its `v`.
  const version = (yield* Config.String('KITMAN_VERSION').pipe(Config.withDefault('0.0.0-dev'))).replace(/^v/u, '')

  yield* fs.remove(files.built, { recursive: true, force: true })

  for (const slug of yield* fs.readDirectory(files.kits)) {
    const built = yield* buildKit(path.join(files.kits, slug), { version })

    yield* writeBuilt(path.join(files.built, slug), built)
    yield* Effect.logInfo('official_kit_built', { name: built.name, version, digest: built.digest })
  }
}).pipe(Effect.provide(BunServices.layer), BunRuntime.runMain)
