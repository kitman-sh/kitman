import { canonicalJson } from '@kitman/core/loop-version'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync, encodePrettyJsonString } from '@kitman/core/json'
import { kitmanMcpServer, type KitSetup, type SetupArchive, type SetupFile } from '@kitman/core/kit-setup'
import type { KitManifest } from '@kitman/core/npm-registry'
import { AgentDeclaration, KitDeclarations, type CarriedKit } from '@kitman/core/kit-declarations'
import { RunnerRpcProtocolVersion } from '@kitman/live/rpc/runner'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { Base64 } from 'effect/encoding'
import type { ChildProcessSpawner } from 'effect/process'
import type { LoopCheckError } from '../loop/check'
import type { ManifestInvalid } from '../loop/define'
import {
  confined,
  DeclarationsInvalid,
  failure,
  fetchGit,
  fetchNpm,
  readTree,
  run,
  type GitLocation,
  type SourceFetchFailed
} from './fetch'
import { stepDefinedTwice, type StepDefinedTwice } from '../loop/step'
import { FreeTextCompared, readKitsSource, undeclaredAgent, type AgentUndeclared, type OutlineUnread } from './outline'

export { DeclarationsInvalid, GitSourceLocation, SourceFetchFailed } from './fetch'

export { AgentUndeclared, FreeTextCompared, OutlineUnread, readOutlines, sdkSteps } from './outline'

import { Described, describeFlag, type KitIdentity } from '../program/host'

export class DependencyInstallFailed extends Schema.TaggedError<DependencyInstallFailed>()('DependencyInstallFailed', {
  reason: Schema.String
}) {
  override get message() {
    return `Dependencies do not install from the lockfile: ${this.reason}`
  }
}

export class BundleFailed extends Schema.TaggedError<BundleFailed>()('BundleFailed', { reason: Schema.String }) {
  override get message() {
    return `The Kit does not bundle: ${this.reason}`
  }
}

export type KitBuildError =
  | DependencyInstallFailed
  | BundleFailed
  | DeclarationsInvalid
  | SourceFetchFailed
  | ManifestInvalid
  | StepDefinedTwice
  | LoopCheckError
  | AgentUndeclared
  | FreeTextCompared
  | OutlineUnread

export type KitProvenance = {
  readonly repository?: string
  readonly commit?: string
  readonly clean: boolean
}

export type KitBuild = {
  /** From `package.json`. */
  readonly name: string
  readonly version: string
  /** One module that runs with nothing but `bun`: the program host, every carried Kit's config, the SDK and Effect. */
  readonly bundle: Uint8Array
  readonly digest: string
  readonly declarations: KitDeclarations
  /** One per carried Kit, as `declarations.carried` names them. */
  readonly setupArchives: readonly { readonly digest: string; readonly archive: Uint8Array }[]
  readonly protocolVersion: number
  readonly provenance: KitProvenance
  /** Each named entry a higher-priority Kit replaced, in priority order. */
  readonly overrides: readonly KitOverride[]
}

export type KitOverride = {
  readonly what: 'Loop' | 'Agent' | 'skill' | 'plugin' | 'MCP server'
  readonly name: string
  readonly winner: string
  readonly replaced: string
}

const RepositoryText = Schema.Union([Schema.String, Schema.Struct({ file: Schema.String })])

const ConfigAgents = Schema.Record(
  Schema.String,
  Schema.Struct({
    ...AgentDeclaration.fields,
    instructions: Schema.optionalKey(RepositoryText)
  })
)

const provenance = (directory: string) =>
  Effect.gen(function* () {
    const git = (...args: string[]) =>
      run('git', args, directory).pipe(
        Effect.map(result => (result.ok ? result.stdout.trim() : undefined)),
        Effect.orElseSucceed(() => undefined)
      )

    const [repository, commit, status] = yield* Effect.all(
      [git('remote', 'get-url', 'origin'), git('rev-parse', 'HEAD'), git('status', '--porcelain')],
      { concurrency: 3 }
    )

    return {
      ...(repository ? { repository } : undefined),
      ...(commit ? { commit } : undefined),
      clean: commit !== undefined && status === ''
    } satisfies KitProvenance
  })

