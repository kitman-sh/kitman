import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import * as SchemaIssue from 'effect/SchemaIssue'
import type { ChildProcessSpawner } from 'effect/process'
import { isRelativeSpecifier, locateInCheckout, readInCheckout, resolveInCheckout, staysInside } from './checkout'
import { RepositoryConfigInvalid } from './errors'
import { importRefused, repositorySdkModule, runInSandbox, type GuestModule } from './sandbox'
import {
  anchorCommand,
  anchorDeployCommand,
  anchorExtendedPaths,
  extendsCache,
  fetchExtended,
  isMovable,
  locateConfig,
  parseExtendsEntry,
  rejectPresetPaths,
  repositoryKeyPath,
  resolveExtended,
  type ResolvedRepositoryConfig
} from './extends'
import {
  RepositoryConfigFile,
  RepositoryProfile,
  undefinedCommandAccess,
  type RepositoryCommand,
  type RepositoryDeployCommand
} from './schema'
import { scanImports, scriptLanguages, transpile } from './transpile'

export { configDeclaration, findRepositoryConfig, repositoryConfigFile } from './discover'

export { RepositoryConfigInvalid } from './errors'

export { repositoryKeyPath, type RepositoryProfileSources, type ResolvedRepositoryConfig } from './extends'

export { ExtendsFetchTries } from './extends'

export { EvaluationTime, repositorySdkModule } from './sandbox'

export {
  networkEntryKey,
  profilePlatform,
  repositoryAccessKey,
  RepositoryProfile,
  type RepositoryNetworkEntry
} from './schema'

const moduleLimit = 256

const JsonString = Schema.fromJsonString(Schema.String)

const sourceLimitCharacters = 4 * 1024 * 1024

/**
 * The config at `entry` and every file it imports, read from the checkout and transpiled here, by id. Only the SDK
 * module and relative files inside the checkout may be imported, and only by a static import.
 */
const loadModules = (checkout: string, entry: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const idOf = (real: string) => `./${path.relative(checkout, real).split(path.sep).join('/')}`
    const modules = new Map<string, GuestModule>()
    const pending = [entry]
    let characters = 0

    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      const real = next
      const id = idOf(real)

      if (modules.has(id)) continue

      if (modules.size === moduleLimit) return yield* Effect.fail(`it imports more than ${moduleLimit} files`)

      const text = yield* readInCheckout(checkout, real)

      characters += text.length

      if (characters > sourceLimitCharacters)
        return yield* Effect.fail(`its files hold more than ${sourceLimitCharacters} characters`)

      const extension = path.extname(real)

      if (extension === '.json') {
        yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(text).pipe(
          Effect.mapError(() => `${id} is not JSON`)
        )

        const literal = yield* Schema.encodeEffect(JsonString)(text).pipe(Effect.mapError(() => `${id} is not JSON`))

        modules.set(id, { source: `export default JSON.parse(${literal});\n`, imports: new Map() })
        continue
      }

      const language = scriptLanguages.get(extension)

      if (language === undefined)
        return yield* Effect.fail(`it imports ${id}, which is not TypeScript, JavaScript or JSON`)

      const source = yield* transpile(id, text, language)
      const scanned = yield* scanImports(id, text, language)
      const unsupported = scanned.find(scan => scan.kind !== 'import-statement')

      if (unsupported !== undefined)
        return yield* Effect.fail(
          `${id} imports ${unsupported.path} with ${unsupported.kind === 'dynamic-import' ? 'import()' : 'require()'}; a repository config may use only static imports`
        )

      const imports = new Map<string, string>()

      for (const { path: specifier } of scanned) {
        if (specifier === repositorySdkModule) {
          imports.set(specifier, specifier)
          continue
        }

        if (!isRelativeSpecifier(specifier)) return yield* Effect.fail(importRefused(specifier))

        const target = yield* resolveInCheckout(checkout, real, specifier)

        imports.set(specifier, idOf(target))
        pending.push(target)
      }

      modules.set(id, { source, imports })
    }

    return { modules, entry: idOf(entry) }
  })

