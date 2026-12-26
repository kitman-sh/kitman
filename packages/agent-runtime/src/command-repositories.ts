import type { ForgeAccessPurpose, FurtherRepository, HeldRepository, VerificationWorkUnit } from '@kitman/core'
import { secretReference } from '@kitman/core/secret'
import { programLease } from '@kitman-sh/sdk/program'
import type { RunnerRpcClient } from '@kitman/live/rpc/runner-client'
import * as Data from 'effect/Data'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import type { GitCredential, RunCheckouts } from './agent-step-executor'
import { runCommand } from './command'
import {
  configProfile,
  profileAtHeadOf,
  profileNetwork,
  profileRepositories,
  repositoryCommand,
  type ProfileSource,
  type RepositoryCommandLine
} from './repository-profile'
import type { SecretRegistry } from './secret-proxy'

/** Kitman's answers about the further repositories of the command a Work Unit this Runner holds runs. */
export type CommandRepositories = {
  /** Records those the Repository Profile lists for the command, and answers where each is. */
  readonly hold: (
    work: VerificationWorkUnit,
    listed: readonly FurtherRepository[]
  ) => Effect.Effect<readonly HeldRepository[], Error>
  readonly access: (
    work: VerificationWorkUnit,
    repository: string,
    purpose: ForgeAccessPurpose
  ) => Effect.Effect<GitCredential | undefined, Error>
}

export const rpcCommandRepositories = (
  rpc: Pick<RunnerRpcClient, 'commandRepositories' | 'forgeAccess'>
): CommandRepositories => ({
  hold: (work, repositories) => rpc.commandRepositories({ lease: programLease(work), repositories }),
  access: (work, repository, purpose) => rpc.forgeAccess({ lease: programLease(work), purpose, repository })
})

export class CommandRepositoryRefused extends Data.TaggedError('CommandRepositoryRefused')<{
  readonly message: string
}> {}

const refused = (message: string) => new CommandRepositoryRefused({ message })

/** Shorter than what is left of the shortest-lived token a forge may answer with. */
const renewEvery: Duration.Input = '4 minutes'

/** `message` with the repository it is about, unless it already says so. */
const naming = (repository: string, message: string) =>
  message.includes(repository) ? message : `${repository}: ${message}`

const listedNames = (listed: readonly FurtherRepository[]) => listed.map(entry => entry.repository).join(', ')

/** What a merge to the repository's default branch approved for a command: its command line and further repositories. */
export type ApprovedCommand = {
  readonly line: RepositoryCommandLine
  readonly listed: readonly FurtherRepository[]
  readonly network: readonly string[]
  readonly branch: string
}

/** The full ref: git takes a tag named `origin/<branch>` before the branch. */
const headRef = (branch: string) => `refs/remotes/origin/${branch}`

/**
 * What the default branch approves for the command `name`, for which the Run's base branch lists `listed`: a Run can be
 * given any branch as its base, and only a merge changes the default one. Fails when it approves no repository.
 */
export const approvedCommand = (
  source: ProfileSource,
  name: string,
  listed: readonly FurtherRepository[],
  checkouts: RunCheckouts
) =>
  Effect.gen(function* () {
    const branch = source.repoBinding.defaultTargetBranch
    const { read } = yield* profileAtHeadOf(source, checkouts, branch, headRef(branch))
    const line = yield* repositoryCommand(read, name)
    const approved = profileRepositories(read, name)
    const config = configProfile(read)

    if (line === undefined || config === undefined || approved.length === 0)
      return yield* refused(
        `the default branch ${branch} does not list ${listedNames(listed)} for it, so no merge has approved that`
      )

    return {
      line,
      listed: approved,
      network: profileNetwork(config.profile),
      branch
    } satisfies ApprovedCommand
  })

/** Fails unless the default branch, as `checkout` last fetched it, holds its HEAD and each of the `tags` it deploys. */
export const requireMerged = ({ listed, branch }: ApprovedCommand, checkout: string, tags: readonly string[]) =>
  Effect.forEach(
    ['HEAD', ...tags.map(tag => `refs/tags/${tag}`)],
    revision =>
      Effect.gen(function* () {
        const merged = yield* runCommand('git', [
          '-C',
          checkout,
          'merge-base',
          '--is-ancestor',
          revision,
          headRef(branch)
        ]).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false)
        )

        if (!merged)
          return yield* refused(
            `it may use ${listedNames(listed)} only for what the default branch ${branch} holds, and ${revision} is not merged there`
          )
      }),
    { discard: true }
  )

