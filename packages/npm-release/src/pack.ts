import { buildKit, writeKit } from '@kitman-sh/sdk/build'
import { builtinModules } from 'node:module'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

export class PackFailed extends Schema.TaggedError<PackFailed>()('PackFailed', { reason: Schema.String }) {
  override get message() {
    return `Packing the npm packages failed: ${this.reason}`
  }
}

const Manifest = Schema.Struct({
  name: Schema.String,
  version: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  exports: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  peerDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  devDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
})

type Manifest = typeof Manifest.Type

/** A public npm package built from a workspace package, with the private ones it imports inlined. */
type Published = {
  /** The workspace directory, from the repository root. Its README.md is the package's page on npm. */
  readonly directory: string
  readonly description: string
  readonly keywords: readonly string[]
  /** Published subpath → source entry, from the workspace directory. */
  readonly entries: Readonly<Record<string, string>>
  /** Workspace packages it depends on as published packages instead of inlining them. */
  readonly published: readonly string[]
  /** npm packages it inlines too, rather than loading each of their modules from `node_modules` at every start. */
  readonly bundled?: readonly string[]
  /** The `kitman` bin, for the CLI. */
  readonly bin?: string
  /** Files the bundle opens at run time through `import.meta.resolve`, by `dist` path, from the repository root. */
  readonly assets?: Readonly<Record<string, string>>
  readonly types: boolean
}

export type PublicPackage =
  | '@kitman-sh/sdk'
  | '@kitman-sh/cli'
  | '@kitman-sh/capture-agent-browser'
  | '@kitman-sh/capture-agent-desktop'

/** What Kits and CI need, and nothing else. */
export const publicPackages: readonly (Published & { readonly name: PublicPackage })[] = [
  {
    name: '@kitman-sh/sdk',
    directory: 'packages/sdk',
    description: 'Teach Kitman a new trick: write Loops and Agents in TypeScript.',
    keywords: ['kitman', 'coding-agents', 'agents', 'workflows', 'effect'],
    entries: {
      './loop': 'src/loop/index.ts',
      './program': 'src/program/index.ts',
      './build': 'src/build/index.ts',
      './repository': 'src/repository/index.ts',
      './surface': 'src/surface/index.ts'
    },
    published: [],
    types: true
  },
  {
    name: '@kitman-sh/cli',
    directory: 'apps/cli',
    description: 'Throw Kitman a task from your terminal. It fetches a pull request.',
    keywords: ['kitman', 'coding-agents', 'claude-code', 'codex', 'cli', 'mcp'],
    entries: { './kitman': 'src/index.ts' },
    published: [],
    // Effect is hundreds of modules: loaded from one bundle, `kitman --help` starts in ~95 ms instead of ~155 ms.
    bundled: ['effect', '@effect/platform-bun', '@effect/platform-node-shared'],
    bin: 'kitman',
    assets: {
      'egress-proxy.ts': 'packages/agent-runtime/src/egress-proxy.ts',
      'tcp-forwarder.ts': 'packages/agent-runtime/src/tcp-forwarder.ts',
      'half-close-relay.ts': 'packages/agent-runtime/src/half-close-relay.ts',
      'unresolved-dependencies.ts': 'packages/agent-runtime/src/unresolved-dependencies.ts',
      'jsonc.ts': 'packages/agent-runtime/src/jsonc.ts',
      'surface-hook.ts': 'packages/agent-runtime/src/surface-hook.ts',
      'opencode-reader.main.ts': 'packages/npm-release/assets/opencode-reader.main.ts'
    },
    types: false
  },
  {
    name: '@kitman-sh/capture-agent-browser',
    directory: 'packages/capture-agent-browser',
    description: 'Capture Kitman web Surfaces with agent-browser in isolated sessions.',
    keywords: ['kitman', 'surface', 'capture', 'agent-browser', 'screenshots'],
    entries: { '.': 'src/index.ts' },
    published: ['@kitman-sh/sdk'],
    types: true
  },
  {
    name: '@kitman-sh/capture-agent-desktop',
    directory: 'packages/capture-agent-desktop',
    description: 'Capture Kitman desktop app Surfaces with agent-desktop.',
    keywords: ['kitman', 'surface', 'capture', 'agent-desktop', 'screenshots'],
    entries: { '.': 'src/index.ts' },
    published: ['@kitman-sh/sdk'],
    types: true
  }
]

