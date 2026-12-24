import { NetworkHost, networkHostRefused } from '@kitman/core/network-host'
import * as Schema from 'effect/Schema'

const NonEmptyString = Schema.String.check(Schema.isNonEmpty())

const isNetworkHost = Schema.is(NetworkHost)

const RepositoryNetworkHost = Schema.String.check(Schema.makeFilter(host => isNetworkHost(host) || networkHostRefused))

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

export const reservedCommandNames = ['setup', 'after-merge', 'deploy'] as const

export const RepositoryCommands = Schema.Record(NonEmptyString, RepositoryCommand)

export type RepositoryCommands = typeof RepositoryCommands.Type

const Names = Schema.Array(NonEmptyString)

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

export const RepositorySandbox = Schema.Struct({ services: Schema.optionalKey(Schema.Array(RepositoryService)) })

const profileFields = {
  surfaces: Schema.optionalKey(Schema.Record(NonEmptyString, RepositorySurface)),
  checks: Schema.optionalKey(Schema.Record(NonEmptyString, RepositoryCheck)),
  commands: Schema.optionalKey(RepositoryCommands),
  /** The repository's standing constraints, at most as many and as long as a Runner reports. */
  constraints: Schema.optionalKey(
    Schema.Array(NonEmptyString.check(Schema.isMaxLength(1_000))).check(Schema.isMaxLength(100))
  ),
  /** Hosts its Steps and checks may reach beyond the default. */
  network: Schema.optionalKey(Schema.Array(RepositoryNetworkHost)),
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