/** The one variable a Loop program may set: the Deploy Loop names its target in it. */
const programVariables: ReadonlySet<string> = new Set(['KITMAN_DEPLOY_TARGET'])

/** Fails when the Loop program chose the command's `env`: a variable such as `BASH_ENV` can make it run other code. */
export const requireNoProgramEnvironment = (
  { listed }: ApprovedCommand,
  env: Readonly<Record<string, string>> = {}
) => {
  const chosen = Object.keys(env).filter(name => !programVariables.has(name))

  return chosen.length === 0
    ? Effect.void
    : refused(`it may use ${listedNames(listed)}, so its Step may not set ${chosen.join(', ')} in its env; use args`)
}

/** One credential of a held repository; `index` tells its reference from another's. */
type Transfer = {
  readonly index: number
  readonly repository: HeldRepository
  readonly purpose: ForgeAccessPurpose
  readonly credential: GitCredential
}

/** GitLab's tokens fetch or push, never both; a GitHub token that pushes also fetches. */
const purposesOf = ({ access, provider }: HeldRepository): readonly ForgeAccessPurpose[] =>
  access === 'read' ? ['fetch'] : provider === 'gitlab' ? ['fetch', 'push'] : ['push']

const transferReference = ({ index, purpose }: Transfer) => secretReference('repository', `${index}-${purpose}`)

const basic = (username: string, password: string) => Buffer.from(`${username}:${password}`).toString('base64')

const quoted = (text: string) => `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`

const header = (url: string, { credential: { username } }: Transfer, password: string) => [
  `[http ${quoted(url)}]`,
  '\textraHeader =',
  `\textraHeader = Authorization: Basic ${basic(username, password)}`
]

/**
 * Git configuration that reaches each repository over HTTPS with its own credential, and nothing else of its host. A
 * repository's `url` entries map it to itself, so that no shorter `insteadOf` of the Runner's user sends it elsewhere.
 * A push with a credential of its own goes to the URL with its user, whose `http` entry git prefers; it comes first,
 * since git adds the header of a better match to one it has already read.
 */
const gitConfig = (transfers: readonly Transfer[], passwordOf: (transfer: Transfer) => string) => {
  const repositories = [...new Set(transfers.map(transfer => transfer.repository))]

  return repositories
    .flatMap(repository => {
      const own = transfers.filter(transfer => transfer.repository === repository)
      const fetch = own.find(transfer => transfer.purpose === 'fetch')
      const push = own.find(transfer => transfer.purpose === 'push')
      const at = `${repository.host}/${repository.owner}/${repository.name}.git`
      const url = `https://${at}`
      const pushUrl = fetch === undefined || push === undefined ? url : `https://${push.credential.username}@${at}`
      const both = fetch ?? push

      return [
        `[url ${quoted(url)}]`,
        `\tinsteadOf = ${quoted(url)}`,
        `[url ${quoted(pushUrl)}]`,
        `\tpushInsteadOf = ${quoted(url)}`,
        ...(pushUrl === url || push === undefined ? [] : header(pushUrl, push, passwordOf(push))),
        ...(both === undefined ? [] : header(url, both, passwordOf(both)))
      ]
    })
    .map(line => `${line}\n`)
    .join('')
}

const countIn = (environment: Readonly<Record<string, string | undefined>>) => {
  const count = Number(environment['GIT_CONFIG_COUNT'] ?? '0')

  return Number.isSafeInteger(count) && count > 0 ? count : 0
}

/** Environment that adds `file` to the git configuration the `given` environment already carries. */
const including = (file: string, given: Readonly<Record<string, string | undefined>>) => {
  const count = countIn(given)

  return {
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: 'include.path',
    [`GIT_CONFIG_VALUE_${count}`]: file
  }
}

