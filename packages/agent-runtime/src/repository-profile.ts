import { AfterMergeCommand, CheckName, ProfileChecks, RepositoryCheck, type AgentStepWorkUnit } from '@kitman/core'
import type { RepositoryProfile } from '@kitman-sh/sdk/repository'
import {
  evaluateRepositoryConfig,
  findRepositoryConfig,
  RepositoryConfigInvalid
} from '@kitman-sh/sdk/repository/evaluate'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import type { RunCheckouts } from './agent-step-executor'
import { runCommand } from './command'

/** The Repository Profile a checkout's `kitman.config.ts` gives, and the directory, from the checkout's root, it runs in. */
export type ReadProfile = {
  readonly file: string
  readonly directory: string
  readonly profile: RepositoryProfile
}

/**
 * The Repository Profile of the `kitman.config.ts` that applies at `pathPrefix` in `checkout`, or none without one. A
 * file that does not evaluate fails with its error; nothing falls back.
 */
export const readRepositoryProfile = (checkout: string, pathPrefix?: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const found = yield* findRepositoryConfig(checkout, pathPrefix ?? '')

    if (Option.isNone(found)) return Option.none<ReadProfile>()

    const profile = yield* evaluateRepositoryConfig(checkout, found.value)
    const directory = path.dirname(found.value)

    return Option.some<ReadProfile>({ file: found.value, directory: directory === '.' ? '' : directory, profile })
  })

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
export const profileChecks = (read: ReadProfile) =>
  Effect.gen(function* () {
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
            ...(workingDirectory === undefined ? undefined : { workingDirectory }),
            ...(check.pipeline === true ? { pipeline: true } : undefined),
            ...(check.readsTarget === true ? { readsTarget: true } : undefined),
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
 * The Repository Profile at the Run's base branch head, the default branch's when its branch is gone; none without a
 * `kitman.config.ts`. A file that does not evaluate fails with its error.
 */
export const profileAtBase = (source: ProfileSource, checkouts: RunCheckouts) =>
  Effect.gen(function* () {
    const at = (baseRevision?: string) =>
      checkouts.checkout(
        {
          runId: source.runId,
          id: `${source.id}-profile`,
          ...(baseRevision === undefined ? undefined : { baseRevision })
        },
        source.repoBinding
      )

    const atBase = yield* Effect.exit(at(source.baseline))

    if (Exit.isSuccess(atBase)) return yield* readRepositoryProfile(atBase.value, source.repoBinding.pathPrefix)

    const { baseline } = source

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

    return yield* readRepositoryProfile(yield* at(), source.repoBinding.pathPrefix)
  })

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
export const profileCommand = (read: ReadProfile, name: string) =>
  Effect.gen(function* () {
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