/** Where a package's page on npm points. */
const links = (directory: string, homepage: string) => ({
  homepage,
  repository: { type: 'git', url: 'git+https://github.com/kitman-sh/kitman.git', directory },
  bugs: 'https://github.com/kitman-sh/kitman/issues'
})

const builtins = new Set([...builtinModules, 'bun'])

/** The npm package a bare import specifier names, or undefined for a relative path or a runtime module. */
export const packageOf = (specifier: string) => {
  if (specifier.startsWith('.') || specifier.startsWith('/') || /^(node|bun):/.test(specifier)) return undefined
  const [scope, name] = specifier.split('/')
  const pkg = scope?.startsWith('@') ? `${scope}/${name}` : scope

  return pkg === undefined || builtins.has(pkg) ? undefined : pkg
}

/** The entries of a Kit's directory its package ships, without the entry a build running meanwhile writes and removes. */
export const kitSources = (entries: readonly string[]) =>
  entries.filter(
    entry => entry !== 'package.json' && entry !== 'node_modules' && !entry.startsWith('.kitman-build-entry-')
  )

const importPattern = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["']([^"']+)["']/g

/** Every bare package an emitted file imports. */
export const importedPackages = (source: string) =>
  new Set(
    Array.from(source.matchAll(importPattern)).flatMap(match => {
      const pkg = match[1] === undefined ? undefined : packageOf(match[1])

      return pkg === undefined ? [] : [pkg]
    })
  )

export const run = (command: string, args: readonly string[], cwd: string) =>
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

    if (exitCode !== 0)
      return yield* new PackFailed({
        reason: `${command} ${args.join(' ')}: ${(stderr || stdout).trim().slice(-2_000)}`
      })

    return stdout.trim()
  }).pipe(Effect.scoped)

/**
 * Packs `@kitman-sh/sdk`, `@kitman-sh/cli` and each official Kit in `kits/` at `version` into `out`
 * from the repository at `root`, and returns each tarball's path by package name.
 */
