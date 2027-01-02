import {
  AfterMergeCommand,
  CheckName,
  PolicyName,
  ProfileChecks,
  releaseCommandName,
  RepositoryCheck,
  SurfaceDefinition,
  withPolicyBlock,
  type AgentStepWorkUnit,
  type BlockedPolicies,
  type DescribedSurfacesReading,
  type ProfileConstraints
} from '@kitman/core'
import { storableText } from '@kitman/core/json'
import type { RepositorySurface } from '@kitman-sh/sdk/repository'
import {
  evaluateRepositoryConfig,
  findRepositoryConfig,
  repositoryConfigFile,
  RepositoryConfigInvalid,
  RepositoryProfile,
  resolveRepositoryConfig
} from '@kitman-sh/sdk/repository/evaluate'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import type { RunCheckouts } from './agent-step-executor'
import { gitAt, gitIn } from './checkout-git'
import { checkoutText, readConventions, type Conventions } from './repository-conventions'

/** The Repository Profile a checkout's `kitman.config.ts` gives, and the directory, from the checkout's root, it runs in. */
export type ReadProfile = {
  readonly file: string
  readonly directory: string
  readonly profile: RepositoryProfile
}

/** What a checkout's task runners give at a directory, from the checkout's root, without a `kitman.config.ts`. */
export type ReadConventions = {
  readonly directory: string
  readonly conventions: Conventions
}

export type ReadRepository = ReadProfile | ReadConventions

/** Whether a repository gave its conventional tasks rather than a `kitman.config.ts`. */
export const isConventions = (read: ReadRepository): read is ReadConventions => 'conventions' in read

/**
 * The Repository Profile of the `kitman.config.ts` that applies at `pathPrefix` in `checkout`; without one, the
 * conventional tasks of its task runners there, or none when they give none. A file that does not evaluate fails with
 * its error; nothing falls back.
 */
export const readRepositoryProfile = (checkout: string, pathPrefix?: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const found = yield* findRepositoryConfig(checkout, pathPrefix ?? '')

    if (Option.isNone(found)) {
      const directory = path.normalize(pathPrefix ?? '.')
      const conventions = yield* readConventions(checkout, directory)

      return conventions.checks.length === 0 && Object.keys(conventions.commands).length === 0
        ? Option.none<ReadRepository>()
        : Option.some<ReadRepository>({ directory: directory === '.' ? '' : directory, conventions })
    }

    const profile = yield* evaluateRepositoryConfig(checkout, found.value)
    const directory = path.dirname(found.value)

    return Option.some<ReadRepository>({ file: found.value, directory: directory === '.' ? '' : directory, profile })
  })

/** Where a read's checks come from: its `kitman.config.ts`, or the task runner files that declare them. */
export const checksSource = (read: ReadRepository) =>
  isConventions(read) ? [...new Set(read.conventions.checks.map(check => check.source))].join(', ') : read.file

/** `directory` from the checkout's root as a check or command carries it: none for the root. */
const inDirectory = (directory: string) => (directory === '' ? undefined : { workingDirectory: directory })

const isCheckName = Schema.is(CheckName)

const decodeCheck = Schema.decodeUnknownEffect(RepositoryCheck)

const decodeProfileChecks = Schema.decodeUnknownEffect(ProfileChecks)

const decodeCommand = Schema.decodeUnknownEffect(AfterMergeCommand)

/** `directory`, a path from the config's own directory, as one from the checkout's root; none for the root. */
const fromRoot = (read: ReadProfile, directory: string | undefined, at: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const joined = path.normalize(path.join(read.directory === '' ? '.' : read.directory, directory ?? '.'))

    if (joined === '..' || joined.startsWith(`..${path.sep}`) || path.isAbsolute(joined))
      return yield* new RepositoryConfigInvalid({
        file: read.file,
        reason: `${at}: the directory is outside the checkout`
      })

    return joined === '.' ? undefined : joined
  })

/** What Kitman carries of a Profile's entry at `at`, or why it cannot as the config's error. */
const carried = <A>(read: ReadProfile, at: string, decoded: Effect.Effect<A, Schema.SchemaError>) =>
  decoded.pipe(
    Effect.mapError(error => new RepositoryConfigInvalid({ file: read.file, reason: `${at}: ${error.message}` }))
  )

