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
  ref: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String)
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

type PinnedSource = {
  readonly url: string
  readonly ref: string
  paths: Set<string> | undefined
}

const normalizeSparsePath = (raw: string | undefined): string | undefined => {
  if (raw === undefined || raw.includes('\0') || raw.startsWith('/')) return undefined

  const segments = raw
    .replaceAll('\\', '/')
    .split('/')
    .filter(segment => segment !== '' && segment !== '.')

  if (segments.length === 0 || segments.some(segment => segment === '..')) return undefined

  return segments.join('/')
}

/** Each commit-pinned git source of the official Kits, once, with the union of sparse paths its Kits read. */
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

  const pins = new Map<string, PinnedSource>()

  for (const { kind, url, ref, path: declaredPath } of sources) {
    if (kind !== 'git' || url === undefined || ref === undefined || !commit.test(ref)) continue
    const key = pinKey(url, ref)
    const sparsePath = normalizeSparsePath(declaredPath)
    const existing = pins.get(key)

    if (existing === undefined) {
      pins.set(key, { url, ref, paths: sparsePath === undefined ? undefined : new Set([sparsePath]) })
      continue
    }

    if (sparsePath === undefined) existing.paths = undefined
    else if (existing.paths !== undefined) existing.paths.add(sparsePath)
  }

  return [...pins.values()]
})

const fill = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const within = yield* fs.makeTempDirectory({ prefix: 'kitman-kit-sources-' })

  directory = within

  yield* Effect.forEach(
    yield* pinnedSources,
    ({ url, ref, paths }, index) =>
      Effect.gen(function* () {
        const repository = path.join(within, String(index))

        if (paths !== undefined && paths.size > 0) {
          yield* fs.makeDirectory(repository, { recursive: true })
          yield* run('git', ['init', '--quiet'], repository)
          yield* run('git', ['config', 'uploadpack.allowfilter', 'true'], repository)
          yield* run('git', ['config', 'uploadpack.allowanysha1inwant', 'true'], repository)
          yield* run('git', ['sparse-checkout', 'init', '--cone'], repository)
          yield* run('git', ['sparse-checkout', 'set', '--', ...[...paths].toSorted()], repository)
          yield* run('git', ['fetch', '--quiet', '--depth', '1', '--filter=blob:none', '--', url, ref], repository)
          yield* run('git', ['checkout', '--quiet', 'FETCH_HEAD'], repository)
          yield* run('git', ['update-ref', 'refs/heads/pinned', 'FETCH_HEAD'], repository)
          mirrors.set(pinKey(url, ref), `file://${repository}`)

          return
        }

        yield* run('git', ['init', '--quiet', '--bare', repository], within)
        yield* run('git', ['fetch', '--quiet', '--depth', '1', '--', url, `${ref}:refs/heads/pinned`], repository)
        mirrors.set(pinKey(url, ref), `file://${repository}`)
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

/** Entries for subprocess build scripts to resolve pinned Kit sources from the run's local mirrors. */
export const kitSourceMirrorEntries = (): ReadonlyArray<readonly [string, string]> => [...mirrors.entries()]