/** The guest's encoding of a plain value, which keeps an own key whose value is undefined, and `__proto__` as a key. */
type Encoded =
  | string
  | number
  | boolean
  | null
  | readonly ['u']
  | readonly ['a', ReadonlyArray<Encoded>]
  | readonly ['o', ReadonlyArray<readonly [string, Encoded]>]

const Encoded: Schema.Codec<Encoded> = Schema.Union([
  Schema.String,
  Schema.Finite,
  Schema.Boolean,
  Schema.Null,
  Schema.Tuple([Schema.Literal('u')]),
  Schema.Tuple([Schema.Literal('a'), Schema.Array(Schema.suspend(() => Encoded))]),
  Schema.Tuple([Schema.Literal('o'), Schema.Array(Schema.Tuple([Schema.String, Schema.suspend(() => Encoded)]))])
])

const Outcome = Schema.fromJsonString(
  Schema.Union([Schema.Struct({ value: Encoded }), Schema.Struct({ refused: Schema.String })])
)

type Plain = string | number | boolean | null | undefined | ReadonlyArray<Plain> | { readonly [key: string]: Plain }

const plainOf = (node: Encoded): Plain => {
  if (!Array.isArray(node)) return node

  if (node[0] === 'u') return undefined

  if (node[0] === 'a') return node[1].map(plainOf)

  const value: { [key: string]: Plain } = {}

  for (const [key, item] of node[1])
    Object.defineProperty(value, key, { value: plainOf(item), enumerable: true, writable: true, configurable: true })

  return value
}

const evaluatedValue = (text: string) =>
  Schema.decodeEffect(Outcome)(text).pipe(
    Effect.mapError(() => 'it does not evaluate to a readable value'),
    Effect.flatMap(outcome =>
      'refused' in outcome ? Effect.fail(outcome.refused) : Effect.succeed(plainOf(outcome.value))
    )
  )

const issueFormatter = SchemaIssue.makeFormatterStandardSchemaV1()

/** What a value that does not decode gets wrong, each naming its key path. */
export const refusals = (error: Schema.SchemaError) => [
  ...new Set(
    issueFormatter(error.issue).issues.map(issue => {
      const at = repositoryKeyPath(
        (issue.path ?? []).map(segment => (Predicate.isPropertyKey(segment) ? segment : segment.key))
      )

      const message = issue.message === 'Expected no excess property' ? 'is not a key Kitman knows' : issue.message

      return at === '' ? message : `${at}: ${message}`
    })
  )
]

/** The config at `entry`, a real path in the source whose real root is `root`, as it is written. */
const evaluateFile = (root: string, entry: string) =>
  Effect.gen(function* () {
    const loaded = yield* loadModules(root, entry)
    const outcome = yield* runInSandbox(loaded.modules, loaded.entry)

    if ('refused' in outcome) return yield* Effect.fail(outcome.refused)

    const value = yield* evaluatedValue(outcome.evaluated)

    return yield* Schema.decodeUnknownEffect(RepositoryConfigFile)(value, {
      onExcessProperty: 'error',
      errors: 'all'
    }).pipe(Effect.mapError(error => refusals(error).join('; ')))
  })

/** A config file in a source, and how an error or a cycle names it. */
type Located = {
  readonly root: string
  readonly file: string
  /** The extends entry that fetched the source, or undefined in the checkout. */
  readonly source: string | undefined
  readonly label: string
}

/** The config a relative `entry` of the config at `located` extends. */
const locateRelative = (located: Located, entry: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const file = yield* locateConfig(located.root, path.resolve(path.dirname(located.file), entry), entry)
    const relative = path.relative(located.root, file).split(path.sep).join('/')

    return {
      root: located.root,
      file,
      source: located.source,
      label: located.source === undefined ? relative : `${located.source} ${relative}`
    } satisfies Located
  })