/** A path in the Kit's directory; one outside it is refused. */
const inKit = (directory: string, file: string, what: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const resolved = path.resolve(directory, file)

    if (path.relative(directory, resolved).startsWith('..'))
      return yield* new DeclarationsInvalid({ reason: `${what} ${file} is outside the Kit` })

    return resolved
  })

const readText = (directory: string, text: typeof RepositoryText.Type, what: string) =>
  Effect.gen(function* () {
    if (Predicate.isString(text)) return text
    const fs = yield* FileSystem.FileSystem
    const file = yield* inKit(directory, text.file, what)

    return yield* fs
      .readFileString(file)
      .pipe(Effect.mapError(() => new DeclarationsInvalid({ reason: `${what} ${text.file} does not read` })))
  })

/** Reads Markdown instructions from the Kit's directory. */
const readAgents = (directory: string, agents: typeof ConfigAgents.Type) =>
  Effect.forEach(Object.entries(agents), ([id, { instructions, ...agent }]) =>
    instructions === undefined
      ? Effect.succeed([id, agent] as const)
      : Effect.map(
          readText(directory, instructions, `Agent "${id}" instructions`),
          text => [id, { ...agent, instructions: text.trim() }] as const
        )
  ).pipe(Effect.map(Object.fromEntries))

const utf8 = new TextDecoder('utf-8', { fatal: true })

/** Text where the bytes are UTF-8 without a NUL, base64 otherwise. */
const setupFile = (bytes: Uint8Array): SetupFile => {
  try {
    const text = utf8.decode(bytes)

    return text.includes('\0') ? { base64: Base64.encode(bytes) } : { utf8: text }
  } catch {
    return { base64: Base64.encode(bytes) }
  }
}

const licenseFiles = ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'COPYING']

/** The files under `path` in a fetched source, with the source's license beside them when they are only part of it. */
const fetchedTree = (root: string, path: string | undefined, what: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    const tree = yield* readTree(path === undefined ? root : yield* confined(root, path, what), what, true)

    if (path === undefined) return tree

    for (const license of licenseFiles)
      if (tree[license] === undefined && (yield* fs.exists(paths.join(root, license))))
        return { ...tree, [license]: yield* fs.readFile(yield* confined(root, license, what)).pipe(Effect.orDie) }

    return tree
  })

type SkillSource = NonNullable<KitSetup['skills']>[number]['source']

type PluginSource = NonNullable<KitSetup['plugins']>[number]['sources'][number]

/** The checkout of each git URL and ref a build has fetched, so sources sharing a repository fetch it once. */
type Checkouts = Map<string, string>

type GitPrefetch = {
  readonly key: string
  readonly declared: GitLocation
  readonly what: string
  paths: Set<string> | undefined
}

/** Collects every unique git repository and ref across all Kits' skills and plugins with the paths each reads. */
const collectGitSources = (kits: readonly { readonly name: string; readonly setup: KitSetup }[]) => {
  const byKey = new Map<string, GitPrefetch>()

  const record = (source: SkillSource | PluginSource, what: string) => {
    if (source.kind !== 'git') return
    const key = `${source.url}#${source.ref ?? ''}`
    const requested = 'path' in source ? source.path : undefined
    const existing = byKey.get(key)

    if (existing === undefined) {
      byKey.set(key, {
        key,
        declared: { url: source.url, ref: source.ref },
        what,
        paths: requested === undefined ? undefined : new Set([requested])
      })

      return
    }

    if (requested === undefined) existing.paths = undefined
    else if (existing.paths !== undefined) existing.paths.add(requested)
  }

  for (const kit of kits) {
    for (const skill of kit.setup.skills ?? []) record(skill.source, `Kit ${kit.name} skill ${skill.name}`)
    for (const plugin of kit.setup.plugins ?? []) record(plugin.sources[0], `Kit ${kit.name} plugin ${plugin.name}`)
  }

  return [...byKey.values()]
}