/** A Profile's checks as a verification runs them, each in its directory from the checkout's root. */
export const profileChecks = (read: ReadRepository) =>
  Effect.gen(function* () {
    if (isConventions(read))
      return read.conventions.checks.map(({ name, command, changedCommand }) => ({
        name,
        command,
        ...(changedCommand === undefined ? undefined : { changedCommand }),
        ...inDirectory(read.directory)
      }))

    const declared = Object.entries(read.profile.checks ?? {})

    const checks = yield* Effect.forEach(declared, ([name, given]) =>
      Effect.gen(function* () {
        const at = `checks["${name}"]`

        if (!isCheckName(name))
          return yield* new RepositoryConfigInvalid({
            file: read.file,
            reason: `${at}: a check's name starts with a letter or digit and holds only letters, digits, ".", "_", ":" and "-"`
          })

        const check = Predicate.isString(given) ? { command: given } : given
        const workingDirectory = yield* fromRoot(read, check.directory, at)

        return yield* carried(
          read,
          at,
          decodeCheck({
            name,
            command: check.command,
            ...(check.changedCommand === undefined ? undefined : { changedCommand: check.changedCommand }),
            ...(check.paths === undefined || check.paths.length === 0 ? undefined : { paths: [...check.paths] }),
            ...(workingDirectory === undefined ? undefined : { workingDirectory }),
            ...(check.pipeline === true ? { pipeline: true } : undefined),
            ...(check.readsTarget === true ? { readsTarget: true } : undefined),
            ...(check.tier === undefined ? undefined : { tier: check.tier }),
            ...(check.affected === undefined ? undefined : { affected: check.affected }),
            ...(check.secrets === undefined || check.secrets.length === 0 ? undefined : { secrets: [...check.secrets] })
          })
        )
      })
    )

    return (yield* carried(read, 'checks', decodeProfileChecks({ file: read.file, checks }))).checks
  })

/** Where a Run's Repository Profile is read: the head of its base branch, `baseline`, or the default branch's. */
export type ProfileSource = {
  readonly runId: string
  readonly id: string
  readonly baseline?: string | undefined
  readonly repoBinding: NonNullable<AgentStepWorkUnit['repoBinding']>
}

/** Where a Repository Profile was read: the head of `branch`, at `revision` when git could name it. */
export type ReadAt = { readonly branch: string; readonly revision?: string }

/** The full ref: git takes a tag named `origin/<branch>` before the branch. */
export const headRef = (branch: string) => `refs/remotes/origin/${branch}`

export const remoteBranch = (revision: string) =>
  revision.startsWith('origin/') ? revision.slice('origin/'.length) : revision

/** What `read` gives of `baseRevision`, the head of `branch`, in a clean checkout of its own. */
const readAtHeadOf = <A, E, R>(
  source: ProfileSource,
  checkouts: RunCheckouts,
  branch: string,
  baseRevision: string | undefined,
  read: (checkout: string, branch: string) => Effect.Effect<A, E, R>
) =>
  Effect.scoped(
    Effect.flatMap(
      checkouts.checkout(
        {
          runId: source.runId,
          id: `${source.id}-profile`,
          ...(baseRevision === undefined ? undefined : { baseRevision })
        },
        source.repoBinding,
        undefined,
        { seed: false, removeOnClose: true }
      ),
      worktree => read(worktree, branch)
    )
  )

const profileWhere = (source: ProfileSource) => (checkout: string, branch: string) =>
  Effect.all({
    read: readRepositoryProfile(checkout, source.repoBinding.pathPrefix),
    at: gitAt(checkout)('rev-parse', 'HEAD').pipe(
      Effect.map((revision): ReadAt => ({ branch, revision: revision.trim() })),
      Effect.orElseSucceed((): ReadAt => ({ branch }))
    )
  })

/** The Repository Profile at `baseRevision`, the head of `branch`, read in a clean checkout of its own. */
export const profileAtHeadOf = (
  source: ProfileSource,
  checkouts: RunCheckouts,
  branch: string,
  baseRevision: string | undefined
) => readAtHeadOf(source, checkouts, branch, baseRevision, profileWhere(source))

/**
 * Reads a checkout of the Run's base branch head with `read`, or of the default branch's when its branch is gone, and
 * passes `read` the branch it is of. A failure of `read` is the reader's to handle.
 */
