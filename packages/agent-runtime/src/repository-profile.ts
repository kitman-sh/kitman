import { AfterMergeCommand, CheckName, ProfileChecks, RepositoryCheck, type AgentStepWorkUnit } from '@kitman/core'
import { checkRules, checkServicesFile, type CheckRule } from '@kitman/core/check-scripts'
import type { RepositoryProfile } from '@kitman-sh/sdk/repository'
import {
  evaluateRepositoryConfig,
  findRepositoryConfig,
  RepositoryConfigInvalid,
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
import { runCommand } from './command'
import { readConventions, type Conventions } from './repository-conventions'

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

/** Whether a repository gave its conventional tasks, so what they lack falls back to what Kitman approved. */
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
type ProfileSource = {
  readonly runId: string
  readonly id: string
  readonly baseline?: string | undefined
  readonly repoBinding: NonNullable<AgentStepWorkUnit['repoBinding']>
}

/**
 * The Repository Profile at the Run's base branch head, the default branch's when its branch is gone; without a
 * `kitman.config.ts` its conventional tasks, or none. A file that does not evaluate fails with its error.
 */
export const profileAtBase = (source: ProfileSource, checkouts: RunCheckouts) =>
  Effect.gen(function* () {
    const readAt = (baseRevision?: string) =>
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
          worktree => readRepositoryProfile(worktree, source.repoBinding.pathPrefix)
        )
      )

    const atBase = yield* Effect.exit(readAt(source.baseline))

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
            runCommand('git', ['-C', repository, 'rev-parse', '--verify', '--quiet', `${baseline}^{commit}`])
          )
        )
      )

    if (!gone) return yield* Effect.failCause(atBase.cause)

    return yield* readAt()
  })

/** A check with the file it comes from. */
export type LocalCheck = RepositoryCheck & { readonly source: string }

const emptyRules: Readonly<Record<string, CheckRule>> = {}

/** Reads per-check changed-mode rules from `.kitman/checks.json`, if present. */
const readCheckRules = (checkout: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = path.join(checkout, checkServicesFile)

    if (!(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false)))) return emptyRules

    const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => undefined))

    return checkRules(text)
  })

/** Applies `.kitman/checks.json` rules to a resolved check without overriding explicit `kitman.config.ts` fields. */
const withCheckRule = (check: LocalCheck, rule: CheckRule | undefined, fromConfig: boolean): LocalCheck => {
  if (rule === undefined) return check

  const changedCommand = fromConfig
    ? (check.changedCommand ?? rule.changedCommand)
    : (rule.changedCommand ?? check.changedCommand)

  const paths = fromConfig ? (check.paths ?? rule.paths) : (rule.paths ?? check.paths)

  return {
    ...check,
    ...(changedCommand === undefined ? undefined : { changedCommand }),
    ...(paths === undefined || paths.length === 0 ? undefined : { paths: [...paths] })
  }
}

/**
 * The checks the working tree at `checkout` resolves at `pathPrefix`, as a verification runs them, each with where it
 * comes from: its `kitman.config.ts`, a config that extends, or the task runner file of a conventional task, at the
 * checkout's root when `pathPrefix` has none. With them, what a verification gives them: the `setup` command, the
 * hosts they may reach and the checks given a Postgres.
 */
export const readLocalChecks = (checkout: string, pathPrefix: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const found = yield* findRepositoryConfig(checkout, pathPrefix)
    const rules = yield* readCheckRules(checkout)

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

      return {
        checks: read.conventions.checks.map(({ name, command, changedCommand, source }): LocalCheck =>
          withCheckRule(
            {
              name,
              command,
              ...(changedCommand === undefined ? undefined : { changedCommand }),
              ...inDirectory(read.directory),
              source
            },
            rules[name],
            false
          )
        ),
        setup: yield* profileCommand(read, 'setup'),
        network: [],
        postgresChecks: undefined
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
      checks: checks.map((check): LocalCheck =>
        withCheckRule(
          {
            ...check,
            source: resolved.sources.checks[check.name] ?? read.file
          },
          rules[check.name],
          true
        )
      ),
      setup: yield* profileCommand(read, 'setup'),
      network: profileNetwork(read.profile),
      postgresChecks: postgresChecks(read.profile)
    }
  })

/** The read's `kitman.config.ts` Profile; none for conventional tasks, which give no hosts or constraints. */
export const configProfile = (read: Option.Option<ReadRepository>) =>
  Option.isSome(read) && !isConventions(read.value) ? read.value : undefined

/** The hosts a Profile lets its repository's Steps and checks reach beyond the default, lower-cased as Kitman keeps hosts. */
export const profileNetwork = (profile: RepositoryProfile) => [
  ...new Set((profile.network ?? []).map(host => host.toLowerCase()))
]

/** The work with `network` added to the hosts Kitman allowed it. */
export const withHosts = <W extends { readonly hosts?: readonly string[] | undefined }>(
  work: W,
  network: readonly string[]
): W => (network.length === 0 ? work : { ...work, hosts: [...new Set([...(work.hosts ?? []), ...network])] })

/** A Profile's standing constraints as Kitman holds a Run to them: trimmed, each once. */
export const profileConstraints = (profile: RepositoryProfile) => [
  ...new Set((profile.constraints ?? []).map(constraint => constraint.trim()).filter(constraint => constraint !== ''))
]

/** The checks a Profile's `sandbox.services` give a Postgres. */
export const postgresChecks = (profile: RepositoryProfile) => [
  ...new Set((profile.sandbox?.services ?? []).flatMap(service => (service.kind === 'postgres' ? service.checks : [])))
]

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
 * The command of this name a repository gives: its `kitman.config.ts`'s, or without one the one Kitman approved, else
 * its conventional task. A config that lacks it gives none.
 */
export const repositoryCommand = <A>(read: Option.Option<ReadRepository>, name: string, approved: A | undefined) =>
  Effect.gen(function* () {
    if (Option.isNone(read)) return approved

    if (isConventions(read.value)) return approved ?? (yield* profileCommand(read.value, name))

    return yield* profileCommand(read.value, name)
  })

/** The repository's `setup` command, which prepares any checkout in its place; none leaves each checkout to its own. */
export const setupCommand = (read: Option.Option<ReadRepository>) =>
  Effect.gen(function* () {
    return Option.isNone(read) ? undefined : yield* profileCommand(read.value, 'setup')
  })