/** Fetches all unique git sources concurrently, recording each checkout by URL and ref. */
const prefetchGitCheckouts = (
  kits: readonly { readonly name: string; readonly setup: KitSetup }[],
  checkouts: Checkouts
) =>
  Effect.forEach(
    collectGitSources(kits),
    entry =>
      Effect.map(
        fetchGit(entry.declared, entry.what, entry.paths === undefined ? undefined : [...entry.paths]),
        checkout => {
          checkouts.set(entry.key, checkout)
        }
      ),
    { concurrency: 8 }
  )

/** The files a skill or plugin source holds, wherever it comes from. */
const sourceTree = (directory: string, source: SkillSource | PluginSource, what: string, checkouts: Checkouts) =>
  Effect.gen(function* () {
    switch (source.kind) {
      case 'local_path':
        return yield* readTree(yield* inKit(directory, source.path, what), what)
      case 'git': {
        const key = `${source.url}#${source.ref ?? ''}`
        const checkout = checkouts.get(key) ?? (yield* fetchGit({ url: source.url, ref: source.ref }, what))

        checkouts.set(key, checkout)

        return yield* fetchedTree(checkout, 'path' in source ? source.path : undefined, what)
      }

      case 'package':
        return yield* fetchedTree(
          yield* fetchNpm(source.packageName, source.version ?? 'latest', what),
          'path' in source ? source.path : undefined,
          what
        )
      default:
        return yield* new DeclarationsInvalid({
          reason: `${what} comes from a ${source.kind} source, which a build cannot copy in; use a local path, git or npm`
        })
    }
  })

/** Copies every file the setup names into an archive, each source rewritten to its path there. */
const setupArchive = (directory: string, kit: string, setup: KitSetup, checkouts: Checkouts) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const files: Record<string, SetupFile> = {}

    const place = (prefix: string, tree: Readonly<Record<string, Uint8Array>>) => {
      for (const [file, bytes] of Object.entries(tree)) files[`${prefix}/${file}`] = setupFile(bytes)

      return { kind: 'local_path' as const, path: prefix }
    }

    if (setup.instructions !== undefined) {
      const what = `Kit ${kit} instructions`
      const file = yield* inKit(directory, setup.instructions, what)

      files['instructions.md'] = setupFile(
        yield* fs.readFile(file).pipe(Effect.mapError(() => new DeclarationsInvalid({ reason: `${what} do not read` })))
      )
    }

    const skills =
      setup.skills === undefined
        ? undefined
        : yield* Effect.forEach(setup.skills, skill =>
            Effect.map(sourceTree(directory, skill.source, `Kit ${kit} skill ${skill.name}`, checkouts), tree => ({
              ...skill,
              source: place(`skills/${skill.name}`, tree)
            }))
          )

    const plugins =
      setup.plugins === undefined
        ? undefined
        : yield* Effect.forEach(setup.plugins, plugin =>
            Effect.map(
              sourceTree(directory, plugin.sources[0], `Kit ${kit} plugin ${plugin.name}`, checkouts),
              tree => ({
                ...plugin,
                sources: [place(`plugins/${plugin.name}`, tree)] as const
              })
            )
          )

    const archive: SetupArchive = {
      setup: {
        ...setup,
        ...(setup.instructions === undefined ? undefined : { instructions: 'instructions.md' }),
        ...(skills === undefined ? undefined : { skills }),
        ...(plugins === undefined ? undefined : { plugins })
      },
      files
    }

    const bytes = new TextEncoder().encode(canonicalJson(archive))

    return { digest: digestSha256(bytes, 'hex'), archive: bytes }
  })

const PackageJson = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    version: Schema.optionalKey(Schema.String),
    dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
  })
)

const readPackageJson = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return yield* fs.readFileString(path.join(directory, 'package.json')).pipe(
      Effect.flatMap(Schema.decodeEffect(PackageJson)),
      Effect.mapError(() => new DeclarationsInvalid({ reason: `${directory}/package.json has no name` }))
    )
  })

const identityOf = (manifest: typeof PackageJson.Type): KitIdentity => ({
  name: manifest.name,
  version: manifest.version ?? '0.0.0'
})

/** Where Node resolution finds package `name` from `directory`, if anywhere. */
const installedPackage = (name: string, directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    for (let at = directory; ; at = path.dirname(at)) {
      const candidate = path.join(at, 'node_modules', name)

      if (yield* fs.exists(path.join(candidate, 'package.json'))) return yield* fs.realPath(candidate)

      if (path.dirname(at) === at) return undefined
    }
  })

