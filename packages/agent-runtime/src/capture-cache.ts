import { canonicalSha256, type SurfaceDefinition, type CaptureRequest } from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { currentDate } from '@kitman/core/time'
import { SurfaceCaptures } from '@kitman-sh/sdk/surface'
import * as Config from 'effect/Config'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import * as Semaphore from 'effect/Semaphore'

const defaultCaptureCacheBytes = 1024 ** 3

/** Reads `KITMAN_RUNNER_CAPTURE_CACHE_BYTES`; 1 GiB when it is unset or not a whole number, and 0 keeps nothing. */
export const captureCacheBytesFromEnv = Config.String('KITMAN_RUNNER_CAPTURE_CACHE_BYTES').pipe(
  Config.option,
  Effect.map(setting => {
    const raw = Option.getOrElse(setting, () => '').trim()

    return /^\d+$/u.test(raw) ? Number(raw) : defaultCaptureCacheBytes
  })
)

/** All a baseline's captures depend on, and whose they are: two that differ in any of it share no entry. */
export type CaptureCacheKey = {
  readonly workspaceId: string
  readonly repoBindingId: string
  readonly commit: string
  readonly definition: SurfaceDefinition
  /** Which value of each Secret its prepare hook names, never the value. */
  readonly secretVersions: Readonly<Record<string, string>>
  readonly targets: CaptureRequest['targets']
  readonly variants: readonly string[]
  readonly remove: readonly string[]
}

const digestOf = ({ definition, remove, ...key }: CaptureCacheKey) =>
  canonicalSha256({ ...key, definition: canonicalSha256(definition), remove: remove.toSorted() })

const Entry = Schema.fromJsonString(SurfaceCaptures)

const decodeEntry = Schema.decodeEffect(Entry)

const encodeEntry = Schema.encodeEffect(Entry)

const entryFile = 'entry.json'

const stagingPrefix = '.staging-'

/** After this long a staging directory is one a crash left. */
const staleStagingMs = 60 * 60 * 1000

/** Whether `bytes` hold any of `values`, as it is or as JSON writes it. */
const holdsAny = (bytes: Uint8Array, values: readonly string[]) => {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  return values.some(
    value =>
      value !== '' && (buffer.includes(value) || buffer.includes(encodeUnknownJsonStringSync(value).slice(1, -1)))
  )
}

/**
 * This Runner's captures of baselines, in `directory`: an entry for each key, the least recently used removed once they
 * are over `maxBytes` together. It is only a cache, so an entry that cannot be read or written is logged and left out.
 */
export const captureCache = (options: { readonly directory: string; readonly maxBytes: number }) => {
  const { directory, maxBytes } = options
  const oneAlone = Semaphore.makeUnsafe(1)

  const modifiedAt = (target: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      return Option.match((yield* fs.stat(target)).mtime, { onNone: () => 0, onSome: at => at.getTime() })
    })

  const evict = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const now = (yield* currentDate).getTime()
    const entries: { readonly entry: string; readonly bytes: number; readonly usedAt: number }[] = []

    for (const name of yield* fs.readDirectory(directory)) {
      const entry = path.join(directory, name)
      const usedAt = yield* modifiedAt(entry)

      if (name.startsWith(stagingPrefix)) {
        if (now - usedAt > staleStagingMs) yield* fs.remove(entry, { recursive: true, force: true })
        continue
      }

      const sizes = yield* Effect.forEach(yield* fs.readDirectory(entry), file => fs.stat(path.join(entry, file)))

      entries.push({ entry, usedAt, bytes: sizes.reduce((sum, { size }) => sum + Number(size), 0) })
    }

    let total = entries.reduce((sum, { bytes }) => sum + bytes, 0)

    for (const { entry, bytes } of entries.toSorted((a, b) => a.usedAt - b.usedAt)) {
      if (total <= maxBytes) return
      yield* fs.remove(entry, { recursive: true, force: true })
      total -= bytes
    }
  })

  return {
    /** The captures kept under `key`, their files copied into `outDir`, where no eviction reaches them. */
    find: (key: CaptureCacheKey, outDir: string) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const entry = path.join(directory, digestOf(key))

        if (!(yield* fs.exists(entry))) return undefined

        const now = yield* currentDate

        const found = Effect.gen(function* () {
          const kept = yield* Effect.flatMap(fs.readFileString(path.join(entry, entryFile)), decodeEntry)

          yield* fs.makeDirectory(outDir, { recursive: true })

          const captures = yield* Effect.forEach(kept.captures, capture =>
            Effect.gen(function* () {
              if (capture.status === 'missing') return capture
              const file = path.join(outDir, path.basename(capture.file))

              yield* fs.copyFile(path.join(entry, path.basename(capture.file)), file)

              return { ...capture, file }
            })
          )

          yield* fs.utimes(entry, now, now)

          return { captures, problems: kept.problems } satisfies SurfaceCaptures
        })

        return yield* found.pipe(Effect.tapError(() => fs.remove(entry, { recursive: true, force: true })))
      }).pipe(
        oneAlone.withPermits(1),
        Effect.catch(error => Effect.as(Effect.logWarning('runner_capture_cache_unread', error.message), undefined))
      ),
    /** Keeps `captured` under `key`, unless it is over the limit alone or holds one of the `secrets`' values. */
    keep: (key: CaptureCacheKey, captured: SurfaceCaptures, secrets: readonly string[]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path

        yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })

        const files = captured.captures.flatMap((capture, index) =>
          capture.status === 'missing'
            ? []
            : [{ from: capture.file, name: `${index}${path.extname(capture.file)}`, index }]
        )

        const nameOf = new Map(files.map(({ index, name }) => [index, name]))

        const entry = new TextEncoder().encode(
          yield* encodeEntry({
            ...captured,
            captures: captured.captures.map((capture, index) =>
              capture.status === 'missing' ? capture : { ...capture, file: nameOf.get(index) ?? '' }
            )
          })
        )

        const sizes = yield* Effect.forEach(files, ({ from }) => fs.stat(from))

        if (sizes.reduce((sum, { size }) => sum + Number(size), entry.byteLength) > maxBytes)
          return yield* evict.pipe(oneAlone.withPermits(1))

        if (holdsAny(entry, secrets)) return

        yield* Effect.acquireUseRelease(
          Effect.succeed(path.join(directory, `${stagingPrefix}${SecureRandom.uuidV4Unsafe()}`)),
          staging =>
            Effect.gen(function* () {
              yield* fs.makeDirectory(staging)

              for (const { from, name } of files) {
                const bytes = yield* fs.readFile(from)

                if (holdsAny(bytes, secrets)) return
                yield* fs.writeFile(path.join(staging, name), bytes)
              }

              yield* fs.writeFile(path.join(staging, entryFile), entry)

              const target = path.join(directory, digestOf(key))

              yield* Effect.gen(function* () {
                yield* fs.remove(target, { recursive: true, force: true })
                yield* fs.rename(staging, target)
                yield* evict
              }).pipe(oneAlone.withPermits(1))
            }),
          staging => Effect.ignore(fs.remove(staging, { recursive: true, force: true }))
        )
      }).pipe(Effect.catch(error => Effect.logWarning('runner_capture_cache_unwritten', error.message)))
  }
}

export type CaptureCache = ReturnType<typeof captureCache>