/** What a command's process gets of its further repositories, for the scope it was opened in. */
export type OpenedRepositories = {
  /** Points the command's git at them. */
  readonly env: Readonly<Record<string, string>>
  /** Where git reaches them. */
  readonly hosts: readonly string[]
  /** What a sandbox's proxy swaps the references in the git configuration for; none on the host. */
  readonly registry: SecretRegistry
  /** Every credential the command was given, renewed ones too, as its output could show them. */
  readonly secretValues: () => readonly string[]
  /**
   * Replaces the credentials before they expire until the scope closes. In a sandbox `hold` gives its proxy the new
   * ones; one that cannot be renewed is kept, since the forge ends it.
   */
  readonly renewing: (
    hold: (reference: string, entry: SecretRegistry[string]) => Effect.Effect<void, Error>
  ) => Effect.Effect<void>
}

/**
 * Opens the further repositories `listed` for the command `work` runs: a credential for each, in a git configuration
 * file in `directory`, which the caller removes when the command ends. Fails, naming the repository, when Kitman gives
 * none; the Runner's own git auth never stands in.
 */
export const openCommandRepositories = (input: {
  readonly source: CommandRepositories | undefined
  readonly work: VerificationWorkUnit
  readonly listed: readonly FurtherRepository[]
  readonly directory: string
  readonly sandboxed: boolean
  /** The environment the command gets beside this, whose git configuration is kept. */
  readonly given: Readonly<Record<string, string | undefined>>
  readonly renewEvery?: Duration.Input | undefined
}) =>
  Effect.gen(function* () {
    const { source, work, listed, sandboxed } = input
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    if (source === undefined)
      return yield* refused(`this Runner cannot ask Kitman for access to ${listedNames(listed)}`)

    const held = yield* source
      .hold(work, listed)
      .pipe(
        Effect.mapError(error =>
          refused(
            listed.some(entry => error.message.includes(entry.repository))
              ? error.message
              : `${listedNames(listed)}: ${error.message}`
          )
        )
      )

    const asked = held
      .flatMap(repository => purposesOf(repository).map(purpose => ({ repository, purpose })))
      .map((each, index) => ({ ...each, index }))

    const given = new Set<string>()

    const issue = Effect.forEach(asked, ({ repository, purpose, index }) =>
      source.access(work, repository.repository, purpose).pipe(
        Effect.mapError(error => refused(naming(repository.repository, error.message))),
        Effect.filterOrFail(
          credential => credential !== undefined,
          () => refused(`Kitman gave no token to ${purpose} ${repository.repository}`)
        ),
        Effect.map((credential): Transfer => {
          given.add(credential.password)
          given.add(basic(credential.username, credential.password))

          return { repository, purpose, index, credential }
        })
      )
    )

    const entryOf = ({ credential, repository }: Transfer) => ({ value: credential.password, hosts: [repository.host] })
    const file = path.join(input.directory, '.kitman-gitconfig')

    const written = (transfers: readonly Transfer[]) =>
      Effect.gen(function* () {
        const next = `${file}.next`

        yield* fs.writeFileString(
          next,
          gitConfig(transfers, transfer => (sandboxed ? transferReference(transfer) : transfer.credential.password)),
          { mode: 0o600 }
        )
        yield* fs.rename(next, file)
      })

    const first = yield* issue

    yield* written(first)

    const opened: OpenedRepositories = {
      env: including(file, input.given),
      hosts: [...new Set(held.map(repository => repository.host))],
      registry: sandboxed
        ? Object.fromEntries(first.map(transfer => [transferReference(transfer), entryOf(transfer)]))
        : {},
      secretValues: () => [...given],
      renewing: hold =>
        Effect.forever(
          Effect.sleep(input.renewEvery ?? renewEvery).pipe(
            Effect.andThen(issue),
            Effect.flatMap(transfers =>
              sandboxed
                ? Effect.forEach(transfers, transfer => hold(transferReference(transfer), entryOf(transfer)), {
                    discard: true
                  })
                : written(transfers)
            ),
            Effect.catch(error => Effect.logWarning('command_repositories_not_renewed', work.id, error.message))
          )
        )
    }

    return opened
  })