type KitModule = { readonly directory: string; readonly module: string; readonly identity: KitIdentity }

/** Where a relative import from `file` lands, if it names a file. */
const importedFile = (file: string, specifier: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const target = path.resolve(path.dirname(file), specifier)

    for (const candidate of [target, `${target}.ts`, path.join(target, 'kitman.config.ts')])
      if (
        yield* fs.stat(candidate).pipe(
          Effect.map(info => info.type === 'File'),
          Effect.orElseSucceed(() => false)
        )
      )
        return candidate

    return undefined
  })

/** The directory of the nearest `package.json` above `file`. */
const packageDirectory = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    for (let at = path.dirname(file); ; at = path.dirname(at)) {
      if (yield* fs.exists(path.join(at, 'package.json')).pipe(Effect.orElseSucceed(() => false))) return at

      if (path.dirname(at) === at) return undefined
    }
  })

/**
 * Every module that may hold a Kit the Kit can extend: each installed dependency, direct or transitive, with a
 * `kitman.config.ts` (npm, git and workspace packages alike), and each module of another local package a Kit module
 * reaches by relative imports and re-exports, named by its own `package.json`. The bundle tells Kits from other values.
 */
const kitModules = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const found: KitModule[] = []
    const visited = new Set<string>()
    const packages = new Set([root])
    const known = (directory: string) => packages.has(directory)

    const visitPackage = (
      directory: string
    ): Effect.Effect<
      void,
      DeclarationsInvalid,
      FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
    > =>
      Effect.gen(function* () {
        for (const name of Object.keys((yield* readPackageJson(directory)).dependencies ?? {})) {
          const installed = yield* installedPackage(name, directory).pipe(Effect.orElseSucceed(() => undefined))
          const module = installed === undefined ? undefined : path.join(installed, 'kitman.config.ts')

          if (installed === undefined || module === undefined || known(installed)) continue

          if (!(yield* fs.exists(module).pipe(Effect.orElseSucceed(() => false)))) continue
          packages.add(installed)
          found.push({ directory: installed, module, identity: identityOf(yield* readPackageJson(installed)) })
          yield* visitPackage(installed)
          yield* visitImports(module)
        }
      })

    const visitImports = (
      file: string
    ): Effect.Effect<
      void,
      DeclarationsInvalid,
      FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
    > =>
      Effect.gen(function* () {
        if (visited.has(file)) return
        visited.add(file)

        // Transpiled, so imports erased with their types are not followed.
        const transpiled = yield* run('bun', ['build', '--no-bundle', file], root).pipe(
          Effect.map(result => (result.ok ? result.stdout : '')),
          Effect.orElseSucceed(() => '')
        )

        for (const [, specifier] of transpiled.matchAll(/\b(?:from|import)\s*"(\.{1,2}\/[^"]+)"/gu)) {
          const module = specifier === undefined ? undefined : yield* importedFile(file, specifier)

          if (module === undefined || visited.has(module)) continue
          const directory = yield* packageDirectory(module)

          if (directory !== undefined && directory !== root) {
            found.push({ directory, module, identity: identityOf(yield* readPackageJson(directory)) })

            if (!known(directory)) {
              packages.add(directory)
              yield* visitPackage(directory)
            }
          }

          yield* visitImports(module)
        }
      })

    yield* visitPackage(root)
    yield* visitImports(path.join(root, 'kitman.config.ts'))

    return found
  })

/**
 * The Steps the Kit in `root` defines itself: those whose module's nearest `package.json` is the Kit's, so a Step of a
 * Kit it extends, or of the SDK, is that Package's. A Step defined at no known place counts as the Kit's.
 */
