import { BuildPlatform } from '@kitman/core/build-platform'
import {
  furtherRepositoriesMax,
  FurtherRepository,
  FurtherRepositoryName,
  furtherRepositoryNameRefused
} from '@kitman/core/further-repository'
import {
  NetworkHost,
  networkHostRefused,
  PrivateNetworkHost,
  privateNetworkHostRefused
} from '@kitman/core/network-host'
import { PinnedImage } from '@kitman/core/pinned-image'
import { ProjectPlatform } from '@kitman/core/project-platform'
import { RegistryConnectionName, registryConnectionNameRefused } from '@kitman/core/registry-connection'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'

const NonEmptyString = Schema.String.check(Schema.isNonEmpty())

const isNetworkHost = Schema.is(NetworkHost)

const RepositoryNetworkHost = Schema.String.check(Schema.makeFilter(host => isNetworkHost(host) || networkHostRefused))

const isPrivateNetworkHost = Schema.is(PrivateNetworkHost)

/** One host that may have a private address, which only an Environment reaches. */
export const RepositoryPrivateHost = Schema.Struct({
  /** A name, or an IP address with its port. */
  host: Schema.String.check(Schema.makeFilter(host => isPrivateNetworkHost(host) || privateNetworkHostRefused)),
  private: Schema.Literal(true)
})

export type RepositoryPrivateHost = typeof RepositoryPrivateHost.Type

export const RepositoryNetworkEntry = Schema.Union([RepositoryNetworkHost, RepositoryPrivateHost])

export type RepositoryNetworkEntry = typeof RepositoryNetworkEntry.Type

/** What tells two entries apart, as `kitman validate` names them. */
export const networkEntryKey = (entry: RepositoryNetworkEntry) =>
  Predicate.isString(entry) ? entry : `${entry.host} (private)`

const isPinnedImage = Schema.is(PinnedImage)

const RepositoryImage = Schema.String.check(
  Schema.makeFilter(
    image => isPinnedImage(image) || 'Expected an image pinned by digest, name@sha256: and 64 lowercase hex digits'
  )
)

const isRegistryConnectionName = Schema.is(RegistryConnectionName)

const RepositoryRegistry = Schema.String.check(
  Schema.makeFilter(name => isRegistryConnectionName(name) || registryConnectionNameRefused)
)

/** A path from the config's directory, where the command runs. */
const Directory = NonEmptyString

export const RepositoryCheck = Schema.Union([
  NonEmptyString,
  Schema.Struct({
    command: NonEmptyString,
    /**
     * Command to run in changed-only mode (`kitman verify run --changed`), against a checkout with uncommitted changes;
     * `affected`, else `command`, when left out.
     */
    changedCommand: Schema.optionalKey(NonEmptyString),
    /** Glob patterns; skip the check in `--changed` mode when no matching files changed. */
    paths: Schema.optionalKey(Schema.Array(NonEmptyString)),
    directory: Schema.optionalKey(Directory),
    /** The repository's pipeline, for a forge that runs none. */
    pipeline: Schema.optionalKey(Schema.Boolean),
    /** Its result holds only for the target it read, so its evidence is reused only while the target's head is the same. */
    readsTarget: Schema.optionalKey(Schema.Boolean),
    /**
     * When it runs. `inner`, the default: in every round of a Build, before each review. `gate`: once, before the change
     * lands, and by `kitman verify run --changed` only when named. A check with `pipeline` or `readsTarget` is a `gate` when this is left out.
     */
    tier: Schema.optionalKey(Schema.Literals(['inner', 'gate'])),
    /**
     * What an `inner` verify, and a landing whose forge requires its own checks, runs in place of `command`: only what the change affects since the commit
     * `KITMAN_BASE_REVISION` names. It must run everything when it cannot tell. The baseline runs
     * `command` once this failed, and this for the files of the tests it skipped.
     */
    affected: Schema.optionalKey(NonEmptyString),
    /** The names of the Secrets it gets as environment variables. */
    secrets: Schema.optionalKey(Schema.Array(NonEmptyString))
  }).check(
    Schema.makeFilter(
      check =>
        check.pipeline !== true ||
        check.tier !== 'inner' ||
        'A pipeline check is always a `gate` check; leave out `tier`, or `pipeline`'
    )
  )
])

export type RepositoryCheck = typeof RepositoryCheck.Type

export const RepositoryCommand = Schema.Union([
  NonEmptyString,
  Schema.Struct({ command: NonEmptyString, directory: Schema.optionalKey(Directory) })
])