const readAtBase = <A, E, R>(
  source: ProfileSource,
  checkouts: RunCheckouts,
  read: (checkout: string, branch: string) => Effect.Effect<A, E, R>
) =>
  Effect.gen(function* () {
    const defaultBranch = source.repoBinding.defaultTargetBranch

    const readAt = (branch: string, baseRevision?: string) =>
      readAtHeadOf(source, checkouts, branch, baseRevision, read)

    const atBase = yield* Effect.exit(
      readAt(source.baseline === undefined ? defaultBranch : remoteBranch(source.baseline), source.baseline)
    )

    if (Exit.isSuccess(atBase)) return atBase.value

    const { baseline } = source

    // An outage says nothing about whether the base still exists.
    if (Option.exists(Cause.findErrorOption(atBase.cause), Predicate.isTagged('ForgeUnreachable')))
      return yield* Effect.failCause(atBase.cause)

    // The fetch prunes a deleted branch, so a base the clone still holds failed for another reason.
    const gone =
      baseline !== undefined &&
      Exit.isFailure(
        yield* Effect.exit(
          Effect.flatMap(checkouts.clone(source.repoBinding), repository =>
            gitIn(repository)('rev-parse', '--verify', '--quiet', `${baseline}^{commit}`)
          )
        )
      )

    if (!gone) return yield* Effect.failCause(atBase.cause)

    return yield* readAt(defaultBranch)
  })

/**
 * The Repository Profile at the Run's base branch head, the default branch's when its branch is gone, with where it was
 * read; without a `kitman.config.ts` its conventional tasks, or none. A file that does not evaluate fails with its error.
 */
export const profileAtBaseWhere = (source: ProfileSource, checkouts: RunCheckouts) =>
  readAtBase(source, checkouts, profileWhere(source))

/**
 * The Repository Profile at the Run's base branch head, the default branch's when its branch is gone; without a
 * `kitman.config.ts` its conventional tasks, or none. A file that does not evaluate fails with its error.
 */
export const profileAtBase = (source: ProfileSource, checkouts: RunCheckouts) =>
  Effect.map(profileAtBaseWhere(source, checkouts), ({ read }) => read)

/** The Surfaces the Repository Profile at the Run's base branch head declares, and the commit they were read at. */
export const surfacesAtBase = (source: ProfileSource, checkouts: RunCheckouts) =>
  readAtBase(source, checkouts, checkout =>
    Effect.all({
      surfaces: readSurfaces(checkout, source.repoBinding.pathPrefix),
      tree: Effect.map(gitAt(checkout)('rev-parse', 'HEAD^{tree}'), tree => tree.trim())
    })
  )

/** A check with the file it comes from. */
export type LocalCheck = RepositoryCheck & { readonly source: string }

/**
 * The checks the working tree at `checkout` resolves at `pathPrefix`, as a verification runs them, each with where it
 * comes from: its `kitman.config.ts`, a config that extends, or the task runner file of a conventional task, at the
 * checkout's root when `pathPrefix` has none. With the checks, what a verification gives them: the `setup` command, the
 * hosts they may reach and the checks given a Postgres. Without a config, the conventional commands too.
 */
export const readLocalChecks = (checkout: string, pathPrefix: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const found = yield* findRepositoryConfig(checkout, pathPrefix)

    if (Option.isNone(found)) {
      const directory = path.normalize(pathPrefix === '' ? '.' : pathPrefix)

      const here = {
        directory: directory === '.' ? '' : directory,
        conventions: yield* readConventions(checkout, directory)
      }

      const read =
        here.directory === '' || here.conventions.checks.length > 0
          ? here
          : { directory: '', conventions: yield* readConventions(checkout, '.') }

      const commandsRead = Object.keys(here.conventions.commands).length > 0 ? here : read

      return {
        conventionalCommands: Object.entries(commandsRead.conventions.commands).map(([name, { command, source }]) => ({
          name,
          command,
          ...inDirectory(commandsRead.directory),
          source
        })),
        checks: read.conventions.checks.map(({ name, command, changedCommand, source }): LocalCheck => ({
          name,
          command,
          ...(changedCommand === undefined ? undefined : { changedCommand }),
          ...inDirectory(read.directory),
          source
        })),
        setup: yield* profileCommand(read, 'setup'),
        network: noRepositoryNetwork,
        postgresChecks: undefined,
        platform: 'linux' as const
      }
    }

    const resolved = yield* resolveRepositoryConfig(checkout, found.value)
    const directory = path.dirname(found.value)

    const read: ReadProfile = {
      file: found.value,
      directory: directory === '.' ? '' : directory,
      profile: resolved.profile
    }

    const checks = yield* profileChecks(read)

    return {
      conventionalCommands: undefined,
      checks: checks.map((check): LocalCheck => ({
        ...check,
        source: resolved.sources.checks[check.name] ?? read.file
      })),
      setup: yield* profileCommand(read, 'setup'),
      network: profileNetwork(read.profile),
      postgresChecks: postgresChecks(read.profile),
      platform: profilePlatform(read.profile)
    }
  })