const requireNoCycle = (visited: readonly Located[], next: Located) => {
  const first = visited.findIndex(earlier => earlier.file === next.file)

  return first === -1
    ? Effect.void
    : Effect.fail(`extends forms a cycle: ${[...visited.slice(first), next].map(each => each.label).join(' → ')}`)
}

/** The config at `located` merged over everything it extends, each evaluated as the repository's own file is. */
const resolveConfig = (
  cache: string,
  located: Located,
  consumerDir: string,
  chain: readonly Located[]
): Effect.Effect<
  ResolvedRepositoryConfig,
  string,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> =>
  Effect.gen(function* () {
    const path = yield* Path.Path

    const evaluated = yield* evaluateFile(located.root, located.file).pipe(
      Effect.mapError(reason => (chain.length === 0 ? reason : `${located.label}: ${reason}`))
    )

    const own = yield* (
      located.source !== undefined
        ? rejectPresetPaths(evaluated)
        : chain.length === 0
          ? Effect.succeed(evaluated)
          : anchorExtendedPaths(evaluated, {
              checkout: located.root,
              declaringDir: path.dirname(located.file),
              consumerDir
            })
    ).pipe(Effect.mapError(reason => (chain.length === 0 ? reason : `${located.label}: ${reason}`)))

    const extended: ResolvedRepositoryConfig[] = []

    for (const entry of own.extends ?? []) {
      const source = yield* parseExtendsEntry(entry)

      const next: Located =
        source.kind === 'relative'
          ? yield* locateRelative(located, entry)
          : yield* Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem

              const root = yield* fetchExtended(cache, entry, source).pipe(
                Effect.flatMap(directory => fs.realPath(directory).pipe(Effect.mapError(error => error.message)))
              )

              const file = yield* locateConfig(
                root,
                path.resolve(root, source.kind === 'git' ? source.path : '.'),
                entry
              )

              return { root, file, source: entry, label: entry }
            })

      const visited = [...chain, located]

      yield* requireNoCycle(visited, next)

      extended.push(yield* resolveConfig(cache, next, consumerDir, visited))
    }

    return resolveExtended(own, located.label, extended)
  })

/** The real paths of a checkout's root and of the config at `file` in it. */
const openCheckout = (root: string, file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const fail = (reason: string) => new RepositoryConfigInvalid({ file, reason })
    const checkout = yield* fs.realPath(root).pipe(Effect.mapError(error => fail(error.message)))

    const entry = yield* locateInCheckout(checkout, path.resolve(checkout, file)).pipe(
      Effect.flatMap(
        Option.match({ onNone: () => Effect.fail(`${file} does not exist`), onSome: real => Effect.succeed(real) })
      ),
      Effect.mapError(fail)
    )

    return { checkout, entry }
  })

/**
 * The Repository Profile that `file`, a path in the checkout at `root`, resolves to with what it extends, and the
 * config each of its entries comes from. The
 * checkout's files are read here, and an extended npm package or git source is fetched once into the cache; each config
 * runs in a sandbox without the network, the environment or the checkout, so it needs neither Node nor the
 * repository's dependencies.
 */
export const resolveRepositoryConfig = (root: string, file: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const fail = (reason: string) => new RepositoryConfigInvalid({ file, reason })
    const { checkout, entry } = yield* openCheckout(root, file)
    const cache = yield* extendsCache.pipe(Effect.mapError(fail))

    const resolved = yield* resolveConfig(
      cache,
      { root: checkout, file: entry, source: undefined, label: path.relative(checkout, entry) },
      path.dirname(entry),
      []
    ).pipe(Effect.mapError(fail))

    const undefinedAccess = undefinedCommandAccess(resolved.profile)

    if (undefinedAccess !== undefined) return yield* fail(undefinedAccess)

    const dockerfile = resolved.profile.sandbox?.dockerfile

    if (
      dockerfile !== undefined &&
      !staysInside(path, path.relative(checkout, path.resolve(path.dirname(entry), dockerfile)))
    )
      return yield* fail(`sandbox.dockerfile: ${dockerfile} leads outside the checkout`)

    yield* Schema.decodeEffect(RepositoryProfile)(resolved.profile, { errors: 'all' }).pipe(
      Effect.mapError(error => fail(refusals(error).join('; ')))
    )

    return resolved
  }).pipe(Effect.scoped)

