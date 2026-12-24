import { digestSha256 } from '@kitman/core/crypto'
import { GitSourceLocation } from '@kitman-sh/sdk/build'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { QaSeedFailed } from './qa-database'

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

type Pin = { readonly url: string; readonly ref: string }

const pinKey = ({ url, ref }: { readonly url: string; readonly ref: string | undefined }) => `${url}#${ref ?? ''}`

/** Each git source the Kit pins to a commit, once: a commit never changes, so its mirror never goes stale. */
const pinnedSources = (kit: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path

    const {
      default: { setup }
    } = yield* Effect.flatMap(
      Effect.promise(() => import(path.join(kit, 'kitman.config.ts'))),
      Schema.decodeUnknownEffect(KitModule)
    )

    const sources = [
      ...(setup?.skills ?? []).map(skill => skill.source),
      ...(setup?.plugins ?? []).flatMap(plugin => plugin.sources)
    ]

    const pins = sources.flatMap(({ kind, url, ref }): Pin[] =>
      kind === 'git' && url !== undefined && ref !== undefined && commit.test(ref) ? [{ url, ref }] : []
    )

    return [...new Map(pins.map(pin => [pinKey(pin), pin])).values()]
  })

const git = (...args: readonly string[]) =>
  Effect.gen(function* () {
    const status = yield* (yield* ChildProcessSpawner.ChildProcessSpawner).exitCode(
      ChildProcess.make('git', args, { stdin: 'ignore', stdout: 'ignore', stderr: 'inherit' })
    )

    if (status !== 0) return yield* new QaSeedFailed({ message: `git ${args[0]} exited ${status}` })
  })

/** Fetches the pin beside its mirror and renames it into place, so a killed or concurrent seed never leaves half of one. */
const mirror = (cache: string, pin: Pin) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const repository = path.join(cache, digestSha256(pinKey(pin), 'hex'))

    if (!(yield* fs.exists(repository))) {
      const fetched = path.join(yield* fs.makeTempDirectoryScoped({ directory: cache }), 'repository')

      yield* git('init', '--quiet', '--bare', fetched)
      yield* git('-C', fetched, 'fetch', '--quiet', '--depth', '1', '--', pin.url, `${pin.ref}:refs/heads/pinned`)
      yield* fs
        .rename(fetched, repository)
        .pipe(
          Effect.catch(error => Effect.flatMap(fs.exists(repository), won => (won ? Effect.void : Effect.fail(error))))
        )
    }

    return [pinKey(pin), repository] as const
  }).pipe(Effect.scoped)

/** Builds a Kit from a local mirror of its pinned git sources, which only the first build of each pin fetches. */
export const fromMirroredSources = <A, E, R>(kit: string, build: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const caches = yield* Config.String('XDG_CACHE_HOME').pipe(
      Config.option,
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.map(Config.String('HOME'), home => path.join(home, '.cache')),
          onSome: Effect.succeed
        })
      )
    )

    const cache = path.join(caches, 'kitman-qa', 'kit-sources')

    yield* fs.makeDirectory(cache, { recursive: true })

    const mirrors = new Map(
      yield* Effect.forEach(yield* pinnedSources(kit), pin => mirror(cache, pin), { concurrency: 'unbounded' })
    )

    return yield* build.pipe(
      Effect.provideService(GitSourceLocation, declared => ({
        ...declared,
        url: mirrors.get(pinKey(declared)) ?? declared.url
      }))
    )
  })
