import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { kitmanBundles, sha256 } from './loop-bundles'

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

      yield* bundles.file(digest)

      expect(fetches).toBe(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
