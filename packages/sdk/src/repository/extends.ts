import { digestSha256 } from '@kitman/core/crypto'
import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Predicate from 'effect/Predicate'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import {
  DeclarationsInvalid,
  fetchGit,
  fetchNpm,
  GitSourceLocation,
  readTree,
  run,
  SourceFetchFailed
} from '../build/fetch'
import { isRelativeSpecifier, locateInCheckout, staysInside } from './checkout'
import { repositoryConfigFile } from './discover'
import {
  networkEntryKey,
  repositoryAccessKey,
  type RepositoryAccess,
  type RepositoryCheck,
  type RepositoryCommand,
  type RepositoryCommands,
  type RepositoryConfigFile,
  type RepositoryDeployCommand,
  type RepositoryNetworkEntry,
  type RepositoryProfile,
  type RepositorySandbox
} from './schema'

/** Where an extends entry's files come from: the repository's checkout, or a fetched npm package or git source. */
export type ExtendsEntry =
  | { readonly kind: 'relative'; readonly path: string }
  | { readonly kind: 'npm'; readonly name: string; readonly version: string }
  | { readonly kind: 'git'; readonly url: string; readonly ref: string; readonly path: string }

const exactVersion = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u

const packageName = /^(?:@[a-z0-9][\w.~-]*\/)?[a-z0-9][\w.~-]*$/u

const commit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u

const forges = { github: 'https://github.com', gitlab: 'https://gitlab.com' } as const

/** Whether an entry names a git tag, which can be moved to other files. */
export const isMovable = (source: ExtendsEntry) => source.kind === 'git' && !commit.test(source.ref)

const segmentsOf = (path: string) => path.split('/').filter(segment => segment !== '')

const isSafeSegment = (segment: string) => segment !== '.' && segment !== '..'

/**
 * The source an extends entry names, or why it is refused: an npm package at an exact version, a `github:` or
 * `gitlab:` source at a tag or commit, or a relative path. A git source's repository is its first two segments, or
 * everything before `//` for a nested GitLab group; the rest is a path in it.
 */
export const parseExtendsEntry = (entry: string): Effect.Effect<ExtendsEntry, string> => {
  if (isRelativeSpecifier(entry)) return Effect.succeed({ kind: 'relative', path: entry })

  const git = /^(github|gitlab):([^#]*)(?:#(.*))?$/u.exec(entry)

  if (git !== null) {
    const [, forge, location = '', ref] = git
    const nested = location.indexOf('//')
    const all = segmentsOf(nested === -1 ? location : location.slice(0, nested))
    const repository = nested === -1 ? all.slice(0, 2) : all

    const path = [
      ...(nested === -1 ? all.slice(2) : []),
      ...segmentsOf(nested === -1 ? '' : location.slice(nested + 2))
    ]

    if (repository.length < 2 || ![...repository, ...path].every(isSafeSegment))
      return Effect.fail(`extends entry ${entry} names no repository; write ${forge}:owner/repository/path#tag`)

    if (ref === undefined || ref === '')
      return Effect.fail(`extends entry ${entry} names no tag or commit; pin it with #tag or #commit, never a branch`)

    return Effect.succeed({
      kind: 'git',
      url: `${forge === 'gitlab' ? forges.gitlab : forges.github}/${repository.join('/')}.git`,
      ref,
      path: path.join('/')
    })
  }

  const at = entry.lastIndexOf('@')
  const name = at > 0 ? entry.slice(0, at) : entry
  const version = at > 0 ? entry.slice(at + 1) : ''

  if (!packageName.test(name))
    return Effect.fail(`extends entry ${entry} is not an npm package, a github: or gitlab: source, or a relative path`)

  if (!exactVersion.test(version))
    return Effect.fail(
      `extends entry ${entry} does not pin an exact version, so a new release would change the repository's gate without a merge; write ${name}@1.2.3`
    )

  return Effect.succeed({ kind: 'npm', name, version })
}

/** The digest of a source's files, by their paths and contents. */
const treeDigest = (files: Readonly<Record<string, Uint8Array>>) =>
  digestSha256(
    Object.keys(files)
      .toSorted()
      .map(file => `${file}\0${digestSha256(files[file] ?? new Uint8Array(), 'hex')}\n`),
    'hex'
  )

/**
 * The extends cache: under XDG_CACHE_HOME or HOME, or else a directory removed when the scope closes, so that what one
 * evaluation fetches lives until it ends.
 */
export const extendsCache = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const cacheHome = yield* Config.String('XDG_CACHE_HOME').pipe(Config.withDefault(''))
  const home = yield* Config.String('HOME').pipe(Config.withDefault(''))
  const base = cacheHome === '' ? (home === '' ? undefined : path.join(home, '.cache')) : cacheHome

  if (base !== undefined) return path.join(base, 'kitman', 'extends')

  return yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-extends-' })
}).pipe(Effect.mapError(error => `the extends cache cannot be found: ${error.message}`))

