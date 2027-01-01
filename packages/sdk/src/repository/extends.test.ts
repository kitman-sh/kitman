import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { GitSourceLocation } from '../build/fetch'
import {
  evaluateRepositoryConfig,
  listedDeployFiles,
  RepositoryConfigInvalid,
  resolveRepositoryConfig
} from './evaluate'

const sdkImport = "import { defineRepository } from '@kitman-sh/sdk/repository'\n"

const pinnedImage = `ghcr.io/acme/dev@sha256:${'a'.repeat(64)}`

const config = (value: string) => `${sdkImport}export default defineRepository(${value})\n`

/** Writes `files` under a new directory in `base` and returns it. */
const tree = (base: string, name: string, files: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = path.join(base, name)

    for (const [file, content] of Object.entries(files)) {
      yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
      yield* fs.writeFileString(path.join(root, file), content)
    }

    return root
  })

/** A scratch directory whose `cache` is the extends cache, as XDG_CACHE_HOME names it. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const base = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-extends-' })

  return { base, cache: path.join(base, 'cache') }
})

const run = (cwd: string, command: string, ...args: string[]) =>
  Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, spawner =>
    spawner.string(ChildProcess.make(command, args, { cwd }))
  )

const git = (cwd: string, ...args: string[]) =>
  run(
    cwd,
    'git',
    '-c',
    'user.name=Kitman',
    '-c',
    'user.email=kitman@example.com',
    '-c',
    'commit.gpgsign=false',
    ...args
  )

/** A git repository of `files` whose one commit is tagged `v2.1.0` and is the tip of the branch `main`. */
const repository = (base: string, files: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const root = yield* tree(base, 'presets', files)

    yield* git(root, 'init', '--quiet', '--initial-branch', 'main')
    yield* git(root, 'add', '.')
    yield* git(root, 'commit', '--quiet', '-m', 'Presets')
    yield* git(root, 'tag', 'v2.1.0')

    return { root, commit: (yield* git(root, 'rev-parse', 'HEAD')).trim() }
  })

/** An npm registry on localhost serving `files` as kitman-go@1.0.0, with its integrity. */
const registry = (base: string, files: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const staging = path.dirname(yield* tree(base, 'npm/package', files))

    yield* run(staging, 'tar', '-czf', 'package.tgz', 'package')

    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const sdk = path.resolve(import.meta.dirname, '../..')

    const server = yield* spawner.spawn(
      ChildProcess.make(
        'bun',
        [path.join(sdk, 'fixtures/npm-registry.ts'), path.join(staging, 'package.tgz'), 'kitman-go'],
        {
          stderr: 'inherit'
        }
      )
    )

    const listening = yield* server.stdout.pipe(Stream.decodeText, Stream.splitLines, Stream.runHead)

    const { port } = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Struct({ port: Schema.Finite })))(
      Option.getOrElse(listening, () => '')
    )

    return `http://127.0.0.1:${port}`
  })

/** Evaluates the checkout's config with npm at `registry` and `github:acme/presets` at `presets`. */
const evaluate = (
  root: string,
  sources: { readonly cache?: string; readonly registry?: string; readonly presets?: string }
) =>
  evaluateRepositoryConfig(root, 'kitman.config.ts').pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({
        ...(sources.cache === undefined ? undefined : { XDG_CACHE_HOME: sources.cache }),
        NPM_CONFIG_REGISTRY: sources.registry ?? 'http://127.0.0.1:1'
      })
    ),
    Effect.provideService(GitSourceLocation, declared =>
      declared.url === 'https://github.com/acme/presets.git'
        ? { ...declared, url: sources.presets ?? '/nonexistent/presets' }
        : declared
    )
  )

const refusal = (root: string, sources: Parameters<typeof evaluate>[1]) =>
  Effect.flip(evaluate(root, sources)).pipe(
    Effect.tap(error => Effect.sync(() => expect(error).toBeInstanceOf(RepositoryConfigInvalid))),
    Effect.map(error => error.reason)
  )

const npmConfig = config(`{
  checks: { test: 'npm test', lint: 'golangci-lint run', vet: 'go vet ./...' },
  commands: { setup: { command: 'make setup', directory: 'tools' }, start: { command: 'go run .' } },
  constraints: ['From npm.', 'Own.']
}`)

