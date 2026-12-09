import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import { buildKit } from '@kitman-sh/sdk/build'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import { kitFiles, writeBuilt } from './kit-builds'

/** Builds each official Kit at the release's version, for the migrate step to store as that npm version. */
Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const files = yield* kitFiles

  // npm publishes a release tag without its `v`.
  const release = Option.filter(
    Option.map(yield* Config.option(Config.String('KITMAN_VERSION')), tag => tag.replace(/^v/u, '')),
    tag => tag !== '0.0.0-dev'
  )

  const version = Option.getOrElse(release, () => '0.0.0-dev')

  yield* fs.remove(files.built, { recursive: true, force: true })

  for (const slug of yield* fs.readDirectory(files.kits)) {
    const built = yield* buildKit(path.join(files.kits, slug), {
      version,
      ...Option.match(release, { onNone: () => undefined, onSome: kitman => ({ kitman }) })
    })

    yield* writeBuilt(path.join(files.built, slug), built)
    yield* Effect.logInfo('official_kit_built', { name: built.name, version, digest: built.digest })
  }
}).pipe(Effect.provide(BunServices.layer), BunRuntime.runMain)