/**
 * A tag of the git source, after checking that `ref` names one: a branch moves, so it would change the repository's
 * gate without a merge.
 */
const tagOf = (entry: string, url: string, ref: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const located = (yield* GitSourceLocation)({ url, ref })
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-ls-remote-' }).pipe(Effect.orDie)

    const listed = yield* run('git', ['ls-remote', '--tags', '--heads', '--', located.url], directory).pipe(
      Effect.mapError(error => `extends entry ${entry} does not fetch: ${error.message}`)
    )

    if (!listed.ok) return yield* Effect.fail(`extends entry ${entry} does not fetch: ${listed.stderr.trim()}`)

    const refs = new Set(listed.stdout.split('\n').map(line => line.split('\t')[1]?.replace(/\^\{\}$/u, '')))

    if (refs.has(`refs/tags/${ref}`)) return `refs/tags/${ref}`

    return yield* Effect.fail(
      refs.has(`refs/heads/${ref}`)
        ? `extends entry ${entry} names the branch ${ref}, which moves and would change the repository's gate without a merge; pin a tag or a commit`
        : `extends entry ${entry} names no tag ${ref}; pin a tag or a full commit sha`
    )
  })

const isSourceFetchFailed = Schema.is(SourceFetchFailed)

const isDeclarationsInvalid = Schema.is(DeclarationsInvalid)

const reasonOf = (error: { readonly message: string }) =>
  isSourceFetchFailed(error) || isDeclarationsInvalid(error) ? error.reason : error.message

const fetchEntry = (entry: string, source: Exclude<ExtendsEntry, { kind: 'relative' }>) =>
  Effect.gen(function* () {
    const what = `extends entry ${entry}`

    if (source.kind === 'npm') return yield* fetchNpm(source.name, source.version, what).pipe(Effect.mapError(reasonOf))

    const ref = commit.test(source.ref) ? source.ref : yield* tagOf(entry, source.url, source.ref)

    return yield* fetchGit({ url: source.url, ref }, what).pipe(Effect.mapError(reasonOf))
  })

/** How often an extends entry is fetched before it counts as one that does not fetch. */
export const ExtendsFetchTries = Context.Reference<number>('@kitman-sh/sdk/repository/ExtendsFetchTries', {
  defaultValue: () => 1
})

const betweenFetchTries = '1 second'

/**
 * The directory in `cache` holding a fetched source's files, from the cache when it holds the pin's digest. A pin is
 * fetched once per cache, so a tag moved later changes nothing a cache already holds, but an empty cache fetches the
 * tag where it is then.
 */