export type RepositoryCommand = typeof RepositoryCommand.Type

/** As many as Kitman reads from the forge when a deploy starts. */
const deployFilesMax = 100

/**
 * The `deploy` command. `files` are what decides what it does besides its script and the config, such as a chart: each a
 * file or a directory, from the config's directory. A Deploy Target that names Runners deploys a change to one only once
 * a person approved it. `sshAgent` says it reaches something through its Runner's SSH agent, so a Release tags nothing
 * while that agent holds no key or does not answer.
 */
export const RepositoryDeployCommand = Schema.Union([
  NonEmptyString,
  Schema.Struct({
    command: NonEmptyString,
    directory: Schema.optionalKey(Directory),
    files: Schema.optionalKey(
      Schema.Array(
        NonEmptyString.check(
          Schema.makeFilter(file => !file.startsWith('/') || "Expected a path from the config's directory")
        )
      ).check(Schema.isMaxLength(deployFilesMax))
    ),
    sshAgent: Schema.optionalKey(Schema.Boolean)
  })
])

export type RepositoryDeployCommand = typeof RepositoryDeployCommand.Type

const Names = Schema.Array(NonEmptyString)

export const RepositoryBuildPlatform = BuildPlatform

export type RepositoryBuildPlatform = BuildPlatform

/** The `build` command. `platforms` makes it the one that builds and pushes the repository's images, for each of them. */
export const RepositoryBuildCommand = Schema.Union([
  NonEmptyString,
  Schema.Struct({
    command: NonEmptyString,
    directory: Schema.optionalKey(Directory),
    platforms: Schema.optionalKey(Schema.Array(RepositoryBuildPlatform).check(Schema.isMinLength(1))),
    /** Lets a Runner of another architecture build a platform under emulation; false when left out. */
    emulate: Schema.optionalKey(Schema.Boolean)
  }).check(
    Schema.makeFilter(
      build =>
        build.emulate === undefined ||
        build.platforms !== undefined || { path: ['emulate'], issue: 'Expected platforms beside it' }
    )
  )
])

export type RepositoryBuildCommand = typeof RepositoryBuildCommand.Type

/** A `build` that builds and pushes images, as its author types it. */
export type RepositoryImageBuild = Exclude<RepositoryCommand, string> & {
  readonly platforms: readonly [RepositoryBuildPlatform, ...RepositoryBuildPlatform[]]
  readonly emulate?: boolean
}

export const reservedCommandNames = ['setup', 'after-merge', 'deploy', 'release'] as const

const namesWithOwnForm: ReadonlySet<string> = new Set([...reservedCommandNames, 'build'])

const CommandName = NonEmptyString.check(Schema.makeFilter(name => !namesWithOwnForm.has(name)))

export const RepositoryCommands = Schema.StructWithRest(
  Schema.Struct({
    setup: Schema.optionalKey(RepositoryCommand),
    'after-merge': Schema.optionalKey(RepositoryCommand),
    deploy: Schema.optionalKey(RepositoryDeployCommand),
    release: Schema.optionalKey(RepositoryCommand),
    build: Schema.optionalKey(RepositoryBuildCommand)
  }),
  [Schema.Record(CommandName, RepositoryCommand)]
)

export type RepositoryCommands = typeof RepositoryCommands.Type

const Port = Schema.String.check(Schema.isPattern(/^[A-Z_][A-Z0-9_]*$/u))

const Variant = Schema.String.check(Schema.isPattern(/^[A-Za-z_$][\w$]*$/u))

const moduleHook = { module: NonEmptyString }

const commandHook = { command: NonEmptyString, directory: Schema.optionalKey(Directory) }

const Hook = Schema.Union([Schema.Struct(moduleHook), Schema.Struct(commandHook)])

const Prepare = Schema.Union([
  Schema.Struct({ ...moduleHook, secrets: Schema.optionalKey(Names) }),
  Schema.Struct({ ...commandHook, secrets: Schema.optionalKey(Names) })
])