const ownSteps = <Step extends { readonly definedAt?: string }>(root: string, steps: readonly Step[]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const rootPackage = yield* fs.realPath(root)

    return yield* Effect.filter(steps, step =>
      step.definedAt === undefined
        ? Effect.succeed(true)
        : fs.realPath(path.resolve(root, step.definedAt.replace(/:\d+:\d+$/u, '').replace(/^file:\/\//u, ''))).pipe(
            Effect.flatMap(packageDirectory),
            Effect.map(directory => directory === rootPackage),
            Effect.orElseSucceed(() => false)
          )
    )
  })

/** Imports the Kit's config and each Kit module by path, so the bundle knows every carried Kit's name and version. */
const buildEntry = (identity: KitIdentity, modules: readonly KitModule[]) =>
  [
    "import config from './kitman.config.ts'",
    "import { runKit } from '@kitman-sh/sdk/program'",
    ...modules.map((kit, index) => `import * as kit${index} from ${JSON.stringify(kit.module)}`),
    '',
    `runKit(config, ${JSON.stringify(identity)}, [${modules.map((kit, index) => `[kit${index}.default, ${JSON.stringify(kit.identity)}]`).join(', ')}])`,
    ''
  ].join('\n')

/** A refusal for the first declaration that still names `from`, a key a rename replaced with `to`. */
const renamedKey = (
  declarations: { readonly [key: string]: Schema.Json } | undefined,
  what: string,
  from: string,
  to: string
) => {
  const key = Object.keys(declarations ?? {}).find(key => Predicate.hasProperty(declarations?.[key], from))

  return key === undefined
    ? undefined
    : new DeclarationsInvalid({ reason: `${what} "${key}" names \`${from}\`, which is now \`${to}\`` })
}

type Named = { readonly kit: string; readonly what: KitOverride['what']; readonly name: string }

/** The Kit each name resolves to, first in priority order, and each entry it replaced; a Kit naming one twice is refused. */
const resolveNames = (names: readonly Named[]) => {
  const winners = new Map<string, string>()
  const overrides: KitOverride[] = []

  for (const named of names) {
    const key = `${named.what}\u0000${named.name}`
    const winner = winners.get(key)

    if (winner === undefined) winners.set(key, named.kit)
    else if (winner === named.kit)
      return new DeclarationsInvalid({ reason: `Kit ${named.kit} names ${named.what} ${named.name} twice` })
    else overrides.push({ what: named.what, name: named.name, winner, replaced: named.kit })
  }

  return { wins: (named: Named) => winners.get(`${named.what}\u0000${named.name}`) === named.kit, overrides }
}

/**
 * Builds the Kit in `directory` into one bundle carrying it and every Kit it extends, one setup archive per carried
 * Kit in priority order, and the declarations of the winning Loops and Agents; dependencies install with lifecycle
 * scripts off.
 */
export const buildKit = (
  directory: string,
  options: {
    /** The version the Kit is published at, in place of its `package.json` one. */
    readonly version?: string
    /** The Kitman release the Kit's SDK belongs to, when that SDK, run from a checkout, cannot tell. */
    readonly kitman?: string
  } = {}
): Effect.Effect<
  KitBuild,
  KitBuildError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = path.resolve(directory)
    const source = yield* provenance(root)
    const { kitman: kitmanRelease, ...published } = options
    const identity = { ...identityOf(yield* readPackageJson(root)), ...published }

    const installed = yield* run('bun', ['install', '--frozen-lockfile', '--ignore-scripts'], root).pipe(
      Effect.mapError(error => new DependencyInstallFailed({ reason: error.message }))
    )

    if (!installed.ok) return yield* new DependencyInstallFailed({ reason: failure(installed) })
    const sourceFiber = yield* Effect.forkChild(Effect.exit(readKitsSource(root)))
    const packages = yield* kitModules(root)

    // The entry sits in the Kit so the SDK it imports is the Kit's own, and is unique as builds of a Kit can overlap.
    const id = yield* SecureRandom.SecureRandom.pipe(
      Effect.flatMap(random => random.uuidV4()),
      Effect.provide(SecureRandom.layerWebCrypto)
    )

    const entryName = `.kitman-build-entry-${id}.ts`
    const entry = path.join(root, entryName)

    yield* Effect.acquireRelease(fs.writeFileString(entry, buildEntry(identity, packages)), () =>
      Effect.ignore(fs.remove(entry))
    )

    const out = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-kit-' })
    const bundleFile = path.join(out, 'bundle.js')

    const bundled = yield* run('bun', ['build', entry, '--target=bun', '--format=esm', '--outfile', bundleFile], root)

    if (!bundled.ok)
      return yield* failure(bundled).includes('"defineConfig"')
        ? new DeclarationsInvalid({
            reason: 'defineConfig is now defineKit; import defineKit from @kitman-sh/sdk/loop'
          })
        : new BundleFailed({ reason: failure(bundled) })

    const described = yield* run('bun', [bundleFile, describeFlag], out)

    if (!described.ok) return yield* new BundleFailed({ reason: `the bundle does not load: ${failure(described)}` })

    const result = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.toCodecJson(Described)))(
      described.stdout
    ).pipe(
      Effect.mapError(error => new BundleFailed({ reason: `the bundle described itself wrongly: ${error.message}` }))
    )

    if (Predicate.isTagged(result, 'Refused')) return yield* result.error
    const [own] = result.kits

    if (own === undefined) return yield* new BundleFailed({ reason: 'the bundle described no Kit' })

    const renamed =
      renamedKey(own.schedules, 'Schedule', 'project', 'team') ??
      renamedKey(own.schedules, 'Schedule', 'codebase', 'team')

    if (renamed !== undefined) return yield* renamed

    const directories = new Map([
      [`${identity.name}@${identity.version}`, root],
      ...packages.map(kit => [`${kit.identity.name}@${kit.identity.version}`, kit.directory] as const)
    ])

    const kits = yield* Effect.forEach(result.kits, kit =>
      Effect.gen(function* () {
        const at = directories.get(`${kit.name}@${kit.version}`) ?? root

        const invalid = (error: { readonly message: string }) =>
          new DeclarationsInvalid({ reason: `Kit ${kit.name}: ${error.message}` })

        const agents = yield* Schema.decodeUnknownEffect(ConfigAgents)(kit.agents).pipe(Effect.mapError(invalid))

        return { ...kit, directory: at, agents: yield* readAgents(at, agents), setup: kit.setup ?? {} }
      })
    )

    const steps = yield* ownSteps(root, result.steps ?? [])
    const twice = stepDefinedTwice(steps)

    if (twice !== undefined) return yield* twice

    const named = kits.flatMap((kit): Named[] => [
      ...kit.loops.map(loop => ({ kit: kit.name, what: 'Loop' as const, name: loop.id })),
      ...Object.keys(kit.agents).map(agent => ({ kit: kit.name, what: 'Agent' as const, name: agent })),
      ...(kit.setup.skills ?? []).map(skill => ({ kit: kit.name, what: 'skill' as const, name: skill.name })),
      ...(kit.setup.plugins ?? []).map(plugin => ({ kit: kit.name, what: 'plugin' as const, name: plugin.name })),
      ...(kit.setup.mcpServers ?? []).map(server => ({ kit: kit.name, what: 'MCP server' as const, name: server.name }))
    ])

    const kitman = named.find(entry => entry.what === 'MCP server' && entry.name === kitmanMcpServer)

    if (kitman !== undefined)
      return yield* new DeclarationsInvalid({
        reason: `Kit ${kitman.kit} declares an MCP server named ${kitmanMcpServer}, which Kitman provides`
      })

    const names = resolveNames(named)

    if (Predicate.isTagged(names, 'DeclarationsInvalid')) return yield* names

    const winning = kits.map(kit => ({
      ...kit,
      loops: kit.loops.filter(loop => names.wins({ kit: kit.name, what: 'Loop', name: loop.id })),
      agents: Object.fromEntries(
        Object.entries(kit.agents).filter(([agent]) => names.wins({ kit: kit.name, what: 'Agent', name: agent }))
      )
    }))

    const checkouts: Checkouts = new Map()
    yield* prefetchGitCheckouts(kits, checkouts)
    const archives = yield* Effect.forEach(kits, kit => setupArchive(kit.directory, kit.name, kit.setup, checkouts))

    const carried: CarriedKit[] = winning.map((kit, index) => ({
      name: kit.name,
      version: kit.version,
      setup: archives[index]?.digest ?? '',
      loops: kit.loops.map(loop => loop.id),
      agents: Object.keys(kit.agents)
    }))

    const { outlines, freeText } = yield* Effect.flatMap(Fiber.join(sourceFiber), exit => exit)
    const [compared] = freeText

    if (compared !== undefined) return yield* new FreeTextCompared(compared)

    const readOf = (kit: (typeof winning)[number], index: number) =>
      index === 0
        ? outlines[0]
        : outlines.find(found => found.kit === kit.name && (found.version ?? '0.0.0') === kit.version)

    /** Where the Kit that names `kit` in an `extends` the reader could not follow writes it. */
    const unreadExtends = (kit: (typeof winning)[number]) =>
      winning
        .map(readOf)
        .find(
          (read, index) =>
            read?.extendsUnread === true &&
            winning[index]?.extends?.some(named => named.name === kit.name && named.version === kit.version) === true
        )?.extendsAt

    const loops = winning.flatMap((kit, index) => {
      const read = readOf(kit, index)

      return kit.loops.map(loop => ({
        ...loop,
        ...(loop.requires === undefined || kitmanRelease === undefined
          ? undefined
          : { requires: { kitman: kitmanRelease, ...loop.requires } }),
        outline: read?.loops.get(loop.id) ?? [
          {
            kind: 'runtime' as const,
            label: `the run of ${loop.id}, which ${kit.name}'s config does not list plainly`,
            at:
              read?.at ??
              unreadExtends(kit) ??
              (outlines.find(found => found.extendsUnread) ?? outlines[0])?.extendsAt ??
              'kitman.config.ts'
          }
        ]
      }))
    })

    for (const loop of loops) {
      const undeclared = undeclaredAgent(loop.id, loop.outline, loop.agents)

      if (undeclared !== undefined) return yield* undeclared
    }

    const declarations = yield* Schema.decodeUnknownEffect(KitDeclarations)({
      loops,
      ...(steps.length === 0
        ? undefined
        : { steps: steps.map(({ name, payload, success, error }) => ({ name, payload, success, error })) }),
      agents: Object.assign({}, ...winning.map(kit => kit.agents)),
      ...(own.schedules === undefined ? undefined : { schedules: own.schedules }),
      carried
    }).pipe(Effect.mapError(error => new DeclarationsInvalid({ reason: error.message })))

    // Bun names each module in the bundle, so the entry gets one name and an unchanged Kit keeps its digest.
    const bundle = yield* fs.readFileString(bundleFile).pipe(
      Effect.map(text => new TextEncoder().encode(text.replaceAll(entryName, '.kitman-build-entry.ts'))),
      Effect.mapError(error => new BundleFailed({ reason: error.message }))
    )

    return {
      ...identity,
      bundle,
      digest: digestSha256(bundle, 'hex'),
      declarations,
      setupArchives: archives,
      protocolVersion: RunnerRpcProtocolVersion,
      provenance: source,
      overrides: names.overrides
    }
  }).pipe(
    Effect.scoped,
    Effect.catchTags({
      PlatformError: error => Effect.fail(new BundleFailed({ reason: error.message }))
    })
  )

/** Writes a built Kit into `out` and names its files in `directory`'s package.json `kitman` field, for `npm publish`. */
export const writeKit = (directory: string, built: KitBuild, out: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const inKit = (file: string) => path.relative(directory, path.join(out, file))
    const setup: Record<string, string> = {}

    yield* fs.makeDirectory(path.join(out, 'setup'), { recursive: true })
    yield* fs.writeFile(path.join(out, 'bundle.js'), built.bundle)
    yield* fs.writeFileString(path.join(out, 'declarations.json'), encodeJsonStringSync(built.declarations))

    for (const { digest, archive } of built.setupArchives) {
      yield* fs.writeFile(path.join(out, 'setup', `${digest}.json`), archive)
      setup[digest] = inKit(`setup/${digest}.json`)
    }

    const manifestPath = path.join(directory, 'package.json')

    const manifest = yield* fs
      .readFileString(manifestPath)
      .pipe(Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)))))

    const kitman: KitManifest = {
      bundle: inKit('bundle.js'),
      digest: built.digest,
      protocolVersion: built.protocolVersion,
      declarations: inKit('declarations.json'),
      setup
    }

    yield* fs.writeFileString(manifestPath, `${yield* encodePrettyJsonString({ ...manifest, kitman })}\n`)
  })