const gitConfig = `${sdkImport}import { race } from '../shared'
export default defineRepository({
  checks: { lint: 'staticcheck ./...', race },
  commands: { setup: 'go mod download', start: { command: 'air', directory: 'web' }, seed: 'go run ./seed' },
  constraints: ['From git.'],
  network: ['proxy.golang.org']
})
`

const presets = { 'go/kitman.config.ts': gitConfig, 'shared.ts': "export const race = 'go test -race ./...'\n" }

describe('extends', () => {
  it.live('replaces whole surfaces, removes false entries and keeps other inherited surfaces', () =>
    Effect.gen(function* () {
      const { base, cache } = yield* scratch

      const root = yield* tree(base, 'checkout', {
        'kitman.config.ts': config(`{
          extends: ['./shared'],
          surfaces: {
            web: { up: { command: 'dev' }, ready: { command: 'wait' }, address: 'window', paths: ['web/**'] },
            legacy: false
          },
          sandbox: { services: [{ kind: 'postgres', surfaces: ['admin'] }] }
        }`),
        'shared/kitman.config.ts': config(`{
          surfaces: Object.fromEntries(['web', 'admin', 'legacy'].map(name => [name, {
            up: { module: './up' }, ports: ['PORT'], address: '$PORT', paths: ['**'], guide: 'Guide.md'
          }]))
        }`)
      })

      expect(yield* evaluate(root, { cache })).toEqual({
        surfaces: {
          web: { up: { command: 'dev' }, ready: { command: 'wait' }, address: 'window', paths: ['web/**'] },
          admin: { up: { module: './up' }, ports: ['PORT'], address: '$PORT', paths: ['**'], guide: 'Guide.md' }
        },
        sandbox: { services: [{ kind: 'postgres', surfaces: ['admin'] }] }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  for (const kind of ['checks', 'surfaces'])
    it.live(`rejects unknown service ${kind} after merging`, () =>
      Effect.gen(function* () {
        const { base, cache } = yield* scratch

        const root = yield* tree(base, 'checkout', {
          'kitman.config.ts': config(`{ extends: ['./shared'], ${kind}: { gone: false } }`),
          'shared/kitman.config.ts': config(
            `{ ${kind}: { gone: ${kind === 'checks' ? "'true'" : "{ up: { command: 'dev' }, ready: { command: 'wait' }, address: 'window', paths: ['**'] }"} }, sandbox: { services: [{ kind: 'postgres', ${kind}: ['gone'] }] } }`
          )
        })

        expect(yield* refusal(root, { cache })).toContain(`sandbox.services[0].${kind}[0]`)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

  it.live('merges a relative config under the repository own entries', () =>
    Effect.gen(function* () {
      const { base, cache } = yield* scratch

      const root = yield* tree(base, 'checkout', {
        'kitman.config.ts': config(
          "{ extends: ['./shared/kitman.config.ts'], checks: { test: 'go test ./...', lint: false }, constraints: ['own'] }"
        ),
        'shared/kitman.config.ts': config(
          "{ checks: { test: 'make test', lint: 'make lint', vet: 'go vet ./...' }, commands: { setup: { command: 'make setup', directory: 'tools' }, seed: 'make seed' }, constraints: ['shared', 'own'], signOff: true }"
        )
      })

      expect(yield* evaluate(root, { cache })).toEqual({
        checks: { test: 'go test ./...', vet: 'go vet ./...' },
        commands: { setup: { command: 'make setup', directory: 'shared/tools' }, seed: 'make seed' },
        constraints: ['own', 'shared'],
        signOff: true
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each<readonly [string, unknown]>([
    ["{ command: 'make own', platforms: ['linux/arm64'] }", { command: 'make own', platforms: ['linux/arm64'] }],
    ["'make own'", 'make own']
  ])('replaces an inherited build whole with %s', ([own, expected]) =>
    Effect.gen(function* () {
      const { base, cache } = yield* scratch

      const root = yield* tree(base, 'checkout', {
        'kitman.config.ts': config(`{ extends: ['./inherited'], commands: { build: ${own} } }`),
        'inherited/kitman.config.ts': config("{ extends: ['../shared'] }"),
        'shared/kitman.config.ts': config(
          "{ commands: { build: { command: 'make images', directory: 'ops', platforms: ['linux/amd64'], emulate: true } } }"
        )
      })

      expect((yield* evaluate(root, { cache })).commands).toEqual({ build: expected })
      expect((yield* evaluateRepositoryConfig(root, 'inherited/kitman.config.ts')).commands).toEqual({
        build: { command: 'make images', directory: '../shared/ops', platforms: ['linux/amd64'], emulate: true }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('merges an npm config and a git config in order, under the repository own entries', () =>
    Effect.gen(function* () {
      const { base, cache } = yield* scratch
      const url = yield* registry(base, { 'kitman.config.ts': npmConfig })
      const git = yield* repository(base, presets)

      const root = yield* tree(base, 'checkout', {
        'kitman.config.ts': config(
          "{ extends: ['kitman-go@1.0.0', 'github:acme/presets/go#v2.1.0'], checks: { test: 'go test ./...', vet: false }, constraints: ['Own.'] }"
        )
      })

      expect(yield* evaluate(root, { cache, registry: url, presets: git.root })).toEqual({
        checks: { test: 'go test ./...', lint: 'golangci-lint run', race: 'go test -race ./...' },
        commands: {
          setup: { command: 'make setup', directory: 'tools' },
          start: { command: 'go run .' },
          seed: 'go run ./seed'
        },
        constraints: ['Own.', 'From npm.', 'From git.'],
        network: ['proxy.golang.org']
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('merges private hosts once each, apart from a plain host of the same name', () =>
    Effect.gen(function* () {
      const { base } = yield* scratch

      const root = yield* tree(base, 'checkout', {
        'kitman.config.ts': config(
          "{ extends: ['./shared'], network: ['db.internal', { host: 'db.internal', private: true }] }"
        ),
        'shared/kitman.config.ts': config(
          "{ network: [{ host: 'db.internal', private: true }, { host: '10.0.0.4:5432', private: true }] }"
        )
      })

      const { profile, sources } = yield* resolveRepositoryConfig(root, 'kitman.config.ts')

      expect(profile.network).toEqual([
        'db.internal',
        { host: 'db.internal', private: true },
        { host: '10.0.0.4:5432', private: true }
      ])
      expect(sources.network).toEqual({
        'db.internal': 'kitman.config.ts',
        'db.internal (private)': 'kitman.config.ts',
        '10.0.0.4:5432 (private)': 'shared/kitman.config.ts'
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('names the config each resolved entry comes from', () =>
    Effect.gen(function* () {
      const { base, cache } = yield* scratch
      const url = yield* registry(base, { 'kitman.config.ts': npmConfig })
      const git = yield* repository(base, presets)

      const root = yield* tree(base, 'checkout', {
        'kitman.config.ts': config(
          "{ extends: ['./shared', 'kitman-go@1.0.0', 'github:acme/presets/go#v2.1.0'], checks: { test: 'go test ./...', vet: false }, constraints: ['Own.'], sandbox: { services: [{ kind: 'postgres', checks: ['test'] }] }, signOff: false }"
        ),
        'shared/kitman.config.ts': config(
          "{ checks: { unit: 'make unit' }, commands: { seed: 'make seed' }, signOff: true, sandbox: { registry: 'images' } }"
        )
      })

      const resolved = yield* resolveRepositoryConfig(root, 'kitman.config.ts').pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ XDG_CACHE_HOME: cache, NPM_CONFIG_REGISTRY: url })
        ),
        Effect.provideService(GitSourceLocation, declared =>
          declared.url === 'https://github.com/acme/presets.git' ? { ...declared, url: git.root } : declared
        )
      )

      expect(resolved.profile.checks).toEqual({
        test: 'go test ./...',
        unit: 'make unit',
        lint: 'golangci-lint run',
        race: 'go test -race ./...'
      })
      expect(resolved.profile.sandbox).toEqual({
        services: [{ kind: 'postgres', checks: ['test'] }],
        registry: 'images'
      })
      expect(resolved.profile.signOff).toBe(false)
      expect(resolved.sources).toEqual({
        surfaces: {},
        checks: {
          test: 'kitman.config.ts',
          unit: 'shared/kitman.config.ts',
          lint: 'kitman-go@1.0.0',
          race: 'github:acme/presets/go#v2.1.0'
        },
        commands: {
          seed: 'shared/kitman.config.ts',
          setup: 'kitman-go@1.0.0',
          start: 'kitman-go@1.0.0'
        },
        constraints: {
          'Own.': 'kitman.config.ts',
          'From npm.': 'kitman-go@1.0.0',
          'From git.': 'github:acme/presets/go#v2.1.0'
        },
        network: { 'proxy.golang.org': 'github:acme/presets/go#v2.1.0' },
        repositories: {},
        settings: { signOff: 'kitman.config.ts' },
        services: { postgres: 'kitman.config.ts' },
        sandbox: { registry: 'shared/kitman.config.ts' }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each<readonly [string, string, string, string, object, object]>([
    [
      "the config's own image in place of an inherited Dockerfile",
      `{ image: '${pinnedImage}' }`,
      "{ dockerfile: 'Dockerfile', platform: 'macos' }",
      '{}',
      { image: pinnedImage, platform: 'macos' },
      { image: 'kitman.config.ts', platform: 'first/kitman.config.ts' }
    ],
    [
      "the config's own Dockerfile in place of an inherited image",
      "{ dockerfile: 'Dockerfile', platform: 'linux' }",
      `{ image: '${pinnedImage}', platform: 'macos' }`,
      '{}',
      { dockerfile: 'Dockerfile', platform: 'linux' },
      { dockerfile: 'kitman.config.ts', platform: 'kitman.config.ts' }
    ],
    [
      "an earlier entry's Dockerfile in place of a later one's image",
      "{ services: [{ kind: 'postgres', checks: ['test'] }] }",
      "{ dockerfile: 'Dockerfile' }",
      `{ image: '${pinnedImage}', platform: 'windows' }`,
      { services: [{ kind: 'postgres', checks: ['test'] }], dockerfile: 'first/Dockerfile', platform: 'windows' },
      { dockerfile: 'first/kitman.config.ts', platform: 'second/kitman.config.ts' }
    ],
    [
      'an inherited web search block, which the config cannot lift',
      "{ platform: 'linux' }",
      "{ webSearch: 'blocked' }",
      '{}',
      { webSearch: 'blocked', platform: 'linux' },
      { webSearch: 'first/kitman.config.ts', platform: 'kitman.config.ts' }
    ],
    [
      'an inherited block of subscription logins, which the config cannot lift',
      "{ platform: 'linux' }",
      "{ subscriptions: 'blocked' }",
      '{}',
      { subscriptions: 'blocked', platform: 'linux' },
      { subscriptions: 'first/kitman.config.ts', platform: 'kitman.config.ts' }
    ],
    [
      "the config's own registry in place of an inherited one",
      "{ registry: 'own' }",
      "{ registry: 'shared', platform: 'macos' }",
      '{}',
      { registry: 'own', platform: 'macos' },
      { registry: 'kitman.config.ts', platform: 'first/kitman.config.ts' }
    ]
  ])('finds %s, and names where each comes from', ([, own, first, second, sandbox, sources]) =>
    Effect.gen(function* () {
      const { base, cache } = yield* scratch

      const root = yield* tree(base, 'checkout', {
        'kitman.config.ts': config(
          `{ extends: ['./first', './second'], checks: { test: 'bun test' }, sandbox: ${own} }`
        ),
        'first/kitman.config.ts': config(`{ sandbox: ${first} }`),
        'second/kitman.config.ts': config(`{ sandbox: ${second} }`)
      })

      const resolved = yield* resolveRepositoryConfig(root, 'kitman.config.ts').pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({ XDG_CACHE_HOME: cache }))
      )

      expect(resolved.profile.sandbox).toEqual(sandbox)
      expect(resolved.sources.sandbox).toEqual(sources)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('resolves npm and git configs with no cache directory set', () =>
    Effect.gen(function* () {
      const { base, cache } = yield* scratch
      const url = yield* registry(base, { 'kitman.config.ts': npmConfig })
      const git = yield* repository(base, presets)

      const root = yield* tree(base, 'checkout', {
        'kitman.config.ts': config("{ extends: ['kitman-go@1.0.0', 'github:acme/presets/go#v2.1.0'] }")
      })

      const cached = yield* evaluate(root, { cache, registry: url, presets: git.root })

      expect(yield* evaluate(root, { registry: url, presets: git.root })).toEqual(cached)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('resolves one pin fetched by concurrent evaluations into an empty cache', () =>
    Effect.gen(function* () {
      const { base, cache } = yield* scratch
      const git = yield* repository(base, presets)

      const root = yield* tree(base, 'checkout', {
        'kitman.config.ts': config(`{ extends: ['github:acme/presets/go#${git.commit}'] }`)
      })

      const results = yield* Effect.all(
        Array.from({ length: 4 }, () => evaluate(root, { cache, presets: git.root })),
        { concurrency: 'unbounded' }
      )

      for (const result of results) expect(result).toEqual(results[0])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('evaluates a second time offline from the cache', () =>
    Effect.gen(function* () {
      const { base, cache } = yield* scratch
      const url = yield* registry(base, { 'kitman.config.ts': npmConfig })
      const git = yield* repository(base, presets)

      const root = yield* tree(base, 'checkout', {
        'kitman.config.ts': config(`{ extends: ['kitman-go@1.0.0', 'github:acme/presets/go#${git.commit}'] }`)
      })

      const online = yield* evaluate(root, { cache, registry: url, presets: git.root })

      expect(yield* evaluate(root, { cache })).toEqual(online)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each<readonly [string, RegExp]>([
    ['kitman-go@^1.0.0', /extends entry kitman-go@\^1\.0\.0 does not pin an exact version/],
    ['kitman-go@latest', /extends entry kitman-go@latest does not pin an exact version/],
    ['kitman-go', /extends entry kitman-go does not pin an exact version/],
    ['github:acme/presets/go#main', /extends entry github:acme\/presets\/go#main names the branch main/],
    ['github:acme/presets/go', /extends entry github:acme\/presets\/go names no tag or commit/]
  ])('refuses %s', ([entry, reason]) =>
    Effect.gen(function* () {
      const { base, cache } = yield* scratch
      const git = yield* repository(base, presets)
      const root = yield* tree(base, 'checkout', { 'kitman.config.ts': config(`{ extends: ['${entry}'] }`) })

      expect(yield* refusal(root, { cache, presets: git.root })).toMatch(reason)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('reports a cycle with its path', () =>
    Effect.gen(function* () {
      const { base, cache } = yield* scratch

      const root = yield* tree(base, 'checkout', {
        'kitman.config.ts': config("{ extends: ['./go'] }"),
        'go/kitman.config.ts': config("{ extends: ['../shared/base.ts'] }"),
        'shared/base.ts': config("{ extends: ['../kitman.config.ts'] }")
      })

      expect(yield* refusal(root, { cache })).toBe(
        'extends forms a cycle: kitman.config.ts → go/kitman.config.ts → shared/base.ts → kitman.config.ts'
      )
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('anchors all nine path fields in an extended local config to the consumer config directory', () =>
    Effect.gen(function* () {
      const { base, cache } = yield* scratch

      const root = yield* tree(base, 'checkout', {
        'kitman.config.ts': config("{ extends: ['./shared/kitman.config.ts'] }"),
        'shared/kitman.config.ts': config(`{
          checks: { unit: { command: 'bun test', directory: 'pkg' } },
          commands: {
            setup: { command: 'make setup', directory: 'tools' },
            start: { command: 'make start', url: 'http://localhost:3000', directory: 'web' },
            'after-merge': { command: 'make after', directory: 'hooks' },
            build: { command: 'make build', directory: 'ops' },
            deploy: { command: 'make deploy', directory: 'deploy', files: ['chart/', '../common/values.yaml'] },
            seed: { command: 'make seed', directory: 'db' }
          },
          sandbox: { dockerfile: 'docker/dev.Dockerfile' }
        }`)
      })

      const profile = yield* evaluate(root, { cache })

      expect(profile).toEqual({
        checks: { unit: { command: 'bun test', directory: 'shared/pkg' } },
        commands: {
          setup: { command: 'make setup', directory: 'shared/tools' },
          start: { command: 'make start', url: 'http://localhost:3000', directory: 'shared/web' },
          'after-merge': { command: 'make after', directory: 'shared/hooks' },
          build: { command: 'make build', directory: 'shared/ops' },
          deploy: {
            command: 'make deploy',
            directory: 'shared/deploy',
            files: ['shared/chart', 'common/values.yaml']
          },
          seed: { command: 'make seed', directory: 'shared/db' }
        },
        sandbox: { dockerfile: 'shared/docker/dev.Dockerfile' }
      })

      expect(yield* listedDeployFiles(root, 'kitman.config.ts')).toEqual({
        directory: 'shared/deploy',
        files: ['shared/chart', 'common/values.yaml']
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('normalizes non-root consumer configs extending sibling and root configs without doubling prefixes', () =>
    Effect.gen(function* () {
      const { base } = yield* scratch

      const root = yield* tree(base, 'checkout', {
        'apps/web/kitman.config.ts': config("{ extends: ['../shared/kitman.config.ts', '../../kitman.shared.ts'] }"),
        'apps/shared/kitman.config.ts': config(`{
          checks: { lint: { command: 'bun lint', directory: 'lint' } },
          commands: {
            deploy: { command: './.kitman/deploy', directory: 'ops', files: ['chart', '../../infra/base.yaml'] }
          },
          sandbox: { dockerfile: '../../Dockerfile' }
        }`),
        'kitman.shared.ts': config(`{
          checks: { rootCheck: { command: 'make root', directory: 'tools' }, selfDir: { command: 'make web', directory: 'apps/web' }, subDir: { command: 'make sub', directory: 'apps/web/sub' } },
          commands: { seed: { command: 'make seed', directory: 'db' } }
        }`)
      })

      const profile = yield* evaluateRepositoryConfig(root, 'apps/web/kitman.config.ts')

      expect(profile).toEqual({
        checks: {
          lint: { command: 'bun lint', directory: '../shared/lint' },
          rootCheck: { command: 'make root', directory: '../../tools' },
          selfDir: { command: 'make web', directory: '.' },
          subDir: { command: 'make sub', directory: 'sub' }
        },
        commands: {
          deploy: {
            command: './.kitman/deploy',
            directory: '../shared/ops',
            files: ['../shared/chart', '../../infra/base.yaml']
          },
          seed: { command: 'make seed', directory: '../../db' }
        },
        sandbox: { dockerfile: '../../Dockerfile' }
      })

      expect(yield* listedDeployFiles(root, 'apps/web/kitman.config.ts')).toEqual({
        directory: '../shared/ops',
        files: ['../shared/chart', '../../infra/base.yaml']
      })

      const path = yield* Path.Path
      const consumerDir = 'apps/web'
      const fromRoot = (dir: string) => path.normalize(path.join(consumerDir, dir))

      expect(fromRoot('../shared/lint')).toBe('apps/shared/lint')
      expect(fromRoot('../../tools')).toBe('tools')
      expect(fromRoot('.')).toBe('apps/web')
      expect(fromRoot('sub')).toBe('apps/web/sub')
      expect(fromRoot('../../Dockerfile')).toBe('Dockerfile')
      expect(fromRoot('../shared/ops')).toBe('apps/shared/ops')
      expect(fromRoot('../shared/chart')).toBe('apps/shared/chart')
      expect(fromRoot('../../infra/base.yaml')).toBe('infra/base.yaml')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('anchors transitive local extends chains directly against the consumer config directory', () =>
    Effect.gen(function* () {
      const { base } = yield* scratch

      const root = yield* tree(base, 'checkout', {
        'apps/web/kitman.config.ts': config("{ extends: ['../mid/kitman.config.ts'] }"),
        'apps/mid/kitman.config.ts': config(
          "{ extends: ['../../base/kitman.config.ts'], commands: { setup: { command: 'mid', directory: 'mid-tools' } } }"
        ),
        'base/kitman.config.ts': config(`{
          checks: { base: { command: 'base', directory: 'scripts' } },
          commands: { deploy: { command: 'deploy', directory: '..', files: ['chart', '../global.yaml'] } },
          sandbox: { dockerfile: 'Dockerfile' }
        }`)
      })

      const profile = yield* evaluateRepositoryConfig(root, 'apps/web/kitman.config.ts')

      expect(profile).toEqual({
        checks: { base: { command: 'base', directory: '../../base/scripts' } },
        commands: {
          setup: { command: 'mid', directory: '../mid/mid-tools' },
          deploy: { command: 'deploy', directory: '../..', files: ['../../base/chart', '../../global.yaml'] }
        },
        sandbox: { dockerfile: '../../base/Dockerfile' }
      })

      expect(yield* listedDeployFiles(root, 'apps/web/kitman.config.ts')).toEqual({
        directory: '../..',
        files: ['../../base/chart', '../../global.yaml']
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('normalizes an extended path resolving to the consumer config directory to dot', () =>
    Effect.gen(function* () {
      const { base, cache } = yield* scratch

      const root = yield* tree(base, 'checkout', {
        'kitman.config.ts': config("{ extends: ['./shared/kitman.config.ts'] }"),
        'shared/kitman.config.ts': config("{ checks: { root: { command: 'make', directory: '..' } } }")
      })

      expect((yield* evaluate(root, { cache })).checks).toEqual({
        root: { command: 'make', directory: '.' }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each<readonly [string, string, RegExp]>([
    [
      'checks.unit.directory',
      "{ checks: { unit: { command: 'x', directory: '../../outside' } } }",
      /shared\/kitman\.config\.ts: checks\.unit\.directory: \.\.\/\.\.\/outside leads outside the checkout/
    ],
    [
      'commands.setup.directory',
      "{ commands: { setup: { command: 'x', directory: '../../outside' } } }",
      /shared\/kitman\.config\.ts: commands\.setup\.directory: \.\.\/\.\.\/outside leads outside the checkout/
    ],
    [
      'commands.deploy.directory',
      "{ commands: { deploy: { command: 'x', directory: '../../outside' } } }",
      /shared\/kitman\.config\.ts: commands\.deploy\.directory: \.\.\/\.\.\/outside leads outside the checkout/
    ],
    [
      'commands.deploy.files',
      "{ commands: { deploy: { command: 'x', files: ['../../outside'] } } }",
      /shared\/kitman\.config\.ts: commands\.deploy\.files\[0\]: \.\.\/\.\.\/outside leads outside the checkout/
    ],
    [
      'sandbox.dockerfile',
      "{ sandbox: { dockerfile: '../../outside/Dockerfile' } }",
      /shared\/kitman\.config\.ts: sandbox\.dockerfile: \.\.\/\.\.\/outside\/Dockerfile leads outside the checkout/
    ],
    [
      'absolute checks.unit.directory',
      "{ checks: { unit: { command: 'x', directory: '/etc' } } }",
      /shared\/kitman\.config\.ts: checks\.unit\.directory: \/etc is absolute/
    ]
  ])('rejects escaping or absolute %s from an extended local config', ([, body, reason]) =>
    Effect.gen(function* () {
      const { base, cache } = yield* scratch

      const root = yield* tree(base, 'checkout', {
        'kitman.config.ts': config("{ extends: ['./shared/kitman.config.ts'] }"),
        'shared/kitman.config.ts': config(body)
      })

      expect(yield* refusal(root, { cache })).toMatch(reason)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('rejects escaping deploy paths identically in listedDeployFiles, including sibling extends', () =>
    Effect.gen(function* () {
      const { base } = yield* scratch

      const root = yield* tree(base, 'checkout', {
        'kitman.config.ts': config("{ extends: ['./base.ts'] }"),
        'base.ts': config("{ commands: { deploy: { command: 'x', files: ['../outside'] } } }")
      })

      const viaResolve = yield* Effect.flip(resolveRepositoryConfig(root, 'kitman.config.ts'))
      const viaListed = yield* Effect.flip(listedDeployFiles(root, 'kitman.config.ts'))

      expect(viaResolve.reason).toBe('base.ts: commands.deploy.files[0]: ../outside leads outside the checkout')
      expect(viaListed.reason).toBe(viaResolve.reason)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('keeps fetched preset directories consumer-relative even when extended through a local config', () =>
    Effect.gen(function* () {
      const { base, cache } = yield* scratch

      const url = yield* registry(base, {
        'kitman.config.ts': config(`{
          checks: { lint: { command: 'golangci-lint run', directory: 'pkg' } },
          commands: {
            setup: { command: 'make setup', directory: 'tools' },
            start: { command: 'air', url: 'http://localhost:3000', directory: 'web' },
            'after-merge': { command: 'make after', directory: 'hooks' },
            build: { command: 'make build', directory: 'ops' },
            deploy: { command: 'make deploy', directory: 'deploy' },
            seed: { command: 'make seed', directory: 'db' }
          }
        }`)
      })

      const root = yield* tree(base, 'checkout', {
        'kitman.config.ts': config("{ extends: ['./shared/kitman.config.ts'] }"),
        'shared/kitman.config.ts': config(
          "{ extends: ['kitman-go@1.0.0'], commands: { migrate: { command: 'make migrate', directory: 'migrations' } } }"
        )
      })

      expect(yield* evaluate(root, { cache, registry: url })).toEqual({
        checks: { lint: { command: 'golangci-lint run', directory: 'pkg' } },
        commands: {
          setup: { command: 'make setup', directory: 'tools' },
          start: { command: 'air', url: 'http://localhost:3000', directory: 'web' },
          'after-merge': { command: 'make after', directory: 'hooks' },
          build: { command: 'make build', directory: 'ops' },
          deploy: { command: 'make deploy', directory: 'deploy' },
          seed: { command: 'make seed', directory: 'db' },
          migrate: { command: 'make migrate', directory: 'shared/migrations' }
        }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each<readonly [string, string, RegExp]>([
    [
      'sandbox.dockerfile on npm preset',
      "{ sandbox: { dockerfile: 'Dockerfile' } }",
      /kitman-go@1\.0\.0: sandbox\.dockerfile: a fetched preset cannot declare sandbox\.dockerfile/
    ],
    [
      'commands.deploy.files on npm preset',
      "{ commands: { deploy: { command: 'make deploy', files: ['chart'] } } }",
      /kitman-go@1\.0\.0: commands\.deploy\.files: a fetched preset cannot declare commands\.deploy\.files/
    ],
    [
      'empty commands.deploy.files on npm preset',
      "{ commands: { deploy: { command: 'make deploy', files: [] } } }",
      /kitman-go@1\.0\.0: commands\.deploy\.files: a fetched preset cannot declare commands\.deploy\.files/
    ]
  ])('refuses %s', ([, body, reason]) =>
    Effect.gen(function* () {
      const { base, cache } = yield* scratch
      const url = yield* registry(base, { 'kitman.config.ts': config(body) })
      const root = yield* tree(base, 'checkout', { 'kitman.config.ts': config("{ extends: ['kitman-go@1.0.0'] }") })

      expect(yield* refusal(root, { cache, registry: url })).toMatch(reason)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each<readonly [string, Readonly<Record<string, string>>, RegExp]>([
    [
      'sandbox.dockerfile on git preset',
      { 'go/kitman.config.ts': config("{ sandbox: { dockerfile: 'Dockerfile' } }") },
      /github:acme\/presets\/go#v2\.1\.0: sandbox\.dockerfile: a fetched preset cannot declare sandbox\.dockerfile/
    ],
    [
      'commands.deploy.files on git preset',
      { 'go/kitman.config.ts': config("{ commands: { deploy: { command: 'make deploy', files: ['chart'] } } }") },
      /github:acme\/presets\/go#v2\.1\.0: commands\.deploy\.files: a fetched preset cannot declare commands\.deploy\.files/
    ],
    [
      'sandbox.dockerfile in a relative file inside a git preset',
      {
        'go/kitman.config.ts': config("{ extends: ['../shared/kitman.config.ts'] }"),
        'shared/kitman.config.ts': config("{ sandbox: { dockerfile: 'Dockerfile' } }")
      },
      /github:acme\/presets\/go#v2\.1\.0 shared\/kitman\.config\.ts: sandbox\.dockerfile: a fetched preset cannot declare sandbox\.dockerfile/
    ],
    [
      'commands.deploy.files in a relative file inside a git preset',
      {
        'go/kitman.config.ts': config("{ extends: ['../shared/kitman.config.ts'] }"),
        'shared/kitman.config.ts': config("{ commands: { deploy: { command: 'make deploy', files: ['chart'] } } }")
      },
      /github:acme\/presets\/go#v2\.1\.0 shared\/kitman\.config\.ts: commands\.deploy\.files: a fetched preset cannot declare commands\.deploy\.files/
    ]
  ])('refuses %s', ([, files, reason]) =>
    Effect.gen(function* () {
      const { base, cache } = yield* scratch
      const git = yield* repository(base, files)

      const root = yield* tree(base, 'checkout', {
        'kitman.config.ts': config("{ extends: ['github:acme/presets/go#v2.1.0'] }")
      })

      expect(yield* refusal(root, { cache, presets: git.root })).toMatch(reason)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