export const fetchExtended = (cache: string, entry: string, source: Exclude<ExtendsEntry, { kind: 'relative' }>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const pin = source.kind === 'npm' ? `npm:${source.name}@${source.version}` : `git:${source.url}#${source.ref}`
    const unwritable = (error: { readonly message: string }) => `the extends cache cannot be written: ${error.message}`

    const pinFile = path.join(cache, 'pins', `${digestSha256(pin, 'hex')}`)
    const cachedDigest = yield* fs.readFileString(pinFile).pipe(Effect.option)

    const holds = (directory: string, digest: string) =>
      readTree(directory, entry, true).pipe(
        Effect.map(files => treeDigest(files) === digest),
        Effect.orElseSucceed(() => false)
      )

    if (Option.isSome(cachedDigest)) {
      const directory = path.join(cache, 'trees', cachedDigest.value.trim())

      if (yield* holds(directory, cachedDigest.value.trim())) return directory
    }

    const tries = yield* ExtendsFetchTries

    const fetched = yield* fetchEntry(entry, source).pipe(
      Effect.retry({ schedule: Schedule.spaced(betweenFetchTries), times: tries - 1 })
    )

    const files = yield* readTree(fetched, entry, true).pipe(Effect.mapError(reasonOf))
    const digest = treeDigest(files)
    const directory = path.join(cache, 'trees', digest)

    yield* Effect.gen(function* () {
      yield* fs.makeDirectory(path.join(cache, 'pins'), { recursive: true })
      yield* fs.makeDirectory(path.join(cache, 'trees'), { recursive: true })

      const staging = yield* fs.makeTempDirectory({ directory: path.join(cache, 'trees'), prefix: '.staging-' })

      for (const [file, bytes] of Object.entries(files)) {
        yield* fs.makeDirectory(path.dirname(path.join(staging, file)), { recursive: true })
        yield* fs.writeFile(path.join(staging, file), bytes)
      }

      // Another evaluation may be reading a tree already in place, so one that holds the digest is kept.
      const placed = yield* fs.rename(staging, directory).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false)
      )

      if (!placed) {
        if (yield* holds(directory, digest)) yield* fs.remove(staging, { recursive: true })
        else {
          yield* fs.remove(directory, { recursive: true, force: true })
          yield* fs.rename(staging, directory)
        }
      }

      const pinStaging = yield* fs.makeTempFile({ directory: path.join(cache, 'pins'), prefix: '.staging-' })

      yield* fs.writeFileString(pinStaging, digest)
      yield* fs.rename(pinStaging, pinFile)
    }).pipe(Effect.mapError(unwritable))

    return directory
  }).pipe(Effect.scoped)

/**
 * The config file `target` names in the source whose real root is `root`: the file itself, or the
 * `kitman.config.ts` in the directory it names.
 */
export const locateConfig = (root: string, target: string, shown: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path

    const candidates =
      path.relative(root, target) === ''
        ? [path.join(target, repositoryConfigFile)]
        : [target, path.join(target, repositoryConfigFile)]

    for (const candidate of candidates) {
      const found = yield* locateInCheckout(root, candidate)

      if (Option.isSome(found)) return found.value
    }

    return yield* Effect.fail(
      `extends entry ${shown} names no config: ${path.relative(root, target) || '.'} has no ${repositoryConfigFile}`
    )
  })

type Layer = Omit<RepositoryConfigFile, 'extends'>

const union = <A>(first: ReadonlyArray<A> | undefined, second: ReadonlyArray<A> | undefined) =>
  first === undefined && second === undefined ? undefined : [...new Set([...(first ?? []), ...(second ?? [])])]

/** `top`'s hosts, then those of `below` it lacks. */
const overlayNetwork = (top: readonly RepositoryNetworkEntry[], below: readonly RepositoryNetworkEntry[]) => [
  ...new Map([...top, ...below].map(entry => [networkEntryKey(entry), entry])).values()
]

/** `top`'s entries, then those of `below` for another repository or command. */
const overlayRepositories = (top: readonly RepositoryAccess[], below: readonly RepositoryAccess[]) => {
  const own = new Set(top.map(repositoryAccessKey))

  return [...top, ...below.filter(entry => !own.has(repositoryAccessKey(entry)))]
}

const mergeNamed = <A>(
  top: Readonly<Record<string, A | false>> | undefined,
  below: Readonly<Record<string, A>> | undefined
) => {
  if (top === undefined) return below

  return Object.fromEntries(
    Object.entries({ ...below, ...top }).filter((entry): entry is [string, A] => entry[1] !== false)
  )
}

/** `top` over `below`: an `image` or `dockerfile` replaces whichever of the two is below, and services merge by kind. */
const overlaySandbox = (top: RepositorySandbox, below: RepositorySandbox): RepositorySandbox => {
  const { image, dockerfile } = top.image === undefined && top.dockerfile === undefined ? below : top
  const platform = top.platform ?? below.platform
  const registry = top.registry ?? below.registry
  const webSearch = top.webSearch ?? below.webSearch
  const subscriptions = top.subscriptions ?? below.subscriptions
  const topServices = top.services ?? []

  const services =
    top.services === undefined && below.services === undefined
      ? undefined
      : [
          ...topServices,
          ...(below.services ?? []).filter(service => !topServices.some(own => own.kind === service.kind))
        ]

  return {
    ...(image === undefined ? undefined : { image }),
    ...(dockerfile === undefined ? undefined : { dockerfile }),
    ...(platform === undefined ? undefined : { platform }),
    ...(services === undefined ? undefined : { services }),
    ...(registry === undefined ? undefined : { registry }),
    ...(webSearch === undefined ? undefined : { webSearch }),
    ...(subscriptions === undefined ? undefined : { subscriptions })
  }
}