export const packPublicPackages = (input: { readonly root: string; readonly version: string; readonly out: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const readManifest = (directory: string) =>
      fs.readFileString(path.join(input.root, directory, 'package.json')).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))),
        Effect.mapError(error => new PackFailed({ reason: `${directory}/package.json: ${error.message}` }))
      )

    const rootManifest = yield* readManifest('.')

    /** Each workspace package by name, with its directory. */
    const workspace = new Map<string, { readonly directory: string; readonly manifest: Manifest }>()

    for (const group of ['apps', 'packages'])
      for (const entry of yield* fs.readDirectory(path.join(input.root, group))) {
        const directory = `${group}/${entry}`

        if (yield* fs.exists(path.join(input.root, directory, 'package.json'))) {
          const manifest = yield* readManifest(directory)
          workspace.set(manifest.name, { directory, manifest })
        }
      }

    /** The workspace packages `name` inlines: itself and what it imports from the workspace, short of `published`. */
    const closure = (name: string, published: readonly string[]) => {
      const seen = new Set<string>()

      const visit = (current: string) => {
        if (seen.has(current) || published.includes(current) || !workspace.has(current)) return

        seen.add(current)

        for (const dependency of Object.keys(workspace.get(current)?.manifest.dependencies ?? {})) visit(dependency)
      }

      visit(name)

      return seen
    }

    /** A dependency as installed for one of `inlined`, or for the repository. */
    const installed = (dependency: string, inlined: ReadonlySet<string>) =>
      Effect.gen(function* () {
        for (const directory of [...[...inlined].map(name => workspace.get(name)?.directory ?? '.'), '.']) {
          const file = path.join(input.root, directory, 'node_modules', dependency, 'package.json')

          if (yield* fs.exists(file))
            return yield* fs
              .readFileString(file)
              .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))), Effect.option)
        }

        return Option.none<Manifest>()
      })

    // An exact pin breaks installs once `@effect/platform-bun`'s caret on its siblings resolves a newer `effect`.
    const caret = (range: string) => (/^\d/.test(range) ? `^${range}` : range)

    /**
     * The range a public dependency is published with: what the workspace declares, else what another published
     * dependency asks of it (a peer, say), else what is installed.
     */
    const rangeOf = (dependency: string, inlined: ReadonlySet<string>, imported: ReadonlySet<string>) =>
      Effect.gen(function* () {
        for (const name of inlined) {
          const declared = workspace.get(name)?.manifest.dependencies?.[dependency]

          if (declared !== undefined && !declared.startsWith('workspace:')) return caret(declared)
        }

        const declared = rootManifest.dependencies?.[dependency] ?? rootManifest.devDependencies?.[dependency]

        if (declared !== undefined) return caret(declared)

        for (const other of imported) {
          const manifest = Option.getOrUndefined(yield* installed(other, inlined))
          const asked = manifest?.dependencies?.[dependency] ?? manifest?.peerDependencies?.[dependency]

          if (asked !== undefined) return asked
        }

        const version = Option.getOrUndefined(yield* installed(dependency, inlined))?.version

        if (version !== undefined) return `^${version}`

        return yield* new PackFailed({ reason: `no version of ${dependency} to depend on` })
      })

    const listFiles = (directory: string): Effect.Effect<readonly string[], PackFailed> =>
      fs.readDirectory(directory, { recursive: true }).pipe(
        Effect.map(entries => entries.map(entry => path.join(directory, entry))),
        Effect.mapError(error => new PackFailed({ reason: error.message }))
      )

    const stageRoot = path.join(input.out, 'stage')
    yield* fs.remove(stageRoot, { recursive: true, force: true })
    yield* fs.makeDirectory(stageRoot, { recursive: true })

    const tarballs = new Map<string, string>()

    const [publicResults, kitResults] = yield* Effect.all(
      [
        Effect.forEach(
          publicPackages,
          spec =>
            Effect.gen(function* () {
              const name = spec.name
              const stage = path.join(stageRoot, name.slice(name.indexOf('/') + 1))
              const source = path.join(input.root, spec.directory)
              const inlined = closure(name, spec.published)
              const dist = path.join(stage, 'dist')

              /** What the bundle imports from outside it, as the bundler resolved it. */
              const imported = new Set<string>()

              const built = yield* Effect.tryPromise({
                try: () =>
                  Bun.build({
                    entrypoints: Object.values(spec.entries).map(entry => path.join(source, entry)),
                    root: path.join(source, 'src'),
                    outdir: dist,
                    target: 'bun',
                    format: 'esm',
                    splitting: true,
                    define: { 'globalThis.KITMAN_CLI_VERSION': JSON.stringify(input.version) },
                    plugins: [
                      {
                        name: 'inline-private-workspace',
                        setup: build => {
                          build.onResolve({ filter: /^[^./]/ }, args => {
                            const pkg = packageOf(args.path)

                            if (pkg === undefined || inlined.has(pkg) || spec.bundled?.includes(pkg) === true)
                              return undefined

                            imported.add(pkg)

                            return { path: args.path, external: true }
                          })
                        }
                      }
                    ]
                  }),
                catch: error => new PackFailed({ reason: `bun build ${name}: ${String(error)}` })
              })

              if (!built.success)
                return yield* new PackFailed({ reason: `bun build ${name}: ${built.logs.map(String).join('\n')}` })

              for (const [target, from] of Object.entries(spec.assets ?? {}))
                yield* fs
                  .copyFile(path.join(input.root, from), path.join(dist, target))
                  .pipe(Effect.mapError(error => new PackFailed({ reason: `copy ${from}: ${error.message}` })))

              const emitted: string[] = []

              if (spec.types) {
                const types = path.join(stage, 'types')
                // Beside the sources, so the compiler finds the package's own type libraries.
                const config = path.join(source, '.kitman-pack.tsconfig.json')

                yield* Effect.acquireUseRelease(
                  fs.writeFileString(
                    config,
                    JSON.stringify({
                      extends: path.join(input.root, 'tsconfig.base.json'),
                      compilerOptions: {
                        noEmit: false,
                        declaration: true,
                        emitDeclarationOnly: true,
                        outDir: types,
                        rootDir: input.root,
                        lib: ['ES2023', 'DOM']
                      },
                      files: Object.values(spec.entries).map(entry => path.join(source, entry))
                    })
                  ),
                  () => run('bun', ['x', 'tsc', '-p', config], input.root),
                  () => Effect.ignore(fs.remove(config))
                )

                const targets = new Map<string, string>()
                // Subpath patterns (`./*`): a specifier with the pattern's prefix maps to its target with `*` filled in.
                const patterns: Array<readonly [prefix: string, target: string]> = []

                for (const pkg of inlined) {
                  const entry = workspace.get(pkg)

                  for (const [subpath, file] of Object.entries(entry?.manifest.exports ?? {})) {
                    if (!Predicate.isString(file)) continue
                    const specifier = subpath === '.' ? pkg : `${pkg}/${subpath.slice(2)}`
                    const target = path.join(types, entry?.directory ?? '', file.replace(/\.ts$/, ''))

                    if (specifier.endsWith('*')) patterns.push([specifier.slice(0, -1), target])
                    else targets.set(specifier, target)
                  }
                }

                const targetOf = (specifier: string) => {
                  const exact = targets.get(specifier)

                  if (exact !== undefined) return exact
                  const pattern = patterns.find(([prefix]) => specifier.startsWith(prefix))

                  return pattern?.[1].replace('*', specifier.slice(pattern[0].length))
                }

                for (const file of yield* listFiles(types)) {
                  if (!file.endsWith('.d.ts')) continue
                  const text = yield* fs.readFileString(file)

                  const rewritten = text.replace(
                    /(["'])(@kitman\/[^"']+)\1/g,
                    (whole, quote: string, specifier: string) => {
                      const target = targetOf(specifier)

                      if (target === undefined) return whole
                      const relative = path.relative(path.dirname(file), target)

                      return `${quote}${relative.startsWith('.') ? relative : `./${relative}`}${quote}`
                    }
                  )

                  yield* fs.writeFileString(file, rewritten)
                  emitted.push(file)
                }
              }

              for (const file of emitted)
                if (file.endsWith('.d.ts'))
                  for (const pkg of importedPackages(yield* fs.readFileString(file))) imported.add(pkg)

              const privateLeft = [...imported].filter(pkg => inlined.has(pkg))

              if (privateLeft.length > 0)
                return yield* new PackFailed({ reason: `${name} still imports ${privateLeft.join(', ')}` })

              const dependencies: Record<string, string> = {}

              for (const pkg of [...imported].sort())
                dependencies[pkg] = spec.published.includes(pkg)
                  ? input.version
                  : yield* rangeOf(pkg, inlined, imported)

              const jsOf = (entry: string) => `./dist/${path.relative('src', entry).replace(/\.ts$/, '.js')}`

              const typesOf = (entry: string) => `./types/${spec.directory}/${entry.replace(/\.ts$/, '.d.ts')}`

              const manifest = {
                name,
                version: input.version,
                description: spec.description,
                keywords: spec.keywords,
                ...links(spec.directory, 'https://kitman.sh'),
                type: 'module',
                license: 'SEE LICENSE IN LICENSE.md',
                ...(spec.bin === undefined
                  ? {
                      exports: {
                        ...Object.fromEntries(
                          Object.entries(spec.entries).map(([subpath, entry]) => [
                            subpath,
                            spec.types ? { types: typesOf(entry), default: jsOf(entry) } : jsOf(entry)
                          ])
                        ),
                        './package.json': './package.json'
                      }
                    }
                  : { bin: { [spec.bin]: jsOf(Object.values(spec.entries)[0] ?? '') } }),
                files: ['dist', ...(spec.types ? ['types'] : []), 'LICENSE.md'],
                dependencies
              }

              yield* fs.writeFileString(path.join(stage, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
              yield* fs.copyFile(path.join(input.root, 'LICENSE.md'), path.join(stage, 'LICENSE.md'))
              yield* fs.copyFile(path.join(source, 'README.md'), path.join(stage, 'README.md'))

              const filename = `${name.replace('@', '').replace('/', '-')}-${input.version}.tgz`
              yield* run('bun', ['pm', 'pack', '--filename', path.join(input.out, filename), '--quiet'], stage)

              return [name, path.join(input.out, filename)] as const
            }),
          { concurrency: 4 }
        ),
        Effect.gen(function* () {
          const kitSlugs = (yield* fs.readDirectory(path.join(input.root, 'kits'))).toSorted()

          return yield* Effect.forEach(
            kitSlugs,
            slug =>
              Effect.gen(function* () {
                const directory = path.join(input.root, 'kits', slug)
                const { name, description, dependencies = {} } = yield* readManifest(`kits/${slug}`)
                const stage = path.join(stageRoot, 'kits', slug)

                const failed = (error: { readonly message: string }) =>
                  new PackFailed({ reason: `${name}: ${error.message}` })

                const built = yield* buildKit(directory, { version: input.version, kitman: input.version }).pipe(
                  Effect.mapError(failed)
                )

                yield* fs.makeDirectory(stage, { recursive: true })

                // The source ships beside the build, so another Kit imports this one's definition to extend it.
                const sources = kitSources(yield* fs.readDirectory(directory))

                for (const entry of sources)
                  yield* run('cp', ['-RL', path.join(directory, entry), path.join(stage, entry)], stage)

                // Its tests run against the repository, not from the package.
                yield* run('find', ['.', '-name', '*.test.ts', '-delete'], stage)

                yield* fs.writeFileString(
                  path.join(stage, 'package.json'),
                  `${JSON.stringify(
                    {
                      name,
                      version: input.version,
                      description,
                      keywords: ['kitman', 'kitman-kit', 'coding-agents', 'agent-skills'],
                      ...links(`kits/${slug}`, 'https://kitman.sh/kits'),
                      type: 'module',
                      license: 'SEE LICENSE IN LICENSE.md',
                      exports: { '.': './kitman.config.ts', './package.json': './package.json' },
                      files: ['dist', ...sources, 'LICENSE.md'],
                      // A workspace dependency is published at this release's version.
                      dependencies: Object.fromEntries(
                        Object.entries(dependencies).map(([dependency, range]) => [
                          dependency,
                          range.startsWith('workspace:') ? input.version : caret(range)
                        ])
                      )
                    },
                    null,
                    2
                  )}\n`
                )
                yield* writeKit(stage, built, path.join(stage, 'dist')).pipe(Effect.mapError(failed))
                yield* fs.copyFile(path.join(input.root, 'LICENSE.md'), path.join(stage, 'LICENSE.md'))

                const filename = `${name.replace('@', '').replace('/', '-')}-${input.version}.tgz`
                yield* run('bun', ['pm', 'pack', '--filename', path.join(input.out, filename), '--quiet'], stage)

                return [name, path.join(input.out, filename)] as const
              }),
            { concurrency: 4 }
          )
        })
      ],
      { concurrency: 2 }
    )

    for (const [name, file] of publicResults) tarballs.set(name, file)

    for (const [name, file] of kitResults) tarballs.set(name, file)

    return tarballs
  })
