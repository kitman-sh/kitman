import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import { digestSha256 } from '@kitman/core/crypto'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { DeclarationsInvalid, GitSourceLocation, readTree, readTreeWithModes } from '../build/fetch'
import { evaluateRepositoryConfig, RepositoryConfigInvalid, resolveRepositoryConfig } from './evaluate'
import { fetchExtended, type ExtendsEntry } from './extends'

const sdkImport = "import { defineRepository } from '@kitman-sh/sdk/repository'\n"

const pinnedImage = `ghcr.io/acme/dev@sha256:${'a'.repeat(64)}`

const config = (value: string) => `${sdkImport}export default defineRepository(${value})\n`

/** Writes `files` under a new directory in `base` and returns it. */
const tree = (
  base: string,
  name: string,
  files: Readonly<Record<string, string>>,
  modes?: Readonly<Record<string, number>>
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = path.join(base, name)

    for (const [file, content] of Object.entries(files)) {
      const target = path.join(root, file)

      yield* fs.makeDirectory(path.dirname(target), { recursive: true })
      yield* fs.writeFileString(target, content)
      const mode = modes?.[file]

      if (mode !== undefined) yield* fs.chmod(target, mode)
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
const repository = (base: string, files: Readonly<Record<string, string>>, modes?: Readonly<Record<string, number>>) =>
  Effect.gen(function* () {
    const root = yield* tree(base, 'presets', files, modes)

    yield* git(root, 'init', '--quiet', '--initial-branch', 'main')
    yield* git(root, 'add', '.')
    yield* git(root, 'commit', '--quiet', '-m', 'Presets')
    yield* git(root, 'tag', 'v2.1.0')

    return { root, commit: (yield* git(root, 'rev-parse', 'HEAD')).trim() }
  })

/** An npm registry on localhost serving `files` as kitman-go@1.0.0, with its integrity. */
const registry = (base: string, files: Readonly<Record<string, string>>, modes?: Readonly<Record<string, number>>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const staging = path.dirname(yield* tree(base, 'npm/package', files, modes))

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
  commands: { setup: { command: 'make setup', directory: 'tools' }, start: { command: 'go run .', url: 'http://localhost:8080' } },
  constraints: ['From npm.', 'Own.']
}`)

const gitConfig = `${sdkImport}import { race } from '../shared'
export default defineRepository({
  checks: { lint: 'staticcheck ./...', race },
  commands: { setup: 'go mod download', start: { command: 'air', url: 'http://localhost:3000', directory: 'web' }, seed: 'go run ./seed' },
  constraints: ['From git.'],
  network: ['proxy.golang.org']
})
`

const presets = { 'go/kitman.config.ts': gitConfig, 'shared.ts': "export const race = 'go test -race ./...'\n" }

const modeOf = (file: string) =>
  Effect.flatMap(FileSystem.FileSystem, fs => fs.stat(file).pipe(Effect.map(info => info.mode & 0o777)))

const legacyTreeDigest = (files: Readonly<Record<string, string>>) =>
  digestSha256(
    Object.keys(files)
      .toSorted()
      .map(file => `${file}\0${digestSha256(new TextEncoder().encode(files[file] ?? ''), 'hex')}\n`),
    'hex'
  )

const pinDigestPath = (cache: string, pin: string) =>
  Effect.map(Path.Path, path => path.join(cache, 'pins', digestSha256(pin, 'hex')))

const seedLegacyCache = (cache: string, pin: string, files: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const digest = legacyTreeDigest(files)
    const directory = path.join(cache, 'trees', digest)
    const pinFile = yield* pinDigestPath(cache, pin)

    yield* fs.makeDirectory(path.dirname(pinFile), { recursive: true })
    yield* fs.makeDirectory(directory, { recursive: true })

    for (const [file, content] of Object.entries(files)) {
      const target = path.join(directory, file)

      yield* fs.makeDirectory(path.dirname(target), { recursive: true })
      yield* fs.writeFileString(target, content)
      yield* fs.chmod(target, 0o644)
    }

    yield* fs.writeFileString(pinFile, digest)

    return { digest, directory, pinFile }
  })

const fetchWith = (
  cache: string,
  entry: string,
  source: Exclude<ExtendsEntry, { kind: 'relative' }>,
  sources: { readonly registry?: string; readonly presets?: string }
) =>
  fetchExtended(cache, entry, source).pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({ NPM_CONFIG_REGISTRY: sources.registry ?? 'http://127.0.0.1:1' })
    ),
    Effect.provideService(GitSourceLocation, declared =>
      declared.url === 'https://github.com/acme/presets.git'
        ? { ...declared, url: sources.presets ?? '/nonexistent/presets' }
        : declared
    )
  )

describe('extends', () => {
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
        commands: { setup: { command: 'make setup', directory: 'tools' }, seed: 'make seed' },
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
        build: { command: 'make images', directory: 'ops', platforms: ['linux/amd64'], emulate: true }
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
          start: { command: 'go run .', url: 'http://localhost:8080' },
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
      { services: [{ kind: 'postgres', checks: ['test'] }], dockerfile: 'Dockerfile', platform: 'windows' },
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
        'kitman.config.ts': config(`{ extends: ['./first', './second'], sandbox: ${own} }`),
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

  it.live('reads normalized executable bits in readTreeWithModes while leaving readTree unchanged', () =>
    Effect.gen(function* () {
      const { base } = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const outside = yield* tree(base, 'outside', { 'secret.txt': 'nope' })

      const root = yield* tree(
        base,
        'source',
        {
          '.git/HEAD': 'ref: refs/heads/main\n',
          'bin/user-exec.sh': '#!/bin/sh\necho user\n',
          'bin/group-exec.sh': '#!/bin/sh\necho group\n',
          'bin/other-exec.sh': '#!/bin/sh\necho other\n',
          'bin/full-exec.sh': '#!/bin/sh\necho full\n',
          'docs/plain.txt': 'plain',
          'docs/private.txt': 'private',
          'docs/readonly.txt': 'readonly'
        },
        {
          'bin/user-exec.sh': 0o700,
          'bin/group-exec.sh': 0o650,
          'bin/other-exec.sh': 0o641,
          'bin/full-exec.sh': 0o755,
          'docs/plain.txt': 0o644,
          'docs/private.txt': 0o600,
          'docs/readonly.txt': 0o444
        }
      )

      const withModes = yield* readTreeWithModes(root, 'test source')
      const decode = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes)

      expect(Object.keys(withModes)).toEqual([
        'bin/full-exec.sh',
        'bin/group-exec.sh',
        'bin/other-exec.sh',
        'bin/user-exec.sh',
        'docs/plain.txt',
        'docs/private.txt',
        'docs/readonly.txt'
      ])
      expect(withModes['bin/user-exec.sh']?.executable).toBe(true)
      expect(withModes['bin/group-exec.sh']?.executable).toBe(true)
      expect(withModes['bin/other-exec.sh']?.executable).toBe(true)
      expect(withModes['bin/full-exec.sh']?.executable).toBe(true)
      expect(withModes['docs/plain.txt']?.executable).toBe(false)
      expect(withModes['docs/private.txt']?.executable).toBe(false)
      expect(withModes['docs/readonly.txt']?.executable).toBe(false)
      expect(decode(withModes['bin/full-exec.sh']?.bytes)).toBe('#!/bin/sh\necho full\n')

      const plain = yield* readTree(root, 'test source')

      expect(Object.keys(plain)).toEqual(Object.keys(withModes))
      expect(plain['bin/full-exec.sh']).toBeInstanceOf(Uint8Array)
      expect(decode(plain['bin/full-exec.sh'])).toBe('#!/bin/sh\necho full\n')

      yield* fs.symlink(path.join(outside, 'secret.txt'), path.join(root, 'escape.txt'))
      const error = yield* Effect.flip(readTreeWithModes(root, 'fetched source', true))

      expect(error).toBeInstanceOf(DeclarationsInvalid)
      expect(error.reason).toContain('links outside its source')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('preserves normalized 0755 and 0644 modes when caching git and npm presets', () =>
    Effect.gen(function* () {
      const { base, cache } = yield* scratch
      const path = yield* Path.Path

      const npmFiles = {
        'kitman.config.ts': npmConfig,
        'bin/run.sh': '#!/bin/sh\necho ok\n',
        'notes.txt': 'hello\n'
      }

      const url = yield* registry(base, npmFiles, {
        'kitman.config.ts': 0o600,
        'bin/run.sh': 0o711,
        'notes.txt': 0o444
      })

      const npmDir = yield* fetchWith(
        cache,
        'kitman-go@1.0.0',
        { kind: 'npm', name: 'kitman-go', version: '1.0.0' },
        { registry: url }
      )

      expect(yield* modeOf(path.join(npmDir, 'bin/run.sh'))).toBe(0o755)
      expect(yield* modeOf(path.join(npmDir, 'kitman.config.ts'))).toBe(0o644)
      expect(yield* modeOf(path.join(npmDir, 'notes.txt'))).toBe(0o644)

      const gitFiles = {
        ...presets,
        'bin/check.sh': '#!/bin/sh\necho check\n'
      }

      const gitRepo = yield* repository(base, gitFiles, {
        'go/kitman.config.ts': 0o644,
        'shared.ts': 0o644,
        'bin/check.sh': 0o700
      })

      const gitDir = yield* fetchWith(
        cache,
        `github:acme/presets/go#${gitRepo.commit}`,
        { kind: 'git', url: 'https://github.com/acme/presets.git', ref: gitRepo.commit, path: 'go' },
        { presets: gitRepo.root }
      )

      expect(yield* modeOf(path.join(gitDir, 'bin/check.sh'))).toBe(0o755)
      expect(yield* modeOf(path.join(gitDir, 'go/kitman.config.ts'))).toBe(0o644)
      expect(yield* modeOf(path.join(gitDir, 'shared.ts'))).toBe(0o644)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('changes treeDigest when only an executable bit flips and rejects tampered cache modes', () =>
    Effect.gen(function* () {
      const { base, cache } = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const script = '#!/bin/sh\necho check\n'

      const gitRepo = yield* repository(base, { ...presets, 'bin/check.sh': script }, { 'bin/check.sh': 0o644 })

      const nonExecCommit = gitRepo.commit

      yield* fs.chmod(path.join(gitRepo.root, 'bin/check.sh'), 0o755)
      yield* git(gitRepo.root, 'add', 'bin/check.sh')
      yield* git(gitRepo.root, 'commit', '--quiet', '-m', 'Make script executable')
      const execCommit = (yield* git(gitRepo.root, 'rev-parse', 'HEAD')).trim()

      const nonExecDir = yield* fetchWith(
        cache,
        `github:acme/presets/go#${nonExecCommit}`,
        { kind: 'git', url: 'https://github.com/acme/presets.git', ref: nonExecCommit, path: 'go' },
        { presets: gitRepo.root }
      )

      const execDir = yield* fetchWith(
        cache,
        `github:acme/presets/go#${execCommit}`,
        { kind: 'git', url: 'https://github.com/acme/presets.git', ref: execCommit, path: 'go' },
        { presets: gitRepo.root }
      )

      expect(execDir).not.toBe(nonExecDir)
      expect(yield* modeOf(path.join(nonExecDir, 'bin/check.sh'))).toBe(0o644)
      expect(yield* modeOf(path.join(execDir, 'bin/check.sh'))).toBe(0o755)

      yield* fs.chmod(path.join(execDir, 'bin/check.sh'), 0o644)

      const offlineFailure = yield* Effect.flip(
        fetchWith(
          cache,
          `github:acme/presets/go#${execCommit}`,
          { kind: 'git', url: 'https://github.com/acme/presets.git', ref: execCommit, path: 'go' },
          {}
        )
      )

      expect(offlineFailure).toMatch(
        new RegExp(`^extends entry github:acme/presets/go#${execCommit}: git /nonexistent/presets at ${execCommit}:`)
      )

      const restoredDir = yield* fetchWith(
        cache,
        `github:acme/presets/go#${execCommit}`,
        { kind: 'git', url: 'https://github.com/acme/presets.git', ref: execCommit, path: 'go' },
        { presets: gitRepo.root }
      )

      expect(restoredDir).toBe(execDir)
      expect(yield* modeOf(path.join(restoredDir, 'bin/check.sh'))).toBe(0o755)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('invalidates legacy cache entries once, fails cleanly offline, and refetches executables online', () =>
    Effect.gen(function* () {
      const { base, cache } = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path

      const execFiles = { ...presets, 'bin/run.sh': '#!/bin/sh\necho ok\n' }
      const gitRepo = yield* repository(base, execFiles, { 'bin/run.sh': 0o755 })

      const execSource: Exclude<ExtendsEntry, { kind: 'relative' }> = {
        kind: 'git',
        url: 'https://github.com/acme/presets.git',
        ref: gitRepo.commit,
        path: 'go'
      }

      const execLegacy = yield* seedLegacyCache(cache, `git:${execSource.url}#${execSource.ref}`, execFiles)

      const offlineExecError = yield* Effect.flip(
        fetchWith(cache, `github:acme/presets/go#${gitRepo.commit}`, execSource, {})
      )

      expect(offlineExecError).toMatch(
        new RegExp(
          `^extends entry github:acme/presets/go#${gitRepo.commit}: git /nonexistent/presets at ${gitRepo.commit}:`
        )
      )
      expect((yield* fs.readFileString(execLegacy.pinFile)).trim()).toBe(execLegacy.digest)

      const refetchedExecDir = yield* fetchWith(cache, `github:acme/presets/go#${gitRepo.commit}`, execSource, {
        presets: gitRepo.root
      })

      expect(refetchedExecDir).not.toBe(execLegacy.directory)
      expect(yield* modeOf(path.join(refetchedExecDir, 'bin/run.sh'))).toBe(0o755)
      expect((yield* fs.readFileString(execLegacy.pinFile)).trim()).toBe(path.basename(refetchedExecDir))

      const plainNpmFiles = { 'kitman.config.ts': npmConfig }
      const url = yield* registry(base, plainNpmFiles)

      const npmSource: Exclude<ExtendsEntry, { kind: 'relative' }> = {
        kind: 'npm',
        name: 'kitman-go',
        version: '1.0.0'
      }

      const plainLegacy = yield* seedLegacyCache(cache, 'npm:kitman-go@1.0.0', plainNpmFiles)

      const offlinePlainError = yield* Effect.flip(fetchWith(cache, 'kitman-go@1.0.0', npmSource, {}))

      expect(offlinePlainError).toMatch(/^extends entry kitman-go@1\.0\.0: npm kitman-go@1\.0\.0:/)
      expect((yield* fs.readFileString(plainLegacy.pinFile)).trim()).toBe(plainLegacy.digest)

      const refetchedPlainDir = yield* fetchWith(cache, 'kitman-go@1.0.0', npmSource, { registry: url })

      expect(refetchedPlainDir).not.toBe(plainLegacy.directory)
      expect((yield* fs.readFileString(plainLegacy.pinFile)).trim()).toBe(path.basename(refetchedPlainDir))
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('refetches a movable git tag at its current commit when invalidating a legacy cache entry', () =>
    Effect.gen(function* () {
      const { base, cache } = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const gitRepo = yield* repository(base, presets)

      const legacy = yield* seedLegacyCache(
        path.join(cache, 'kitman', 'extends'),
        'git:https://github.com/acme/presets.git#v2.1.0',
        presets
      )

      const updatedConfig = config("{ checks: { lint: 'updated-lint' } }")
      const scriptPath = path.join(gitRepo.root, 'bin/hook.sh')

      yield* fs.writeFileString(path.join(gitRepo.root, 'go/kitman.config.ts'), updatedConfig)
      yield* fs.makeDirectory(path.dirname(scriptPath), { recursive: true })
      yield* fs.writeFileString(scriptPath, '#!/bin/sh\necho hook\n')
      yield* fs.chmod(scriptPath, 0o755)
      yield* git(gitRepo.root, 'add', '.')
      yield* git(gitRepo.root, 'commit', '--quiet', '-m', 'Move v2.1.0')
      yield* git(gitRepo.root, 'tag', '-f', 'v2.1.0')

      const root = yield* tree(base, 'checkout', {
        'kitman.config.ts': config("{ extends: ['github:acme/presets/go#v2.1.0'] }")
      })

      expect(yield* evaluate(root, { cache, presets: gitRepo.root })).toEqual({
        checks: { lint: 'updated-lint' }
      })

      const newDigest = (yield* fs.readFileString(legacy.pinFile)).trim()

      expect(newDigest).not.toBe(legacy.digest)
      expect(yield* modeOf(path.join(cache, 'kitman', 'extends', 'trees', newDigest, 'bin/hook.sh'))).toBe(0o755)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