/** Named entries replace whole definitions. Lists keep both layers. */
const overlay = (top: Layer, below: RepositoryProfile): RepositoryProfile => {
  const checks = mergeNamed(top.checks, below.checks)
  const surfaces = mergeNamed(top.surfaces, below.surfaces)

  const commands =
    top.commands === undefined && below.commands === undefined ? undefined : { ...below.commands, ...top.commands }

  const constraints = union(top.constraints, below.constraints)

  const network =
    top.network === undefined && below.network === undefined
      ? undefined
      : overlayNetwork(top.network ?? [], below.network ?? [])

  const signOff = top.signOff ?? below.signOff

  const repositories =
    top.repositories === undefined && below.repositories === undefined
      ? undefined
      : overlayRepositories(top.repositories ?? [], below.repositories ?? [])

  const sandbox =
    top.sandbox === undefined && below.sandbox === undefined
      ? undefined
      : overlaySandbox(top.sandbox ?? {}, below.sandbox ?? {})

  return {
    ...(surfaces === undefined ? undefined : { surfaces }),
    ...(checks === undefined ? undefined : { checks }),
    ...(commands === undefined ? undefined : { commands }),
    ...(constraints === undefined ? undefined : { constraints }),
    ...(network === undefined ? undefined : { network }),
    ...(repositories === undefined ? undefined : { repositories }),
    ...(signOff === undefined ? undefined : { signOff }),
    ...(sandbox === undefined ? undefined : { sandbox })
  }
}

/** The config each named entry of a Repository Profile comes from, as `kitman validate` names it. */
export type RepositoryProfileSources = {
  readonly surfaces: Readonly<Record<string, string>>
  readonly checks: Readonly<Record<string, string>>
  readonly commands: Readonly<Record<string, string>>
  readonly constraints: Readonly<Record<string, string>>
  readonly network: Readonly<Record<string, string>>
  /** By `<repository> for <command>`, in lower case. */
  readonly repositories: Readonly<Record<string, string>>
  /** By the setting's name. */
  readonly settings: Readonly<Record<string, string>>
  /** By the service's kind. */
  readonly services: Readonly<Record<string, string>>
  /** By the key: `image`, `dockerfile`, `platform`, `registry`, `webSearch` or `subscriptions`. */
  readonly sandbox: Readonly<Record<string, string>>
}

export type ResolvedRepositoryConfig = {
  readonly profile: RepositoryProfile
  readonly sources: RepositoryProfileSources
}

const settingsOf = (profile: RepositoryProfile) => (profile.signOff === undefined ? [] : ['signOff'])

const sandboxKeys = ({ sandbox }: RepositoryProfile) =>
  (['image', 'dockerfile', 'platform', 'registry', 'webSearch', 'subscriptions'] as const).filter(
    key => sandbox?.[key] !== undefined
  )

const sourcesOf = (profile: RepositoryProfile, source: string): RepositoryProfileSources => {
  const all = (keys: readonly string[]) => Object.fromEntries(keys.map(key => [key, source]))

  return {
    surfaces: all(Object.keys(profile.surfaces ?? {})),
    checks: all(Object.keys(profile.checks ?? {})),
    commands: all(Object.keys(profile.commands ?? {})),
    constraints: all(profile.constraints ?? []),
    network: all((profile.network ?? []).map(networkEntryKey)),
    repositories: all((profile.repositories ?? []).map(repositoryAccessKey)),
    settings: all(settingsOf(profile)),
    services: all((profile.sandbox?.services ?? []).map(service => service.kind)),
    sandbox: all(sandboxKeys(profile))
  }
}

