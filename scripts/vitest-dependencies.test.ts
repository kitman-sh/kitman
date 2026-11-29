import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import {
  DependenciesJson,
  forgetVanishedDependencies,
  isEphemeral,
  listedModules,
  withoutModules,
  type RecordedDependencies
} from './vitest-dependencies'

const recorded: RecordedDependencies = {
  version: 2,
  projects: {
    mounted: {
      modules: [
        'apps/web/app/app.vue',
        '../../@vite/client',
        'apps/web/app/gone.ts',
        '/tmp/repo/generated.ts',
        '../../shared.ts',
        'apps/web/app/unlisted.ts'
      ],
      config: { at: 1, deps: [0, 1] },
      files: { 'apps/web/app/app.nuxt.test.ts': { at: 2, deps: [0, 1, 2, 3, 4] } }
    }
  }
}

describe('isEphemeral', () => {
  it('names Vite virtual modules and files in a temporary directory', () => {
    expect(isEphemeral('/@vite/client', '/work/kitman', ['/tmp'])).toBe(true)
    expect(isEphemeral('/tmp/repo/generated.ts', '/work/kitman', ['/tmp'])).toBe(true)
    expect(isEphemeral('/work/shared.ts', '/work/kitman', ['/tmp'])).toBe(false)
    expect(isEphemeral('/work/kitman/src/a.ts', '/work/kitman', ['/tmp'])).toBe(false)
  })

  it('names a file in a temporary directory inside the checkout', () => {
    expect(isEphemeral('/work/kitman/tmp/repo/generated.ts', '/work/kitman', ['/work/kitman/tmp'])).toBe(true)
  })

  it('does not name a file of a checkout that is itself in a temporary directory', () => {
    expect(isEphemeral('/tmp/kitman/src/a.ts', '/tmp/kitman', ['/tmp'])).toBe(false)
    expect(isEphemeral('/tmp/repo/generated.ts', '/tmp/kitman', ['/tmp'])).toBe(true)
  })
})

describe('listedModules', () => {
  it('names only the modules a record lists', () => {
    expect(listedModules(recorded, module => module !== 'apps/web/app/app.vue')).toEqual(
      new Set(['../../@vite/client', 'apps/web/app/gone.ts', '/tmp/repo/generated.ts', '../../shared.ts'])
    )
  })
})

describe('withoutModules', () => {
  it('drops the forgotten modules from every record and keeps the rest', () => {
    const pruned = withoutModules(recorded, new Set(['../../@vite/client', '/tmp/repo/generated.ts']))

    expect(pruned.projects.mounted?.config).toEqual({ at: 1, deps: [0] })
    expect(pruned.projects.mounted?.files['apps/web/app/app.nuxt.test.ts']).toEqual({ at: 2, deps: [0, 2, 4] })
    expect(pruned.projects.mounted?.modules).toEqual(recorded.projects.mounted?.modules ?? [])
  })
})

const inFixture = <A, E>(
  body: (fixture: {
    readonly root: string
    readonly temporary: string
    readonly cache: string
    readonly fs: FileSystem.FileSystem
    readonly path: Path.Path
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const fixture = yield* fs.makeTempDirectoryScoped({ prefix: 'vitest-dependencies-' })
    const root = path.join(fixture, 'root')
    const temporary = path.join(root, 'tmp')

    yield* fs.makeDirectory(path.join(temporary, 'repo'), { recursive: true })
    yield* fs.makeDirectory(path.join(root, 'cache'))

    return yield* body({ root, temporary, cache: path.join(root, 'cache', 'dependencies.json'), fs, path })
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

const recording = (modules: readonly string[], deps = modules.map((_, index) => index)): RecordedDependencies => ({
  version: 2,
  projects: { '': { modules, config: { at: 1, deps }, files: { 'a.test.ts': { at: 2, deps } } } }
})

const encode = Schema.encodeEffect(DependenciesJson)

const decode = Schema.decodeEffect(DependenciesJson)

const forget = (cache: string, root: string, temporary: string) =>
  forgetVanishedDependencies(cache, { root, temporaryDirectories: [temporary] })

describe('forgetVanishedDependencies', () => {
  it('forgets a vanished generated module in a temporary directory inside the checkout', () =>
    inFixture(({ root, temporary, cache, fs }) =>
      Effect.gen(function* () {
        yield* fs.writeFileString(
          cache,
          yield* encode(recording(['a.ts', 'tmp/repo/generated.ts', '../../../../../@vite/client']))
        )
        yield* forget(cache, root, temporary)

        const pruned = yield* decode(yield* fs.readFileString(cache))

        expect(pruned.projects['']?.files['a.test.ts']?.deps).toEqual([0])
      })
    ))

  it('keeps a real module outside the checkout that was deleted', () =>
    inFixture(({ root, temporary, cache, fs }) =>
      Effect.gen(function* () {
        const json = yield* encode(recording(['a.ts', '../sibling.ts']))

        yield* fs.writeFileString(cache, json)
        yield* forget(cache, root, temporary)

        expect(yield* fs.readFileString(cache)).toBe(json)
      })
    ))

  it('does not rewrite a cache with nothing left to forget', () =>
    inFixture(({ root, temporary, cache, fs }) =>
      Effect.gen(function* () {
        yield* fs.writeFileString(cache, yield* encode(recording(['a.ts', 'tmp/repo/generated.ts'], [0])))

        const before = yield* fs.stat(cache)

        yield* forget(cache, root, temporary)

        expect((yield* fs.stat(cache)).ino).toEqual(before.ino)
      })
    ))

  it('leaves a cache it cannot read for vitest to rebuild', () =>
    inFixture(({ root, temporary, cache, fs }) =>
      Effect.gen(function* () {
        for (const json of ['{not json', '{"version":2,"projects":{"":{"modules":"a.ts"}}}']) {
          yield* fs.writeFileString(cache, json)
          yield* forget(cache, root, temporary)

          expect(yield* fs.readFileString(cache)).toBe(json)
        }
      })
    ))

  it('lets concurrent runs replace the same cache', () =>
    inFixture(({ root, temporary, cache, fs, path }) =>
      Effect.gen(function* () {
        yield* fs.writeFileString(cache, yield* encode(recording(['a.ts', 'tmp/repo/generated.ts'])))
        yield* Effect.all(
          Array.from({ length: 8 }, () => forget(cache, root, temporary)),
          { concurrency: 'unbounded' }
        )

        const pruned = yield* decode(yield* fs.readFileString(cache))

        expect(pruned.projects['']?.files['a.test.ts']?.deps).toEqual([0])
        expect(yield* fs.readDirectory(path.dirname(cache))).toEqual(['dependencies.json'])
      })
    ))
})
