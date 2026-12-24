import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { KitManifest } from '@kitman/core/npm-registry'
import { existsSync, readdirSync } from 'node:fs'
import { fromKitSourceMirror } from './kit-source-mirror.test-support'
import { kitSources, packPublicPackages, publicPackages } from './pack'

const version = '0.0.0-pack-test'

describe('kitSources', () => {
  it('leaves out the entry a build of the Kit running meanwhile writes and removes', () => {
    expect(kitSources(['index.ts', 'package.json', 'node_modules', '.kitman-build-entry-1b2c.ts', 'skills'])).toEqual([
      'index.ts',
      'skills'
    ])
  })
})

const published: readonly string[] = publicPackages.map(pkg => pkg.name)

const services = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>) =>
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)))

/** Runs a command and returns its exit code with what it wrote. */
const run = (command: string, args: readonly string[], cwd: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make(command, [...args], { cwd, stdin: 'ignore' }))

    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        Stream.mkString(Stream.decodeText(handle.stdout)),
        Stream.mkString(Stream.decodeText(handle.stderr)),
        handle.exitCode
      ],
      { concurrency: 3 }
    )

    return { stdout, stderr, exitCode }
  }).pipe(Effect.scoped)

const succeeds = (command: string, args: readonly string[], cwd: string) =>
  Effect.flatMap(run(command, args, cwd), result =>
    result.exitCode === 0
      ? Effect.succeed(result.stdout)
      : Effect.die(
          new Error(`${command} ${args.join(' ')} exited ${result.exitCode}: ${result.stderr || result.stdout}`)
        )
  )

const Manifest = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    version: Schema.optionalKey(Schema.String),
    dependencies: Schema.Record(Schema.String, Schema.String)
  })
)

let out = ''

let tarballs: ReadonlyMap<string, string> = new Map()

const tarball = (name: string) => tarballs.get(name) ?? ''

/** A directory whose package.json depends on these packages, every `@kitman` one from its packed tarball. */
const fromTarballs = (directory: string, dependencies: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = path.join(directory, 'package.json')

    const manifest = (yield* fs.exists(file))
      ? yield* Effect.flatMap(
          fs.readFileString(file),
          Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)))
        )
      : { name: path.basename(directory), private: true }

    const packed = Object.fromEntries([...tarballs].map(([name, file]) => [name, `file:${file}`]))

    yield* fs.makeDirectory(directory, { recursive: true })
    yield* fs.writeFileString(
      file,
      JSON.stringify({
        ...manifest,
        dependencies: Object.fromEntries(
          Object.entries(dependencies).map(([name, range]) => [name, packed[name] ?? range])
        ),
        overrides: packed
      })
    )
    yield* succeeds('bun', ['install'], directory)
  })

beforeAll(() =>
  services(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      out = yield* fs.makeTempDirectory({ prefix: 'kitman-npm-' })
      const originalPath = process.env.PATH ?? ''
      // Also block bun x tsc, which can resolve TypeScript outside PATH.
      const bun = path.join(out, 'bun')
      yield* fs.writeFileString(
        bun,
        `#!/bin/sh
if [ "$1" = x ] && [ "$2" = tsc ]; then exit 1; fi
exec "${process.execPath}" "$@"
`
      )
      yield* fs.chmod(bun, 0o755)
      process.env.PATH = [out, ...originalPath.split(':').filter(dir => !existsSync(path.join(dir, 'tsc')))].join(':')

      try {
        expect(Bun.which('tsc', { PATH: process.env.PATH })).toBeNull()
        tarballs = yield* packPublicPackages({ root: path.resolve(import.meta.dir, '../../..'), version, out }).pipe(
          fromKitSourceMirror
        )
      } finally {
        process.env.PATH = originalPath
      }

      // Three of the concurrent tests share this install.
      yield* fromTarballs(path.join(out, 'cli'), { '@kitman-sh/cli': version })
    })
  )
)

afterAll(() => services(Effect.flatMap(FileSystem.FileSystem, fs => fs.remove(out, { recursive: true }))))