/** Each entry of `profile` named by the first of `layers`, highest priority first, that holds it. */
const sourcesIn = (
  profile: RepositoryProfile,
  layers: readonly RepositoryProfileSources[]
): RepositoryProfileSources => {
  const pick = (part: keyof RepositoryProfileSources, keys: readonly string[]) =>
    Object.fromEntries(
      keys.flatMap(key => {
        const source = layers.find(layer => Object.hasOwn(layer[part], key))?.[part][key]

        return source === undefined ? [] : [[key, source]]
      })
    )

  return {
    surfaces: pick('surfaces', Object.keys(profile.surfaces ?? {})),
    checks: pick('checks', Object.keys(profile.checks ?? {})),
    commands: pick('commands', Object.keys(profile.commands ?? {})),
    constraints: pick('constraints', profile.constraints ?? []),
    network: pick('network', (profile.network ?? []).map(networkEntryKey)),
    repositories: pick('repositories', (profile.repositories ?? []).map(repositoryAccessKey)),
    settings: pick('settings', settingsOf(profile)),
    services: pick(
      'services',
      (profile.sandbox?.services ?? []).map(service => service.kind)
    ),
    sandbox: pick('sandbox', sandboxKeys(profile))
  }
}

/** `mergeExtended`, naming the config each entry comes from: `label` for `own`'s. */
export const resolveExtended = (
  own: RepositoryConfigFile,
  label: string,
  extended: readonly ResolvedRepositoryConfig[]
): ResolvedRepositoryConfig => {
  const profile = mergeExtended(
    own,
    extended.map(each => each.profile)
  )

  return {
    profile,
    sources: sourcesIn(profile, [sourcesOf(overlay(own, {}), label), ...extended.map(each => each.sources)])
  }
}

const identifier = /^[A-Za-z_$][\w$]*$/u

/** The key path the guest also writes: `checks["unit.api"].directory`, `sandbox.services[0].kind`. */
export const repositoryKeyPath = (path: readonly PropertyKey[]) =>
  path.reduce<string>((joined, key) => {
    if (Predicate.isNumber(key)) return `${joined}[${key}]`

    const name = String(key)

    return Predicate.isString(key) && identifier.test(name)
      ? joined === ''
        ? name
        : `${joined}.${name}`
      : `${joined}[${JSON.stringify(name)}]`
  }, '')

/** Directories for rebasing path fields declared in an extended local config onto the consumer config directory. */
export type AnchorContext = {
  readonly checkout: string
  readonly declaringDir: string
  readonly consumerDir: string
}

const anchorPath = (raw: string, at: string, { checkout, declaringDir, consumerDir }: AnchorContext) =>
  Effect.gen(function* () {
    const path = yield* Path.Path

    if (path.isAbsolute(raw))
      return yield* Effect.fail(`${at}: ${raw} is absolute; expected a path from the config's directory`)

    const target = path.resolve(declaringDir, raw)

    if (!staysInside(path, path.relative(checkout, target)))
      return yield* Effect.fail(`${at}: ${raw} leads outside the checkout`)

    const relative = path.relative(consumerDir, target).split(path.sep).join('/')

    return relative === '' ? '.' : relative
  })

/** Rebase `commands.deploy`'s `directory` and `files` from an extended local config onto the consumer config directory. */
export const anchorDeployCommand = (command: RepositoryDeployCommand, ctx: AnchorContext) =>
  Effect.gen(function* () {
    if (Predicate.isString(command)) return command

    const directory =
      command.directory === undefined
        ? undefined
        : yield* anchorPath(command.directory, 'commands.deploy.directory', ctx)

    const files =
      command.files === undefined
        ? undefined
        : yield* Effect.forEach(command.files, (file, index) =>
            anchorPath(file, repositoryKeyPath(['commands', 'deploy', 'files', index]), ctx)
          )

    return {
      ...command,
      ...(directory === undefined ? undefined : { directory }),
      ...(files === undefined ? undefined : { files })
    }
  })

const anchorCommandObject = <T extends { readonly directory?: string }>(
  command: T,
  name: string,
  ctx: AnchorContext
): Effect.Effect<T, string, Path.Path> =>
  command.directory === undefined
    ? Effect.succeed(command)
    : Effect.map(anchorPath(command.directory, repositoryKeyPath(['commands', name, 'directory']), ctx), directory => ({
        ...command,
        directory
      }))