/** The read's `kitman.config.ts` Profile; none for conventional tasks, which give no hosts or constraints. */
export const configProfile = (read: Option.Option<ReadRepository>) =>
  Option.isSome(read) && !isConventions(read.value) ? read.value : undefined

/** What a repository lets its Steps and checks reach beyond the default, lower-cased as Kitman keeps hosts. */
export type RepositoryNetwork = {
  readonly hosts: readonly string[]
  /** May have a private address. Only an Environment reaches them. */
  readonly privateHosts: readonly string[]
}

export const noRepositoryNetwork: RepositoryNetwork = { hosts: [], privateHosts: [] }

/** The network a Profile lists, whether or not a merge has approved it. */
export const profileNetwork = ({ network = [] }: RepositoryProfile): RepositoryNetwork => {
  const lowered = (hosts: readonly string[]) => [...new Set(hosts.map(host => host.toLowerCase()))]

  return {
    hosts: lowered(network.filter(Predicate.isString)),
    privateHosts: lowered(network.flatMap(entry => (Predicate.isString(entry) ? [] : [entry.host])))
  }
}

/**
 * The network of the Profile `read` for a Run, with the private hosts that the default branch lists too: a Run can be
 * given any base, and only a merge changes the default branch.
 */
export const approvedNetwork = (source: ProfileSource, checkouts: RunCheckouts, read: Option.Option<ReadRepository>) =>
  Effect.gen(function* () {
    const config = configProfile(read)
    const listed = config === undefined ? noRepositoryNetwork : profileNetwork(config.profile)

    if (listed.privateHosts.length === 0) return listed

    const branch = source.repoBinding.defaultTargetBranch

    const merged = yield* profileAtHeadOf(source, checkouts, branch, headRef(branch)).pipe(
      Effect.map(atDefault => configProfile(atDefault.read)),
      Effect.catchTag('RepositoryConfigInvalid', () => Effect.undefined)
    )

    const approved = merged === undefined ? [] : profileNetwork(merged.profile).privateHosts
    const unapproved = listed.privateHosts.filter(host => !approved.includes(host))

    if (unapproved.length > 0) yield* Effect.logWarning('private_hosts_not_on_default_branch', { branch, unapproved })

    return { ...listed, privateHosts: listed.privateHosts.filter(host => approved.includes(host)) }
  })

/** The further repositories a `kitman.config.ts` lists for the command `name`; conventional tasks list none. */
export const profileRepositories = (read: Option.Option<ReadRepository>, name: string) =>
  (configProfile(read)?.profile.repositories ?? []).filter(entry => entry.command === name)

/**
 * What the `build` command of a `kitman.config.ts` builds for, and pushes images with: the name of a Registry
 * Connection, if any. None for a `build` without `platforms`, which is a command as any other.
 */
export const profileImageBuild = (read: Option.Option<ReadRepository>) => {
  const { commands, sandbox } = configProfile(read)?.profile ?? {}
  const build = commands?.build

  return build === undefined || Predicate.isString(build) || !('platforms' in build) || build.platforms === undefined
    ? undefined
    : { connection: sandbox?.registry, platforms: build.platforms, emulates: build.emulate === true }
}

/** The private hosts of its repository that work may reach, where it runs in an Environment. */
export type WithPrivateHosts = { readonly privateHosts?: readonly string[] }

/** The work with `network` added to the hosts Kitman allowed it. */
export const withHosts = <W extends { readonly hosts?: readonly string[] | undefined }>(
  work: W,
  { hosts, privateHosts }: RepositoryNetwork
): W & WithPrivateHosts => ({
  ...work,
  ...(hosts.length === 0 ? undefined : { hosts: [...new Set([...(work.hosts ?? []), ...hosts])] }),
  ...(privateHosts.length === 0 ? undefined : { privateHosts })
})

