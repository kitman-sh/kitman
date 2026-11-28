import type { KitBuild } from '@kitman-sh/sdk/build'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

/** The release's build of an official Kit, as build-kits writes it and the migrate step stores it. */
export const Built = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  digest: Schema.String,
  declarations: Schema.Record(Schema.String, Schema.Unknown),
  protocolVersion: Schema.Int,
  provenance: Schema.Struct({
    repository: Schema.optionalKey(Schema.String),
    commit: Schema.optionalKey(Schema.String),
    clean: Schema.Boolean
  })
})

const filesIn = (path: Path.Path, directory: string) => ({
  bundle: path.join(directory, 'package.js'),
  built: path.join(directory, 'build.json'),
  setup: path.join(directory, 'setup')
})

/** The official Kits in the repository's `kits/`, and where the release writes their builds. */
export const kitFiles = Effect.map(Path.Path, path => {
  const root = path.resolve(import.meta.dirname, '..')

  return { kits: path.resolve(root, '../../kits'), built: path.join(root, 'dist/kits') }
})

export const writeBuilt = (directory: string, build: KitBuild) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const files = filesIn(path, directory)
    const { bundle, setupArchives, ...built } = build

    yield* fs.makeDirectory(files.setup, { recursive: true })
    yield* fs.writeFile(files.bundle, bundle)

    for (const { digest, archive } of setupArchives)
      yield* fs.writeFile(path.join(files.setup, `${digest}.json`), archive)

    yield* fs.writeFileString(files.built, yield* Schema.encodeEffect(Schema.fromJsonString(Built))(built))
  })

export const readBuilt = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const files = filesIn(path, directory)
    const built = yield* Schema.decodeEffect(Schema.fromJsonString(Built))(yield* fs.readFileString(files.built))

    const setupArchives = yield* Effect.forEach(yield* fs.readDirectory(files.setup), file =>
      Effect.map(fs.readFile(path.join(files.setup, file)), archive => ({
        digest: path.basename(file, '.json'),
        archive
      }))
    )

    return { ...built, bundle: yield* fs.readFile(files.bundle), setupArchives }
  })
