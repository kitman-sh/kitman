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

/**
 * The package cache of one Workspace under the Runner's `cacheDir`. Whatever runs in a Workspace can write to its cache,
 * so no other Workspace installs from it.
 */
export const workspacePackageCache = (cacheDir: string, workspaceId: string) =>
  `${cacheDir.replace(/\/+$/u, '')}/${workspaceId}`

/** Makes a Workspace's package cache, which a sandbox can mount only once it is there, and gives its path. */
export const openWorkspacePackageCache = (cacheDir: string, workspaceId: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const dir = workspacePackageCache(cacheDir, workspaceId)

    yield* fs.makeDirectory(dir, { recursive: true })

    return dir
  })

/**
 * Has every `bun install` copy packages out of its cache, those an agent or a check's own script runs included. Bun
 * hardlinks them by default, so an edit under one checkout's `node_modules` would change the cache and every other
 * checkout. It reads no such setting from `bunfig.toml`. A copy shares its blocks where the filesystem has reflinks.
 */
const bunCopiesPackages = '--backend=copyfile'

/**
 * The package managers' caches inside one Workspace's cache directory, and how Bun installs from its own.
 * `BUN_OPTIONS=--backend=copyfile` is only injected when copy-on-write reflinks are supported (or unspecified), so
 * filesystems without reflinks (such as ext4) do not degrade to byte-for-byte copying on every install.
 */
export const runnerPackageCacheEnvironment = (
  cacheDir: string,
  options?: { readonly cowSupported?: boolean | undefined }
) => {
  const root = cacheDir.replace(/\/+$/u, '') || '/'
  const useCopyfile = options?.cowSupported !== false

  return {
    BUN_INSTALL_CACHE_DIR: `${root}/bun`,
    ...(useCopyfile ? { BUN_OPTIONS: bunCopiesPackages } : undefined),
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

/** The packages in each manager's cache of each Workspace, and whatever else is in `cacheDir`, each removed whole. */
const collectRemovableEntries = (cacheDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const childrenOf = (directory: string) =>
      fs.readDirectory(directory).pipe(
        Effect.map(names => names.map(name => path.join(directory, name))),
        Effect.orElseSucceed((): readonly string[] => [])
      )

    if (!(yield* fs.exists(cacheDir).pipe(Effect.orElseSucceed(() => false)))) return undefined

    const removable: string[] = []

    for (const workspace of yield* childrenOf(cacheDir)) {
      // A manager's cache from before each Workspace had its own, which nothing installs from any more.
      if (knownManagers.has(path.basename(workspace))) {
        removable.push(workspace)
        continue
      }

      for (const manager of yield* childrenOf(workspace))
        removable.push(...(knownManagers.has(path.basename(manager)) ? yield* childrenOf(manager) : [manager]))
    }

    return yield* Effect.forEach(removable, entry =>
      Effect.map(measureTree(entry), ({ bytes, mtimeMs }): CacheEntry => ({ path: entry, bytes, mtimeMs }))
    )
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