/** Where a config's `deploy` command comes from: a config of the checkout, or an entry it extends from `elsewhere`. */
type DeployDeclaration = { readonly command: RepositoryDeployCommand } | { readonly elsewhere: string }

/**
 * Where the `deploy` command of the config at `located` comes from, as `resolveConfig` merges it. It reads every config
 * of the checkout that one extends, and none from elsewhere, whose pinned entry says what it is.
 */
const deployDeclaration = (
  located: Located,
  consumerDir: string,
  chain: readonly Located[]
): Effect.Effect<DeployDeclaration | undefined, string, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path

    const own = yield* evaluateFile(located.root, located.file).pipe(
      Effect.mapError(reason => (chain.length === 0 ? reason : `${located.label}: ${reason}`))
    )

    const visited = [...chain, located]

    const inherited = yield* Effect.forEach(own.extends ?? [], entry =>
      Effect.gen(function* () {
        const source = yield* parseExtendsEntry(entry)

        if (isMovable(source))
          return yield* Effect.fail(`it extends ${entry}, a tag, which can move; pin it to a commit`)

        if (source.kind !== 'relative') return { elsewhere: entry }
        const next = yield* locateRelative(located, entry)

        yield* requireNoCycle(visited, next)

        return yield* deployDeclaration(next, consumerDir, visited)
      })
    )

    if (own.commands?.deploy === undefined) return inherited.find(declaration => declaration !== undefined)

    const command =
      chain.length === 0
        ? own.commands.deploy
        : yield* anchorDeployCommand(own.commands.deploy, {
            checkout: located.root,
            declaringDir: path.dirname(located.file),
            consumerDir
          }).pipe(Effect.mapError(reason => `${located.label}: ${reason}`))

    return { command }
  })

/**
 * The deploy files the config at `file`, a path in the checkout at `root`, lists for its `deploy` command, and the
 * `directory` it runs in when it names one, both from the config's own directory. It fails when what the command is, or does, depends on what is outside the checkout and not pinned, or not read here.
 */
export const listedDeployFiles = (root: string, file: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const { checkout, entry } = yield* openCheckout(root, file)
    const fail = (reason: string) => new RepositoryConfigInvalid({ file, reason })

    const declared = yield* deployDeclaration(
      { root: checkout, file: entry, source: undefined, label: path.relative(checkout, entry) },
      path.dirname(entry),
      []
    ).pipe(Effect.mapError(fail))

    if (declared === undefined) return { files: [] }

    if ('elsewhere' in declared)
      return yield* fail(
        `its deploy command may come from ${declared.elsewhere}, which Kitman does not read here; declare commands.deploy in this repository`
      )

    if (Predicate.isString(declared.command)) return { files: [] }
    const { directory, files = [] } = declared.command

    return { files, ...(directory === undefined ? undefined : { directory }) }
  })

/** Where a config's `release` command comes from: a config of the checkout, or an entry it extends from `elsewhere`. */
type ReleaseDeclaration = { readonly command: RepositoryCommand } | { readonly elsewhere: string }

/**
 * Where the `release` command of the config at `located` comes from, as `resolveConfig` merges it. It reads every
 * config of the checkout that one extends, and none from elsewhere, whose pinned entry says what it is.
 */