/** The work with what the Profile's repository blocks added to what Kitman blocked for it. */
export const withProfilePolicies = <W extends { readonly policies?: BlockedPolicies | undefined }>(
  work: W,
  profile: RepositoryProfile
): W => {
  const blocked = PolicyName.literals.filter(policy => profile.sandbox?.[policy] === 'blocked')
  let { policies } = work

  for (const policy of blocked) policies = withPolicyBlock(policies, policy, 'repository')

  return blocked.length === 0 ? work : { ...work, policies }
}

/** A Profile's standing constraints as Kitman holds a Run to them: trimmed, each once. */
export const profileConstraints = (profile: RepositoryProfile) => [
  ...new Set((profile.constraints ?? []).map(constraint => constraint.trim()).filter(constraint => constraint !== ''))
]

/** What the Run takes of what was read at its base branch head; without a `kitman.config.ts` it is a Linux project. */
export const profileAtHead = (read: Option.Option<ReadRepository>, branch: string): ProfileConstraints => {
  const config = configProfile(read)

  return {
    file: config?.file ?? repositoryConfigFile,
    constraints: config === undefined ? [] : profileConstraints(config.profile),
    platform: config === undefined ? 'linux' : profilePlatform(config.profile),
    branch,
    subscriptionsBlocked: config?.profile.sandbox?.subscriptions === 'blocked',
    ...(config !== undefined && deployNeedsSshAgent(config.profile) ? { deployNeedsSshAgent: true } : undefined)
  }
}

const deployNeedsSshAgent = ({ commands }: RepositoryProfile) => {
  const deploy = commands?.deploy

  return deploy !== undefined && !Predicate.isString(deploy) && deploy.sshAgent === true
}

/** The platform a Profile's project needs. */
const profilePlatform = (profile: RepositoryProfile) => profile.sandbox?.platform ?? 'linux'

/** The image a Profile's project runs in; a Dockerfile's path is from the checkout's root. None for Kitman's own. */
export const profileImage = (read: ReadProfile) =>
  Effect.gen(function* () {
    const { image, dockerfile } = read.profile.sandbox ?? {}

    if (image !== undefined) return { image }

    return dockerfile === undefined
      ? undefined
      : { dockerfile: (yield* fromRoot(read, dockerfile, 'sandbox.dockerfile')) ?? '.' }
  })

/** Whether Kitman signs off the commits it makes in the repository; only a repository that asks gets the line. */
export const profileSignsOff = (profile: RepositoryProfile) => profile.signOff === true

/** Whether a Profile's `sandbox.services` declare a Postgres. */
export const profileDeclaresPostgres = (profile: RepositoryProfile) =>
  (profile.sandbox?.services ?? []).some(service => service.kind === 'postgres')

/** The checks a Profile's `sandbox.services` give a Postgres. */
export const postgresChecks = (profile: RepositoryProfile) => [
  ...new Set((profile.sandbox?.services ?? []).flatMap(service => service.checks ?? []))
]

/** A Surface's hook with the directory, from the checkout's root, it runs in; none for the root. */
export type ProfileSurfaceHook = ({ readonly module: string } | { readonly command: string }) & {
  readonly workingDirectory?: string
}

/** A Surface as Kitman brings it up: its hooks, each in its place, and the services it is given. */
export type ProfileSurface = Pick<RepositorySurface, 'address'> & {
  readonly name: string
  readonly up: ProfileSurfaceHook
  readonly ready?: ProfileSurfaceHook
  readonly prepare?: ProfileSurfaceHook
  readonly capture?: ProfileSurfaceHook
  readonly ports: readonly string[]
  readonly secrets: readonly string[]
  readonly variants: NonNullable<RepositorySurface['variants']>
  readonly postgres: boolean
}

