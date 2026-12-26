import { digestSha256 } from '@kitman/core/crypto'
import * as Clock from 'effect/Clock'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Random from 'effect/Random'

export class BundleRefused extends Data.TaggedError('BundleRefused')<{
  readonly digest: string
  readonly reason: string
}> {
  override get message() {
    return `Loop bundle ${this.digest} refused: ${this.reason}`
  }
}

export const sha256 = (bytes: Uint8Array) => digestSha256(bytes, 'hex')

/** Default upper bound for the Runner's Loop bundle cache (50 MiB). */
export const defaultBundleCacheMaxBytes = 50 * 1024 * 1024

/** Default maximum age without a cache hit before a cached Loop bundle is pruned (14 days). */
export const defaultBundleCacheMaxAgeMs = 14 * 24 * 60 * 60 * 1000

const stalePartialMaxAgeMs = 60 * 60 * 1000

export type PruneLoopBundlesResult = {
  readonly removed: number
  readonly reclaimedBytes: number
}

/**
 * LRU-prunes cached Loop bundles in `cacheDir` so entries older than `maxAgeMs` are removed and total cache size
 * stays at or below `maxBytes`. Also sweeps abandoned `.partial` files older than an hour.
 */
export const pruneLoopBundles = (input: {
  readonly cacheDir: string
  readonly maxBytes?: number
  readonly maxAgeMs?: number
}): Effect.Effect<PruneLoopBundlesResult, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const maxBytes = input.maxBytes ?? defaultBundleCacheMaxBytes
    const maxAgeMs = input.maxAgeMs ?? defaultBundleCacheMaxAgeMs

    if (!(yield* fs.exists(input.cacheDir).pipe(Effect.orElseSucceed(() => false))))
      return { removed: 0, reclaimedBytes: 0 }

    const now = yield* Clock.currentTimeMillis
    const names = yield* fs.readDirectory(input.cacheDir).pipe(Effect.orElseSucceed(() => []))
    const bundles: { readonly filePath: string; readonly size: number; readonly mtimeMs: number }[] = []
    let removed = 0
    let reclaimedBytes = 0

    for (const name of names) {
      const filePath = path.join(input.cacheDir, name)
      const info = yield* fs.stat(filePath).pipe(Effect.option)

      if (Option.isNone(info) || info.value.type !== 'File') continue
      const size = Number(info.value.size)

      const mtimeMs = Option.getOrElse(
        Option.map(info.value.mtime, date => date.getTime()),
        () => 0
      )

      if (name.endsWith('.partial')) {
        if (now - mtimeMs > stalePartialMaxAgeMs) {
          const deleted = yield* fs.remove(filePath, { force: true }).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false)
          )

          if (deleted) {
            removed += 1
            reclaimedBytes += size
          }
        }

        continue
      }

      if (now - mtimeMs > maxAgeMs) {
        const deleted = yield* fs.remove(filePath, { force: true }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false)
        )

        if (deleted) {
          removed += 1
          reclaimedBytes += size
        }

        continue
      }

      bundles.push({ filePath, size, mtimeMs })
    }

    bundles.sort((left, right) => left.mtimeMs - right.mtimeMs)
    let totalBytes = bundles.reduce((sum, entry) => sum + entry.size, 0)

    for (const entry of bundles) {
      if (totalBytes <= maxBytes) break

      const deleted = yield* fs.remove(entry.filePath, { force: true }).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false)
      )

      if (deleted) {
        totalBytes -= entry.size
        removed += 1
        reclaimedBytes += entry.size
      }
    }

    return { removed, reclaimedBytes }
  })

export type KitmanBundles = {
  /** The cached file of a bundle, fetched from Kitman the first time and checked against its digest every time. */
  readonly file: (digest: string) => Effect.Effect<string, BundleRefused>
}

/** Loop bundles fetched from Kitman by digest and cached; a bundle whose bytes do not hash to its digest is refused. */
export const kitmanBundles = (input: {
  readonly fetch: (digest: string) => Effect.Effect<string, Error>
  readonly cacheDir: string
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const fileOf = (digest: string) => path.join(input.cacheDir, `${digest}.js`)
    const refused = (digest: string, reason: string) => new BundleRefused({ digest, reason })

    const verified = (digest: string, bytes: Uint8Array) =>
      sha256(bytes) === digest ? Effect.void : Effect.fail(refused(digest, 'its content does not match its digest'))

    // Written beside it and renamed into place, so a Step reading the cache never sees part of a bundle.
    const write = (digest: string, bytes: Uint8Array) =>
      Effect.gen(function* () {
        const written = `${fileOf(digest)}.${yield* Random.nextInt}.partial`

        yield* fs.makeDirectory(input.cacheDir, { recursive: true })
        yield* fs.writeFile(written, bytes)
        yield* fs.rename(written, fileOf(digest))
      }).pipe(Effect.mapError(error => refused(digest, `not cached: ${error.message}`)))

    const file = (digest: string) =>
      Effect.gen(function* () {
        const target = fileOf(digest)
        const cached = yield* fs.readFile(target).pipe(Effect.option)

        // A cached file that is not the bundle is fetched again; touch mtime on hit for LRU pruning.
        if (Option.isSome(cached) && sha256(cached.value) === digest) {
          const touchedAt = (yield* Clock.currentTimeMillis) / 1000
          yield* Effect.ignore(fs.utimes(target, touchedAt, touchedAt))

          return target
        }

        const fetched = yield* input
          .fetch(digest)
          .pipe(Effect.mapError(error => refused(digest, `not fetched: ${error.message}`)))

        const bytes = new TextEncoder().encode(fetched)

        yield* verified(digest, bytes)
        yield* write(digest, bytes)

        return target
      })

    return {
      file
    } satisfies KitmanBundles
  })
