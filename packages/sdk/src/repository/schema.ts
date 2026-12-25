import { NetworkHost, networkHostRefused } from '@kitman/core/network-host'
import { PinnedImage } from '@kitman/core/pinned-image'
import { RegistryConnectionName, registryConnectionNameRefused } from '@kitman/core/registry-connection'
import * as Schema from 'effect/Schema'

const NonEmptyString = Schema.String.check(Schema.isNonEmpty())

const isNetworkHost = Schema.is(NetworkHost)

const RepositoryNetworkHost = Schema.String.check(Schema.makeFilter(host => isNetworkHost(host) || networkHostRefused))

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

const isHttpUrl = (url: string) => {
  const parsed = URL.parse(url)

  return parsed !== null && (parsed.protocol === 'http:' || parsed.protocol === 'https:')
}

const HttpUrl = Schema.String.check(Schema.makeFilter(url => isHttpUrl(url) || 'Expected an http or https URL'))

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
     * lands. A check with `pipeline` or `readsTarget` is a `gate` when this is left out.
     */
    tier: Schema.optionalKey(Schema.Literals(['inner', 'gate'])),
    /**
     * What an `inner` verify runs in place of `command`: only what the change affects since the commit
     * `KITMAN_BASE_REVISION` names. It must run everything when it cannot tell. The baseline runs `command`.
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

/** The command that starts the software for someone to use, and the URL that answers once it is ready. */
export const RepositoryStartCommand = Schema.Struct({
  command: NonEmptyString,
  url: HttpUrl,
  directory: Schema.optionalKey(Directory)
})

export type RepositoryStartCommand = typeof RepositoryStartCommand.Type

export const RepositoryBuildPlatform = Schema.Literals(['linux/amd64', 'linux/arm64'])

export type RepositoryBuildPlatform = typeof RepositoryBuildPlatform.Type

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

export const reservedCommandNames = ['setup', 'start', 'after-merge', 'deploy'] as const

const namesWithOwnForm: ReadonlySet<string> = new Set([...reservedCommandNames, 'build'])

const CommandName = NonEmptyString.check(Schema.makeFilter(name => !namesWithOwnForm.has(name)))

export const RepositoryCommands = Schema.StructWithRest(
  Schema.Struct({
    setup: Schema.optionalKey(RepositoryCommand),
    start: Schema.optionalKey(RepositoryStartCommand),
    'after-merge': Schema.optionalKey(RepositoryCommand),
    deploy: Schema.optionalKey(RepositoryCommand),
    build: Schema.optionalKey(RepositoryBuildCommand)
  }),
  [Schema.Record(CommandName, RepositoryCommand)]
)

export type RepositoryCommands = typeof RepositoryCommands.Type

/** A service a sandbox starts for the checks it names. */
export const RepositoryService = Schema.Struct({
  kind: Schema.Literal('postgres'),
  checks: Schema.Array(NonEmptyString)
})

const RepositoryPlatform = Schema.Literals(['linux', 'macos', 'windows'])

export type RepositoryPlatform = typeof RepositoryPlatform.Type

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
  platform: Schema.optionalKey(RepositoryPlatform),
  services: Schema.optionalKey(Schema.Array(RepositoryService)),
  /** The name of the Registry Connection its pushes use. */
  registry: Schema.optionalKey(RepositoryRegistry),
  /** Switches its agents' web search off; allowed when left out. A config that extends one with it cannot lift it. */
  webSearch: Schema.optionalKey(Schema.Literal('blocked'))
}).check(
  Schema.makeFilter(
    ({ image, dockerfile }) =>
      image === undefined || dockerfile === undefined || 'names both image and dockerfile; keep one'
  )
)

export type RepositorySandbox = typeof RepositorySandbox.Type

const profileFields = {
  checks: Schema.optionalKey(Schema.Record(NonEmptyString, RepositoryCheck)),
  commands: Schema.optionalKey(RepositoryCommands),
  /** The repository's standing constraints, at most as many and as long as a Runner reports. */
  constraints: Schema.optionalKey(
    Schema.Array(NonEmptyString.check(Schema.isMaxLength(1_000))).check(Schema.isMaxLength(100))
  ),
  /** Hosts its Steps and checks may reach beyond the default. */
  network: Schema.optionalKey(Schema.Array(RepositoryNetworkHost)),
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
export const RepositoryProfile = Schema.Struct(profileFields)

export type RepositoryProfile = typeof RepositoryProfile.Type

/** The system a repository's project needs. */
export const profilePlatform = (profile: RepositoryProfile): RepositoryPlatform => profile.sandbox?.platform ?? 'linux'

/** One `kitman.config.ts` as it is written, before what it extends is merged in. */
export const RepositoryConfigFile = Schema.Struct({
  ...profileFields,
  /** `false` removes a check the config inherits. */
  checks: Schema.optionalKey(Schema.Record(NonEmptyString, Schema.Union([RepositoryCheck, Schema.Literal(false)]))),
  /** The configs it builds on: a pinned npm package, a git source at a tag or commit, or a relative path. */
  extends: Schema.optionalKey(Schema.Array(NonEmptyString))
})

export type RepositoryConfigFile = typeof RepositoryConfigFile.Type

/**
 * The commands a config declares, as its author types them. The schema's rest record would also hold `start` to an
 * ordinary command, which TypeScript cannot express, so only the schema refuses a `url` or `platforms` on
 * another command.
 */
export interface RepositoryCommandsConfig {
  readonly setup?: RepositoryCommand
  readonly start?: RepositoryStartCommand
  readonly 'after-merge'?: RepositoryCommand
  readonly deploy?: RepositoryCommand
  readonly build?: RepositoryCommand | RepositoryImageBuild
  readonly [name: string]: RepositoryCommand | RepositoryStartCommand | RepositoryImageBuild | undefined
}

export type RepositoryConfig = Omit<RepositoryConfigFile, 'commands'> & { readonly commands?: RepositoryCommandsConfig }