/** Rebase a command's `directory` from an extended local config onto the consumer config directory. */
export const anchorCommand = <T extends { readonly directory?: string }>(
  command: string | T,
  name: string,
  ctx: AnchorContext
): Effect.Effect<string | T, string, Path.Path> =>
  Predicate.isString(command) ? Effect.succeed(command) : anchorCommandObject(command, name, ctx)

const anchorCommands = (commands: RepositoryCommands, ctx: AnchorContext) =>
  Effect.gen(function* () {
    const { setup, 'after-merge': afterMerge, deploy, build, ...rest } = commands
    const anchoredRest: Record<string, RepositoryCommand> = {}

    for (const [name, command] of Object.entries(rest))
      if (command !== undefined) anchoredRest[name] = yield* anchorCommand(command, name, ctx)

    const anchoredSetup = setup === undefined ? undefined : yield* anchorCommand(setup, 'setup', ctx)

    const anchoredAfterMerge =
      afterMerge === undefined ? undefined : yield* anchorCommand(afterMerge, 'after-merge', ctx)

    const anchoredBuild = build === undefined ? undefined : yield* anchorCommand(build, 'build', ctx)
    const anchoredDeploy = deploy === undefined ? undefined : yield* anchorDeployCommand(deploy, ctx)

    return {
      ...anchoredRest,
      ...(anchoredSetup === undefined ? undefined : { setup: anchoredSetup }),
      ...(anchoredAfterMerge === undefined ? undefined : { 'after-merge': anchoredAfterMerge }),
      ...(anchoredBuild === undefined ? undefined : { build: anchoredBuild }),
      ...(anchoredDeploy === undefined ? undefined : { deploy: anchoredDeploy })
    }
  })

const anchorChecks = (checks: NonNullable<RepositoryConfigFile['checks']>, ctx: AnchorContext) =>
  Effect.gen(function* () {
    const anchored: Record<string, RepositoryCheck | false> = {}

    for (const [name, check] of Object.entries(checks)) {
      if (check === false || Predicate.isString(check) || check.directory === undefined) {
        anchored[name] = check
        continue
      }

      const directory = yield* anchorPath(check.directory, repositoryKeyPath(['checks', name, 'directory']), ctx)

      anchored[name] = { ...check, directory }
    }

    return anchored
  })

/** Rebase every path field declared in an extended local config onto the consumer config directory inside the checkout root. */
export const anchorExtendedPaths = (config: RepositoryConfigFile, ctx: AnchorContext) =>
  Effect.gen(function* () {
    const checks = config.checks === undefined ? undefined : yield* anchorChecks(config.checks, ctx)
    const commands = config.commands === undefined ? undefined : yield* anchorCommands(config.commands, ctx)

    const dockerfile =
      config.sandbox?.dockerfile === undefined
        ? undefined
        : yield* anchorPath(config.sandbox.dockerfile, 'sandbox.dockerfile', ctx)

    const sandbox =
      config.sandbox === undefined || dockerfile === undefined ? config.sandbox : { ...config.sandbox, dockerfile }

    return {
      ...config,
      ...(checks === undefined ? undefined : { checks }),
      ...(commands === undefined ? undefined : { commands }),
      ...(sandbox === undefined ? undefined : { sandbox })
    }
  })

/** Refuse path fields that fetched git/npm presets cannot resolve against the consumer checkout. */
export const rejectPresetPaths = (config: RepositoryConfigFile): Effect.Effect<RepositoryConfigFile, string> => {
  if (config.sandbox?.dockerfile !== undefined)
    return Effect.fail('sandbox.dockerfile: a fetched preset cannot declare sandbox.dockerfile')

  const deploy = config.commands?.deploy

  if (deploy !== undefined && !Predicate.isString(deploy) && deploy.files !== undefined)
    return Effect.fail('commands.deploy.files: a fetched preset cannot declare commands.deploy.files')

  return Effect.succeed(config)
}

/**
 * A config merged over what it extends: its own entries win, an earlier extends entry wins over a later one, checks,
 * surfaces and commands merge by name, and `false` removes an inherited check or surface.
 */
export const mergeExtended = (own: RepositoryConfigFile, extended: readonly RepositoryProfile[]): RepositoryProfile => {
  return overlay(
    own,
    extended.reduceRight<RepositoryProfile>((below, top) => overlay(top, below), {})
  )
}