/** The Profile's Surface of this name, or none. */
export const profileSurface = (read: ReadProfile, name: string) =>
  Effect.gen(function* () {
    const surfaces = read.profile.surfaces ?? {}
    const declared = Object.hasOwn(surfaces, name) ? surfaces[name] : undefined

    if (declared === undefined) return Option.none<ProfileSurface>()

    const placed = (hook: RepositorySurface['up'], part: string) =>
      Effect.map(
        fromRoot(read, 'command' in hook ? hook.directory : undefined, `surfaces["${name}"].${part}`),
        (workingDirectory): ProfileSurfaceHook => ({
          ...('command' in hook ? { command: hook.command } : { module: hook.module }),
          ...(workingDirectory === undefined ? undefined : { workingDirectory })
        })
      )

    const { up, ready, prepare, capture } = declared

    return Option.some<ProfileSurface>({
      name,
      address: declared.address,
      up: yield* placed(up, 'up'),
      ...(ready === undefined ? undefined : { ready: yield* placed(ready, 'ready') }),
      ...(prepare === undefined ? undefined : { prepare: yield* placed(prepare, 'prepare') }),
      ...(capture === undefined ? undefined : { capture: yield* placed(capture, 'capture') }),
      ports: declared.ports ?? [],
      secrets: [...new Set(prepare?.secrets ?? [])],
      variants: declared.variants ?? {},
      postgres: (read.profile.sandbox?.services ?? []).some(service => service.surfaces?.includes(name) === true)
    })
  })

/** Environment variable holding the path to the base branch's approved resolved profile JSON file. */
export const approvedProfileVariable = 'KITMAN_APPROVED_PROFILE'

/** JSON shape written to {@link approvedProfileVariable}: the approved resolved profile, or null when none. */
export const ApprovedProfile = Schema.NullOr(
  Schema.Struct({
    file: Schema.String,
    directory: Schema.String,
    profile: RepositoryProfile
  })
)

export type ApprovedProfile = typeof ApprovedProfile.Type

const encodeApprovedProfile = Schema.encodeEffect(Schema.fromJsonString(ApprovedProfile))

const decodeApprovedProfile = Schema.decodeEffect(Schema.fromJsonString(ApprovedProfile))

/** Serializes the base branch's resolved profile, or null when it has no `kitman.config.ts`. */
export const serializeApprovedProfile = (read: Option.Option<ReadRepository>) => {
  const config = configProfile(read)

  return encodeApprovedProfile(
    config === undefined ? null : { file: config.file, directory: config.directory, profile: config.profile }
  )
}

/**
 * The Surface of this name the working tree at `checkout` declares at `pathPrefix`, or none, with the names it does
 * declare and the `setup` command that prepares the checkout for its hooks.
 */
export const readLocalSurface = (checkout: string, pathPrefix: string, name: string) =>
  Effect.gen(function* () {
    const read = Option.getOrUndefined(yield* readRepositoryProfile(checkout, pathPrefix))

    if (read === undefined || isConventions(read))
      return { surface: Option.none<ProfileSurface>(), declared: [], setup: undefined }

    return {
      surface: yield* profileSurface(read, name),
      declared: Object.keys(read.profile.surfaces ?? {}),
      setup: yield* profileCommand(read, 'setup')
    }
  })

/**
 * The Surface of this name from the approved resolved profile JSON file at `file`, or none, with the names it does
 * declare and the `setup` command. Fails if the file cannot be read or validated; never falls back to a checkout.
 */
export const readApprovedSurface = (file: string, name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const invalid = (reason: string) => new RepositoryConfigInvalid({ file, reason })

    if (file.trim() === '') return yield* invalid(`${approvedProfileVariable} is empty`)

    const text = yield* fs
      .readFileString(file)
      .pipe(Effect.mapError(error => invalid(`could not read ${approvedProfileVariable}: ${error.message}`)))

    const approved = yield* decodeApprovedProfile(text, { onExcessProperty: 'error', errors: 'all' }).pipe(
      Effect.mapError(error => invalid(`${approvedProfileVariable}: ${error.message}`))
    )

    if (approved === null) return { surface: Option.none<ProfileSurface>(), declared: [], setup: undefined }

    return {
      surface: yield* profileSurface(approved, name),
      declared: Object.keys(approved.profile.surfaces ?? {}),
      setup: yield* profileCommand(approved, 'setup')
    }
  })

const decodeDefinition = Schema.decodeUnknownEffect(SurfaceDefinition)

/** The text of a read's guides that still fits one Step's result in the Journal. */
const guideTextLimit = 128 * 1024

/**
 * The Surfaces `checkout`, one the Runner made, declares at `pathPrefix`, each with its guide's text, and why a guide
 * could not be read.
 */
