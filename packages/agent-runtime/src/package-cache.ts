import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'

const gib = 1024 ** 3

/** Default cap for Runner-scoped package caches: 15 GiB. */
export const DefaultPackageCacheMaxBytes = 15 * gib

/** Reads `KITMAN_RUNNER_CACHE_MAX_GIB` (in GiB) if set and valid, else `DefaultPackageCacheMaxBytes`. */
export const packageCacheMaxBytesFromEnv = Config.String('KITMAN_RUNNER_CACHE_MAX_GIB').pipe(
  Config.option,
  Effect.map(value => {
    const raw = Option.getOrUndefined(value)?.trim()

    if (!raw) return DefaultPackageCacheMaxBytes
    const parsed = Number(raw)

    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed * gib) : DefaultPackageCacheMaxBytes
  })
)

/** Package-manager cache environment variables rooted inside the Runner's single data directory/subvolume. */
export const runnerPackageCacheEnvironment = (cacheDir: string) => {
  const root = cacheDir.replace(/\/+$/u, '') || '/'

  return {
    BUN_INSTALL_CACHE_DIR: `${root}/bun`,
    npm_config_cache: `${root}/npm`,
    PNPM_STORE_DIR: `${root}/pnpm`,
    YARN_CACHE_FOLDER: `${root}/yarn`,
    UV_CACHE_DIR: `${root}/uv`,
    PIP_CACHE_DIR: `${root}/pip`
  } as const
}

const knownManagers = new Set(['bun', 'npm', 'pnpm', 'yarn', 'uv', 'pip'])

type CacheEntry = {
  readonly path: string
  readonly bytes: number
  readonly mtimeMs: number
}

const mtimeMsOf = (mtime: Option.Option<Date>) =>
  Option.match(mtime, { onNone: () => 0, onSome: date => date.getTime() })

const measureTree = (
  target: string
): Effect.Effect<{ readonly bytes: number; readonly mtimeMs: number }, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    // Avoid following symlinks so cyclic links cannot loop and external targets are not counted.
    const linked = yield* fs.readLink(target).pipe(Effect.option)

    if (Option.isSome(linked)) return { bytes: 0, mtimeMs: 0 }

    const info = yield* fs.stat(target).pipe(Effect.option)

    if (Option.isNone(info)) return { bytes: 0, mtimeMs: 0 }

    const entryMtime = mtimeMsOf(info.value.mtime)

    if (info.value.type !== 'Directory') return { bytes: Number(info.value.size), mtimeMs: entryMtime }

    const children = yield* fs.readDirectory(target).pipe(Effect.orElseSucceed((): readonly string[] => []))
    let bytes = 0
    let mtimeMs = entryMtime

    for (const child of children) {
      const measured = yield* measureTree(path.join(target, child))

      bytes += measured.bytes

      if (measured.mtimeMs > mtimeMs) mtimeMs = measured.mtimeMs
    }

    return { bytes, mtimeMs }
  })

const collectRemovableEntries = (cacheDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const topLevel = yield* fs.readDirectory(cacheDir).pipe(Effect.option)

    if (Option.isNone(topLevel)) return undefined

    const entries: CacheEntry[] = []

    for (const name of topLevel.value) {
      const full = path.join(cacheDir, name)
      const info = yield* fs.stat(full).pipe(Effect.option)

      if (Option.isNone(info)) continue

      if (info.value.type === 'Directory' && knownManagers.has(name)) {
        const children = yield* fs.readDirectory(full).pipe(Effect.orElseSucceed((): readonly string[] => []))

        for (const child of children) {
          const childPath = path.join(full, child)
          const measured = yield* measureTree(childPath)

          entries.push({ path: childPath, bytes: measured.bytes, mtimeMs: measured.mtimeMs })
        }
      } else {
        const measured = yield* measureTree(full)

        entries.push({ path: full, bytes: measured.bytes, mtimeMs: measured.mtimeMs })
      }
    }

    return entries
  })

/** Measures total bytes currently stored in `cacheDir`. */
export const measurePackageCacheBytes = (cacheDir: string) => Effect.map(measureTree(cacheDir), ({ bytes }) => bytes)

export type PrunePackageCacheResult = {
  readonly pruned: boolean
  readonly reason: 'busy' | 'within_cap' | 'pruned' | 'missing'
  readonly removedCount: number
  readonly freedBytes: number
  readonly remainingBytes: number
}

/**
 * Prunes the Runner's package cache oldest-first when it exceeds `maxBytes` (default 15 GiB).
 * Refuses to prune while active Steps or Verifications are running (`isIdle() === false`) so an in-flight
 * package install is never disrupted.
 */
export const prunePackageCache = (options: {
  readonly cacheDir: string
  readonly maxBytes?: number
  /** Target size to prune down to when over `maxBytes`; defaults to 80% of `maxBytes` for hysteresis. */
  readonly targetBytes?: number
  /** Guard ensuring pruning only runs when no Step or Verification is actively using the cache. */
  readonly isIdle?: () => boolean
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    if (options.isIdle !== undefined && !options.isIdle())
      return {
        pruned: false,
        reason: 'busy',
        removedCount: 0,
        freedBytes: 0,
        remainingBytes: 0
      } satisfies PrunePackageCacheResult

    const maxBytes = Math.max(0, options.maxBytes ?? DefaultPackageCacheMaxBytes)
    const targetBytes = Math.max(0, Math.min(maxBytes, options.targetBytes ?? Math.floor(maxBytes * 0.8)))

    const entries = yield* collectRemovableEntries(options.cacheDir)

    if (entries === undefined)
      return {
        pruned: false,
        reason: 'missing',
        removedCount: 0,
        freedBytes: 0,
        remainingBytes: 0
      } satisfies PrunePackageCacheResult

    let remainingBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0)

    if (remainingBytes <= maxBytes)
      return {
        pruned: false,
        reason: 'within_cap',
        removedCount: 0,
        freedBytes: 0,
        remainingBytes
      } satisfies PrunePackageCacheResult

    const oldestFirst = [...entries].toSorted((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path))

    let removedCount = 0
    let freedBytes = 0

    for (const entry of oldestFirst) {
      if (remainingBytes <= targetBytes) break

      if (options.isIdle !== undefined && !options.isIdle()) break

      const removed = yield* fs.remove(entry.path, { recursive: true, force: true }).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false)
      )

      if (removed) {
        removedCount += 1
        freedBytes += entry.bytes
        remainingBytes = Math.max(0, remainingBytes - entry.bytes)
      }
    }

    if (removedCount > 0)
      yield* Effect.logInfo('runner_package_cache_pruned', {
        cacheDir: options.cacheDir,
        removedCount,
        freedBytes,
        remainingBytes
      })

    return {
      pruned: removedCount > 0,
      reason: removedCount > 0 ? 'pruned' : 'within_cap',
      removedCount,
      freedBytes,
      remainingBytes
    } satisfies PrunePackageCacheResult
  })
