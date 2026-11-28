import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'

/** A file `bun build --compile` embedded, named `<name>-<content hash>.` by the release compile's asset naming. */
export type EmbeddedFile = Blob & { readonly name: string }

/** The embedded file `name`, if this executable was compiled with one. */
export function embeddedFile(files: ReadonlyArray<Blob>, name: string) {
  const pattern = new RegExp(`^${name}-[a-z0-9]+\\.$`)

  return files.find((file): file is EmbeddedFile => 'name' in file && pattern.test(String(file.name)))
}

/** Writes `file` once under `directory`, executable, and returns its path; a copy of its size is reused. */
export const extractEmbeddedFile = Effect.fnUntraced(function* (directory: string, file: EmbeddedFile, name: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const target = path.join(directory, file.name.slice(0, -1), name)

  const existing = yield* fs.stat(target).pipe(Effect.option)

  if (Option.isSome(existing) && Number(existing.value.size) === file.size) return target

  yield* fs.makeDirectory(path.dirname(target), { recursive: true })
  // Renamed into place, so another process never runs a half-written copy.
  const written = path.join(yield* fs.makeTempDirectoryScoped({ directory: path.dirname(target) }), name)
  yield* fs.writeFile(written, new Uint8Array(yield* Effect.promise(() => file.arrayBuffer())))
  yield* fs.chmod(written, 0o755)
  yield* fs.rename(written, target)

  return target
}, Effect.scoped)
