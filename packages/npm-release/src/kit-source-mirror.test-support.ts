import { afterAll, beforeAll } from 'bun:test'
import * as BunServices from '@effect/platform-bun/BunServices'
import { GitSourceLocation } from '@kitman-sh/sdk/build'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import { run } from './pack'

const Source = Schema.Struct({
  kind: Schema.String,
  url: Schema.optionalKey(Schema.String),
  ref: Schema.optionalKey(Schema.String)
})

const KitModule = Schema.Struct({
  default: Schema.Struct({
    setup: Schema.optionalKey(
      Schema.Struct({
        skills: Schema.optionalKey(Schema.Array(Schema.Struct({ source: Source }))),
        plugins: Schema.optionalKey(Schema.Array(Schema.Struct({ sources: Schema.Array(Source) })))
      })
    )
  })
})

const commit = /^[0-9a-f]{40}$/

const pinKey = (url: string, ref: string | undefined) => `${url}#${ref ?? ''}`

const mirrors = new Map<string, string>()

let directory: string | undefined

/** Each commit-pinned git source of the official Kits, once. */
const pinnedSources = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.resolve(import.meta.dir, '../../..')
  const slugs = yield* fs.readDirectory(path.join(root, 'kits'))

  const kits = yield* Effect.forEach(
    slugs.map(slug => path.join(root, 'kits', slug)),
    kit =>
      Effect.flatMap(
        Effect.promise(() => import(path.join(kit, 'kitman.config.ts'))),
        Schema.decodeUnknownEffect(KitModule)
      )
  )

  const sources = kits.flatMap(({ default: { setup } }) => [
    ...(setup?.skills ?? []).map(skill => skill.source),
    ...(setup?.plugins ?? []).flatMap(plugin => plugin.sources)
  ])

  const pins = sources.flatMap(({ kind, url, ref }) =>
    kind === 'git' && url !== undefined && ref !== undefined && commit.test(ref) ? [{ url, ref }] : []
  )

  return [...new Map(pins.map(pin => [pinKey(pin.url, pin.ref), pin])).values()]
})

const fill = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const within = yield* fs.makeTempDirectory({ prefix: 'kitman-kit-sources-' })

  directory = within

  yield* Effect.forEach(
    yield* pinnedSources,
    ({ url, ref }, index) =>
      Effect.gen(function* () {
        const repository = path.join(within, String(index))

        yield* run('git', ['init', '--quiet', '--bare', repository], within)
        yield* run('git', ['fetch', '--quiet', '--depth', '1', '--', url, `${ref}:refs/heads/pinned`], repository)
        mirrors.set(pinKey(url, ref), repository)
      }),
    { concurrency: 'unbounded', discard: true }
  )
})

const remove = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem

  mirrors.clear()

  if (directory !== undefined) yield* fs.remove(directory, { recursive: true })
})

// In the `--preload` of the package's test script, so they span every test file of the run.
beforeAll(() => Effect.runPromise(fill.pipe(Effect.provide(BunServices.layer))))

afterAll(() => Effect.runPromise(remove.pipe(Effect.provide(BunServices.layer))))

/** Builds from the run's mirror of each pinned Kit source; a source it does not hold is fetched as declared. */
export const fromKitSourceMirror = Effect.provideService(GitSourceLocation, declared => ({
  ...declared,
  url: mirrors.get(pinKey(declared.url, declared.ref)) ?? declared.url
}))