export const RepositorySurface = Schema.Struct({
  up: Hook,
  ports: Schema.optionalKey(Schema.Array(Port).check(Schema.isUnique())),
  ready: Schema.optionalKey(Hook),
  address: NonEmptyString,
  prepare: Schema.optionalKey(Prepare),
  capture: Schema.optionalKey(Hook),
  paths: Names.check(Schema.isMinLength(1)),
  guide: Schema.optionalKey(
    NonEmptyString.check(
      Schema.makeFilter(path => !/^(?:[A-Za-z]:)?[/\\]/u.test(path) || 'Expected a path relative to the config')
    )
  ),
  variants: Schema.optionalKey(Schema.Record(Variant, Schema.JsonObject)),
  skills: Schema.optionalKey(Names)
}).check(
  Schema.makeFilter(surface => {
    const issues: Schema.FilterIssue[] = []
    const ports = new Set(surface.ports)

    if (ports.size === 0 && surface.ready === undefined)
      issues.push({ path: ['ready'], issue: 'A surface without ports needs a ready hook' })

    const checkVariables = (value: string, path: string[]) => {
      for (const variable of value.match(/(?<=\$\{?)[A-Za-z_]\w*/gu) ?? [])
        if (variable !== 'KITMAN_SURFACE_STATE' && !ports.has(variable))
          issues.push({ path, issue: `$${variable} is not a declared port` })
    }

    checkVariables(surface.address, ['address'])

    if ('command' in surface.up) checkVariables(surface.up.command, ['up', 'command'])

    return issues
  })
)

export type RepositorySurface = typeof RepositorySurface.Type

/** The commands Kitman also runs for agent Steps, checks and Surfaces, none of which reaches a further repository. */
const sharedCommandNames: ReadonlySet<string> = new Set(['setup', 'after-merge'])

const isFurtherRepositoryName = Schema.is(FurtherRepositoryName)

/** A further repository of the Workspace that one command may `read`, or read and `push` to; no other work gets it. */
export const RepositoryAccess = Schema.Struct({
  /** Its `owner/name`, or `host/owner/name` where two forges have one of that name. */
  repository: Schema.String.check(
    Schema.makeFilter(name => isFurtherRepositoryName(name) || furtherRepositoryNameRefused)
  ),
  access: FurtherRepository.fields.access,
  /** The name of the command in `commands`. */
  command: FurtherRepository.fields.command.check(
    Schema.makeFilter(name => {
      if (name === 'release') return 'commands.release does not support further repositories yet; name another command'

      return (
        !sharedCommandNames.has(name) ||
        `Kitman runs ${name} for agent Steps and checks, which get no further repository; name another command`
      )
    })
  )
})

export type RepositoryAccess = typeof RepositoryAccess.Type

/** What tells two entries apart: one command has one access to a repository. */
export const repositoryAccessKey = ({ repository, command }: RepositoryAccess) =>
  `${repository.toLowerCase()} for ${command}`

const RepositoryAccesses = Schema.Array(RepositoryAccess).check(
  Schema.isMaxLength(furtherRepositoriesMax),
  Schema.makeFilter(entries => {
    const twice = entries.find(
      (entry, index) => entries.findIndex(other => repositoryAccessKey(other) === repositoryAccessKey(entry)) !== index
    )

    return twice === undefined || `names ${twice.repository} for ${twice.command} twice; keep one`
  })
)

/** A service a sandbox starts for the checks and surfaces it names. */
export const RepositoryService = Schema.Struct({
  kind: Schema.Literal('postgres'),
  checks: Schema.optionalKey(Names),
  surfaces: Schema.optionalKey(Names)
}).check(
  Schema.makeFilter(
    service => service.checks !== undefined || service.surfaces !== undefined || 'Name checks or surfaces'
  )
)

export type RepositoryPlatform = ProjectPlatform

export const RepositorySandbox = Schema.Struct({
  /** The OCI image the repository runs in, pinned by digest. */
  image: Schema.optionalKey(RepositoryImage),
  /** The Dockerfile of the image it runs in, in place of `image`: a path from the config's directory. */
  dockerfile: Schema.optionalKey(
    NonEmptyString.check(
      Schema.makeFilter(file => !file.startsWith('/') || "Expected a path from the config's directory")
    )
  ),
  /** The system the project needs; `linux` when left out. */
  platform: Schema.optionalKey(ProjectPlatform),
  services: Schema.optionalKey(Schema.Array(RepositoryService)),
  /** The name of the Registry Connection its pushes use. */
  registry: Schema.optionalKey(RepositoryRegistry),
  /** Switches its agents' web search off; allowed when left out. A config that extends one with it cannot lift it. */
  webSearch: Schema.optionalKey(Schema.Literal('blocked')),
  /**
   * Keeps its agents off subscription logins, so each signs in with an API key; allowed when left out. A config that
   * extends one with it cannot lift it.
   */
  subscriptions: Schema.optionalKey(Schema.Literal('blocked'))
}).check(
  Schema.makeFilter(
    ({ image, dockerfile }) =>
      image === undefined || dockerfile === undefined || 'names both image and dockerfile; keep one'
  )
)

export type RepositorySandbox = typeof RepositorySandbox.Type

const profileFields = {
  surfaces: Schema.optionalKey(Schema.Record(NonEmptyString, RepositorySurface)),
  checks: Schema.optionalKey(Schema.Record(NonEmptyString, RepositoryCheck)),
  commands: Schema.optionalKey(RepositoryCommands),
  /** The repository's standing constraints, at most as many and as long as a Runner reports. */
  constraints: Schema.optionalKey(
    Schema.Array(NonEmptyString.check(Schema.isMaxLength(1_000))).check(Schema.isMaxLength(100))
  ),
  /** Hosts its Steps and checks may reach beyond the default; only those marked private may have a private address. */
  network: Schema.optionalKey(Schema.Array(RepositoryNetworkEntry)),
  /** Further repositories of the Workspace that one command each may read or push to. */
  repositories: Schema.optionalKey(RepositoryAccesses),
  /**
   * Whether Kitman signs off the commits it makes here with a `Signed-off-by` line, for a repository that asks for a
   * Developer Certificate of Origin; it does not when left out.
   */
  signOff: Schema.optionalKey(Schema.Boolean),
  sandbox: Schema.optionalKey(RepositorySandbox)
}

/**
 * What a repository's `kitman.config.ts` resolves to, with what it extends merged in: its checks and Repository
 * Commands, and what its Steps need.
 */
export const RepositoryProfile = Schema.Struct(profileFields).check(
  Schema.makeFilter(profile => {
    const issues: Schema.FilterIssue[] = []

    for (const [index, service] of (profile.sandbox?.services ?? []).entries())
      for (const part of ['checks', 'surfaces'] as const)
        for (const [position, name] of (service[part] ?? []).entries())
          if (!Object.hasOwn(profile[part] ?? {}, name))
            issues.push({
              path: ['sandbox', 'services', index, part, position],
              issue: `No entry named ${name} in ${part}`
            })

    return issues
  })
)

export type RepositoryProfile = typeof RepositoryProfile.Type

/** Why a resolved Profile's further repositories are refused: one is for a command the Profile does not define. */
export const undefinedCommandAccess = ({ commands, repositories = [] }: RepositoryProfile) => {
  const entry = repositories.find(({ command }) => !Object.hasOwn(commands ?? {}, command))

  return entry === undefined
    ? undefined
    : `repositories: ${entry.repository} names the command ${entry.command}, which the config does not define`
}

/** The system a repository's project needs. */
export const profilePlatform = (profile: RepositoryProfile): RepositoryPlatform => profile.sandbox?.platform ?? 'linux'

/** One `kitman.config.ts` as it is written, before what it extends is merged in. */
export const RepositoryConfigFile = Schema.Struct({
  ...profileFields,
  surfaces: Schema.optionalKey(Schema.Record(NonEmptyString, Schema.Union([RepositorySurface, Schema.Literal(false)]))),
  /** `false` removes a check the config inherits. */
  checks: Schema.optionalKey(Schema.Record(NonEmptyString, Schema.Union([RepositoryCheck, Schema.Literal(false)]))),
  /** The configs it builds on: a pinned npm package, a git source at a tag or commit, or a relative path. */
  extends: Schema.optionalKey(Schema.Array(NonEmptyString))
})

export type RepositoryConfigFile = typeof RepositoryConfigFile.Type

/**
 * The commands a config declares, as its author types them. The schema's rest record would also hold `build` to an
 * ordinary command, which TypeScript cannot express, so only the schema refuses `platforms` on another command.
 */
export interface RepositoryCommandsConfig {
  readonly setup?: RepositoryCommand
  readonly 'after-merge'?: RepositoryCommand
  readonly deploy?: RepositoryDeployCommand
  readonly release?: RepositoryCommand
  readonly build?: RepositoryCommand | RepositoryImageBuild
  readonly [name: string]: RepositoryCommand | RepositoryDeployCommand | RepositoryImageBuild | undefined
}

export type RepositoryConfig = Omit<RepositoryConfigFile, 'commands'> & { readonly commands?: RepositoryCommandsConfig }
