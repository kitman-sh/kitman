import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import {
  DefaultPackageCacheMaxBytes,
  measurePackageCacheBytes,
  packageCacheMaxBytesFromEnv,
  prunePackageCache,
  runnerPackageCacheEnvironment
} from './package-cache'

describe('runnerPackageCacheEnvironment', () => {
  it('points bun, npm, pnpm, yarn, uv, and pip caches inside the runner cache directory', () => {
    expect(runnerPackageCacheEnvironment('/home/me/.kitman/runner/data/cache/')).toEqual({
      BUN_INSTALL_CACHE_DIR: '/home/me/.kitman/runner/data/cache/bun',
      npm_config_cache: '/home/me/.kitman/runner/data/cache/npm',
      PNPM_STORE_DIR: '/home/me/.kitman/runner/data/cache/pnpm',
      YARN_CACHE_FOLDER: '/home/me/.kitman/runner/data/cache/yarn',
      UV_CACHE_DIR: '/home/me/.kitman/runner/data/cache/uv',
      PIP_CACHE_DIR: '/home/me/.kitman/runner/data/cache/pip'
    })
  })
})

describe('packageCacheMaxBytesFromEnv', () => {
  const fromEnv = (env: Record<string, string>) =>
    packageCacheMaxBytesFromEnv.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))))

  it.effect('uses KITMAN_RUNNER_CACHE_MAX_GIB when valid and falls back to 15 GiB default', () =>
    Effect.gen(function* () {
      expect(yield* fromEnv({})).toBe(DefaultPackageCacheMaxBytes)
      expect(yield* fromEnv({ KITMAN_RUNNER_CACHE_MAX_GIB: '8' })).toBe(8 * 1024 ** 3)
      expect(yield* fromEnv({ KITMAN_RUNNER_CACHE_MAX_GIB: 'not-a-number' })).toBe(DefaultPackageCacheMaxBytes)
      expect(yield* fromEnv({ KITMAN_RUNNER_CACHE_MAX_GIB: '-5' })).toBe(DefaultPackageCacheMaxBytes)
    })
  )
})

describe('prunePackageCache', () => {
  it.effect('skips pruning when the runner is not idle', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-pkgcache-busy-' })

        yield* fs.makeDirectory(`${cacheDir}/bun`, { recursive: true })
        yield* fs.writeFileString(`${cacheDir}/bun/pkg-a`, 'x'.repeat(1_000))

        const result = yield* prunePackageCache({
          cacheDir,
          maxBytes: 100,
          isIdle: () => false
        })

        expect(result).toEqual({
          pruned: false,
          reason: 'busy',
          removedCount: 0,
          freedBytes: 0,
          remainingBytes: 0
        })
        expect(yield* fs.exists(`${cacheDir}/bun/pkg-a`)).toBe(true)
      })
    ).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('does nothing when cache size is within cap', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-pkgcache-ok-' })

        yield* fs.makeDirectory(`${cacheDir}/bun`, { recursive: true })
        yield* fs.writeFileString(`${cacheDir}/bun/pkg-a`, 'x'.repeat(200))

        const result = yield* prunePackageCache({
          cacheDir,
          maxBytes: 500,
          isIdle: () => true
        })

        expect(result.pruned).toBe(false)
        expect(result.reason).toBe('within_cap')
        expect(result.remainingBytes).toBe(200)
      })
    ).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('prunes oldest cache entries first until reaching target size', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-pkgcache-lru-' })

        yield* fs.makeDirectory(`${cacheDir}/bun/pkg-old`, { recursive: true })
        yield* fs.makeDirectory(`${cacheDir}/npm/pkg-mid`, { recursive: true })
        yield* fs.makeDirectory(`${cacheDir}/pnpm/pkg-new`, { recursive: true })

        yield* fs.writeFileString(`${cacheDir}/bun/pkg-old/data.bin`, 'a'.repeat(400))
        yield* fs.writeFileString(`${cacheDir}/npm/pkg-mid/data.bin`, 'b'.repeat(400))
        yield* fs.writeFileString(`${cacheDir}/pnpm/pkg-new/data.bin`, 'c'.repeat(400))

        // Set explicit mtimes so ordering is deterministic: old < mid < new.
        yield* fs.utimes(`${cacheDir}/bun/pkg-old/data.bin`, 1_000, 1_000)
        yield* fs.utimes(`${cacheDir}/bun/pkg-old`, 1_000, 1_000)
        yield* fs.utimes(`${cacheDir}/npm/pkg-mid/data.bin`, 2_000, 2_000)
        yield* fs.utimes(`${cacheDir}/npm/pkg-mid`, 2_000, 2_000)
        yield* fs.utimes(`${cacheDir}/pnpm/pkg-new/data.bin`, 3_000, 3_000)
        yield* fs.utimes(`${cacheDir}/pnpm/pkg-new`, 3_000, 3_000)

        expect(yield* measurePackageCacheBytes(cacheDir)).toBe(1_200)

        const result = yield* prunePackageCache({
          cacheDir,
          maxBytes: 1_000,
          targetBytes: 500,
          isIdle: () => true
        })

        expect(result).toEqual({
          pruned: true,
          reason: 'pruned',
          removedCount: 2,
          freedBytes: 800,
          remainingBytes: 400
        })
        expect(yield* fs.exists(`${cacheDir}/bun/pkg-old`)).toBe(false)
        expect(yield* fs.exists(`${cacheDir}/npm/pkg-mid`)).toBe(false)
        expect(yield* fs.exists(`${cacheDir}/pnpm/pkg-new`)).toBe(true)
      })
    ).pipe(Effect.provide(Layer.merge(BunServices.layer, Layer.empty)))
  )
})
