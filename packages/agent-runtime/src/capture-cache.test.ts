import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import type { SurfaceDefinition } from '@kitman/core'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { captureCache, captureCacheBytesFromEnv, type CaptureCacheKey } from './capture-cache'

const definition: SurfaceDefinition = {
  name: 'web',
  address: 'http://localhost',
  up: { command: 'serve' },
  capture: { command: 'shoot' },
  ports: [],
  secrets: ['QA_PASSWORD'],
  variants: {},
  postgres: false,
  paths: ['pages/**'],
  skills: []
}

const key: CaptureCacheKey = {
  workspaceId: 'workspace-1',
  repoBindingId: 'repo-1',
  commit: 'b'.repeat(40),
  definition,
  secretVersions: { QA_PASSWORD: 'v1' },
  targets: [{ id: 'home', locator: { path: '/', nth: 1 } }],
  variants: ['default'],
  remove: ['a.txt', 'b.txt']
}

/** A cache of `maxBytes` in a directory of its own, with captures whose one file holds `text`. */
const cacheOf = (maxBytes: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-capture-cache-' })
    const directory = `${root}/captures`
    const cache = captureCache({ directory, maxBytes })
    let files = 0

    const keep = (under: CaptureCacheKey, text: string, secrets: readonly string[] = []) =>
      Effect.gen(function* () {
        const file = `${root}/${++files}.png`

        yield* fs.writeFileString(file, text)
        yield* cache.keep(
          under,
          {
            captures: [
              { target: 'home', variant: 'default', status: 'captured', file, mediaType: 'image/png' },
              { target: 'gone', variant: 'default', status: 'missing', cause: 'not_found' }
            ],
            problems: [{ variant: 'default', kind: 'page_error', message: 'it logged an error' }]
          },
          secrets
        )
      })

    /** What the file kept under a key holds; none on a miss. */
    const find = (under: CaptureCacheKey) =>
      Effect.gen(function* () {
        const found = yield* cache.find(under, `${root}/out-${++files}`)
        const [capture] = found?.captures ?? []

        return capture?.status === 'captured' ? yield* fs.readFileString(capture.file) : undefined
      })

    return { directory, cache, keep, find, root }
  })

describe('captureCache', () => {
  it.live('gives back the captures and problems of the same key, however its locators and removals are ordered', () =>
    Effect.gen(function* () {
      const { cache, keep, root } = yield* cacheOf(10_000)

      yield* keep(key, 'home')

      const same = {
        ...key,
        targets: [{ id: 'home', locator: { nth: 1, path: '/' } }],
        remove: ['b.txt', 'a.txt']
      }

      expect(yield* cache.find(same, `${root}/out`)).toEqual({
        captures: [
          { target: 'home', variant: 'default', status: 'captured', file: `${root}/out/0.png`, mediaType: 'image/png' },
          { target: 'gone', variant: 'default', status: 'missing', cause: 'not_found' }
        ],
        problems: [{ variant: 'default', kind: 'page_error', message: 'it logged an error' }]
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each([
    ['workspace', { workspaceId: 'workspace-2' }],
    ['repository binding', { repoBindingId: 'repo-2' }],
    ['commit', { commit: 'c'.repeat(40) }],
    ['config', { definition: { ...definition, address: 'http://127.0.0.1' } }],
    ['Secret version', { secretVersions: { QA_PASSWORD: 'v2' } }],
    ['locator', { targets: [{ id: 'home', locator: { path: '/', nth: 2 } }] }],
    ['variant', { variants: ['phone'] }],
    ['removal', { remove: ['a.txt'] }]
  ] as const)('misses for another %s', ([, other]) =>
    Effect.gen(function* () {
      const { keep, find } = yield* cacheOf(10_000)

      yield* keep(key, 'home')
      expect(yield* find({ ...key, ...other })).toBeUndefined()
      expect(yield* find(key)).toBe('home')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live(
    'removes the least recently used entry once it is over its bytes, and keeps none that is over them alone',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { directory, keep, find } = yield* cacheOf(3_000)
        const [first, second, third] = ['1', '2', '3'].map(commit => ({ ...key, commit }))

        if (first === undefined || second === undefined || third === undefined) return yield* Effect.die('no keys')

        yield* keep(first, 'x'.repeat(1_000))
        yield* Effect.sleep('20 millis')
        yield* keep(second, 'y'.repeat(1_000))
        yield* Effect.sleep('20 millis')
        expect(yield* find(first)).toBeDefined()
        yield* Effect.sleep('20 millis')
        yield* keep(third, 'z'.repeat(1_000))

        expect(yield* find(second)).toBeUndefined()
        expect(yield* find(first)).toBeDefined()
        expect(yield* find(third)).toBeDefined()

        yield* keep(second, 'y'.repeat(4_000))
        expect(yield* find(second)).toBeUndefined()
        expect(yield* fs.readDirectory(directory)).toHaveLength(2)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('keeps no captures that hold a Secret value', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { directory, keep, find } = yield* cacheOf(10_000)

      yield* keep(key, 'signed in with hunter2', ['', 'hunter2'])
      expect(yield* find(key)).toBeUndefined()
      expect(yield* fs.readDirectory(directory)).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('misses for an entry that was damaged, and keeps it anew', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { directory, keep, find } = yield* cacheOf(10_000)

      yield* keep(key, 'home')
      const [entry] = yield* fs.readDirectory(directory)
      yield* fs.remove(`${directory}/${entry}/0.png`)

      expect(yield* find(key)).toBeUndefined()
      yield* keep(key, 'home again')
      expect(yield* find(key)).toBe('home again')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('captureCacheBytesFromEnv', () => {
  it.effect.each([
    [undefined, 1024 ** 3],
    ['5000', 5_000],
    ['0', 0],
    ['a lot', 1024 ** 3]
  ] as const)('reads %s as %s bytes', ([setting, bytes]) =>
    Effect.gen(function* () {
      const env = setting === undefined ? {} : { KITMAN_RUNNER_CAPTURE_CACHE_BYTES: setting }

      expect(
        yield* captureCacheBytesFromEnv.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))))
      ).toBe(bytes)
    })
  )
})