const releaseDeclaration = (
  located: Located,
  consumerDir: string,
  chain: readonly Located[]
): Effect.Effect<ReleaseDeclaration | undefined, string, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path

    const own = yield* evaluateFile(located.root, located.file).pipe(
      Effect.mapError(reason => (chain.length === 0 ? reason : `${located.label}: ${reason}`))
    )

    const visited = [...chain, located]

    const inherited = yield* Effect.forEach(own.extends ?? [], entry =>
      Effect.gen(function* () {
        const source = yield* parseExtendsEntry(entry)

        if (isMovable(source))
          return yield* Effect.fail(`it extends ${entry}, a tag, which can move; pin it to a commit`)

        if (source.kind !== 'relative') return { elsewhere: entry }
        const next = yield* locateRelative(located, entry)

        yield* requireNoCycle(visited, next)

        return yield* releaseDeclaration(next, consumerDir, visited)
      })
    )

    if (own.commands?.release === undefined) return inherited.find(declaration => declaration !== undefined)

    const command =
      chain.length === 0
        ? own.commands.release
        : yield* anchorCommand(own.commands.release, 'release', {
            checkout: located.root,
            declaringDir: path.dirname(located.file),
            consumerDir
          }).pipe(Effect.mapError(reason => `${located.label}: ${reason}`))

    return { command }
  })

/**
 * The `commands.release` command the config at `file`, a path in the checkout at `root`, declares (including through
 * relative `extends`). Returns `undefined` when no `commands.release` is declared, and fails when it may come from a
 * source outside the checkout that is not read here.
 */
export const declaredReleaseCommand = (root: string, file: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const { checkout, entry } = yield* openCheckout(root, file)
    const fail = (reason: string) => new RepositoryConfigInvalid({ file, reason })

    const declared = yield* releaseDeclaration(
      { root: checkout, file: entry, source: undefined, label: path.relative(checkout, entry) },
      path.dirname(entry),
      []
    ).pipe(Effect.mapError(fail))

    if (declared === undefined) return undefined

    if ('elsewhere' in declared)
      return yield* fail(
        `its release command may come from ${declared.elsewhere}, which Kitman does not read here; declare commands.release in this repository`
      )

    return Predicate.isString(declared.command)
      ? { command: declared.command }
      : {
          command: declared.command.command,
          ...(declared.command.directory === undefined ? undefined : { directory: declared.command.directory })
        }
  })

const resolveRelativeConfig = (
  located: Located,
  chain: readonly Located[]
): Effect.Effect<ResolvedRepositoryConfig, string, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const own = yield* evaluateFile(located.root, located.file).pipe(
      Effect.mapError(reason => (chain.length === 0 ? reason : `${located.label}: ${reason}`))
    )

    const extended: ResolvedRepositoryConfig[] = []

    for (const entry of own.extends ?? []) {
      const source = yield* parseExtendsEntry(entry)

      if (source.kind !== 'relative') continue
      const next = yield* locateRelative(located, entry)
      const visited = [...chain, located]

      yield* requireNoCycle(visited, next)

      extended.push(yield* resolveRelativeConfig(next, visited))
    }

    return resolveExtended(own, located.label, extended)
  })

/**
 * The Surface names declared by the config at `file` in `root`, merging relative `extends` (including `false`
 * removals) without fetching npm or git presets. Only needs `FileSystem` and `Path`.
 */
export const declaredSurfaceNames = (root: string, file: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const { checkout, entry } = yield* openCheckout(root, file)
    const fail = (reason: string) => new RepositoryConfigInvalid({ file, reason })

    const resolved = yield* resolveRelativeConfig(
      { root: checkout, file: entry, source: undefined, label: path.relative(checkout, entry) },
      []
    ).pipe(Effect.mapError(fail))

    return Object.keys(resolved.profile.surfaces ?? {})
  })

/** The Repository Profile that `file`, a path in the checkout at `root`, resolves to, as `resolveRepositoryConfig`. */
export const evaluateRepositoryConfig = (root: string, file: string) =>
  Effect.map(resolveRepositoryConfig(root, file), resolved => resolved.profile)
