import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import { kitmanBundles, pruneLoopBundles, sha256 } from './loop-bundles'

const bundle = 'export default 1\n'

const digest = sha256(new TextEncoder().encode(bundle))

describe('Loop bundle cache', () => {
  it.live('fetches a cached file that is not the bundle again, and leaves only the bundle in the cache', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-bundles-' })
      let fetches = 0

      // What a Runner that stopped mid-write left behind.
      yield* fs.writeFileString(path.join(cacheDir, `${digest}.js`), 'export def')

      const bundles = yield* kitmanBundles({
        fetch: () => Effect.sync(() => ((fetches += 1), bundle)),
        cacheDir
      })

      const file = yield* bundles.file(digest)

      expect(yield* fs.readFileString(file)).toBe(bundle)
      expect(fetches).toBe(1)
      expect(yield* fs.readDirectory(cacheDir)).toEqual([`${digest}.js`])

      // Touch mtime on cache hit so active bundles are retained by LRU pruning.
      const oldSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000) - 3600
      yield* fs.utimes(file, oldSeconds, oldSeconds)

      yield* bundles.file(digest)

      expect(fetches).toBe(1)
      const statAfterHit = yield* fs.stat(file)

      const mtimeMs = Option.getOrElse(
        Option.map(statAfterHit.mtime, date => date.getTime()),
        () => 0
      )

      expect(mtimeMs).toBeGreaterThan(oldSeconds * 1000)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('LRU-prunes expired bundles and enforces the cache size cap', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-bundles-prune-' })
      const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000)

      const expired = path.join(cacheDir, 'expired.js')
      const older = path.join(cacheDir, 'older.js')
      const newer = path.join(cacheDir, 'newer.js')

      yield* fs.writeFileString(expired, 'x'.repeat(100))
      yield* fs.writeFileString(older, 'y'.repeat(100))
      yield* fs.writeFileString(newer, 'z'.repeat(100))

      yield* fs.utimes(expired, nowSeconds - 20 * 86_400, nowSeconds - 20 * 86_400)
      yield* fs.utimes(older, nowSeconds - 100, nowSeconds - 100)
      yield* fs.utimes(newer, nowSeconds - 10, nowSeconds - 10)

      const result = yield* pruneLoopBundles({ cacheDir, maxBytes: 120, maxAgeMs: 14 * 86_400 * 1000 })

      expect(result.removed).toBe(2)
      expect(result.reclaimedBytes).toBe(200)
      expect(yield* fs.readDirectory(cacheDir)).toEqual(['newer.js'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