describe('the public npm packages', () => {
  it('checks a consumer of the packed SDK and CLI and compiles it from the SDK AOT sources', () =>
    services(
      Effect.gen(function* () {
        const path = yield* Path.Path
        const fs = yield* FileSystem.FileSystem
        const directory = path.join(out, 'consumer')
        yield* fromTarballs(directory, { '@kitman-sh/sdk': version, '@kitman-sh/cli': version })
        yield* fs.writeFileString(
          path.join(directory, 'index.ts'),
          [
            "import { defineKit } from '@kitman-sh/sdk/loop'",
            "import type * as Build from '@kitman-sh/sdk/build'",
            "import type * as Program from '@kitman-sh/sdk/program'",
            "import type * as Repository from '@kitman-sh/sdk/repository'",
            'console.log(defineKit({}).loops.length)',
            '// @ts-expect-error Loops must be an array.',
            'defineKit({ loops: 1 })'
          ].join('\n')
        )
        yield* fs.writeFileString(
          path.join(directory, 'tsconfig.json'),
          JSON.stringify({
            compilerOptions: { strict: true, module: 'Preserve' }
          })
        )
        yield* succeeds('bun', ['check', '--no-script'], directory)

        const resolved = yield* succeeds(
          'bun',
          ['--conditions=aot', '-e', "console.log(import.meta.resolve('@kitman-sh/sdk/loop'))"],
          directory
        )

        expect(resolved.trim()).toEndWith('/dist/loop/index.aot.ts')
        yield* succeeds('bun', ['compile', './index.ts', '--outfile', 'consumer'], directory)
        expect((yield* succeeds('./consumer', [], directory)).trim()).toBe('0')
      })
    ))

  it('carries the release version into a Kit compiled from the SDK AOT sources', () =>
    services(
      Effect.gen(function* () {
        const path = yield* Path.Path
        const fs = yield* FileSystem.FileSystem
        const directory = path.join(out, 'compiled-kit')
        yield* fromTarballs(directory, { '@kitman-sh/sdk': version })
        yield* fs.writeFileString(
          path.join(directory, 'index.ts'),
          [
            "import * as Effect from 'effect/Effect'",
            "import * as Schema from 'effect/Schema'",
            "import { defineKit, defineLoop } from '@kitman-sh/sdk/loop'",
            "import { runKit } from '@kitman-sh/sdk/program'",
            'const loop = defineLoop({',
            "  id: 'loop', title: 'Loop', input: Schema.Struct({}), output: Schema.Struct({}),",
            "  agents: {}, checkout: 'none', capabilities: [], run: () => Effect.succeed({})",
            '})',
            "runKit(defineKit({ loops: [loop] }), { name: 'kit', version: '1.0.0' }, [])"
          ].join('\n')
        )
        yield* succeeds('bun', ['compile', './index.ts', '--outfile', 'kit'], directory)

        const described = JSON.parse(yield* succeeds('./kit', ['--kitman-describe'], directory))

        expect(described.kits[0].loops[0].requires.kitman).toBe(version)
      })
    ))

  it('keeps private workspace imports out of packed declarations and AOT sources', () =>
    services(
      Effect.gen(function* () {
        for (const name of tarballs.keys()) {
          const files = (yield* succeeds('tar', ['-tzf', tarball(name)], out)).split('\n')

          const types = files.filter(file =>
            name === '@kitman-sh/sdk' ? file.endsWith('.ts') : file.endsWith('.d.ts') || file.endsWith('.aot.ts')
          )

          if (name !== '@kitman-sh/sdk') expect(types.some(file => file.endsWith('.aot.ts'))).toBe(false)

          if (types.length === 0) continue
          const source = yield* succeeds('tar', ['-xzOf', tarball(name), ...types], out)
          expect(source).not.toMatch(/(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)["']@kitman\//)
        }
      })
    ))

  it('ships AOT sources beside every SDK entry for bun compile', () =>
    services(
      Effect.gen(function* () {
        const files = (yield* succeeds('tar', ['-tzf', tarball('@kitman-sh/sdk')], out)).split('\n')

        for (const entry of ['loop', 'program', 'build', 'repository']) {
          expect(files).toContain(`package/dist/${entry}/index.d.ts`)
          expect(files).toContain(`package/dist/${entry}/index.aot.ts`)
        }
      })
    ))

  it('each packs at the release version with no workspace or private dependency', () =>
    services(
      Effect.gen(function* () {
        for (const pkg of publicPackages) {
          const manifest = yield* Effect.flatMap(
            succeeds('tar', ['-xzOf', tarball(pkg.name), 'package/package.json'], out),
            Schema.decodeUnknownEffect(Manifest)
          )

          expect(manifest).toMatchObject({ name: pkg.name, version })
          expect(yield* succeeds('tar', ['-xzOf', tarball(pkg.name), 'package/LICENSE.md'], out)).toContain("O'Saasy")

          for (const [name, range] of Object.entries(manifest.dependencies)) {
            expect(range).not.toStartWith('workspace:')

            if (name.startsWith('@kitman/') || name.startsWith('@kitman-sh/')) expect(published).toContain(name)
            else expect(range).not.toMatch(/^\d/)
          }

          // What a package bundles it does not install.
          for (const bundled of pkg.bundled ?? []) expect(manifest.dependencies).not.toHaveProperty(bundled)
        }
      })
    ))

  it.concurrent('packs an official Kit asking the same effect range as the SDK, so an install holds one effect', () =>
    services(
      Effect.gen(function* () {
        const effectRangeOf = (name: string) =>
          Effect.map(
            Effect.flatMap(
              succeeds('tar', ['-xzOf', tarball(name), 'package/package.json'], out),
              Schema.decodeUnknownEffect(Manifest)
            ),
            manifest => manifest.dependencies.effect
          )

        const sdk = yield* effectRangeOf('@kitman-sh/sdk')

        expect(sdk).toStartWith('^')
        expect(yield* effectRangeOf('@kitman-sh/software-engineering')).toBe(sdk)
      })
    ))

  it.concurrent('packs every file the bundles resolve at run time beside them', () =>
    services(
      Effect.gen(function* () {
        for (const pkg of publicPackages) {
          const files = (yield* succeeds('tar', ['-tzf', tarball(pkg.name)], out)).split('\n')

          for (const file of files.filter(name => name.endsWith('.js'))) {
            const source = yield* succeeds('tar', ['-xzOf', tarball(pkg.name), file], out)
            const directory = file.slice(0, file.lastIndexOf('/') + 1)

            for (const [, resolved] of source.matchAll(/import\.meta\.resolve\(["']\.\/([^"']+)["']\)/g))
              expect(files).toContain(`${directory}${resolved}`)
          }
        }
      })
    ))

  it.concurrent('reads a sandboxed database through the reader the CLI package ships', () =>
    services(
      Effect.gen(function* () {
        const path = yield* Path.Path
        const directory = path.join(out, 'reader')
        yield* fromTarballs(directory, { '@kitman-sh/cli': version })

        const database = path.join(directory, 'opencode.db')
        const db = new DatabaseSync(database)
        db.exec('create table marker (id text)')
        db.close()

        const request = JSON.stringify({
          store: { database, confinedTo: directory },
          name: 'newestSession',
          input: { worktree: directory, startedAt: 0 }
        })

        const reader = 'node_modules/@kitman-sh/cli/dist/opencode-reader.main.ts'

        expect(
          yield* succeeds(
            'sh',
            ['-c', 'printf %s "$1" | "$2" "$3"', 'sh', request, process.execPath, reader],
            directory
          )
        ).toBe('null')
      })
    ))

  it.concurrent('installs a kitman bin that runs kitman --help', () =>
    services(
      Effect.gen(function* () {
        const path = yield* Path.Path
        const directory = path.join(out, 'cli')

        expect(yield* succeeds(path.join(directory, 'node_modules/.bin/kitman'), ['--help'], directory)).toContain(
          'Usage: kitman'
        )
      })
    ))
})

/** Scaffolds with the packed CLI, then installs from the tarballs, tests and builds the Kit as a deploy would. */
const scaffolded = (args: readonly string[], name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const cli = path.join(out, 'cli')
    const directory = path.join(out, name)

    yield* succeeds(path.join(cli, 'node_modules/.bin/kitman'), [...args, directory], cli)

    const manifest = yield* Effect.flatMap(
      fs.readFileString(path.join(directory, 'package.json')),
      Schema.decodeUnknownEffect(Manifest)
    )

    yield* fromTarballs(directory, manifest.dependencies)
    yield* succeeds('bun', ['test'], directory)
    yield* fs.writeFileString(
      path.join(directory, 'build.ts'),
      [
        "import * as BunServices from '@effect/platform-bun/BunServices'",
        "import { buildKit } from '@kitman-sh/sdk/build'",
        "import * as Effect from 'effect/Effect'",
        'const built = await Effect.runPromise(buildKit(process.cwd()).pipe(Effect.provide(BunServices.layer)))',
        'console.log(JSON.stringify(built.declarations.loops.map(loop => loop.id)))'
      ].join('\n')
    )

    return { manifest, loops: (yield* succeeds('bun', ['build.ts'], directory)).trim() }
  })

const PackedKit = Schema.fromJsonString(
  Schema.Struct({ name: Schema.String, version: Schema.String, kitman: KitManifest })
)

const Carried = Schema.fromJsonString(
  Schema.Struct({ carried: Schema.Array(Schema.Struct({ name: Schema.String, version: Schema.String })) })
)

describe('the official Kits', () => {
  it.concurrent('each packs as an npm Kit at the release version, its kitman field naming the built files it carries', () =>
    services(
      Effect.gen(function* () {
        const slugs = readdirSync(`${import.meta.dir}/../../../kits`)

        expect(slugs.length).toBeGreaterThan(0)

        for (const slug of slugs) {
          const name = `@kitman-sh/${slug}`
          const read = (file: string) => succeeds('tar', ['-xzOf', tarball(name), `package/${file}`], out)
          const packed = yield* Effect.flatMap(read('package.json'), Schema.decodeUnknownEffect(PackedKit))

          const declarations = yield* Effect.flatMap(
            read(packed.kitman.declarations),
            Schema.decodeUnknownEffect(Carried)
          )

          const bundle = yield* Effect.map(
            succeeds('sh', ['-c', `tar -xzOf "$0" package/${packed.kitman.bundle} | sha256sum`, tarball(name)], out),
            sum => sum.split(' ')[0]
          )

          expect([packed.name, packed.version]).toEqual([name, version])
          expect(yield* read('LICENSE.md')).toContain("O'Saasy")
          expect(bundle).toBe(packed.kitman.digest)
          expect(declarations.carried[0]).toEqual({ name, version })
          expect(Object.keys(packed.kitman.setup)).toEqual([expect.any(String)])

          for (const [digest, file] of Object.entries(packed.kitman.setup))
            expect(
              yield* Effect.map(
                succeeds('sh', ['-c', `tar -xzOf "$0" package/${file} | sha256sum`, tarball(name)], out),
                sum => sum.split(' ')[0]
              )
            ).toBe(digest)
        }
      })
    ))
})

describe('extending the published Kits', () => {
  it.concurrent('a Kit extends both official Kits installed from their tarballs, carrying both', () =>
    services(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = path.join(out, 'extending')

        yield* fs.makeDirectory(directory, { recursive: true })
        yield* fs.writeFileString(
          path.join(directory, 'kitman.config.ts'),
          [
            "import { defineKit } from '@kitman-sh/sdk/loop'",
            "import goToMarket from '@kitman-sh/go-to-market'",
            "import softwareEngineering from '@kitman-sh/software-engineering'",
            '',
            'export default defineKit({ extends: [goToMarket, softwareEngineering] })'
          ].join('\n')
        )
        yield* fs.writeFileString(
          path.join(directory, 'package.json'),
          JSON.stringify({ name: '@fixture/extending', version: '1.0.0', type: 'module' })
        )
        yield* fromTarballs(directory, {
          '@kitman-sh/sdk': version,
          '@kitman-sh/go-to-market': version,
          '@kitman-sh/software-engineering': version
        })
        yield* fs.writeFileString(
          path.join(directory, 'build.ts'),
          [
            "import * as BunServices from '@effect/platform-bun/BunServices'",
            "import { buildKit } from '@kitman-sh/sdk/build'",
            "import * as Effect from 'effect/Effect'",
            'const built = await Effect.runPromise(buildKit(process.cwd()).pipe(Effect.provide(BunServices.layer)))',
            'console.log(JSON.stringify(built.declarations.carried?.map(kit => kit.name)))'
          ].join('\n')
        )

        expect(JSON.parse((yield* succeeds('bun', ['build.ts'], directory)).trim())).toEqual([
          '@fixture/extending',
          '@kitman-sh/go-to-market',
          '@kitman-sh/software-engineering'
        ])
      })
    ))
})

describe('scaffolded Kits', () => {
  it.concurrent('kitman init --kit installs, tests and builds, depending on the SDK and CLI at the CLI’s version', () =>
    services(
      Effect.gen(function* () {
        const { manifest, loops } = yield* scaffolded(['init', '--kit'], 'greeting')

        expect(manifest.dependencies).toMatchObject({ '@kitman-sh/sdk': version, '@kitman-sh/cli': version })
        expect(loops).toBe('["fix"]')
      })
    ))

  it.concurrent('kitman loop fork build installs, tests and builds a Kit replacing a Step of the software-engineering Loop', () =>
    services(
      Effect.gen(function* () {
        const { manifest, loops } = yield* scaffolded(['loop', 'fork', 'build'], 'fork')

        expect(manifest.dependencies).toMatchObject({
          '@kitman-sh/software-engineering': version,
          '@kitman-sh/sdk': version
        })
        expect(loops).toBe('["build"]')
      })
    ))
})