export const readSurfaces = (checkout: string, pathPrefix?: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const baseCommit = (yield* gitAt(checkout)('rev-parse', 'HEAD')).trim()
    const read = Option.getOrUndefined(yield* readRepositoryProfile(checkout, pathPrefix))
    const surfaces: { definition: SurfaceDefinition; guide: { path: string; text: string } | null }[] = []
    const problems: { surface: string; path: string; message: string }[] = []

    if (read === undefined || isConventions(read))
      return { kind: 'described', baseCommit, surfaces, problems } satisfies DescribedSurfacesReading

    const setup = yield* profileCommand(read, 'setup')
    let guideText = 0

    /** A guide's text, or none with a problem that names its path. */
    const guideAt = (surface: string, guide: string) =>
      Effect.gen(function* () {
        const text = Option.getOrUndefined(
          Option.map(yield* checkoutText(checkout, path.join(checkout, guide)), storableText)
        )

        if (text === undefined) {
          problems.push({ surface, path: guide, message: `Its guide ${guide} could not be read at ${baseCommit}` })

          return null
        }

        const size = new TextEncoder().encode(text).length

        if (guideText + size > guideTextLimit) {
          problems.push({
            surface,
            path: guide,
            message: `Its guide ${guide} is left out: the guides of one repository may hold ${guideTextLimit} bytes`
          })

          return null
        }

        guideText += size

        return { path: guide, text }
      })

    for (const [name, declared] of Object.entries(read.profile.surfaces ?? {})) {
      const surface = Option.getOrUndefined(yield* profileSurface(read, name))

      if (surface === undefined) continue
      const at = `surfaces["${name}"]`
      const guide = declared.guide === undefined ? undefined : yield* fromRoot(read, declared.guide, `${at}.guide`)

      const definition = yield* carried(
        read,
        at,
        decodeDefinition({
          ...surface,
          paths: declared.paths,
          skills: declared.skills ?? [],
          ...(guide === undefined ? undefined : { guide }),
          ...(setup === undefined ? undefined : { setup })
        })
      )

      surfaces.push({ definition, guide: guide === undefined ? null : yield* guideAt(name, guide) })
    }

    return { kind: 'described', baseCommit, surfaces, problems } satisfies DescribedSurfacesReading
  })

/** The names of those `checks` that get a Postgres: `approved` holds them, or the approved check they are part of. */
export const namesGivenPostgres = (
  checks: readonly { readonly name: string; readonly partOf?: string }[],
  approved: readonly string[] = []
) => checks.flatMap(({ name, partOf = name }) => (approved.includes(partOf) ? [name] : []))

/** A Profile's command of this name as a `command` Step runs it, in its directory from the checkout's root. */
export const profileCommand = (read: ReadRepository, name: string) =>
  Effect.gen(function* () {
    if (isConventions(read)) {
      const task = Object.entries(read.conventions.commands).find(([reserved]) => reserved === name)?.[1]

      return task === undefined ? undefined : { command: task.command, ...inDirectory(read.directory) }
    }

    const declared = read.profile.commands?.[name]

    if (declared === undefined) return undefined

    const at = `commands["${name}"]`
    const command = Predicate.isString(declared) ? { command: declared } : declared
    const workingDirectory = yield* fromRoot(read, command.directory, at)

    return yield* carried(
      read,
      at,
      decodeCommand({
        command: command.command,
        ...(workingDirectory === undefined ? undefined : { workingDirectory })
      })
    )
  })

/**
 * The command of this name a repository gives: its `kitman.config.ts`'s, or without one its conventional task. A
 * config that lacks it gives none.
 */
export const repositoryCommand = (read: Option.Option<ReadRepository>, name: string) =>
  Effect.gen(function* () {
    return Option.isNone(read) ? undefined : yield* profileCommand(read.value, name)
  })

/** A Repository Command's command line, and the directory from the checkout's root it runs in. */
export type RepositoryCommandLine = NonNullable<Effect.Success<ReturnType<typeof repositoryCommand>>>

/** The repository's `setup` command, which prepares any checkout in its place; none leaves each checkout to its own. */
export const setupCommand = (read: Option.Option<ReadRepository>) =>
  Effect.gen(function* () {
    return Option.isNone(read) ? undefined : yield* profileCommand(read.value, 'setup')
  })

/** The repository's `release` command, read from `kitman.config.ts` only; never from conventional task runners. */
export const releaseCommand = (read: Option.Option<ReadRepository>) => {
  const config = configProfile(read)

  return config === undefined ? Effect.undefined : profileCommand(config, releaseCommandName)
}
