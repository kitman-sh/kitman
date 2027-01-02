import {
  findForbiddenRepoBindingSecretPath,
  loopSafeTextMaxLength,
  networkHostsOverlap,
  platformNotRun,
  PolicyName,
  redactCredentials,
  withPolicyBlock,
  afterMergeCommandName,
  type AfterMergeCommand,
  type AgentEvent,
  type AttemptTokens,
  type AgentStepWorkUnit,
  type ForgeAccessPurpose,
  type ForgeTransferPurpose,
  type HeldConstraints,
  type HarnessUsageReading,
  type ProfileConstraints,
  type ProjectPlatform,
  type RunnerAppliedChange,
  type ResolvedChange,
  type RunnerExecutionBackend,
  type TranscriptAppendEntry,
  type WorkUnitHeartbeatResult,
  type HarnessHold,
  type RefusedPush,
  type StepRestart,
  type StepQuestionReply,
  type WorkUnitFailureClass,
  type WorkUnitOutcome
} from '@kitman/core'
import { NetworkHostsChanged, RunSettled, UpdateAvailable, WorkAvailable } from '@kitman/live/rpc/runner'
import { checkpointSessionFile } from '@kitman/core/run-file'
import type { RunnerHostCause } from '@kitman/core/runner-host-cause'
import * as RuntimeType from '@kitman/core/runtime-type'
import { toIso } from '@kitman/core/time'
import { programLease, uploadRunFile, type RunFileClient } from '@kitman-sh/sdk/program'
import { boundChange, EvidenceLimits, looksSecret } from '@kitman/oversight/domain'
import type { RunnerRpcClient } from '@kitman/live/rpc/runner-client'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Data from 'effect/Data'
import * as Duration from 'effect/Duration'
import * as Predicate from 'effect/Predicate'
import * as Effect from 'effect/Effect'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import type { ChildProcessSpawner } from 'effect/process'
import * as Ref from 'effect/Ref'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import * as Semaphore from 'effect/Semaphore'
import { homedir } from 'node:os'
import { type AgentForgeAccess, agentForge } from './agent-forge'
import { catchUpReport } from './catch-up'
import {
  checkoutTree,
  forgetCheckouts,
  gitAlone,
  gitAt,
  gitIn,
  isCheckout,
  mergeInto,
  settleCheckout,
  stageAll,
  takeTree,
  withScratchIndex,
  type Git,
  type RepositoryGit
} from './checkout-git'
import type { CommandOutOfMemory } from './agent-backend'
import { type KeptLogins, LoginInCommit, loginGuard, type LoginGuard } from './login-guard'
import { ChangeNotBroughtBack, CheckEnvironmentLost } from './check-environment'
import { preparing } from './checks-under-way'
import { conflictMarker, conflictRegions, reformatsMergedLines } from './conflict-resolution'
import { appliedMessage, authorOf, changeSpan, needsNothing } from './merged-change'
import { harnessAdapter, modelHosts, type HarnessAdapter } from './harness-adapters'
import { dockerHome } from './docker-sandbox'
import type { ParkedStep } from './environment/parked-step'
import { stepCheckout } from './environment/step-checkout'
import { warmBases, type SeedWorktreeResult, type WarmBases } from './warm-bases'
import { workspaceRetention, type SettledRunInfo, type WorkspaceRetention } from './workspace-retention'
import {
  conversationSessionName,
  findSession,
  packConversation,
  packStampedSession,
  pruneClaudeWorktreeProjectDir,
  restoreSession,
  sameSessionStamp,
  sessionStamp,
  type RolloutDirectories,
  type SessionStamp,
  transcriptSource,
  worktreeSessionDirectory,
  type TranscriptSource
} from './harness-sessions'
import { transcriptJournal } from './transcript-journal'
import { claudeRateLimitsFileName, usesClaudeSubscription } from './agent-step-attempt'
import {
  loggedProviderRefusal,
  readClaudeStatusLineUsage,
  sessionLines,
  transcriptRelay,
  type ProviderRefusal
} from './transcript-relay'
import { harnessErrorDiagnosis, harnessLogErrors } from './harness-error-diagnosis'
import type { SecretRefusal } from './secret-proxy'
import { RepoMaterializationError, repositoryUrl } from './repo-materializer'
import type { NetworkHostWatch } from './network-host-watch'
import {
  bundled,
  heldDelivery,
  heldRevision,
  pushFailure,
  WorkflowPushRefused,
  type BundledSince,
  type HeldDelivery
} from './refused-push'
import { withProcessLock } from './process-lock'
import { controlFailureKind, type HarnessSpend, type ReplicaSignals } from './runner-replica'
import type { AgentCommandWatch } from './step-processes'
import { tempDirectoryScoped } from './temp-directory'
import {
  approvedNetwork,
  configProfile,
  noRepositoryNetwork,
  profileAtBaseWhere,
  profileAtHead,
  profileDeclaresPostgres,
  remoteBranch,
  profileSignsOff,
  readRepositoryProfile,
  repositoryCommand,
  type RepositoryNetwork,
  setupCommand,
  withHosts,
  type WithPrivateHosts,
  withProfilePolicies
} from './repository-profile'
import { conventionFiles, type SetupStep } from './repository-conventions'
import type { AfterMergeUnrun } from './verification-executor'
import { stepSandbox } from './sandbox-host'
import type { BringUpStepSurfaces } from './step-surfaces'
import { repositoryConfigFile } from '@kitman-sh/sdk/repository/evaluate'

const newSessionId = SecureRandom.SecureRandom.pipe(
  Effect.flatMap(random => random.uuidV4()),
  Effect.provide(SecureRandom.layerWebCrypto)
)

/**
 * A clone, fetch or push moves the repository over the network: a large one outlasts runCommand's 2 minutes (a 1 GB
 * clone needs about 70 Mbit/s to fit), and one cut short is started again from nothing, so it would never finish.
 */
const transfer = { timeout: '30 minutes' } as const

/** What git says when the forge answers 401 to the credential it was given: it would ask for another one. */
const credentialRefused = /could not read (?:Username|Password)|Authentication failed/i

/** The forge answered 401 to each credential Kitman issued for a transfer. */
export class ForgeCredentialRefused extends Data.TaggedError('ForgeCredentialRefused')<{
  readonly host: string
  readonly repository: string
}> {
  override get message() {
    return `${this.host} refused Kitman's access to ${this.repository} (HTTP 401) ${credentialTries} times in a row. Check the repository's entered token, if it has one, and its forge connection.`
  }
}

/** Whether the forge refused Kitman's credentials for a transfer, or Kitman refused to issue one. */
const accessRefused = (error: Error) => error instanceof ForgeCredentialRefused || error instanceof ForgeAccessRefused

/**
 * Whether a transfer went through. Refused access fails instead, as it says nothing of what the forge holds, and so does
 * a push refused for a workflow file, which is held for a person.
 */
export const transferred = <A, E extends Error, R>(transfer: Effect.Effect<A, E, R>) =>
  transfer.pipe(
    Effect.as(true),
    Effect.catchIf(
      error => !accessRefused(error) && !(error instanceof WorkflowPushRefused),
      () => Effect.succeed(false)
    )
  )

/** How often a transfer is tried, each time with another credential, while the forge refuses Kitman's. */
const credentialTries = 5

/**
 * Runs a transfer, and again with a credential asked for anew while the forge refuses Kitman's: GitLab may not know a
 * token yet in the second after it made it, and one kept may have been revoked. The Runner's own git auth, refused,
 * stays refused.
 */
export const withForgeAccess = <A, E extends Error, R>(
  { env, issued }: TransferAccess,
  transfer: (env: TransferEnv) => Effect.Effect<A, E, R>
): Effect.Effect<A, E | ForgeCredentialRefused | ForgeAccessRefused, R> => {
  const reached = Effect.flatMap(env, transfer)

  if (issued === undefined) return reached

  const attempt = (tried: number): Effect.Effect<A, E | ForgeCredentialRefused | ForgeAccessRefused, R> =>
    reached.pipe(
      Effect.catchIf(
        error => credentialRefused.test(error.message),
        () =>
          tried === credentialTries
            ? Effect.fail(new ForgeCredentialRefused({ host: issued.host, repository: issued.repository }))
            : Effect.sleep(Duration.seconds(2 ** (tried - 1))).pipe(
                Effect.andThen(issued.renew),
                Effect.andThen(Effect.suspend(() => attempt(tried + 1)))
              )
      )
    )

  return attempt(1)
}

/** A git command that reaches the remote, preparing the watched Verification's checks if one runs it. */
export const gitTransfer = (git: RepositoryGit, access: TransferAccess, ...args: Parameters<Git>) =>
  preparing(withForgeAccess(access, env => git.with({ ...transfer, env })(...args)))

/** How long a transfer that failed for a moment waits before its first retry; each later one waits twice as long. */
export const TransferRetryWait = Context.Reference<Duration.Input>('kitman/agent-runtime/TransferRetryWait', {
  defaultValue: () => '2 seconds'
})

/**
 * A Step's work is gone if its last push fails, and a stalled one usually goes through; a rejected one never does, nor
 * one refused for a workflow file. `gitTransfer` has already retried a refused credential of Kitman's.
 */
const pushTransfer = (git: RepositoryGit, access: TransferAccess, ...args: readonly string[]) =>
  Effect.flatMap(Effect.service(TransferRetryWait), retryWait =>
    gitTransfer(git, access, 'push', ...args).pipe(
      Effect.mapError(pushFailure),
      Effect.retry({
        schedule: Schedule.exponential(retryWait),
        times: 3,
        while: error =>
          !(error instanceof WorkflowPushRefused) && !error.message.includes('[rejected]') && !accessRefused(error)
      })
    )
  )

/** What git says when the forge, or the way to it, failed for a moment: a 5xx, a dropped connection, a stall. */
const forgeHiccup =
  /HTTP 5\d\d|returned error: 5\d\d|Operation too slow|Connection reset|Connection timed out|Failed to connect|Could not resolve host|remote end hung up unexpectedly|early EOF|unexpected disconnect|was not closed cleanly|SSL_read|TLS connection was non-properly terminated/i

/**
 * What git says when another git process changed or locked a reference as a fetch came to write it. A reference git
 * cannot read, or may not write, is no such race.
 */
const lostReferenceRace =
  /cannot lock ref '.+': (?:is at |reference already exists|reference is missing|unable to resolve reference '.+'(?!:))|Another git process seems to be running/

const passes = (error: Error) => forgeHiccup.test(error.message) || lostReferenceRace.test(error.message)

/**
 * The Runner could not clone or fetch the repository through a forge outage, or because other git processes kept its
 * references from it; Kitman starts the Step again.
 */
export class ForgeUnreachable extends Data.TaggedError('ForgeUnreachable')<{ readonly message: string }> {}

/** Retries a transfer through a failure that passes, and fails with ForgeUnreachable once retrying is spent. */
const throughPassingFailures = <A, E extends Error, R>(transfer: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.service(TransferRetryWait), retryWait =>
    transfer.pipe(
      Effect.retry({
        schedule: Schedule.exponential(retryWait).pipe(Schedule.jittered),
        times: 4,
        while: passes
      }),
      Effect.mapError(error => (passes(error) ? new ForgeUnreachable({ message: error.message }) : error))
    )
  )

/**
 * A fetch that may write references of the Runner's clone, which its worktrees share. It is quiet, as git's error would
 * otherwise be cut from the end of its output by a line for each reference it updated.
 */
export const gitFetch = (
  git: RepositoryGit,
  access: TransferAccess,
  args: readonly string[],
  { timeout }: { readonly timeout: Duration.Input } = transfer
) =>
  preparing(
    throughPassingFailures(withForgeAccess(access, env => git.with({ timeout, env })('fetch', '--quiet', ...args)))
  )

const forgeUnreachableOutcome = (unreachable: ForgeUnreachable): WorkUnitOutcome => ({
  status: 'failed',
  failureSummary: redactCredentials(`The Runner could not fetch the repository: ${unreachable.message}`).slice(
    0,
    4_000
  ),
  restart: { reason: 'forge_unreachable' }
})

const unstartedOutcome = (unreachable: ForgeUnreachable): WorkUnitOutcome => ({
  ...forgeUnreachableOutcome(unreachable),
  harnessStarted: false
})

/** A checkpoint push runs uninterruptibly, so a Runner stopping waits for it: it gets less than a transfer. */
const checkpointTransfer = { timeout: '5 minutes' } as const

type RepoBinding = NonNullable<AgentStepWorkUnit['repoBinding']>

/** What a checkout reads of the Step it is for. */
type CheckoutWork = {
  readonly runId: string
  readonly id: string
  readonly baseRevision?: string | undefined
  readonly checkout?: AgentStepWorkUnit['checkout'] | undefined
  readonly branch?: string | undefined
  readonly runBaseRevision?: string | undefined
}

/** A forge credential Kitman issues for a RepoBinding's git transfers. */
export type GitCredential = { readonly username: string; readonly password: string }

/** Kitman's credential for a RepoBinding's transfer; without one the Runner's own git auth reaches the remote. */
export type GitCredentials = (
  repoBinding: RepoBinding,
  purpose: ForgeTransferPurpose
) => Effect.Effect<GitCredential | undefined, Error>

/** Kitman's credential for the repository of a Work Unit this Runner holds, for `purpose` alone. */
export type ForgeAccess = (
  work: Parameters<typeof programLease>[0],
  purpose: ForgeAccessPurpose
) => Effect.Effect<GitCredential | undefined, Error>

export const rpcForgeAccess =
  (rpc: Pick<RunnerRpcClient, 'forgeAccess'>): ForgeAccess =>
  (work, purpose) =>
    rpc.forgeAccess({ lease: programLease(work), purpose })

/** The credentials of one Work Unit's checkouts, whichever of its repository's transfers asks. */
export const workUnitCredentials = (
  access: ForgeAccess | undefined,
  work: Parameters<ForgeAccess>[0]
): GitCredentials | undefined => (access === undefined ? undefined : (_repoBinding, purpose) => access(work, purpose))

/** The credentials of the transfers that belong to no Work Unit; these push only to delete settled Runs' checkpoint refs. */
export const rpcRunnerCredentials =
  (rpc: Pick<RunnerRpcClient, 'repositoryFetchAccess' | 'checkpointCleanupAccess'>): GitCredentials =>
  ({ id }, purpose) =>
    purpose === 'push' ? rpc.checkpointCleanupAccess(id) : rpc.repositoryFetchAccess(id)

/** Kitman refused the transfer itself, so the Runner's own git auth must not carry it out either. */
export class ForgeAccessRefused extends Data.TaggedError('ForgeAccessRefused')<{
  readonly code: string | undefined
  readonly status: number | undefined
  readonly message: string
}> {}

const forgeRefusal = (error: Error) =>
  controlFailureKind(error) === 'transient'
    ? undefined
    : new ForgeAccessRefused({
        code: 'code' in error && RuntimeType.isString(error.code) ? error.code : undefined,
        status: 'status' in error && RuntimeType.isNumber(error.status) ? error.status : undefined,
        message: error.message
      })

/** Env a git transfer runs with; empty for git commands that reach no remote. */
type TransferEnv = Readonly<Record<string, string>>

/** What a transfer reaches its remote with. */
export type TransferAccess = {
  /** With the credential Kitman issued last, so a renewed one also serves the transfers after it. */
  readonly env: Effect.Effect<TransferEnv>
  /** Where `env` holds a credential Kitman issued; without it the Runner's own git auth is used. */
  readonly issued?: {
    readonly host: string
    readonly repository: string
    /** Asks Kitman for another credential for `env`, which keeps the one it has while Kitman can't be reached. */
    readonly renew: Effect.Effect<void, ForgeAccessRefused>
  }
}

/**
 * Where and how git reaches a RepoBinding's forge. With Kitman's credential it is the repository over HTTPS, the
 * credential an auth header for that host only, given in the environment of the one git process: never in argv,
 * a URL, git config on disk, or anything the agent's sandbox sees. Git never prompts: a Runner has no terminal.
 * Such a transfer reads no global git config: an operator's `url.<ssh>.insteadOf https://…` would send it back
 * over SSH without the credential. System config and proxy variables still apply.
 * ponytail: the forge's HTTPS clone URL is assumed to be `https://<host>/<owner>/<name>.git`, as `repositoryUrl` does.
 */
const httpsUrl = (repoBinding: RepoBinding) =>
  `https://${repoBinding.host}/${repoBinding.owner}/${repoBinding.name}.git`

export const gitRemote = (repoBinding: RepoBinding, credential: GitCredential | undefined) => {
  if (credential === undefined) return { url: repositoryUrl(repoBinding), env: { GIT_TERMINAL_PROMPT: '0' } }

  const basic = Buffer.from(`${credential.username}:${credential.password}`).toString('base64')

  return {
    url: httpsUrl(repoBinding),
    env: {
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `http.https://${repoBinding.host}/.extraHeader`,
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`
    }
  }
}

const clonePermits = new Map<string, Semaphore.Semaphore>()

/** `<root>/locks/<repoBindingId>` for the clone `<root>/repos/<repoBindingId>`. */
const cloneLock = (directory: string) => directory.replace(/\/repos\/([^/]+)$/u, '/locks/$1')

/**
 * One at a time in a clone: a replica runs several Steps, git cannot clone or fetch into one repository twice, and while
 * a Runner updates two of its processes use the clone.
 */
export const inClone =
  (directory: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) => {
    const permit = clonePermits.get(directory) ?? Semaphore.makeUnsafe(1)

    clonePermits.set(directory, permit)

    return permit.withPermits(1)(withProcessLock(cloneLock(directory))(effect))
  }

/** Attempts whose worktrees are in use, by Run directory, shared by every `runCheckouts` of the process. */
const liveAttempts = new Map<string, Set<string>>()

const runPermits = new Map<string, Semaphore.Semaphore>()

/** What the name of an attempt's Transcript journal adds to that of its worktree, which it is beside. */
const journalSuffix = '.transcript.json'

/** One at a time in a Run's directory: an attempt's start and the Run's drop must not interleave. */
const inRunDirectory =
  (directory: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) => {
    const permit = runPermits.get(directory) ?? Semaphore.makeUnsafe(1)

    runPermits.set(directory, permit)

    return permit.withPermits(1)(effect)
  }

/** The replica's clone of a repository, which its Runs' checkouts are worktrees of. */
export const repositoryClone = (rootDir: string, repoBindingId: string) => `${rootDir}/repos/${repoBindingId}`

/** Where a replica keeps the state directories of the Surfaces its Steps are given. */
export const surfaceStateRoot = (rootDir: string) => `${rootDir}/surfaces`

/**
 * A replica's checkouts of Runs: `<root>/runs/<runId>/<attempt>`, each a worktree of one clone per repository. They
 * are a cache: everything a Run needs is in Kitman or on its branch.
 */
export const runCheckouts = (
  rootDir: string,
  credentials?: GitCredentials,
  options?: { readonly warmBases?: WarmBases; readonly home?: string }
) => {
  const runsDir = `${rootDir}/runs`
  const reposDir = `${rootDir}/repos`
  const home = options?.home ?? homedir()
  const bases = options?.warmBases ?? warmBases({ basesDir: `${rootDir}/bases`, runsDir })
  const seededByWorktree = new Map<string, SeedWorktreeResult>()

  /** Kitman's credential for one transfer; undefined when it issues none or can't be reached. */
  const issuedCredential = (repoBinding: RepoBinding, purpose: ForgeTransferPurpose) =>
    credentials === undefined
      ? Effect.undefined
      : credentials(repoBinding, purpose).pipe(
          Effect.catch(error => {
            const refusal = forgeRefusal(error)

            return refusal === undefined
              ? Effect.as(Effect.logWarning('runner_git_credential_unavailable', error.message), undefined)
              : Effect.fail(refusal)
          })
        )

  /** The binding's remote, with a credential asked for each transfer: a long Step outlives an hour-long token. */
  const remote = (repoBinding: RepoBinding, purpose: ForgeTransferPurpose) =>
    Effect.gen(function* () {
      const credential = yield* issuedCredential(repoBinding, purpose)
      const { url, env } = gitRemote(repoBinding, credential)

      if (credential === undefined) return { url, access: { env: Effect.succeed(env) } satisfies TransferAccess }

      const newest = yield* Ref.make<TransferEnv>(env)

      const access: TransferAccess = {
        env: Ref.get(newest),
        issued: {
          host: repoBinding.host,
          repository: `${repoBinding.owner}/${repoBinding.name}`,
          renew: Effect.flatMap(issuedCredential(repoBinding, purpose), renewed =>
            renewed === undefined ? Effect.void : Ref.set(newest, gitRemote(repoBinding, renewed).env)
          )
        }
      }

      return { url, access }
    })

  /** The replica's clone of the repository, as it last fetched it. */
  const cloned = (repoBinding: RepoBinding) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const forbidden = findForbiddenRepoBindingSecretPath(repoBinding)

      if (forbidden !== undefined)
        return yield* new RepoMaterializationError({
          message: `RepoBinding contains forbidden secret-like value at ${forbidden}`
        })

      const directory = repositoryClone(rootDir, repoBinding.id)
      const { url, access } = yield* remote(repoBinding, 'fetch')

      if (yield* fs.exists(directory)) {
        // The stored URL: `remote get-url` applies the host's `insteadOf` rewrites, so it can name another URL.
        const origin = (yield* gitIn(directory)('config', '--get', 'remote.origin.url')).trim()

        // A clone made before Kitman issued a credential, or since it stopped, moves to the binding's other URL.
        if (origin !== repositoryUrl(repoBinding) && origin !== httpsUrl(repoBinding))
          return yield* new RepoMaterializationError({
            message: 'Existing runner-managed repository cache failed validation.'
          })

        if (origin !== url) yield* gitIn(directory)('remote', 'set-url', 'origin', url)
      } else
        yield* throughPassingFailures(
          gitTransfer(gitAlone, access, 'clone', '--origin', 'origin', '--no-checkout', url, directory).pipe(
            Effect.tapError(() => Effect.ignore(fs.remove(directory, { recursive: true, force: true })))
          )
        )

      return { directory, access }
    })

  const fetch = (directory: string, access: TransferAccess) => gitFetch(gitIn(directory), access, ['--prune', 'origin'])

  /** Waiting for the clone counts as preparing too: another attempt may hold it through a long fetch. */
  const inCloneOf =
    (repoBinding: RepoBinding) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      preparing(inClone(repositoryClone(rootDir, repoBinding.id))(effect))

  /** The replica's clone of the repository, for commands that ask its origin, so not fetched. */
  const clone = (repoBinding: RepoBinding) =>
    inCloneOf(repoBinding)(Effect.map(cloned(repoBinding), ({ directory }) => directory))

  /** The commit origin's `tag` names now, which the clone's tag then names too; none when origin has no such tag. */
  const tagCommit = (repoBinding: RepoBinding, tag: string) =>
    Effect.gen(function* () {
      const { directory, access } = yield* cloned(repoBinding)
      const ref = `refs/tags/${tag}`

      const git = gitIn(directory)
      const listed = yield* throughPassingFailures(gitTransfer(git, access, 'ls-remote', 'origin', ref))

      if (listed.trim() === '') return undefined

      // An ordinary fetch keeps a tag the clone holds, even once origin moved it.
      yield* gitFetch(git, access, ['--no-tags', '--force', 'origin', `${ref}:${ref}`])

      return (yield* git('rev-parse', '--verify', `${ref}^{commit}`)).trim()
    }).pipe(inCloneOf(repoBinding))

  /** What a transfer of the binding's for `purpose` reaches its remote with, asked for just before it. */
  const transferAccess = (repoBinding: RepoBinding | undefined, purpose: ForgeTransferPurpose) =>
    repoBinding === undefined
      ? Effect.succeed<TransferAccess>({ env: Effect.succeed({}) })
      : Effect.map(remote(repoBinding, purpose), ({ access }) => access)

  /** Whether `revision` is a commit id this clone already holds; a ref such as `origin/main` may have moved. */
  const holds = (directory: string, revision: string | undefined) =>
    revision === undefined || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision)
      ? Effect.succeed(false)
      : Effect.map(Effect.exit(gitIn(directory)('cat-file', '-e', `${revision}^{commit}`)), Exit.isSuccess)

  /** Fetches a commit the clone lacks, such as one its branch was moved off, which no fetch of the branches brings. */
  const hold = (repoBinding: RepoBinding, commit: string) =>
    Effect.gen(function* () {
      const { directory, access } = yield* cloned(repoBinding)

      if (!(yield* holds(directory, commit))) yield* gitFetch(gitIn(directory), access, ['origin', commit])
    }).pipe(inCloneOf(repoBinding))

  /**
   * Where a write Step on a branch the Run took over starts: the branch's head when it holds the Step's base, so commits
   * pushed to it since the Run's last Step are not merged into the Step's work afterwards.
   */
  const startRevision = (repository: string, work: CheckoutWork, base: string) =>
    Effect.gen(function* () {
      if (work.checkout !== 'write' || work.branch === undefined || work.runBaseRevision !== `origin/${work.branch}`)
        return base

      const head = work.runBaseRevision

      if (base === head) return base

      const holdsBase = yield* Effect.exit(gitIn(repository)('merge-base', '--is-ancestor', base, head))

      return Exit.isSuccess(holdsBase) ? head : base
    })

  /**
   * Fails when a checkpoint on a branch the Run took over started before the branch's head, so the Step starts from the
   * head instead and its result applies cleanly; an unreachable forge keeps the checkpoint.
   */
  const refuseBehindBranch = (
    repository: string,
    work: CheckoutWork,
    checkpoint: { readonly ref: string; readonly revision: string },
    access: TransferAccess
  ) =>
    Effect.gen(function* () {
      const { branch } = work

      if (work.checkout !== 'write' || branch === undefined || work.runBaseRevision !== `origin/${branch}`) return

      if (Exit.isFailure(yield* Effect.exit(fetch(repository, access)))) return

      const holdsHead = yield* Effect.exit(
        gitIn(repository)('merge-base', '--is-ancestor', `origin/${branch}`, `${checkpoint.revision}^`)
      )

      if (Exit.isFailure(holdsHead))
        return yield* new CheckpointBehindBranch({
          ref: checkpoint.ref,
          branch,
          head: (yield* gitIn(repository)('rev-parse', `origin/${branch}`)).trim()
        })
    })

  /** Marks the attempt's worktree in use until the scope closes, so its Run's drop leaves it. */
  const inUse = (work: CheckoutWork) =>
    Effect.acquireRelease(
      inRunDirectory(`${runsDir}/${work.runId}`)(
        Effect.sync(() => {
          const runDir = `${runsDir}/${work.runId}`
          const live = liveAttempts.get(runDir) ?? new Set<string>()

          live.add(work.id)
          liveAttempts.set(runDir, live)
        })
      ),
      () =>
        Effect.sync(() => {
          const runDir = `${runsDir}/${work.runId}`
          const live = liveAttempts.get(runDir)

          live?.delete(work.id)

          if (live?.size === 0) liveAttempts.delete(runDir)
        })
    )

  /** Removes one worktree directory, its Claude session dir, and prunes git worktree metadata. */
  const removeWorktree = (work: Pick<CheckoutWork, 'runId' | 'id'>, repoBinding: RepoBinding) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const worktree = path.join(runsDir, work.runId, work.id)
      const realWorktree = yield* fs.realPath(worktree).pipe(Effect.orElseSucceed(() => undefined))

      seededByWorktree.delete(worktree)
      yield* forgetCheckouts(worktree)
      yield* Effect.ignore(fs.remove(worktree, { recursive: true, force: true }))
      yield* pruneClaudeWorktreeProjectDir(worktree, home, realWorktree)

      const repository = repositoryClone(rootDir, repoBinding.id)

      if (yield* fs.exists(repository))
        yield* Effect.ignore(gitIn(repository)('worktree', 'prune')).pipe(inCloneOf(repoBinding))
    })

  /** Checks out the attempt's base revision, or the workspace a checkpoint holds, in use until the scope closes. */
  const checkout = (
    work: CheckoutWork,
    repoBinding: RepoBinding,
    checkpoint?: { readonly ref: string; readonly revision: string },
    checkoutOptions?: {
      readonly seed?: boolean
      readonly removeOnClose?: boolean
      readonly fetch?: boolean
      /** The checkpoint holds finished work, which goes to its branch however far that has moved. */
      readonly finished?: boolean
    }
  ) =>
    Effect.gen(function* () {
      yield* inUse(work)

      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { directory: repository, access } = yield* cloned(repoBinding)
      const worktree = path.join(runsDir, work.runId, work.id)
      const shouldSeed = checkoutOptions?.seed !== false

      if (checkoutOptions?.removeOnClose === true)
        yield* Effect.addFinalizer(() => Effect.ignore(removeWorktree(work, repoBinding)))

      // A checkpoint fetches its own ref below. Otherwise origin is fetched every time unless the caller opted out
      // (`fetch: false`, e.g. after already fetching for this verification or for a held immutable commit id). An
      // immutable commit id that is not yet held is still fetched. A base commit already here still starts the Step
      // when the forge cannot be reached.
      const isImmutableRevision =
        work.baseRevision !== undefined && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(work.baseRevision)

      const shouldFetch =
        checkpoint === undefined &&
        (checkoutOptions?.fetch !== false || (isImmutableRevision && !(yield* holds(repository, work.baseRevision))))

      if (shouldFetch) {
        const fetched = yield* Effect.exit(fetch(repository, access))

        if (Exit.isFailure(fetched)) {
          if (work.baseRevision?.startsWith('origin/') === true || !(yield* holds(repository, work.baseRevision)))
            return yield* Effect.failCause(fetched.cause)
          yield* Effect.logWarning(
            'runner_fetch_failed',
            'origin could not be fetched; starting from the held base commit'
          )
        }
      }

      // An attempt run again on this replica starts from a fresh worktree.
      if (yield* fs.exists(worktree)) {
        const realWorktree = yield* fs.realPath(worktree).pipe(Effect.orElseSucceed(() => undefined))
        yield* fs.remove(worktree, { recursive: true })
        yield* pruneClaudeWorktreeProjectDir(worktree, home, realWorktree)
      }

      seededByWorktree.delete(worktree)
      yield* gitIn(repository)('worktree', 'prune')

      if (checkpoint === undefined) {
        const targetRevision = yield* startRevision(
          repository,
          work,
          work.baseRevision ?? `origin/${repoBinding.defaultTargetBranch}`
        )

        if (shouldSeed) {
          const seeded = yield* bases.seedWorktree({
            repository,
            repoBindingId: repoBinding.id,
            targetRevision,
            worktree
          })

          if (seeded.seeded) {
            seededByWorktree.set(worktree, seeded)

            return worktree
          }
        }

        yield* gitIn(repository)('worktree', 'add', '--detach', worktree, targetRevision)
        yield* settleCheckout(worktree)

        return worktree
      }

      // The checkpoint commit's parent is the HEAD the agent had; its tree is the workspace, changes uncommitted.
      yield* gitFetch(gitIn(repository), access, ['origin', checkpoint.ref])
      const revision = yield* heldRevision(repository, checkpoint, Effect.asVoid(fetch(repository, access)))

      if (checkoutOptions?.finished !== true)
        yield* refuseBehindBranch(repository, work, { ref: checkpoint.ref, revision }, access)

      if (shouldSeed) {
        const seededCheckpoint = yield* bases.seedWorktree({
          repository,
          repoBindingId: repoBinding.id,
          targetRevision: `${revision}^`,
          worktree,
          checkpoint: { revision }
        })

        if (seededCheckpoint.seeded) {
          seededByWorktree.set(worktree, seededCheckpoint)

          return worktree
        }
      }

      yield* gitIn(repository)('worktree', 'add', '--detach', worktree, `${revision}^`)
      yield* settleCheckout(worktree)
      yield* gitAt(worktree)('read-tree', '-u', '--reset', revision)
      yield* gitAt(worktree)('reset', '--quiet')

      return worktree
    }).pipe(inCloneOf(repoBinding))

  /** A Step with no checkout gets a directory of its own for its scope; a judge may outlive its Run's checkouts. */
  const scratch = (work: AgentStepWorkUnit) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = `${rootDir}/scratch/${work.id}`

      return yield* Effect.acquireRelease(Effect.as(fs.makeDirectory(directory, { recursive: true }), directory), () =>
        Effect.gen(function* () {
          const realDir = yield* fs.realPath(directory).pipe(Effect.orElseSucceed(() => undefined))
          yield* Effect.ignore(fs.remove(directory, { recursive: true, force: true }))
          yield* pruneClaudeWorktreeProjectDir(directory, home, realDir)
        })
      )
    })

  /** Whether this replica reaches the repository with the remote and credential its clone would use. */
  const reaches = (repoBinding: RepoBinding) =>
    remote(repoBinding, 'fetch').pipe(
      Effect.flatMap(({ url, access }) =>
        withForgeAccess(access, env => gitAlone.with({ timeout: '1 minute', env })('ls-remote', url, 'HEAD'))
      ),
      Effect.exit,
      Effect.map(Exit.isSuccess)
    )

  return {
    clone,
    hold,
    tagCommit,
    transferAccess,
    reaches,
    holds: (repoBinding: RepoBinding, revision: string | undefined) =>
      inCloneOf(repoBinding)(Effect.flatMap(cloned(repoBinding), ({ directory }) => holds(directory, revision))),
    checkout,
    removeWorktree,
    scratch,
    warmBases: bases,
    seededInfo: (worktree: string) => seededByWorktree.get(worktree),
    /** Runs this replica holds checkouts for. */
    held: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      return (yield* fs.exists(runsDir)) ? [...(yield* fs.readDirectory(runsDir))].sort() : []
    }),
    /**
     * Removes leftover scratch and Surface state directories and warm-base staging dirs from before a crash; call at
     * startup before claiming.
     */
    clearScratch: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const scratchDir = `${rootDir}/scratch`

      yield* bases.clearUnusable
      yield* Effect.ignore(fs.remove(surfaceStateRoot(rootDir), { recursive: true, force: true }))

      if (!(yield* fs.exists(scratchDir))) return

      for (const entry of yield* fs.readDirectory(scratchDir)) {
        const dir = `${scratchDir}/${entry}`
        const realDir = yield* fs.realPath(dir).pipe(Effect.orElseSucceed(() => undefined))
        yield* Effect.ignore(fs.remove(dir, { recursive: true, force: true }))
        yield* pruneClaudeWorktreeProjectDir(dir, home, realDir)
      }
    }),
    /** Removes a Run's checkouts, except the worktrees of its attempts still running here, such as a retry's. */
    drop: (runId: string) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const runDir = `${runsDir}/${runId}`

        yield* inRunDirectory(runDir)(
          Effect.gen(function* () {
            const live = liveAttempts.get(runDir)
            const entries = (yield* fs.exists(runDir)) ? yield* fs.readDirectory(runDir) : []

            const attempts =
              live === undefined
                ? undefined
                : entries.filter(
                    entry => !live.has(entry.endsWith(journalSuffix) ? entry.slice(0, -journalSuffix.length) : entry)
                  )

            for (const key of seededByWorktree.keys())
              if (key.startsWith(`${runDir}/`) && live?.has(key.slice(runDir.length + 1)) !== true)
                seededByWorktree.delete(key)

            const removed = yield* Effect.forEach(attempts ?? entries, attempt => {
              const worktree = `${runDir}/${attempt}`

              return fs.realPath(worktree).pipe(
                Effect.orElseSucceed(() => undefined),
                Effect.map(realWorktree => ({ worktree, realWorktree }))
              )
            })

            if (attempts === undefined) {
              yield* forgetCheckouts(runDir)
              yield* fs.remove(runDir, { recursive: true, force: true })
              runPermits.delete(runDir)
            } else
              for (const attempt of attempts) {
                yield* forgetCheckouts(`${runDir}/${attempt}`)
                yield* fs.remove(`${runDir}/${attempt}`, { recursive: true, force: true })
              }

            for (const { worktree, realWorktree } of removed)
              yield* pruneClaudeWorktreeProjectDir(worktree, home, realWorktree)
          })
        )

        for (const repo of (yield* fs.exists(reposDir)) ? yield* fs.readDirectory(reposDir) : [])
          yield* Effect.ignore(gitIn(`${reposDir}/${repo}`)('worktree', 'prune')).pipe(inClone(`${reposDir}/${repo}`))
      })
  }
}

export type RunCheckouts = ReturnType<typeof runCheckouts>

export { WorkAvailable }

const isRunSettled = Schema.is(RunSettled)

const isNetworkHostsChanged = Schema.is(NetworkHostsChanged)

const isUpdateAvailable = Schema.is(UpdateAvailable)

/**
 * Deletes settled Runs' checkpoint refs from their forges; Kitman then deletes their stored sessions and forgets
 * them. A ref this replica cannot delete is left for the next sweep, here or on another replica.
 */
export const clearSettledCheckpoints = (
  rpc: Pick<RunnerRpcClient, 'settledCheckpoints' | 'forgetCheckpoints'>,
  checkouts: RunCheckouts
) =>
  Effect.gen(function* () {
    const deleted = yield* Effect.forEach(yield* rpc.settledCheckpoints, checkpoint =>
      checkpoint.ref === undefined || checkpoint.repoBinding === undefined
        ? Effect.succeed([checkpoint.stepAttemptId])
        : deleteRef(checkouts, checkpoint.repoBinding, checkpoint.ref).pipe(
            Effect.as([checkpoint.stepAttemptId]),
            Effect.catch(error => Effect.as(Effect.logWarning('runner_checkpoint_ref_kept', error.message), []))
          )
    )

    if (deleted.flat().length > 0) yield* rpc.forgetCheckpoints(deleted.flat())
  })

const deleteRef = (checkouts: RunCheckouts, repoBinding: RepoBinding, ref: string) =>
  Effect.gen(function* () {
    const repository = yield* checkouts.clone(repoBinding)

    const onOrigin = Effect.flatMap(checkouts.transferAccess(repoBinding, 'fetch'), access =>
      Effect.map(
        withForgeAccess(access, env => gitIn(repository).with({ env })('ls-remote', 'origin', ref)),
        listed => listed.trim() !== ''
      )
    )

    if (yield* onOrigin)
      yield* gitTransfer(
        gitIn(repository),
        yield* checkouts.transferAccess(repoBinding, 'push'),
        'push',
        'origin',
        '--delete',
        ref
      ).pipe(
        // Another sweep, here or on another replica, may delete the ref between the check and the push.
        Effect.catch(failed =>
          Effect.flatMap(
            Effect.orElseSucceed(onOrigin, () => true),
            kept => (kept ? Effect.fail(failed) : Effect.void)
          )
        )
      )
  })

/**
 * Listens for the replica's signals, dropping a settled Run's checkouts and checkpoints (or retaining failed Runs'
 * workspaces for their configured TTL). Sweeps orphaned terminal workspaces on (re)connect and periodically.
 */
export const listenForSignals = (input: {
  readonly rpc: Pick<RunnerRpcClient, 'settledRuns' | 'settledCheckpoints' | 'forgetCheckpoints' | 'listen'> &
    Partial<Pick<RunnerRpcClient, 'settledRunStates'>>
  readonly runnerReplicaId: string
  readonly signals: ReplicaSignals
  /** Reads the network hosts of the work in Environments again when they changed or may have. */
  readonly networkHosts?: Pick<NetworkHostWatch, 'changed' | 'reconnected'>
  readonly checkouts: RunCheckouts
  readonly reconnectAfter: Duration.Input
  /** Tracks retained failed-Run workspaces and deferred active Drops; defaults to an internal instance. */
  readonly retention?: WorkspaceRetention
  /** Current failed-Run workspace retention TTL in hours (0 deletes immediately). */
  readonly failedWorkspaceRetentionHours?: () => number
  /** Runs currently executing on this replica, whose workspaces must not be deleted mid-flight. */
  readonly activeRunIds?: () => ReadonlySet<string>
  /** How often to sweep held workspaces for orphaned terminal Runs or expired retained workspaces. */
  readonly sweepEvery?: Duration.Input
  /** Called on UpdateAvailable; it must not wait for the update, which waits for the replica's work. */
  readonly update?: (
    version: string,
    options: { readonly now: boolean; readonly requested: boolean }
  ) => Effect.Effect<void>
}) => {
  // A stream that opens again after one dropped has reconnected once the API sends it a signal; it sends one at once.
  let dropped = false

  const reconnected = Effect.suspend(() => {
    if (!dropped) return Effect.void
    dropped = false

    return Effect.andThen(input.signals.reconnected, input.networkHosts?.reconnected ?? Effect.void)
  })

  return Effect.gen(function* () {
    const services = yield* Effect.context<
      FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
    >()

    const retention =
      input.retention ??
      workspaceRetention({ drop: runId => input.checkouts.drop(runId).pipe(Effect.provideContext(services)) })

    const clearCheckpoints = clearSettledCheckpoints(input.rpc, input.checkouts).pipe(
      Effect.catch(error => Effect.logWarning('runner_checkpoints_not_cleared', error.message)),
      Effect.provideContext(services)
    )

    const settledStates = input.rpc.settledRunStates

    const querySettled = (runIds: readonly string[]): Effect.Effect<readonly SettledRunInfo[], Error> =>
      runIds.length === 0
        ? Effect.succeed([])
        : settledStates !== undefined
          ? settledStates(runIds).pipe(
              Effect.catch(() =>
                Effect.map(input.rpc.settledRuns(runIds), ids =>
                  ids.map(runId => ({ runId, status: 'completed' as const, settledAt: toIso(0) }))
                )
              )
            )
          : Effect.map(input.rpc.settledRuns(runIds), ids =>
              ids.map(runId => ({ runId, status: 'completed' as const, settledAt: toIso(0) }))
            )

    const scope = yield* Effect.scope

    // Dropping a checkout removes its files and waits on its clone's lock and git, so it runs beside the listening:
    // waited on here, it would leave the replica deaf to every signal, its updates, cancels and steers among them.
    const reconcileSettled = (candidateRunIds?: readonly string[]) =>
      Effect.gen(function* () {
        const held = yield* input.checkouts.held
        const ids = candidateRunIds === undefined ? held : candidateRunIds.filter(id => held.includes(id))

        if (ids.length > 0) {
          const retentionHours = input.failedWorkspaceRetentionHours?.() ?? 0
          const now = yield* Clock.currentTimeMillis

          const settled: readonly SettledRunInfo[] =
            candidateRunIds !== undefined && retentionHours <= 0
              ? ids.map(runId => ({ runId, status: 'completed' as const, settledAt: toIso(now) }))
              : yield* querySettled(ids)

          yield* retention.reconcile({
            held,
            settled,
            retentionHours,
            ...(input.activeRunIds === undefined ? undefined : { activeRunIds: input.activeRunIds() }),
            now
          })
        }
      }).pipe(
        Effect.catch(error => Effect.logWarning('runner_workspace_sweep_failed', String(error))),
        Effect.andThen(clearCheckpoints),
        Effect.provideContext(services),
        Effect.forkIn(scope),
        Effect.asVoid
      )

    // Startup / reconnect sweep of orphaned terminal workspaces.
    yield* reconcileSettled()

    // Periodic orphan and TTL-expiry sweep while the connection stays healthy.
    yield* Effect.sleep(input.sweepEvery ?? '5 minutes').pipe(
      Effect.andThen(reconcileSettled()),
      Effect.forever,
      Effect.forkIn(scope)
    )

    yield* input.rpc.listen(input.runnerReplicaId, signal =>
      Effect.andThen(
        reconnected,
        isUpdateAvailable(signal)
          ? (input.update?.(signal.version, { now: signal.now === true, requested: signal.requested === true }) ??
              Effect.void)
          : isRunSettled(signal)
            ? reconcileSettled([signal.runId])
            : isNetworkHostsChanged(signal)
              ? (input.networkHosts?.changed(signal.workUnitId) ?? Effect.void)
              : input.signals.push(signal)
      )
    )
  }).pipe(
    Effect.scoped,
    Effect.ensuring(Effect.sync(() => (dropped = true))),
    Effect.catch(error => Effect.logWarning('runner_signals_disconnected', error.message)),
    // A defect reconnects too: this loop is forked, and pushed signals replace polling, so its end would leave the
    // replica deaf to new work, revocations and cancels. A server's Defect frame ends every call on the socket so.
    Effect.catchDefect(defect => Effect.logError('runner_signals_failed', Cause.pretty(Cause.die(defect)))),
    Effect.andThen(Effect.sleep(input.reconnectAfter)),
    Effect.forever
  )
}

/** Unmerged porcelain statuses, by what conflicted. */
const conflictKinds = new Map([
  ['23', 'both added'],
  ['123', 'both modified'],
  ['13', 'deleted by the Step'],
  ['12', 'deleted on the branch'],
  ['2', 'added by the Step'],
  ['3', 'added on the branch'],
  ['1', 'both deleted']
])

/** The most conflicted paths a summary names. */
const conflictsNamed = 20

/** The Step's commit conflicts with commits pushed to the branch it took over, so it cannot be pushed. */
export class BranchConflict extends Data.TaggedError('BranchConflict')<{
  readonly branch: string
  readonly step: string
  /** The Step's commit, which the replica's clone keeps. */
  readonly ours: string
  /** The branch's head on the forge. */
  readonly theirs: string
  readonly conflicts: readonly { readonly path: string; readonly kind: string }[]
}> {
  override get message() {
    const named = this.conflicts.slice(0, conflictsNamed).map(({ path, kind }) => `${path} (${kind})`)
    const more = this.conflicts.length - named.length

    return [
      `Step ${this.step}'s commit ${this.ours.slice(0, 12)} conflicts with ${this.theirs.slice(0, 12)}, the head of ${this.branch}, which moved since the Step started:`,
      `${named.join(', ')}${more > 0 ? ` and ${more} more` : ''}.`,
      'Kitman left the branch as it was; a person settles the conflict, or the branch is rebased.'
    ].join(' ')
  }
}

/** Says that a conflicting commit cannot be fetched: Kitman pushes nothing of it. */
export const unfetchable = (conflict: BranchConflict) =>
  `Commit ${conflict.ours.slice(0, 12)} is only in the Runner's clone, so it cannot be fetched.`

/** A checkpoint on a branch the Run took over started before commits since pushed to the branch. */
export class CheckpointBehindBranch extends Data.TaggedError('CheckpointBehindBranch')<{
  readonly ref: string
  readonly branch: string
  readonly head: string
}> {
  override get message() {
    return `Checkpoint ${this.ref} started before ${this.head.slice(0, 12)}, the head of ${this.branch}; the Step starts again from the head`
  }
}

/** Merges the branch's head, just fetched, and fails with what conflicts, leaving the Step's own commit in place. */
const mergeBranchHead = (worktree: string, branch: string, step: string) =>
  Effect.gen(function* () {
    const git = gitAt(worktree)
    const theirs = (yield* git('rev-parse', 'FETCH_HEAD')).trim()
    const merged = yield* mergeInto(worktree, theirs)

    if (merged.status !== 'conflicts') return

    const conflicts = [...(yield* unmergedStages(git))].map(([path, stages]) => ({
      path,
      kind: conflictKinds.get([...stages].join('')) ?? 'both modified'
    }))

    yield* backToHead(git)

    return yield* new BranchConflict({ branch, step, ours: merged.ours, theirs, conflicts })
  })

/**
 * Commits what the Step left and pushes it to the Run's branch; the revision is what the next Step starts from. A
 * branch the Run took over (`shared`), such as an open ChangeRequest's, is never force-pushed: commits someone pushed
 * meanwhile are merged in instead, and a conflict fails with `BranchConflict`. A commit that holds one of `logins` is not
 * pushed, and fails with `LoginInCommit`.
 */
export const pushWork = (
  worktree: string,
  branch: string,
  step: string,
  shared: boolean,
  signOff: boolean,
  transferAccess: (purpose: ForgeTransferPurpose) => Effect.Effect<TransferAccess, Error>,
  logins: Pick<LoginGuard, 'requireCleanCommits'> = loginGuard()
) =>
  Effect.gen(function* () {
    const access = yield* transferAccess('push')
    const git = gitAt(worktree)

    yield* stageAll(worktree)

    if (!(yield* nothingStaged(git))) yield* git('commit', ...signingOff(signOff), '-m', `Step ${step}`)

    yield* logins.requireCleanCommits(worktree)

    const push = pushTransfer(git, access, ...(shared ? [] : ['--force']), 'origin', `HEAD:refs/heads/${branch}`)

    // The Run's own branch belongs to the Run, and a retried Step starts again from the Step's base.
    if (!shared) yield* push
    else if (!(yield* transferred(push))) {
      // Someone pushed to the branch meanwhile: their commits are merged in, and a conflict fails the Step.
      // A credential to push need not read.
      yield* gitFetch(git, yield* transferAccess('fetch'), ['origin', `refs/heads/${branch}`])
      yield* mergeBranchHead(worktree, branch, step)
      yield* push
    }

    return (yield* git('rev-parse', 'HEAD')).trim()
  })

/** Puts the worktree's head on `branch`, replacing what it held; only for a branch that is Kitman's alone. */
export const replaceBranch = (worktree: string, branch: string, access: TransferAccess) =>
  pushTransfer(gitAt(worktree), access, '--force', 'origin', `HEAD:refs/heads/${branch}`)

/** A Run that continues a branch started its first Step from the branch's head on the forge. */
const sharedBranch = (work: AgentStepWorkUnit) =>
  work.branch !== undefined && work.runBaseRevision === `origin/${work.branch}`

/** The Run's whole change since its first Step began, bounded and redacted as Oversight reads it. */
export const runChange = (worktree: string, runBase: string) =>
  Effect.gen(function* () {
    const git = gitAt(worktree)
    const base = (yield* git('merge-base', 'HEAD', runBase)).trim()

    const changedPaths = (yield* git('diff', '--name-only', '-z', '--no-renames', base, 'HEAD'))
      .split('\0')
      .filter(path => path !== '')

    const files = yield* Effect.forEach(
      changedPaths.slice(0, EvidenceLimits.files).filter(path => !looksSecret(path)),
      path =>
        Effect.map(git('diff', '--no-color', '--no-renames', base, 'HEAD', '--', `:(literal)${path}`), diff => ({
          path,
          diff
        }))
    )

    const change = boundChange({ changedPaths, files })

    return { ...change, changedPaths: [...change.changedPaths], files: [...change.files] }
  })

/** A checkpoint as the Runner saves and resumes it: the session with its gzipped file. */
export type StepCheckpointValue = {
  readonly ref?: string
  readonly revision?: string
  readonly session?: {
    readonly harness: string
    readonly id: string
    readonly name: string
    readonly content: Uint8Array
  }
}

/** Where a replica keeps an agent Step's checkpoints: in Kitman, never only on the Runner. */
export type StepCheckpoints = {
  /** The last checkpoint the Step's earlier attempts left. */
  readonly resume: (work: AgentStepWorkUnit) => Effect.Effect<StepCheckpointValue | undefined, Error>
  readonly save: (
    work: AgentStepWorkUnit,
    checkpoint: StepCheckpointValue
  ) => Effect.Effect<void, Error, FileSystem.FileSystem>
  /** Waits for the agent's next SessionUpdate. */
  readonly sessionUpdated: (work: AgentStepWorkUnit) => Effect.Effect<void>
}

/** Asks a person about a push of the Step the forge refused; `commit` is its finished work, held at its checkpoint. */
export type AskAboutRefusedPush = (
  work: AgentStepWorkUnit,
  refused: RefusedPush & { readonly commit?: string }
) => Effect.Effect<void, Error>

export const rpcAskAboutRefusedPush =
  (rpc: Pick<RunnerRpcClient, 'askAboutRefusedPush'>): AskAboutRefusedPush =>
  (work, refused) =>
    rpc.askAboutRefusedPush({ lease: programLease(work), ...refused })

class SessionNotKept extends Data.TaggedError('SessionNotKept')<{ readonly status: string }> {
  override get message() {
    return `Kitman did not keep the session: the file was ${this.status}`
  }
}

type CheckpointRpc = Pick<
  RunnerRpcClient,
  'createCheckpointFile' | 'checkpointFileParts' | 'completeCheckpointFile' | 'saveCheckpoint' | 'resumeCheckpoint'
>

/** Uploads the packed session as the attempt's checkpoint file, straight to storage. */
const keepSession = (rpc: CheckpointRpc, lease: ReturnType<typeof programLease>, content: Uint8Array) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* fs.makeTempFileScoped({ prefix: 'kitman-session-', suffix: '.zst' })
    yield* fs.writeFile(path, content)

    const files: RunFileClient = {
      createRunFile: ({ byteSize, sha256 }) => rpc.createCheckpointFile({ lease, byteSize, sha256, format: 'zstd' }),
      runFileParts: request =>
        Effect.map(
          rpc.checkpointFileParts({ lease, ...request, partNumbers: [...request.partNumbers] }),
          ({ parts }) => parts
        ),
      completeRunFile: ({ parts, ...request }) =>
        rpc.completeCheckpointFile({ lease, ...request, ...(parts === undefined ? undefined : { parts: [...parts] }) })
    }

    const kept = yield* uploadRunFile(files, { step: '', name: checkpointSessionFile('zstd').name, path })

    if (kept.status !== 'available') return yield* new SessionNotKept({ status: kept.status })

    return kept
  }).pipe(Effect.scoped, Effect.timeout(checkpointTransfer.timeout))

export const rpcStepCheckpoints = (
  rpc: CheckpointRpc,
  signals: Pick<ReplicaSignals, 'sessionUpdated'>,
  storage: HttpClient.HttpClient
): StepCheckpoints => {
  // A session Kitman already keeps for the attempt is recorded again by its file rather than uploaded again.
  const keptSessions = new WeakMap<Uint8Array, { readonly attemptId: string; readonly fileId: string }>()

  return {
    resume: work =>
      Effect.gen(function* () {
        const point = yield* rpc.resumeCheckpoint({ lease: programLease(work) })

        if (point === undefined) return undefined
        const { session, ...workspace } = point

        if (session === undefined) return workspace
        const { url, headers, ...file } = session

        const content = yield* storage
          .execute(HttpClientRequest.get(url).pipe(HttpClientRequest.setHeaders(headers ?? {})))
          .pipe(
            Effect.flatMap(HttpClientResponse.filterStatusOk),
            Effect.flatMap(response => response.arrayBuffer),
            // A session that cannot be read leaves the workspace checkpoint and the handoff.
            Effect.tapError(error => Effect.logWarning('runner_session_unreadable', error.message)),
            Effect.option
          )

        return Option.isNone(content)
          ? workspace
          : { ...workspace, session: { ...file, content: new Uint8Array(content.value) } }
      }),
    save: (work, { session, ...workspace }) =>
      Effect.gen(function* () {
        const lease = programLease(work)
        const known = session === undefined ? undefined : keptSessions.get(session.content)

        const fileId =
          session === undefined
            ? undefined
            : known?.attemptId === work.id
              ? known.fileId
              : (yield* keepSession(rpc, lease, session.content).pipe(
                  Effect.provideService(HttpClient.HttpClient, storage)
                )).id

        yield* rpc
          .saveCheckpoint({
            lease,
            checkpoint: {
              ...workspace,
              ...(session === undefined || fileId === undefined
                ? undefined
                : { session: { harness: session.harness, id: session.id, name: session.name, fileId } })
            }
          })
          .pipe(Effect.tapError(() => Effect.sync(() => session !== undefined && keptSessions.delete(session.content))))

        if (session !== undefined && fileId !== undefined)
          keptSessions.set(session.content, { attemptId: work.id, fileId })
      }),
    sessionUpdated: work => signals.sessionUpdated(work.id)
  }
}

/** The files of a Step's workspace as they are now, written to its repository as a tree. */
export type CheckpointTree = Effect.Effect<
  string,
  Error,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
>

/** The Harness session an agent Step starts, or resumes from an earlier attempt's checkpoint. */
export type StepSession = {
  readonly id: string
  /** The restored transcript to resume; absent for a new session. */
  readonly transcript?: string
  /** The worktree holds an earlier attempt's work up to its last checkpoint. */
  readonly workspaceRestored: boolean
  /** The attempt's Harness config directory, which outlives the Harness for the last checkpoint of its session. */
  readonly configDir?: string
  /** What the agent is told on carrying on, after what it is told first. */
  readonly notes?: readonly string[]
  /** Set when this turn answers a person's reply to the Step's open Question. */
  readonly questionReply?: StepQuestionReply
  /** Asked once the agent was stopped: whether its Environment is kept, paused, until a person answered. */
  readonly parks?: Effect.Effect<boolean>
  /**
   * Says where checkpoints of a workspace in an Environment are read from now on. With none, as before it is there and
   * once it is out of reach, no checkpoint is taken.
   */
  readonly checkpointsRead?: (tree: CheckpointTree | undefined) => Effect.Effect<void>
  /** The commit the workspace was checked out at. */
  readonly revision?: string
  /** The merge target's commit that was merged into the workspace since. */
  readonly merged?: string
  /** The Environment an earlier attempt was left in, which holds the Step's workspace and session. */
  readonly parkedIn?: ParkedStep
  /** How the agent reaches its repository's forge; only one in an Environment does. */
  readonly forge?: AgentForgeAccess
  /** What people sent an agent at work there while no Runner was. */
  readonly steers?: readonly string[]
  /** Reports providers left out in `vm` because they have only an OAuth login and no API key. */
  readonly loginOnlyProviders?: (providers: readonly string[]) => Effect.Effect<void>
}

/** A session with what its attempt runs in, whatever its Runner runs new Steps in meanwhile. */
export type PlacedSession = StepSession & { readonly sandbox: RunnerExecutionBackend }

const signingOff = (signOff: boolean) => (signOff ? ['--signoff'] : [])

/**
 * `paths` by the length of the conflict markers git writes in them: what `conflict-marker-size` was in HEAD's
 * attributes, which the merge read, whatever it or the agent made of them.
 */
const pathsByMarkerSize = (worktree: string, paths: readonly string[]) =>
  Effect.gen(function* () {
    const out = yield* withScratchIndex(worktree, 'empty', git =>
      Effect.andThen(
        git('read-tree', 'HEAD'),
        git('check-attr', '--cached', '-z', 'conflict-marker-size', '--', ...paths)
      )
    )

    const fields = out.split('\0')
    const bySize = new Map<number, string[]>()

    for (let at = 0; at + 2 < fields.length; at += 3) {
      const [path = '', , value = ''] = fields.slice(at, at + 3)
      const parsed = Number.parseInt(value, 10)
      const size = parsed > 0 ? parsed : 7

      bySize.set(size, [...(bySize.get(size) ?? []), path])
    }

    return bySize
  })

/** The paths that hold conflict markers, in the worktree or, with `--cached`, the index. */
const markedPaths = (worktree: string, git: Git, paths: readonly string[], ...from: readonly string[]) =>
  Effect.gen(function* () {
    const bySize = yield* pathsByMarkerSize(worktree, paths)

    const found = yield* Effect.forEach([...bySize], ([size, sized]) =>
      git(
        'grep',
        ...from,
        '-l',
        '-z',
        '-E',
        conflictMarker(size),
        '--',
        ...sized.map(path => `:(literal,top)${path}`)
      ).pipe(
        // grep exits 1 when nothing matches.
        Effect.catchIf(
          error => error.reason === 'exit code 1',
          () => Effect.succeed('')
        )
      )
    )

    return found.flatMap(out => out.split('\0').filter(Boolean))
  })

/** The entries of git's NUL-delimited output, each its fields and the path after the first tab, which may hold more. */
const entriesOf = (out: string) =>
  out
    .split('\0')
    .filter(Boolean)
    .map(entry => {
      const tab = entry.indexOf('\t')

      return { fields: entry.slice(0, tab).split(' '), path: entry.slice(tab + 1) }
    })

/** Each unmerged path once, in the index's order. */
export const unmergedPaths = (git: Git) => Effect.map(unmergedStages(git), stages => [...stages.keys()])

const unmergedEntries = (git: Git) =>
  Effect.map(git('ls-files', '-u', '-z'), out =>
    entriesOf(out).map(({ fields: [mode = '', blob = '', stage = ''], path }) => ({ path, mode, blob, stage }))
  )

export const nothingStaged = (git: Git) =>
  Effect.map(Effect.exit(git('diff', '--cached', '--quiet', 'HEAD')), Exit.isSuccess)

const backToHead = (git: Git) =>
  Effect.andThen(git('reset', '--hard', '--quiet', 'HEAD'), git('clean', '-d', '--force', '--quiet'))

const list = (paths: readonly string[]) => paths.join(', ')

/** The stages each unmerged path has, in order: 1 for the base, 2 for this branch and 3 for the other side. */
const unmergedStages = (git: Git) =>
  Effect.map(unmergedEntries(git), entries => {
    const stages = new Map<string, Set<string>>()

    for (const { path, stage } of entries) stages.set(path, (stages.get(path) ?? new Set()).add(stage))

    return stages
  })

/** What each conflicted path holds, for the paths git could not mark: a deleted side or a file it cannot diff. */
const unmarkedConflicts = (git: Git, conflicted: readonly string[], marked: readonly string[]) =>
  Effect.gen(function* () {
    const stages = yield* unmergedStages(git)
    const unmarked = conflicted.filter(path => !marked.includes(path))
    const targetDeleted = unmarked.filter(path => stages.get(path)?.has('3') === false)
    const branchDeleted = unmarked.filter(path => stages.get(path)?.has('2') === false)
    const other = unmarked.filter(path => !targetDeleted.includes(path) && !branchDeleted.includes(path))

    return [
      ...(targetDeleted.length === 0
        ? []
        : [
            `${list(targetDeleted)}: the target deleted it and this branch changed it; this branch's version is in place`
          ]),
      ...(branchDeleted.length === 0
        ? []
        : [
            `${list(branchDeleted)}: this branch deleted it and the target changed it; the target's version is in place`
          ]),
      ...(other.length === 0 ? [] : [`${list(other)}: git could not mark it, and this branch's version is in place`])
    ]
  })

/** A file as the merge left it for the agent; `otherSide` is the blob git left out of one it could not mark. */
type MergedFile = {
  readonly path: string
  readonly blob: string
  readonly markerSize?: number
  readonly otherSide?: string
}

/** The mode and blob of each path in `git ls-files -s -z` or `git ls-tree -r -z` output. */
const blobsByPath = (out: string, blobField: number) =>
  new Map(
    entriesOf(out).map(({ fields, path }) => [path, { mode: fields[0] ?? '', blob: fields[blobField] ?? '' }] as const)
  )

const isRegularFile = (mode: string) => mode === '100644' || mode === '100755'

/**
 * The `conflicted` paths as the merge left them, before the agent edits anything: the `marked` ones as git wrote them,
 * kept in the object store, the others as the side git put in place.
 */
const conflictedAsMerged = (worktree: string, git: Git, conflicted: readonly string[], marked: readonly string[]) =>
  Effect.gen(function* () {
    const bySize = marked.length === 0 ? new Map<number, string[]>() : yield* pathsByMarkerSize(worktree, marked)

    const markedFiles = yield* Effect.forEach([...bySize], ([markerSize, paths]) =>
      Effect.map(git('hash-object', '-w', '--', ...paths), out =>
        out
          .trim()
          .split('\n')
          .map((blob, index): MergedFile => ({ path: paths[index] ?? '', blob, markerSize }))
      )
    ).pipe(Effect.map(files => files.flat()))

    const unmerged = yield* unmergedEntries(git)

    const stage = (path: string, number: string) =>
      unmerged.find(entry => entry.path === path && entry.stage === number && isRegularFile(entry.mode))

    // The side in place is this branch's, or the target's where this branch deleted the file.
    const unmarkedFiles = conflicted
      .filter(path => !marked.includes(path))
      .flatMap((path): MergedFile[] => {
        const [branch, target] = [stage(path, '2'), stage(path, '3')]

        if (branch === undefined) return target === undefined ? [] : [{ path, blob: target.blob }]

        return [{ path, blob: branch.blob, ...(target === undefined ? undefined : { otherSide: target.blob }) }]
      })

    return [...markedFiles, ...unmarkedFiles]
  })

/**
 * The staged files in which the agent laid out again a line git merged: outside the conflicts of a conflicted file, or
 * anywhere in one git merged cleanly into `automerged`. A file the agent added or deleted reformatted nothing.
 */
const reformattedOutsideConflicts = (
  git: Git,
  opened: { readonly asMerged?: readonly MergedFile[]; readonly automerged?: string }
) =>
  Effect.gen(function* () {
    const staged = blobsByPath(yield* git('ls-files', '-s', '-z'), 1)

    const automerged =
      opened.automerged === undefined
        ? new Map<string, { readonly mode: string; readonly blob: string }>()
        : blobsByPath(yield* git('ls-tree', '-r', '-z', opened.automerged), 2)

    const asMerged = new Map((opened.asMerged ?? []).map(file => [file.path, file]))
    const reformatted: string[] = []

    for (const [path, { mode, blob }] of staged) {
      const clean = automerged.get(path)

      const before: MergedFile | undefined =
        asMerged.get(path) ??
        (clean !== undefined && isRegularFile(clean.mode) ? { path, blob: clean.blob } : undefined)

      if (!isRegularFile(mode) || before === undefined || before.blob === blob) continue

      const diff = yield* git('diff', '--no-color', '--no-ext-diff', '--no-textconv', '-U0', before.blob, blob)

      if (!diff.includes('\n@@ ')) continue

      const merged = yield* git('cat-file', 'blob', before.blob)

      const reformats = reformatsMergedLines({
        path,
        merged,
        conflicts: before.markerSize === undefined ? [] : conflictRegions(merged, before.markerSize),
        resolved: yield* git('cat-file', 'blob', blob),
        diff,
        ...(before.otherSide === undefined
          ? undefined
          : { otherSide: yield* git('cat-file', 'blob', before.otherSide) })
      })

      if (reformats) reformatted.push(path)
    }

    return reformatted
  })

/** The tree git merged without the conflicted paths, before the agent edits anything. */
const automergedTree = (worktree: string, conflicted: readonly string[]) =>
  withScratchIndex(worktree, 'copy', git =>
    Effect.andThen(
      git('update-index', '--force-remove', '--', ...conflicted),
      Effect.map(git('write-tree'), tree => tree.trim())
    )
  )

/**
 * The `after-merge` and `setup` commands of the Repository Profile at the head of the branch a base sync merges: its
 * `kitman.config.ts`'s, or without one its conventional tasks. A file that does not evaluate fails the Step with its
 * error.
 */
const afterMergeAtTarget = (
  checkouts: RunCheckouts,
  work: AgentStepWorkUnit,
  repoBinding: RepoBinding,
  worktree: string,
  target: string
) =>
  Effect.gen(function* () {
    if (!(yield* describesItself(worktree, `origin/${target}`, repoBinding.pathPrefix)))
      return { command: undefined, setup: undefined }

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const base = yield* checkouts.checkout(
          { runId: work.runId, id: `${work.id}-profile`, baseRevision: `origin/${target}` },
          repoBinding,
          undefined,
          { seed: false, removeOnClose: true }
        )

        const read = yield* readRepositoryProfile(base, repoBinding.pathPrefix)

        return {
          command: yield* repositoryCommand(read, afterMergeCommandName),
          setup: yield* setupCommand(read)
        }
      })
    )
  }).pipe(
    Effect.catchTags({
      RepositoryConfigInvalid: error => Effect.succeed({ failed: error.message }),
      ForgeUnreachable: unreachable => Effect.succeed({ unreachable })
    }),
    Effect.catch(error =>
      Effect.succeed({
        failed: redactCredentials(`The Repository Profile of origin/${target} could not be read: ${error.message}`)
      })
    )
  )

/** A Step as the Run's Repository Profile leaves it, or why it cannot start. */
type StepProfile =
  | {
      /** Its `hosts` are Kitman's alone. */
      readonly work: AgentStepWorkUnit
      /** What the repository lets it reach besides. */
      readonly network?: RepositoryNetwork
      readonly constraints?: ProfileConstraints | undefined
      readonly signOff?: boolean
      readonly expectsPostgres?: boolean
    }
  | { readonly failed: string }
  | { readonly unreachable: ForgeUnreachable }

const withPlatform = (work: AgentStepWorkUnit, { platform }: ProfileConstraints): AgentStepWorkUnit =>
  platform === undefined ? work : { ...work, projectPlatform: platform }

/**
 * What the Repository Profile at the Run's base branch head adds to an agent Step: the hosts it may reach besides those
 * Kitman gave it, what the repository blocks for its agents, the standing constraints it is held to and whether Kitman
 * signs off its commits. A file that does not evaluate fails the Step.
 */
const profileOfStep = (checkouts: RunCheckouts, work: AgentStepWorkUnit, repoBinding: RepoBinding, worktree: string) =>
  Effect.gen(function* () {
    const base = work.baseline ?? `origin/${repoBinding.defaultTargetBranch}`

    const baseFound = Exit.isSuccess(
      yield* Effect.exit(gitAt(worktree)('rev-parse', '--verify', '--quiet', `${base}^{commit}`))
    )

    // Most repositories have no file, so the base is checked out only to read one.
    if (baseFound && !(yield* hasRepositoryConfig(worktree, base, repoBinding.pathPrefix))) {
      const constraints = profileAtHead(Option.none(), remoteBranch(base))

      return { work: withPlatform(work, constraints), constraints }
    }

    const source = { runId: work.runId, id: work.id, baseline: work.baseline, repoBinding }
    const { read, at } = yield* profileAtBaseWhere(source, checkouts)

    const config = configProfile(read)
    const constraints = profileAtHead(read, at.branch)
    const placed = withPlatform(work, constraints)

    return {
      work: config === undefined ? placed : withProfilePolicies(placed, config.profile),
      network: yield* approvedNetwork(source, checkouts, read),
      constraints,
      signOff: config !== undefined && profileSignsOff(config.profile),
      ...(config !== undefined && profileDeclaresPostgres(config.profile) ? { expectsPostgres: true } : undefined)
    }
  }).pipe(
    Effect.catchTags({
      RepositoryConfigInvalid: error => Effect.succeed({ failed: error.message }),
      ForgeUnreachable: unreachable => Effect.succeed({ unreachable })
    }),
    Effect.catch(error =>
      Effect.succeed({
        failed: redactCredentials(
          `The ${repositoryConfigFile} of the Run's base branch could not be read: ${error.message}`
        )
      })
    )
  )

/**
 * `summary` of a failed Step after the blocks that keep its Harness from its models, each with the level that has to
 * lift it, since a proxy's own refusal may name neither.
 */
const withModelBlocks = (work: AgentStepWorkUnit, summary: string) => {
  const { harness } = work.brief
  const models = harness === undefined ? [] : modelHosts([harness])

  const blocks = (work.blockedHosts ?? [])
    .filter(({ host }) => models.some(model => networkHostsOverlap(host, model)))
    .map(({ host, level }) => `${host} (by the ${level === 'workspace' ? 'Workspace' : 'Team'})`)

  return blocks.length === 0
    ? summary
    : `Blocked hosts where ${harness} reaches its models: ${blocks.join(', ')}. ${summary}`.slice(
        0,
        loopSafeTextMaxLength
      )
}

const hasNoWebSearch = (adapter: HarnessAdapter | undefined): adapter is HarnessAdapter =>
  adapter !== undefined && adapter.webSearchOff === undefined

/**
 * What the Run's repository blocks for a Step with no checkout of it, from the same Profile, read with the Runner's own
 * access. The Step needs nothing else of the repository, so one that cannot be read withholds what it could block
 * rather than fail the Step; whether it blocks subscription logins Kitman knew at the claim. A Step already blocked above
 * the repository, or with no tools, has nothing to learn from it.
 */
const policiesOfStep = (checkouts: RunCheckouts, work: AgentStepWorkUnit) =>
  Effect.gen(function* () {
    const { repoBinding } = work

    const blockedAbove = PolicyName.literals.every(policy => {
      const level = work.policies?.[policy]?.level

      return level === 'workspace' || level === 'team'
    })

    if (repoBinding === undefined || work.brief.toolless === true || blockedAbove) return { work }

    const { read, at } = yield* profileAtBaseWhere(
      { runId: work.runId, id: work.id, baseline: work.baseline, repoBinding },
      checkouts
    )

    const config = configProfile(read)
    const { platform: _platform, ...known } = profileAtHead(read, at.branch)

    return {
      work: config === undefined ? work : withProfilePolicies(work, config.profile),
      // A Step in no project is held to none of its constraints.
      constraints: { ...known, constraints: [] }
    }
  }).pipe(
    Effect.catch(error =>
      Effect.as(Effect.logWarning('runner_repository_policy_unread', redactCredentials(error.message)), {
        work: hasNoWebSearch(harnessAdapter(work.brief.harness))
          ? work
          : { ...work, policies: withPolicyBlock(work.policies, 'webSearch', 'repository') }
      })
    )
  )

/**
 * Holds the Run to the constraints a Runner read in its Repository Profile, naming those it was not held to yet, which
 * the agent's brief predates, and tells Kitman a platform, a deploy's need of an SSH agent or a block of subscription
 * logins it did not know; a Run Kitman could not hold to them, or of a platform the Runner does not run, fails the Work
 * Unit.
 */
export const holdProfileConstraints = <
  W extends {
    readonly projectPlatform?: ProjectPlatform
    readonly deployNeedsSshAgent?: true
    readonly subscriptionsBlocked?: true
  }
>(
  runner: {
    readonly holdConstraints?: (work: W, profile: ProfileConstraints) => Effect.Effect<HeldConstraints, Error>
    readonly projectPlatforms?: readonly ProjectPlatform[]
  },
  work: W,
  profile: ProfileConstraints | undefined
) =>
  Effect.gen(function* () {
    if (profile === undefined) return { held: [] }

    const { platform } = profile
    const { holdConstraints: hold, projectPlatforms: runs = ['linux', 'macos'] } = runner
    const constrains = profile.constraints.length > 0

    const known =
      platform === work.projectPlatform &&
      profile.deployNeedsSshAgent === work.deployNeedsSshAgent &&
      (profile.subscriptionsBlocked ?? false) === (work.subscriptionsBlocked ?? false)

    const { added } =
      hold === undefined || (!constrains && known)
        ? { added: [] }
        : yield* hold(work, profile).pipe(
            Effect.catch(error =>
              constrains
                ? Effect.fail(error)
                : Effect.as(Effect.logWarning('runner_profile_not_recorded', error.message), { added: [] })
            )
          )

    return platform === undefined || runs.includes(platform) ? { held: added } : { failed: platformNotRun(platform) }
  }).pipe(
    Effect.catch(error =>
      Effect.succeed({
        failed: redactCredentials(
          `Kitman could not hold the Run to the standing constraints of ${profile?.file ?? repositoryConfigFile}: ${error.message}`
        )
      })
    )
  )

/** Asks Kitman, under the Work Unit's lease, to hold its Run to a Profile's standing constraints. */
export const rpcHoldConstraints =
  (rpc: RunnerRpcClient) => (work: Parameters<typeof programLease>[0], profile: ProfileConstraints) =>
    rpc.holdConstraints({ lease: programLease(work), profile })

/** Tells the agent the constraints its brief does not state yet. */
const heldConstraintsNote = (file: string, held: readonly string[]) =>
  `The repository's ${file} at the Run's base branch holds the Run to these standing constraints too, as part of its Intent:\n${held.map(text => `- ${text}`).join('\n')}`

/** Whether `revision` has a `kitman.config.ts` at `pathPrefix` or above it, as `findRepositoryConfig` looks. */
const hasRepositoryConfig = (worktree: string, revision: string, pathPrefix: string | undefined) =>
  holdsFileAbove(worktree, revision, pathPrefix, new Set([repositoryConfigFile]))

/**
 * Whether `revision` has a `kitman.config.ts` or a task runner's file at `pathPrefix` or above it, so its Repository
 * Profile is worth a checkout to read.
 */
const describesItself = (worktree: string, revision: string, pathPrefix: string | undefined) =>
  holdsFileAbove(worktree, revision, pathPrefix, new Set([repositoryConfigFile, ...conventionFiles]))

/** Whether `revision` has one of `names` at `pathPrefix` or in a directory above it. */
const holdsFileAbove = (
  worktree: string,
  revision: string,
  pathPrefix: string | undefined,
  names: ReadonlySet<string>
) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const directories: string[] = []

    for (let directory = path.normalize(pathPrefix ?? '.'); ; directory = path.dirname(directory)) {
      directories.push(directory)

      if (directory === '.' || directory === path.dirname(directory)) break
    }

    const listed = yield* Effect.forEach(directories, directory =>
      gitAt(worktree)('ls-tree', '--name-only', `${revision}:${directory === '.' ? '' : directory}`).pipe(
        Effect.orElseSucceed(() => '')
      )
    )

    return listed.some(entries => entries.split('\n').some(entry => names.has(entry)))
  })

/** The command line as the agent is told it, with the directory it runs in. */
const afterMergeLine = (command: AfterMergeCommand, targetCommit: string) =>
  `\`${command.command} ${targetCommit}\`${command.workingDirectory === undefined ? '' : ` in \`${command.workingDirectory}\``}`

/**
 * Merges `origin/<target>` into the worktree on the host, where its git directory is writable, before the agent starts.
 * A conflicted merge stays open for the agent to settle in its files; what came of it is the note the agent is given.
 */
const mergeTarget = (
  worktree: string,
  target: string,
  afterMerge: AfterMergeCommand | undefined,
  /** The commit to merge, where the target may have moved since. */
  merged: string | undefined
) =>
  Effect.gen(function* () {
    const git = gitAt(worktree)
    const targetCommit = (yield* git('rev-parse', '--verify', `${merged ?? `origin/${target}`}^{commit}`)).trim()

    // The captured commit, not the ref: another Step's fetch may move the ref, and the reported target must be what merged.
    const { status, ours } = yield* mergeInto(worktree, targetCommit, {
      message: `Merge remote-tracking branch 'origin/${target}'`
    })

    const subject = `Kitman's merge of \`origin/${target}\``

    if (status !== 'conflicts')
      return {
        from: ours,
        target: targetCommit,
        conflicted: [],
        clean: status,
        note: status === 'up_to_date' ? `${subject}: already up to date.` : `${subject}: merged cleanly and committed.`
      }

    const conflicted = yield* unmergedPaths(git)
    const marked = yield* markedPaths(worktree, git, conflicted)
    const unmarked = yield* unmarkedConflicts(git, conflicted, marked)

    const conflicts = [...(marked.length === 0 ? [] : [`${list(marked)}: it holds conflict markers`]), ...unmarked]

    return {
      from: ours,
      target: targetCommit,
      conflicted,
      asMerged: yield* conflictedAsMerged(worktree, git, conflicted, marked),
      automerged: yield* automergedTree(worktree, conflicted),
      note: [
        `${subject}: it conflicts, and the merge stays open until you answer.`,
        ...conflicts.map(conflict => `- ${conflict}.`),
        'Answer merged and Kitman commits these files as you leave them, a file you deleted as deleted; answer conflict and Kitman aborts the merge.',
        "Change outside the conflicts only what settling them needs, such as an import, and reformat nothing: Kitman aborts a merge that reformats a line git merged. Format only with the repository's own formatter.",
        ...(afterMerge === undefined
          ? []
          : [
              `Once they are settled, run the repository's after-merge command, ${afterMergeLine(afterMerge, targetCommit)}, before you answer merged.`
            ])
      ].join('\n')
    }
  })

/**
 * Applies a merged ChangeRequest's change to the worktree on the host, or reverts it, as one commit, before any agent
 * starts. It is applied as a cherry-pick of a commit holding the whole span, so a rebase's commits come in together, in
 * order. A conflict stays open for the agent to settle in its files; what came of it is the note the agent is given.
 */
const applyChange = <E, R>(
  worktree: string,
  change: ResolvedChange,
  signOff: boolean,
  fetchCommit: (commit: string) => Effect.Effect<void, E, R>
) =>
  Effect.gen(function* () {
    const git = gitAt(worktree)
    const revert = change.revert === true
    const span = yield* changeSpan(git, change, fetchCommit)

    if ('refused' in span) return { kind: 'refused' as const, reason: span.refused }
    const before = (yield* git('rev-parse', 'HEAD')).trim()
    const already = { kind: 'already' as const, applied: { status: 'already' } satisfies RunnerAppliedChange }

    const message = yield* appliedMessage(git, span, revert)
    const author = revert ? [] : yield* authorOf(git, span)

    const whole = (yield* git('commit-tree', `${span.tip}^{tree}`, '-p', span.base, '-m', message)).trim()
    const applied = yield* Effect.exit(git(revert ? 'revert' : 'cherry-pick', '--no-commit', whole))
    const subject = `Kitman's ${revert ? 'revert' : 'cherry-pick'} of ${span.tip}`
    const clean = Exit.isSuccess(applied)
    const conflicted = yield* unmergedPaths(git)

    if (!clean && conflicted.length === 0) return yield* Effect.failCause(applied.cause)

    if (
      (clean && (yield* nothingStaged(git))) ||
      (yield* needsNothing(git, { span, whole, branch: before, revert, clean }))
    ) {
      yield* backToHead(git)

      return already
    }

    if (clean) {
      yield* git('commit', '--quiet', ...signingOff(signOff), ...author, '-m', message)

      const revision = (yield* git('rev-parse', 'HEAD')).trim()

      return {
        kind: 'applied' as const,
        applied: { status: 'applied', revision, clean: true } satisfies RunnerAppliedChange
      }
    }

    const marked = yield* markedPaths(worktree, git, conflicted)
    const unmarked = yield* unmarkedConflicts(git, conflicted, marked)
    const conflicts = [...(marked.length === 0 ? [] : [`${list(marked)}: it holds conflict markers`]), ...unmarked]

    return {
      kind: 'conflict' as const,
      conflicted,
      message,
      author,
      note: [
        `${subject}: it conflicts, and stays uncommitted until you answer.`,
        ...conflicts.map(conflict => `- ${conflict}.`),
        'Answer applied and Kitman commits these files as you leave them, a file you deleted as deleted; answer conflict and Kitman puts the branch back as it was.'
      ].join('\n')
    }
  })

/**
 * Ends the change `applyChange` left uncommitted as the agent answered: committed on `applied`, dropped on anything
 * else, so the branch is as it was. An `applied` that left a conflict marker is dropped too, and fails the attempt.
 */
const concludeApply = (
  worktree: string,
  opened: { readonly conflicted: readonly string[]; readonly message: string; readonly author: readonly string[] },
  signOff: boolean,
  answeredApplied: boolean
) =>
  Effect.gen(function* () {
    const git = gitAt(worktree)
    const drop = backToHead(git)

    if (!answeredApplied) {
      yield* drop

      return { kind: 'dropped' as const }
    }

    yield* stageAll(worktree)
    const marked = yield* markedPaths(worktree, git, opened.conflicted, '--cached')

    if (marked.length > 0) {
      yield* drop

      return {
        kind: 'failed' as const,
        reason: `The agent answered applied but left conflict markers in ${list(marked)}, so Kitman put the branch back as it was`
      }
    }

    if (yield* nothingStaged(git)) {
      yield* drop

      return { kind: 'already' as const }
    }

    yield* git('commit', '--quiet', ...signingOff(signOff), ...opened.author, '-m', opened.message)

    return { kind: 'applied' as const, revision: (yield* git('rev-parse', 'HEAD')).trim() }
  })

/**
 * Ends the merge `mergeTarget` left open as the agent answered: committed on `merged`, aborted on anything else, so
 * the branch is as it was. A `merged` that left a conflict marker, or reformatted a line git merged, is aborted too, and
 * is what the attempt fails with.
 * It reads the staged blobs, so a symlink the agent left is never followed.
 */
const concludeMerge = (
  worktree: string,
  opened: {
    readonly conflicted: readonly string[]
    readonly asMerged?: readonly MergedFile[]
    readonly automerged?: string
  },
  answeredMerged: boolean
) =>
  Effect.gen(function* () {
    const git = gitAt(worktree)

    if (Exit.isFailure(yield* Effect.exit(git('rev-parse', '--quiet', '--verify', 'MERGE_HEAD')))) return undefined

    // The merge started from a clean checkout, so going back to HEAD always works. `merge --abort` refuses a cleanly merged
    // file the agent then edited, and keeps a file the agent made, which the attempt would then push.
    const abort = backToHead(git)

    if (!answeredMerged) {
      yield* abort

      return undefined
    }

    yield* stageAll(worktree)

    const marked = yield* markedPaths(worktree, git, opened.conflicted, '--cached')

    if (marked.length > 0) {
      yield* abort

      return `The agent answered merged but left conflict markers in ${list(marked)}, so Kitman aborted the merge`
    }

    const reformatted = yield* reformattedOutsideConflicts(git, opened)

    if (reformatted.length > 0) {
      yield* abort

      return `The agent answered merged but reformatted lines git merged in ${list(reformatted)}, so Kitman aborted the merge`
    }

    yield* git('commit', '--no-edit')

    return undefined
  })

/** What a base sync's `after-merge` command came to: its exit code, undefined when it did not exit in time, and output. */
export type AfterMergeRan = { readonly exitCode: number | undefined; readonly output: string }

/**
 * Runs a base sync's `after-merge` command in `worktree` with `args` appended, each one argument, after preparing it
 * with the target's `setup` command or, without one, the worktree's own devcontainer or lockfiles. It may reach
 * `repositoryNetwork` besides the hosts of `work`, which are Kitman's alone and may change while it runs.
 */
export type AfterMergeRun = (
  work: AgentStepWorkUnit,
  repositoryNetwork: RepositoryNetwork,
  worktree: string,
  command: AfterMergeCommand,
  args: readonly string[],
  setup: SetupStep | undefined
) => Effect.Effect<
  AfterMergeRan,
  AfterMergeUnrun | ChangeNotBroughtBack | CheckEnvironmentLost,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
>

/** The most of a failed `after-merge` command's output the agent is given. */
const afterMergeOutputLimit = 4000

/**
 * Runs the repository's `after-merge` command on a clean merge, leaving what it changed in the worktree for the push to
 * commit after the merge. A failure puts the worktree back and is the note the agent starts with, but for a change its
 * Environment did not give back and an Environment that was lost.
 */
const runAfterMerge = (
  work: AgentStepWorkUnit,
  repositoryNetwork: RepositoryNetwork,
  worktree: string,
  targetCommit: string,
  command: AfterMergeCommand,
  setup: SetupStep | undefined,
  run: AfterMergeRun | undefined
) =>
  Effect.gen(function* () {
    const ran =
      run === undefined
        ? { exitCode: undefined, output: 'This Runner cannot run it.', unstarted: true }
        : yield* run(work, repositoryNetwork, worktree, command, [targetCommit], setup).pipe(
            Effect.catchTag('AfterMergeUnrun', error =>
              Effect.succeed({ exitCode: undefined, output: error.message, unstarted: true })
            )
          )

    if (ran.exitCode === 0) return undefined

    yield* backToHead(gitAt(worktree))

    const ended =
      'unstarted' in ran
        ? 'it could not run'
        : ran.exitCode === undefined
          ? 'it did not finish'
          : `it exited with ${ran.exitCode}`

    const output = redactCredentials(ran.output.trimEnd()).slice(-afterMergeOutputLimit)

    return [
      `Kitman then ran the repository's after-merge command, ${afterMergeLine(command, targetCommit)}, and ${ended}, so Kitman put back what it changed. Its output ended:`,
      '```',
      output,
      '```',
      'Do what it could not, and leave the result in the workspace: Kitman commits it.'
    ].join('\n')
  })

/** Pushes to an attempt's hidden ref: `refspec` is what git push takes after the remote. */
const pushCheckpointRef = (worktree: string, refspec: readonly string[], access: TransferAccess) =>
  withForgeAccess(access, env =>
    gitAt(worktree).with({ ...checkpointTransfer, env })('push', 'origin', ...refspec)
  ).pipe(Effect.mapError(pushFailure))

/**
 * Commits `tree` on `parent`, leaving the worktree's HEAD and index alone, and pushes it to the attempt's hidden ref: as
 * that commit, or with `bundle` as a git bundle of it, which a forge that refuses its workflow files takes.
 */
const pushCheckpoint = (
  worktree: string,
  { tree, parent }: { readonly tree: string; readonly parent: string },
  ref: string,
  previousTree: string | undefined,
  access: TransferAccess,
  bundle?: BundledSince & { readonly delivery?: HeldDelivery }
) =>
  Effect.gen(function* () {
    if (tree === previousTree) return undefined

    const commit = (yield* gitAt(worktree)('commit-tree', tree, '-p', parent, '-m', 'Kitman checkpoint')).trim()
    const revision = bundle === undefined ? commit : yield* bundled(worktree, { ref, revision: commit, ...bundle })

    yield* pushCheckpointRef(worktree, ['--force', `${revision}:${ref}`], access)

    return { tree, ref, revision }
  })

/**
 * Points `ref` back at the revision Kitman last recorded for it, or deletes it when Kitman recorded none. A lease lost
 * by now gets no other credential, so the newest one, refused, is tried again as it is.
 */
const restoreCheckpointRef = (worktree: string, ref: string, recorded: Checkpointed, { env, issued }: TransferAccess) =>
  pushCheckpointRef(
    worktree,
    recorded.revision === undefined ? ['--delete', ref] : ['--force', `${recorded.revision}:${ref}`],
    issued === undefined ? { env } : { env, issued: { ...issued, renew: Effect.void } }
  )

type CheckpointedSession = { harness: string; id: string; name: string; content: Uint8Array }

/** What the attempt last checkpointed, to skip a checkpoint that would change nothing. */
type Checkpointed = {
  tree?: string
  ref?: string
  revision?: string
  session?: CheckpointedSession
  /** The file `session` was read from, as it was then. */
  sessionStamp?: SessionStamp
}

const sameBytes = (left: Uint8Array | undefined, right: Uint8Array) =>
  left !== undefined && Buffer.compare(left, right) === 0

/** The target branch as the Runner's clone has it, whose history everyone who has the repository has. */
export const targetHead = (work: Pick<AgentStepWorkUnit, 'repoBinding'>) =>
  `origin/${work.repoBinding?.defaultTargetBranch ?? 'HEAD'}`

const stepSince = (work: AgentStepWorkUnit): BundledSince => ({
  since: targetHead(work),
  base: work.runBaseRevision ?? work.baseRevision
})

export type AgentStepRun = (
  work: AgentStepWorkUnit & WithPrivateHosts & { readonly expectsPostgres?: boolean },
  worktree: string,
  session: PlacedSession,
  /** Records a steer the agent was given in the Step's Transcript. */
  steered: (note: { readonly messageId: string; readonly text: string }) => Effect.Effect<void>,
  /** Records in the Step's Transcript a request its proxy refused for carrying a Secret reference. */
  refused: (refusal: SecretRefusal) => Effect.Effect<void>,
  /** Marks that the Harness started. */
  launched: Effect.Effect<void>,
  /** Records in the Step's Transcript a command of the agent that its Environment had no memory for. */
  outOfMemory: (ended: CommandOutOfMemory) => Effect.Effect<void>
) => Effect.Effect<
  | { readonly status: 'finished' }
  | {
      readonly status: 'failed' | 'canceled'
      readonly summary: string
      readonly harnessHold?: HarnessHold
      readonly harnessStarted?: false
      readonly restart?: StepRestart
      readonly failureClass?: WorkUnitFailureClass
      readonly hostCause?: RunnerHostCause
    },
  Error
>

const freshDirectory = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.remove(directory, { recursive: true, force: true })
    yield* fs.makeDirectory(directory, { recursive: true })
  }).pipe(Effect.orDie)

type AgentStepExecutorInput = {
  readonly rootDir: string
  readonly runAgent: AgentStepRun
  readonly heartbeat: (work: AgentStepWorkUnit) => Effect.Effect<WorkUnitHeartbeatResult, Error>
  /** Tells Kitman, under the Step's lease, that its Harness started. */
  readonly harnessStarted?: (work: AgentStepWorkUnit, ranIn: RunnerExecutionBackend) => Effect.Effect<void, Error>
  /** Reports the latest rate-limit usage reading (only shares, windows, and times) under the Step's lease. */
  readonly reportUsage?: (work: AgentStepWorkUnit, reading: HarnessUsageReading) => Effect.Effect<void, Error>
  readonly checkpoints?: StepCheckpoints
  /** Resumes the Environment an earlier attempt was parked in; with it, a Step in `vm` is parked without a checkpoint. */
  readonly parkedStep?: (attemptId: string) => Effect.Effect<ParkedStep | undefined, Error, Scope.Scope>
  /** Whether the agent of a Step whose attempt ended works on in its Environment, for the next claim of the Step. */
  readonly leftAtWork?: (attemptId: string) => boolean
  readonly askAboutRefusedPush?: AskAboutRefusedPush
  readonly transcripts?: (
    work: AgentStepWorkUnit,
    entries: readonly TranscriptAppendEntry[]
  ) => Effect.Effect<void, Error>
  /** Where the Harness keeps its sessions; the Runner's home directory by default. */
  readonly home?: string
  /**
   * What runs a Step that requires no SandboxBackend of its own, read as each Step starts. One that carries on in the
   * Environment it was parked in stays in `vm`.
   */
  readonly sandbox?: RunnerExecutionBackend | ((work: AgentStepWorkUnit) => RunnerExecutionBackend)
  readonly checkpointEvery?: Duration.Input
  /**
   * How long a session may gain nothing, with no `ask` waiting on a person and no command of the agent's running, before
   * the agent is stopped.
   */
  readonly stallAfter?: Duration.Input
  /** How often the Runner looks for an agent in `ask`; one seen at two checks in a row has its Step parked. */
  readonly parkCheckEvery?: Duration.Input
  /** How often the Runner checks whether a reply turn recorded its reply or its Question closed; 2 seconds by default. */
  readonly replyCheckEvery?: Duration.Input
  readonly forgeAccess?: ForgeAccess
  /** The Runner's own access to the repositories it serves, which no Work Unit's checkout limits. */
  readonly repositoryAccess?: GitCredentials
  /** Holds what outlasts an attempt, and ends it with the Runner. */
  readonly runnerScope?: Scope.Scope
  /** Where each attempt leaves what its Harness spent as its agent stops, for a Runner that cut it off to report. */
  readonly spending?: Map<string, HarnessSpend>
  /** Runs a base sync's `after-merge` command; without it, one the Step names fails and the agent starts. */
  readonly runAfterMerge?: AfterMergeRun
  /** Holds the Run, under the Step's lease, to the standing constraints of the Repository Profile the Runner read. */
  readonly holdConstraints?: (
    work: AgentStepWorkUnit,
    profile: ProfileConstraints
  ) => Effect.Effect<HeldConstraints, Error>
  /** Brings up the Surfaces the Step was given; without it such a Step fails. */
  readonly bringUpSurfaces?: BringUpStepSurfaces
  /** The platforms whose projects the Runner runs; it fails the Steps of any other. */
  readonly projectPlatforms?: readonly ProjectPlatform[]
  /** The Runner's platform; this process's by default. */
  readonly platform?: NodeJS.Platform
  readonly sessionFiles?: SessionFiles
  /** The Runner's own subscription logins, which are kept out of all that leaves this machine. */
  readonly logins?: KeptLogins
  /**
   * Whether a process the attempt started still runs, after its Harness was stopped. Without it the Runner cannot tell
   * that the Harness exited, so it keeps no conversation the Harness was still writing.
   */
  readonly harnessRunning?: (work: AgentStepWorkUnit) => Effect.Effect<boolean>
  /**
   * Watches for commands the attempt's agent started, given its Harness's own daemons; without it, an agent that waits
   * for one looks hung.
   */
  readonly watchCommands?: (
    work: AgentStepWorkUnit,
    harnessDaemons: readonly string[],
    sandbox: RunnerExecutionBackend
  ) => AgentCommandWatch
}

export type SessionFiles = {
  readonly find: typeof findSession
  readonly pack: typeof packStampedSession
  readonly conversation: typeof packConversation
}

const harnessSessionFiles: SessionFiles = {
  find: findSession,
  pack: packStampedSession,
  conversation: packConversation
}

/** A write Step's finished work, in the worktree it is pushed from. */
type FinishedWork = {
  readonly checkouts: RunCheckouts
  readonly work: AgentStepWorkUnit
  readonly worktree: string
  readonly branch: string
  readonly signOff: boolean
  readonly logins: LoginGuard
  /** What came of merging the Step's `mergeTarget`; `commit` is the merge, where the work was held since. */
  readonly merge?: (Omit<NonNullable<HeldDelivery['merge']>, 'commit'> & { readonly commit?: string }) | undefined
  readonly appliedChange?: RunnerAppliedChange | undefined
  readonly spent?: HarnessSpend | undefined
  /** The checkpoint that holds the Step's work. */
  readonly workCheckpoint?: string | undefined
  /** The refusal the work was held for since; a person may have pushed to the branch, so nothing on it is replaced. */
  readonly heldFor?: RefusedPush | undefined
}

/** Pushes the worktree as it stands to the Run's branch and reports what the Step did to it. */
const deliverWork = (input: AgentStepExecutorInput, finished: FinishedWork) =>
  Effect.gen(function* () {
    const { checkouts, work, worktree, branch, signOff, logins, merge, appliedChange, spent, workCheckpoint, heldFor } =
      finished

    const { repoBinding, mergeTarget: merging } = work

    const mergeCommit =
      merge === undefined ? undefined : (merge.commit ?? (yield* gitAt(worktree)('rev-parse', 'HEAD')).trim())

    const shared = heldFor !== undefined || sharedBranch(work)

    const pushed = yield* pushWork(
      worktree,
      branch,
      work.stepKey,
      shared,
      signOff,
      purpose => checkouts.transferAccess(repoBinding, purpose),
      logins
    ).pipe(
      Effect.catchIf(
        error =>
          error instanceof BranchConflict ||
          error instanceof ForgeUnreachable ||
          error instanceof LoginInCommit ||
          error instanceof WorkflowPushRefused,
        error =>
          Effect.succeed(
            error instanceof BranchConflict && heldFor !== undefined ? new WorkflowPushRefused(heldFor) : error
          )
      )
    )

    if (pushed instanceof ForgeUnreachable)
      return { ...forgeUnreachableOutcome(pushed), ...spent } satisfies WorkUnitOutcome

    if (pushed instanceof LoginInCommit)
      return { status: 'failed', failureSummary: pushed.message.slice(0, 4_000), ...spent } satisfies WorkUnitOutcome

    if (pushed instanceof WorkflowPushRefused)
      return yield* holdWork(input, finished, pushed, {
        ...(merge === undefined || mergeCommit === undefined
          ? undefined
          : {
              merge: {
                from: merge.from,
                target: merge.target,
                conflicted: merge.conflicted,
                ...(merge.automerged === undefined ? undefined : { automerged: merge.automerged }),
                ...(merge.clean === undefined ? undefined : { clean: merge.clean }),
                commit: mergeCommit
              }
            }),
        ...(appliedChange === undefined ? undefined : { appliedChange })
      })

    if (pushed instanceof BranchConflict)
      return {
        status: 'failed',
        failureSummary:
          `${pushed.message} ${unfetchable(pushed)}${workCheckpoint === undefined ? '' : ` The Step's work up to its last checkpoint is at ${workCheckpoint}.`} A Step started again begins from the branch's head.`.slice(
            0,
            4_000
          ),
        failureClass: pushed._tag,
        ...spent
      } satisfies WorkUnitOutcome

    const revision = pushed

    // Without it Kitman records the boundary's rules as unchecked, never as passing.
    const boundary = yield* runChange(worktree, work.runBaseRevision ?? work.baseRevision ?? targetHead(work)).pipe(
      Effect.catch(error => Effect.as(Effect.logWarning('runner_boundary_unread', error.message), undefined))
    )

    // Without it Conductor cannot carry an approval across the merge, and waits for one of the new head.
    const catchUp =
      merge === undefined || merging === undefined || mergeCommit === undefined || mergeCommit === merge.from
        ? undefined
        : yield* catchUpReport(worktree, {
            from: merge.from,
            merged: mergeCommit,
            head: revision,
            target: merging,
            conflicted: merge.conflicted,
            ...(merge.automerged === undefined ? undefined : { automerged: merge.automerged })
          }).pipe(
            Effect.catch(error => Effect.as(Effect.logWarning('runner_catch_up_unread', error.message), undefined))
          )

    return {
      status: 'completed',
      revision,
      ...(boundary === undefined ? undefined : { boundary }),
      ...(catchUp === undefined ? undefined : { catchUp }),
      ...(merge === undefined ? undefined : { syncedTarget: merge.target }),
      ...(merge?.clean === undefined ? undefined : { cleanSync: merge.clean }),
      ...(appliedChange === undefined ? undefined : { appliedChange }),
      ...spent
    } satisfies WorkUnitOutcome
  })

/** Finished work whose push the forge refused for a workflow file, in the worktree that holds it as its HEAD. */
type RefusedWork<R> = {
  readonly worktree: string
  readonly work: Pick<AgentStepWorkUnit, 'id' | 'runId'>
  readonly refused: WorkflowPushRefused
  readonly pushAccess: Effect.Effect<TransferAccess, Error>
  readonly bundle: BundledSince & { readonly delivery?: HeldDelivery }
  /** Records in Kitman where `commit` is kept and asks a person about it; a Runner without it holds nothing. */
  readonly record:
    | ((kept: {
        readonly ref: string
        readonly revision: string
        readonly commit: string
      }) => Effect.Effect<void, Error, R>)
    | undefined
}

/**
 * Keeps refused work at the Work Unit's hidden ref, where any Runner finds it, and asks a person about it. Undefined once
 * they are asked, else why they could not be and where the commit is.
 */
export const holdRefusedWork = <R>({ worktree, work, refused, pushAccess, bundle, record }: RefusedWork<R>) =>
  Effect.gen(function* () {
    const commit = (yield* gitAt(worktree)('rev-parse', 'HEAD')).trim()
    let kept: { readonly ref: string; readonly revision: string } | undefined

    const notHeld = (why: string) =>
      redactCredentials(
        `${refused.message} ${why} The finished work is commit ${commit}, ${kept === undefined ? "only in the Runner's workspace" : `kept as a git bundle at ${kept.ref}`}.`
      ).slice(0, 4_000)

    if (record === undefined) return notHeld('This Runner keeps no checkpoints.')

    return yield* Effect.gen(function* () {
      kept ??= yield* pushCheckpoint(
        worktree,
        { tree: yield* checkoutTree(worktree), parent: 'HEAD' },
        checkpointRef(work),
        undefined,
        yield* pushAccess,
        bundle
      )

      if (kept !== undefined) yield* record({ ref: kept.ref, revision: kept.revision, commit })
    }).pipe(
      Effect.retry({
        schedule: Schedule.exponential('2 seconds'),
        times: 4,
        while: error => controlFailureKind(error) !== 'stale_lease'
      }),
      // A Runner told to stop finishes asking first.
      Effect.uninterruptible,
      Effect.as(undefined),
      Effect.catchIf(
        error => controlFailureKind(error) !== 'stale_lease',
        error => Effect.succeed(notHeld(`Kitman could not ask a person to push it: ${error.message}`))
      )
    )
  })

/** Holds a Step's finished work, which waits for the answer without a slot. */
const holdWork = (
  input: AgentStepExecutorInput,
  { checkouts, work, worktree, spent }: FinishedWork,
  refused: WorkflowPushRefused,
  delivery: Omit<HeldDelivery, 'refused'>
) =>
  Effect.gen(function* () {
    const { checkpoints, askAboutRefusedPush } = input
    const { file, missing } = refused

    const failureSummary = yield* holdRefusedWork({
      worktree,
      work,
      refused,
      pushAccess: checkouts.transferAccess(work.repoBinding, 'push'),
      bundle: { ...stepSince(work), delivery: { ...delivery, refused: { file, missing } } },
      record:
        checkpoints === undefined || askAboutRefusedPush === undefined
          ? undefined
          : ({ ref, revision, commit }) =>
              Effect.andThen(
                checkpoints.save(work, { ref, revision }),
                askAboutRefusedPush(work, { file, missing, commit })
              )
    })

    return failureSummary === undefined
      ? { status: 'deferred' as const, ...spent }
      : ({ status: 'failed', failureSummary, ...spent } satisfies WorkUnitOutcome)
  })

/** Whether the branch on the forge holds the worktree's HEAD, as once a person pushed it; what they added is taken in. */
export const takeLanded = (
  checkouts: RunCheckouts,
  { repoBinding }: { readonly repoBinding: RepoBinding },
  worktree: string,
  branch: string
) =>
  Effect.gen(function* () {
    const git = gitAt(worktree)
    yield* gitFetch(git, yield* checkouts.transferAccess(repoBinding, 'fetch'), ['origin', `refs/heads/${branch}`])

    if (Exit.isSuccess(yield* Effect.exit(git('merge-base', '--is-ancestor', 'HEAD', 'FETCH_HEAD'))))
      yield* mergeInto(worktree, 'FETCH_HEAD')
  }).pipe(
    Effect.catchIf(
      error => !(error instanceof ForgeUnreachable) && controlFailureKind(error) !== 'stale_lease',
      // The Run's first Step makes the branch, so the forge may not have it yet.
      error => Effect.logDebug('runner_branch_not_fetched', error.message)
    )
  )

/** Starts the push of held work again, within the restart limit: a failed Step would do the work again. */
const heldWorkUnpushed = (error: Error, ref?: string) =>
  ({
    status: 'failed',
    failureSummary: redactCredentials(
      `The finished work held${ref === undefined ? '' : ` at ${ref}`} could not be pushed: ${error.message}`
    ).slice(0, 4_000),
    restart: { reason: 'forge_unreachable' },
    harnessStarted: false
  }) satisfies WorkUnitOutcome

/** Pushes the finished work an earlier claim of the Step held for a person, or finds that they pushed it. No agent runs. */
const deliverHeldWork = (
  input: AgentStepExecutorInput,
  checkouts: RunCheckouts,
  work: AgentStepWorkUnit & Required<Pick<AgentStepWorkUnit, 'repoBinding' | 'branch'>>,
  logins: LoginGuard
) =>
  Effect.gen(function* () {
    const point = yield* (input.checkpoints?.resume(work) ?? Effect.undefined).pipe(
      Effect.retry({ schedule: Schedule.exponential('1 second'), times: 4 }),
      Effect.catchIf(
        error => controlFailureKind(error) !== 'stale_lease',
        error => Effect.succeed(heldWorkUnpushed(error))
      )
    )

    if (point !== undefined && 'status' in point) return point

    if (point?.ref === undefined || point.revision === undefined)
      return {
        status: 'failed',
        failureSummary: 'Kitman has no checkpoint of the finished work this Step held for a person',
        harnessStarted: false
      } satisfies WorkUnitOutcome

    const { ref, revision } = point

    return yield* Effect.gen(function* () {
      const worktree = yield* checkouts.checkout(work, work.repoBinding, { ref, revision }, { finished: true })
      const { merge, appliedChange, refused } = yield* heldDelivery(worktree, revision)
      yield* takeLanded(checkouts, work, worktree, work.branch)

      // The work was committed, and signed off where the repository asks for it, before it was held.
      return yield* deliverWork(input, {
        checkouts,
        work,
        worktree,
        branch: work.branch,
        signOff: false,
        logins,
        merge,
        appliedChange,
        workCheckpoint: ref,
        heldFor: refused
      })
    }).pipe(
      Effect.catchIf(
        error => controlFailureKind(error) !== 'stale_lease',
        error => Effect.succeed(heldWorkUnpushed(error, ref))
      )
    )
  })

/**
 * Where the workspace of a Step that was left starts: as then, unless it was parked and its Run shares a branch that may
 * have moved. An agent at work goes on whatever moved.
 */
const startingWhere = (work: AgentStepWorkUnit, parked: ParkedStep | undefined) => {
  if (parked?.checkout === undefined || (sharedBranch(work) && !parked.isWorking)) return work
  const { runBaseRevision, ...pinned } = { ...work, baseRevision: parked.checkout.revision }

  return parked.isWorking || runBaseRevision === undefined ? pinned : { ...pinned, runBaseRevision }
}

/** What an attempt gives when the Environment it was to carry on in could not be used: the Step starts over. */
const startsOver = 'starts_over'

/**
 * The session to carry on in the Environment its Step was left in. Undefined once the Step cannot, such as when its
 * branch or merge target moved: that Environment is deleted, and the Step starts over.
 */
const carriedOnIn = (
  parked: ParkedStep,
  {
    adapter,
    configDir,
    worktree,
    isPlain
  }: {
    readonly adapter: HarnessAdapter
    readonly configDir: string
    readonly worktree: string
    /** The workspace holds no merge or change of the Runner's own, so the files of its commit are all it has. */
    readonly isPlain: boolean
  }
) =>
  Effect.gen(function* () {
    const { isWorking, checkout: from } = parked
    const treeNow = Effect.flatMap(isCheckout(worktree), is => (is ? checkoutTree(worktree) : Effect.undefined))
    let tree = yield* treeNow

    // The attempt that was parked may have begun from a checkpoint, whose files this machine's repository still has.
    if (
      isPlain &&
      from !== undefined &&
      tree !== from.tree &&
      (isWorking || (yield* gitAt(worktree)('rev-parse', 'HEAD')).trim() === from.revision)
    ) {
      yield* Effect.ignore(takeTree(worktree, from.tree))
      tree = yield* treeNow
    }

    // The agent's change is brought back as a change to these files.
    if (tree !== from?.tree)
      return yield* Effect.as(parked.discard('its workspace starts from other files now'), undefined)

    const home = dockerHome(configDir)

    yield* parked.copySessions(home, configDir)

    const transcript = yield* findSession(
      adapter,
      adapter.session?.location.inConfigDir === true
        ? {
            home: configDir,
            confinedTo: configDir,
            worktree,
            id: parked.sessionId,
            ...(adapter.session.location.layout === 'database' ? { inConfigDir: true } : undefined)
          }
        : { home, confinedTo: configDir, worktree, id: parked.sessionId }
    )

    if (transcript === undefined) return yield* Effect.as(parked.discard('its session is not in it'), undefined)

    return { step: parked, transcript }
  })

const stepAttempt =
  (input: AgentStepExecutorInput, resending: Map<string, Fiber.Fiber<number>>, logins: LoginGuard) =>
  (work: AgentStepWorkUnit) =>
    Effect.gen(function* () {
      const home = input.home ?? homedir()
      const checkouts = runCheckouts(input.rootDir, workUnitCredentials(input.forgeAccess, work), { home })
      const isSideAttempt = work.experimentSide !== undefined
      const repoBinding = work.checkout === 'none' || work.brief.toolless === true ? undefined : work.repoBinding
      const writable = !isSideAttempt && work.checkout === 'write' && repoBinding !== undefined
      const discardWriteCheckout = isSideAttempt && work.checkout === 'write' && repoBinding !== undefined
      const merging = writable ? work.mergeTarget : undefined
      const applying = writable ? work.applyChange : undefined
      const adapter = harnessAdapter(work.brief.harness)

      if (work.finishedWork === true && writable && work.branch !== undefined)
        return yield* deliverHeldWork(input, checkouts, { ...work, repoBinding, branch: work.branch }, logins)

      const point =
        isSideAttempt || input.checkpoints === undefined
          ? undefined
          : yield* input.checkpoints
              .resume(work)
              .pipe(
                Effect.catch(error =>
                  Effect.as(Effect.logWarning('runner_checkpoint_unavailable', error.message), undefined)
                )
              )

      // A checkpoint does not hold an open merge, so a merge Step's workspace starts again from the Runner's merge.
      const saved =
        point?.ref === undefined || point.revision === undefined || merging !== undefined || applying !== undefined
          ? undefined
          : { ref: point.ref, revision: point.revision }

      const sandboxOf = (placed: AgentStepWorkUnit) =>
        stepSandbox(
          placed,
          (Predicate.isFunction(input.sandbox) ? input.sandbox(placed) : input.sandbox) ?? 'host',
          input.platform
        )

      // Before anything is prepared for the Step, as an Engine that is away gives it back.
      const parkedBefore =
        input.parkedStep !== undefined && (work.ranIn === 'vm' || sandboxOf(work) === 'vm')
          ? yield* input.parkedStep(work.id)
          : undefined

      const isWorking = parkedBefore?.isWorking === true

      /** An agent at work does not wait for the forge, so its Runner does. */
      const onceForgeAnswers = <A, E, R>(ask: Effect.Effect<A, E, R>, isUnreached: (answer: A) => boolean) =>
        isWorking
          ? Effect.repeat(ask, { until: answer => !isUnreached(answer), schedule: Schedule.spaced('10 seconds') })
          : ask

      const checkedOutFrom = (checkpoint: typeof saved) =>
        Effect.gen(function* () {
          const restored =
            repoBinding === undefined || checkpoint === undefined
              ? undefined
              : yield* checkouts
                  .checkout(work, repoBinding, checkpoint)
                  .pipe(
                    Effect.catch(error =>
                      Effect.as(Effect.logWarning('runner_checkpoint_not_restored', error.message), undefined)
                    )
                  )

          const worktree =
            restored ??
            (repoBinding === undefined
              ? yield* checkouts.scratch(work)
              : yield* checkouts.checkout(
                  startingWhere(work, parkedBefore),
                  repoBinding,
                  undefined,
                  discardWriteCheckout ? { removeOnClose: true } : undefined
                ))

          return {
            worktree,
            isRestored: restored !== undefined,
            revision:
              (input.parkedStep === undefined && input.logins === undefined) || repoBinding === undefined
                ? undefined
                : (yield* gitAt(worktree)('rev-parse', 'HEAD')).trim()
          }
        }).pipe(Effect.catchTag('ForgeUnreachable', Effect.succeed))

      // The Environment a Step was parked in has newer work than its checkpoint, over the files it began with.
      let checkedOut = yield* onceForgeAnswers(
        checkedOutFrom(parkedBefore === undefined ? saved : undefined),
        answer => answer instanceof ForgeUnreachable
      )

      if (checkedOut instanceof ForgeUnreachable) return unstartedOutcome(checkedOut)

      const { worktree } = checkedOut

      // The Step's sandbox, and an after-merge command's, may reach the hosts the base branch's Profile names.
      const hosted: StepProfile =
        repoBinding === undefined
          ? yield* policiesOfStep(runCheckouts(input.rootDir, input.repositoryAccess, { home }), work)
          : yield* onceForgeAnswers(
              profileOfStep(checkouts, work, repoBinding, worktree),
              answer => 'unreachable' in answer
            )

      if ('unreachable' in hosted) return unstartedOutcome(hosted.unreachable)

      if ('failed' in hosted) return { status: 'failed', failureSummary: hosted.failed } satisfies WorkUnitOutcome

      const { network = noRepositoryNetwork } = hosted

      const agentWork = {
        ...withHosts(hosted.work, network),
        ...(hosted.expectsPostgres === true ? { expectsPostgres: true } : undefined)
      }

      const signOff = hosted.signOff === true
      const holding = yield* holdProfileConstraints(input, work, hosted.constraints)

      if ('failed' in holding) return { status: 'failed', failureSummary: holding.failed } satisfies WorkUnitOutcome

      // The agent at work was told of its merge, and of the command after it, as it began.
      const afterMerge =
        merging === undefined || repoBinding === undefined || isWorking
          ? { command: undefined, setup: undefined }
          : yield* afterMergeAtTarget(checkouts, work, repoBinding, worktree, merging)

      if ('unreachable' in afterMerge) return unstartedOutcome(afterMerge.unreachable)

      if ('failed' in afterMerge)
        return { status: 'failed', failureSummary: afterMerge.failed } satisfies WorkUnitOutcome

      const merge =
        merging === undefined
          ? undefined
          : yield* mergeTarget(
              worktree,
              merging,
              afterMerge.command,
              isWorking ? parkedBefore?.checkout?.merged : undefined
            )

      const fetchCommit = (commit: string) =>
        Effect.flatMap(checkouts.transferAccess(repoBinding, 'fetch'), access =>
          transferred(gitTransfer(gitAt(worktree), access, 'fetch', '--quiet', 'origin', commit)).pipe(Effect.asVoid)
        )

      const applied = applying === undefined ? undefined : yield* applyChange(worktree, applying, signOff, fetchCommit)

      if (applied?.kind === 'refused')
        return { status: 'failed', failureSummary: applied.reason } satisfies WorkUnitOutcome

      let appliedChange: RunnerAppliedChange | undefined =
        applied !== undefined && 'applied' in applied ? applied.applied : undefined

      const deliver = (branch: string, spent?: HarnessSpend, workCheckpoint?: string) =>
        deliverWork(input, {
          checkouts,
          work,
          worktree,
          branch,
          signOff,
          logins,
          merge,
          appliedChange,
          spent,
          workCheckpoint
        })

      const afterMergeFailed =
        merge?.clean === 'merged' && afterMerge.command !== undefined
          ? yield* runAfterMerge(
              hosted.work,
              network,
              worktree,
              merge.target,
              afterMerge.command,
              afterMerge.setup,
              input.runAfterMerge
            ).pipe(Effect.catchTag('ChangeNotBroughtBack', Effect.succeed))
          : undefined

      if (afterMergeFailed instanceof ChangeNotBroughtBack)
        return {
          status: 'failed',
          failureSummary: redactCredentials(`${afterMergeCommandName}: ${afterMergeFailed.message}`)
        } satisfies WorkUnitOutcome

      // A change that applied cleanly, or was there already, leaves no agent anything to do.
      if (appliedChange !== undefined && work.branch !== undefined && !isWorking) return yield* deliver(work.branch)

      // A merge with nothing to settle, and nothing left to do after it, needs no agent.
      if (merge?.clean !== undefined && afterMergeFailed === undefined && work.branch !== undefined && !isWorking)
        return yield* deliver(work.branch)

      if (merge !== undefined && work.leavesConflicts === true) {
        const git = gitAt(worktree)

        yield* backToHead(git)
        yield* git('reset', '--hard', '--quiet', merge.from)

        return {
          status: 'completed',
          revision: merge.from,
          syncedTarget: merge.target,
          unsettledSync: {
            files: [...merge.conflicted],
            reason: redactCredentials(afterMergeFailed ?? merge.note).slice(0, 4_000)
          }
        } satisfies WorkUnitOutcome
      }

      const mergeNote =
        merge === undefined ? [] : [afterMergeFailed === undefined ? merge.note : `${merge.note}\n${afterMergeFailed}`]

      const constraintsNote =
        hosted.constraints === undefined || holding.held.length === 0
          ? []
          : [heldConstraintsNote(hosted.constraints.file, holding.held)]

      const configDir = yield* tempDirectoryScoped(yield* FileSystem.FileSystem, { prefix: 'kitman-harness-' }).pipe(
        Effect.orDie
      )

      const parkedIn =
        parkedBefore === undefined || adapter === undefined
          ? undefined
          : yield* carriedOnIn(parkedBefore, {
              adapter,
              configDir,
              worktree,
              isPlain: (merging === undefined && applying === undefined) || (isWorking && merge?.clean !== undefined)
            })

      if (isWorking && parkedIn === undefined) return startsOver

      if (parkedBefore !== undefined && parkedIn === undefined && saved !== undefined)
        checkedOut = yield* checkedOutFrom(saved)

      if (checkedOut instanceof ForgeUnreachable) return unstartedOutcome(checkedOut)

      const { isRestored, revision } = checkedOut

      const backend = parkedIn === undefined ? sandboxOf(agentWork) : 'vm'

      const surfaces = yield* stepSurfaces(input.bringUpSurfaces, work, checkouts, backend)

      if ('failed' in surfaces) return surfaces.failed

      const { forgeAccess } = input

      const forge =
        backend !== 'vm' || forgeAccess === undefined || repoBinding === undefined || work.brief.toolless === true
          ? undefined
          : yield* agentForge(
              repoBinding,
              Effect.suspend(() => forgeAccess(work, 'agent')),
              agentWork
            )

      const isReplyTurn = work.questionReply !== undefined

      // An agent that carries on where it was has had the notes of its workspace; a reply turn carries only the reply.
      const notes = isReplyTurn
        ? forge === undefined
          ? []
          : [forge.note]
        : [
            ...(work.resumeNotes ?? []),
            ...constraintsNote,
            ...(forge === undefined ? [] : [forge.note]),
            ...surfaces.notes,
            ...(parkedIn === undefined ? [...mergeNote, ...(applied?.kind === 'conflict' ? [applied.note] : [])] : [])
          ]

      const writableSessions = adapter === undefined ? undefined : worktreeSessionDirectory(adapter, home, worktree)

      // In srt the agent writes its sessions, so the directory starts empty and the Runner reads it only through real files.
      if (backend === 'srt' && writableSessions !== undefined) yield* freshDirectory(writableSessions)

      const usesConfigDirSessions =
        adapter?.session?.location.inConfigDir === true && (adapter.sessionDatabase === undefined || backend === 'vm')

      const sessions = usesConfigDirSessions
        ? { home: configDir, ...(adapter?.session?.location.layout === 'database' ? { inConfigDir: true } : undefined) }
        : backend === 'docker' || backend === 'vm'
          ? { home: dockerHome(configDir), confinedTo: configDir }
          : backend === 'srt' && writableSessions !== undefined
            ? { home, confinedTo: writableSessions }
            : { home }

      // A conversation without the workspace it left would tell the agent its work is there when it is not.
      const storedSession =
        point?.ref !== undefined && !isRestored && parkedIn === undefined ? undefined : point?.session

      const sessionWorktree = backend === 'vm' ? stepCheckout : worktree

      const transcript =
        parkedIn?.transcript ??
        (storedSession === undefined ||
        adapter?.session?.resume === undefined ||
        storedSession.harness !== adapter.id ||
        (adapter.session.location.layout === 'database' && backend !== 'vm')
          ? undefined
          : yield* restoreSession(adapter, {
              ...sessions,
              // Where the Harness writes the session on, as it works there.
              worktree: sessionWorktree,
              session: storedSession
            }).pipe(
              Effect.catch(error =>
                Effect.as(Effect.logWarning('runner_session_not_restored', error.message), undefined)
              )
            ))

      let isParking = isReplyTurn && backend === 'vm' && input.parkedStep !== undefined
      let treeInEnvironment: CheckpointTree | undefined

      // A paused Codex subscription VM would keep the writable auth.json mount and a stale refresh token in memory.
      const codexSubscription = backend === 'vm' && work.wayIn === 'subscription' && work.brief.harness === 'codex'
      let relayRef: ReturnType<typeof transcriptRelay> | undefined

      const session: PlacedSession = {
        id: transcript?.id ?? (yield* newSessionId),
        sandbox: backend,
        ...(transcript === undefined ? undefined : { transcript: transcript.path }),
        workspaceRestored: isRestored,
        configDir,
        ...(notes.length === 0 ? undefined : { notes }),
        ...(work.questionReply === undefined ? undefined : { questionReply: work.questionReply }),
        ...(backend === 'vm' && input.parkedStep !== undefined && !codexSubscription
          ? { parks: Effect.sync(() => isParking), ...(revision === undefined ? undefined : { revision }) }
          : undefined),
        ...(merge === undefined ? undefined : { merged: merge.target }),
        ...(backend === 'vm'
          ? {
              checkpointsRead: (tree: CheckpointTree | undefined) => Effect.sync(() => void (treeInEnvironment = tree))
            }
          : undefined),
        ...(parkedIn === undefined ? undefined : { parkedIn: parkedIn.step }),
        ...(forge?.access === undefined ? undefined : { forge: forge.access }),
        ...(isWorking && work.steers !== undefined ? { steers: work.steers } : undefined),
        ...(backend === 'vm' && adapter !== undefined
          ? {
              loginOnlyProviders: (providers: readonly string[]) =>
                relayRef === undefined || providers.length === 0
                  ? Effect.void
                  : relayRef.recordOnce({
                      kind: 'login_only_providers_ignored',
                      harness: adapter.id,
                      providers: [...providers]
                    })
            }
          : undefined)
      }

      // A Harness that names its own sessions is found by its worktree until it resumes one Kitman restored.
      const sessionId = transcript !== undefined || adapter?.session?.start !== undefined ? session.id : undefined
      // What Kitman last recorded; a checkpoint it refuses leaves this as it was. Coming back to this attempt's own ref,
      // that is the revision Kitman holds for it.
      let last: Checkpointed = saved?.ref === checkpointRef(work) ? saved : {}
      // The checkpoint that holds this attempt's workspace; a refused one does not.
      let workCheckpoint = isRestored ? saved?.ref : undefined
      const rolloutDirectories: RolloutDirectories = new Map()
      const sessionFiles = input.sessionFiles ?? harnessSessionFiles
      const checkpointTurn = Semaphore.makeUnsafe(1)
      let checkpointsDone = false
      // Once the forge refused a checkpoint for a workflow file, each later one is pushed as a bundle.
      let refusedPush: WorkflowPushRefused | undefined
      let askedAboutRefusal = false

      // Once the Output is submitted, the refused push of the finished work asks instead.
      const askAboutRefusedCheckpoint = Effect.suspend(() =>
        refusedPush === undefined || askedAboutRefusal || checkpointsDone || input.askAboutRefusedPush === undefined
          ? Effect.void
          : input.askAboutRefusedPush(work, { file: refusedPush.file, missing: refusedPush.missing }).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  askedAboutRefusal = true
                })
              ),
              Effect.catch(error => Effect.logWarning('runner_refused_push_unasked', error.message))
            )
      )

      // A conversation's databases are copied only once nothing of the attempt runs that could still write them.
      const harnessExited = Effect.gen(function* () {
        const running = input.harnessRunning === undefined ? true : yield* input.harnessRunning(work)

        if (running) yield* Effect.logWarning('runner_conversation_kept_back', { attempt: work.id })

        return !running
      })

      const checkpoints = isSideAttempt ? undefined : input.checkpoints

      // `ended`: the attempt's Harness was stopped, so what it resumes from beside its session file may be read.
      const takeCheckpoint = (ended: boolean) =>
        Effect.gen(function* () {
          if (checkpoints === undefined || checkpointsDone) return

          const readTree = backend === 'vm' ? treeInEnvironment : checkoutTree(worktree)

          // This machine's workspace is without the agent's work while an Environment holds it.
          if (writable && readTree === undefined) return

          // Skip pushing a checkpoint ref or uploading a session once the Step has settled or submitted its Output.
          const state = yield* input.heartbeat(work).pipe(
            Effect.catchIf(
              error => controlFailureKind(error) !== 'stale_lease',
              () => Effect.undefined
            )
          )

          if (state !== undefined && (state.settled || state.outputSubmitted === true)) {
            checkpointsDone = true

            return
          }

          yield* logins.refresh

          // Kept to put the ref back: a lease lost before the save gets no other credential.
          const pushAccess = writable ? yield* checkouts.transferAccess(repoBinding, 'push') : undefined

          const push = (access: TransferAccess, files: { readonly tree: string; readonly parent: string }) =>
            pushCheckpoint(
              worktree,
              files,
              checkpointRef(work),
              last.tree,
              access,
              refusedPush === undefined ? undefined : stepSince(work)
            )

          const files =
            pushAccess === undefined || readTree === undefined
              ? undefined
              : yield* logins.withoutLogins(worktree, yield* readTree, revision)

          const workspace =
            pushAccess === undefined || files === undefined
              ? undefined
              : yield* push(pushAccess, files).pipe(
                  Effect.catchTag('WorkflowPushRefused', error => {
                    refusedPush = error

                    return push(pushAccess, files)
                  })
                )

          const file =
            adapter === undefined
              ? undefined
              : yield* sessionFiles.find(
                  adapter,
                  {
                    ...sessions,
                    worktree: sessionWorktree,
                    ...(sessionId === undefined ? undefined : { id: sessionId })
                  },
                  rolloutDirectories
                )

          // Its session file alone is not what such a Harness resumes from, so it never replaces a stored conversation.
          const keepsConversation = adapter?.session?.conversation !== undefined

          const conversation =
            !ended || file === undefined || !keepsConversation || !(yield* harnessExited)
              ? undefined
              : yield* sessionFiles
                  .conversation(adapter, { ...sessions, id: file.id, holdsLogin: logins.holdsIn })
                  .pipe(
                    Effect.catch(error =>
                      Effect.as(Effect.logWarning('runner_conversation_unread', error.message), undefined)
                    )
                  )

          const unchanged =
            !keepsConversation &&
            file !== undefined &&
            last.session?.harness === adapter?.id &&
            last.session?.id === file.id &&
            sameSessionStamp(last.sessionStamp, yield* sessionStamp(file).pipe(Effect.orElseSucceed(() => undefined)))

          // The workspace is pushed by now, so a session the Runner refuses to read still leaves it recorded.
          // In `vm`, `opencode-backup` clears auth tables before copying out; byte redaction would corrupt SQLite pages.
          const isDatabase = backend === 'vm' && adapter?.session?.location.layout === 'database'

          const packed: { readonly content: Uint8Array; readonly stamp?: SessionStamp } | undefined = keepsConversation
            ? conversation === undefined
              ? undefined
              : { content: conversation }
            : file === undefined || unchanged
              ? undefined
              : yield* sessionFiles
                  .pack(file, isDatabase ? undefined : logins.bytes())
                  .pipe(
                    Effect.catch(error =>
                      Effect.as(Effect.logWarning('runner_session_unread', error.message), undefined)
                    )
                  )

          const content = packed?.content
          const sessionChanged = content !== undefined && !sameBytes(last.session?.content, content)

          if (packed?.stamp !== undefined && !sessionChanged) last = { ...last, sessionStamp: packed.stamp }

          if (workspace === undefined && !sessionChanged) return

          // A save without a session disposes the stored one, so one unread this time is sent again.
          const session =
            file === undefined || content === undefined || adapter === undefined
              ? (last.session ?? (transcript === undefined ? undefined : storedSession))
              : {
                  harness: adapter.id,
                  id: file.id,
                  name: conversation === undefined ? file.name : conversationSessionName,
                  content
                }

          const next: Checkpointed = {
            ...last,
            ...workspace,
            ...(session === undefined ? undefined : { session }),
            ...(packed?.stamp === undefined ? undefined : { sessionStamp: packed.stamp })
          }

          yield* checkpoints
            .save(work, {
              ...(next.ref === undefined || next.revision === undefined
                ? undefined
                : { ref: next.ref, revision: next.revision }),
              ...(session === undefined ? undefined : { session })
            })
            .pipe(
              // Unrecorded, the pushed ref would outlive every sweep, or name a workspace Kitman never saw.
              Effect.tapError(() =>
                workspace === undefined || pushAccess === undefined
                  ? Effect.void
                  : Effect.ignore(restoreCheckpointRef(worktree, workspace.ref, last, pushAccess))
              )
            )
          last = next

          if (workspace !== undefined) workCheckpoint = workspace.ref
        }).pipe(Effect.ensuring(askAboutRefusedCheckpoint), saving => checkpointTurn.withPermit(saving))

      const checkpoint = (ended: boolean) =>
        takeCheckpoint(ended).pipe(
          // A lost lease never comes back: the loop ends rather than push a checkpoint Kitman will refuse again.
          Effect.catchIf(
            error => controlFailureKind(error) !== 'stale_lease',
            error => Effect.logWarning('runner_checkpoint_failed', error.message)
          )
        )

      const checkpointing =
        checkpoints === undefined
          ? undefined
          : yield* Effect.forkScoped(
              Effect.forever(
                Effect.andThen(
                  checkpoints
                    .sessionUpdated(work)
                    .pipe(
                      Effect.timeoutOrElse({ duration: input.checkpointEvery ?? '1 minute', orElse: () => Effect.void })
                    ),
                  // Ending the attempt waits for a checkpoint under way: one stopped between its push and its save
                  // leaves a ref no sweep knows of.
                  Effect.uninterruptible(checkpoint(false))
                )
              ).pipe(
                Effect.catch(error =>
                  controlFailureKind(error) === 'stale_lease'
                    ? Effect.logDebug('runner_checkpoints_stopped', error.message)
                    : Effect.logWarning('runner_checkpoints_stopped', error.message)
                )
              )
            )

      const endCheckpointing = checkpointing === undefined ? Effect.void : Fiber.interrupt(checkpointing)

      // The retry continues from a last checkpoint, which Kitman records only while this attempt holds its lease.
      const lastCheckpoint = Effect.uninterruptible(checkpoint(true)).pipe(
        Effect.catch(error =>
          controlFailureKind(error) === 'stale_lease'
            ? Effect.logDebug('runner_last_checkpoint_skipped', error.message)
            : Effect.logWarning('runner_last_checkpoint_failed', error.message)
        )
      )

      const transcripts = input.transcripts
      const earlierSend = resending.get(work.id)
      resending.delete(work.id)
      const sentTo = earlierSend === undefined ? 0 : yield* Fiber.join(earlierSend)
      const now = yield* Clock.currentTimeMillis
      const journal = transcriptJournal(`${input.rootDir}/runs/${work.runId}/${work.id}${journalSuffix}`)
      const continues = isWorking ? yield* journal.read : undefined
      const startedAt = continues?.startedAt ?? now
      const local = yield* Effect.context<FileSystem.FileSystem | Path.Path>()

      const relay =
        transcripts === undefined || adapter === undefined
          ? undefined
          : transcriptRelay({
              harness: adapter.id,
              send: entries => transcripts(work, entries),
              skipLines:
                transcript === undefined || adapter.session?.location.layout === 'database'
                  ? 0
                  : yield* sessionLines(transcript).pipe(Effect.orElseSucceed(() => 0)),
              sequence: Math.max(work.transcriptSequence ?? 0, sentTo),
              startedAt,
              redact: logins.json,
              ...(continues === undefined ? undefined : { continues }),
              ...(backend === 'vm' && input.parkedStep !== undefined
                ? { noted: noted => Effect.provideContext(journal.write(noted), local) }
                : undefined)
            })

      relayRef = relay

      if (relay !== undefined) logins.tellThrough(relay.recordOnce({ kind: 'login_removed' }))

      let source: TranscriptSource | undefined
      let tokens: AttemptTokens | undefined
      let ranModel: string | undefined
      let launched = false
      /** What the Harness said of the error state it stopped in, which the Transcript records. */
      let harnessErrorSaid: string | undefined
      let loggedRefusal: ProviderRefusal | undefined
      let lastUsageReading: HarnessUsageReading | undefined
      let reportedUsageReadAt: string | undefined
      const attemptScope = yield* Effect.scope

      const readUsage =
        adapter === undefined || work.wayIn === 'api_key'
          ? Effect.undefined
          : adapter.id === 'codex'
            ? relay === undefined
              ? Effect.undefined
              : relay.usage
            : adapter.id === 'claude' && usesClaudeSubscription(agentWork)
              ? readClaudeStatusLineUsage(`${configDir}/${claudeRateLimitsFileName}`)
              : Effect.undefined

      const refreshUsage = Effect.gen(function* () {
        const reading = yield* readUsage

        if (reading === undefined) return
        lastUsageReading = reading

        if (input.reportUsage === undefined || reading.readAt === reportedUsageReadAt) return
        yield* input.reportUsage(work, reading).pipe(
          Effect.tap(() => Effect.sync(() => (reportedUsageReadAt = reading.readAt))),
          Effect.catch(error => Effect.logDebug('runner_usage_report_failed', error.message))
        )
      })

      const withUsage = (outcome: WorkUnitOutcome): WorkUnitOutcome =>
        lastUsageReading === undefined ? outcome : { ...outcome, usageReading: lastUsageReading }

      const relayed =
        relay === undefined || adapter === undefined
          ? Effect.void
          : Effect.gen(function* () {
              yield* logins.refresh
              source ??= yield* transcriptSource(adapter, {
                ...sessions,
                worktree: sessionWorktree,
                startedAt,
                configDir,
                ...(sessionId === undefined ? undefined : { id: sessionId })
              })

              yield* relay.read(source)
              yield* refreshUsage
              yield* logins.tell
            }).pipe(
              Effect.catchTag('RunnerLoginInvalid', error => Effect.logDebug('runner_transcript_unread', error.message))
            )

      const commandRunning = input.watchCommands?.(work, adapter?.daemons ?? [], backend)
      let harnessRemembered = false

      // Looked at while what the Harness started before the agent's first tool call still runs: it may exit and start again.
      const rememberHarness = Effect.gen(function* () {
        const startedAfter = relay === undefined || harnessRemembered ? undefined : yield* relay.beforeFirstCall

        if (commandRunning === undefined || startedAfter === undefined) return
        harnessRemembered = true
        yield* Effect.forkIn(commandRunning(startedAfter), attemptScope)
      })

      const webSearchBlock = agentWork.policies?.webSearch
      const { privateHosts } = network

      if (continues !== undefined) yield* Effect.ignore(relayed)
      else if (relay !== undefined)
        yield* relay.record([
          { kind: 'lifecycle', state: transcript === undefined ? 'started' : 'resumed' },
          ...(webSearchBlock !== undefined && hasNoWebSearch(adapter)
            ? [{ kind: 'no_web_search' as const, harness: adapter.id, level: webSearchBlock.level }]
            : []),
          ...(privateHosts.length > 0 && (backend === 'srt' || backend === 'docker')
            ? [{ kind: 'private_hosts_ignored' as const, sandbox: backend, hosts: privateHosts }]
            : []),
          ...(agentWork.network === 'open' && backend === 'vm'
            ? [{ kind: 'open_network_ignored' as const, sandbox: backend }]
            : [])
        ])

      const relaying =
        relay === undefined
          ? undefined
          : yield* Effect.forkScoped(
              Effect.forever(Effect.andThen(Effect.sleep('2 seconds'), Effect.andThen(relayed, rememberHarness)))
            )

      /** Whether a check saw a Question open since the stall limit last looked, which one answered in between needs. */
      let questionSeen = false

      // A heartbeat that fails says nothing of a Question, so nothing parks on it.
      const questionOpen = Effect.suspend(() => input.heartbeat(work)).pipe(
        Effect.option,
        Effect.map(state => {
          const open = Option.isSome(state) && state.value.questionOpen === true

          if (open) questionSeen = true

          return open
        })
      )

      const canPark =
        backend === 'vm' ? input.parkedStep !== undefined && !codexSubscription : checkpoints !== undefined

      // Stopping an agent to park it is the Runner's choice, so it stays running until a checkpoint holds its work. In
      // `vm` its Environment holds it, and the checkpoint is for the loss of that.
      const parks = Effect.gen(function* () {
        const kept = yield* Effect.uninterruptible(takeCheckpoint(false)).pipe(
          Effect.as(true),
          Effect.catch(error =>
            Effect.as(Effect.logWarning('runner_park_checkpoint_failed', error.message), backend === 'vm')
          )
        )

        isParking = kept && (yield* questionOpen)

        return isParking
      })

      const stallAfter = Duration.fromInputUnsafe(input.stallAfter ?? '20 minutes')

      const stallCheckEvery = Duration.min(stallAfter, Duration.minutes(1))

      // Looked for whenever the session is quiet, not only at the limit, so the clock restarts from when a command ended.
      const waitsOnCommand =
        relay === undefined || commandRunning === undefined
          ? Effect.succeed(false)
          : Effect.gen(function* () {
              if (!(yield* relay.stalledFor(Duration.toMillis(stallCheckEvery)))) return false
              const startedAfter = yield* relay.beforeFirstCall

              return startedAfter !== undefined && (yield* commandRunning(startedAfter))
            })

      // A hung model request leaves the agent "working" with nothing new in its session, holding the Runner's slot.
      // A subagent's `ask` is not in that session: gone quiet on one, the Step parks, and its answer restarts the clock.
      // Neither is a command the agent waits for: it holds the clock until it ends, or the Step's `timeout` ends both.
      const stalled =
        relay === undefined
          ? Effect.never
          : Effect.gen(function* () {
              const limit = Duration.toMillis(stallAfter)
              let waitedAt: number | undefined

              for (;;) {
                yield* Effect.sleep(stallCheckEvery)

                // Before the heartbeat, so a command that runs while Kitman is unreachable still counts.
                if (yield* waitsOnCommand) waitedAt = yield* Clock.currentTimeMillis
                const state = yield* input.heartbeat(work).pipe(Effect.option)

                if (Option.isNone(state)) continue
                const quiet = yield* relay.stalledFor(limit)

                if (state.value.questionOpen === true) {
                  questionSeen = true

                  // An agent that looks for its answer again and again writes to its session, but does no work.
                  const idle = quiet || (yield* relay.idleFor(limit))

                  if (idle && canPark && (yield* parks)) return { status: 'parked' } as const
                  continue
                }

                const now = yield* Clock.currentTimeMillis

                if (questionSeen) waitedAt = now
                questionSeen = false

                if (quiet && (waitedAt === undefined || now - waitedAt >= limit))
                  return {
                    status: 'failed',
                    summary: `The agent showed no progress for ${Duration.format(stallAfter)}, so Kitman stopped it.`
                  } as const
              }
            })

      // In docker the Harness signs in only with the Step's Secrets, so what its provider refuses is the Step's own.
      const refusalHold = (refusal: ProviderRefusal): HarnessHold => ({
        reason: refusal.kind,
        ...(refusal.until === undefined ? undefined : { until: refusal.until }),
        ...(backend === 'docker' ? { scope: 'step' as const } : undefined)
      })

      // A refusal after the agent submitted its Output leaves this attempt to deliver it.
      const outputSubmitted = input.heartbeat(work).pipe(
        Effect.option,
        Effect.map(state => Option.isSome(state) && state.value.outputSubmitted === true)
      )

      // A Harness its provider will not serve waits for a person at its prompt; the Step moves to its Agent's next choice.
      const providerRefused =
        relay === undefined
          ? Effect.never
          : Effect.gen(function* () {
              for (;;) {
                yield* Effect.sleep('1 second')
                const refusal = yield* relay.refusal

                if (refusal === undefined || refusal.retried === true) continue

                if (yield* outputSubmitted) return { status: 'finished' } as const

                return { status: 'failed', summary: refusal.summary, harnessHold: refusalHold(refusal) } as const
              }
            })

      // A Harness whose login the provider refused waits for a person to sign in; a new attempt signs in afresh, except
      // in docker, where it signs in only with the Step's Secrets, so the Step passes the choice over.
      const loginLost =
        relay === undefined
          ? Effect.never
          : Effect.gen(function* () {
              for (;;) {
                yield* Effect.sleep('1 second')
                const said = yield* relay.loginLost

                if (said === undefined) continue

                if (yield* outputSubmitted) return { status: 'finished' } as const

                return { status: 'failed', summary: said, restart: { reason: 'login_revoked' } } as const
              }
            })

      const surfaceLost = surfaces.lost.pipe(
        Effect.catch(lost =>
          Effect.map(outputSubmitted, submitted =>
            submitted
              ? ({ status: 'finished' } as const)
              : ({ status: 'failed', summary: lost.message.slice(0, 4_000), failureClass: lost._tag } as const)
          )
        )
      )

      const parkCheckEvery = Duration.fromInputUnsafe(input.parkCheckEvery ?? '30 seconds')
      const replyCheckEvery = Duration.fromInputUnsafe(input.replyCheckEvery ?? '2 seconds')

      // During a reply turn, end as soon as `reply_to_question` recorded its reply, the Question closed, or the Step settled.
      const replyTurnEnded = !isReplyTurn
        ? Effect.never
        : Effect.gen(function* () {
            for (;;) {
              yield* Effect.sleep(replyCheckEvery)
              const state = yield* input.heartbeat(work).pipe(Effect.option)

              if (Option.isNone(state)) continue

              if (state.value.settled) return { status: 'settled' } as const

              if (state.value.questionOpen !== true || state.value.replyTurnDone === true)
                return { status: 'parked' } as const
            }
          })

      // An agent in `ask` waits on a person, who may take a day: its session is kept and the slot goes to other work.
      const parked = isReplyTurn
        ? replyTurnEnded
        : relay === undefined || !canPark
          ? Effect.never
          : Effect.gen(function* () {
              let askedByLastCheck = false

              const waitsOnPerson = Effect.gen(function* () {
                return (
                  (yield* relay.asking) ||
                  (((yield* relay.scriptRunning) || (yield* relay.onlyWaits)) && (yield* questionOpen))
                )
              })

              for (;;) {
                yield* Effect.sleep(parkCheckEvery)
                const asking = yield* waitsOnPerson
                const answerable = !asking || !askedByLastCheck
                askedByLastCheck = asking

                if (!answerable && (yield* parks)) return { status: 'parked' } as const
              }
            })

      const invokeAgent = input.runAgent(
        agentWork,
        worktree,
        session,
        note =>
          relay === undefined
            ? Effect.void
            : relay.record([{ kind: 'steer', messageId: note.messageId, text: note.text.slice(0, 200_000) }]),
        refusal =>
          relay === undefined
            ? Effect.void
            : relay.recordOnce({
                kind: 'secret_refused',
                ...(refusal.reference === undefined ? undefined : { reference: refusal.reference.slice(0, 300) }),
                host: refusal.host.slice(0, 300),
                reason: refusal.reason.slice(0, 500)
              }),
        Effect.andThen(
          Effect.sync(() => {
            launched = true
          }),
          input.harnessStarted === undefined
            ? Effect.void
            : Effect.asVoid(
                Effect.forkIn(
                  input.harnessStarted(work, backend).pipe(
                    Effect.retry({ times: 3, schedule: Schedule.exponential('1 second') }),
                    Effect.catch(error => Effect.logWarning('runner_harness_started_report_failed', error.message))
                  ),
                  attemptScope
                )
              )
        ),
        ({ command, memoryMib }) =>
          relay === undefined
            ? Effect.void
            : relay.record([{ kind: 'command_out_of_memory', command: command.slice(0, 1_000), memoryMib }])
      )

      const runTurn = invokeAgent.pipe(
        Effect.map(result => (isReplyTurn ? ({ status: 'parked' as const } as const) : result)),
        Effect.catch(error =>
          isReplyTurn
            ? Effect.logWarning(
                'runner_reply_turn_failed',
                error instanceof Error ? error.message : 'reply failed'
              ).pipe(Effect.as({ status: 'parked' as const }))
            : Effect.fail(error)
        )
      )

      const ran = yield* runTurn.pipe(
        Effect.raceFirst(stalled),
        Effect.raceFirst(parked),
        Effect.raceFirst(providerRefused),
        Effect.raceFirst(loginLost),
        Effect.raceFirst(surfaceLost),
        Effect.onExit(exit =>
          Effect.gen(function* () {
            if (relay === undefined || relaying === undefined) return
            yield* Fiber.interrupt(relaying)

            const state: Extract<AgentEvent, { kind: 'lifecycle' }>['state'] = Exit.isSuccess(exit)
              ? exit.value.status === 'settled'
                ? 'parked'
                : exit.value.status
              : Exit.hasInterrupts(exit)
                ? 'canceled'
                : 'failed'

            // A session the agent made slow to read still gets its lifecycle entry, which has a limit of its own.
            yield* relayed.pipe(Effect.timeout('5 seconds'), Effect.ignore)
            yield* refreshUsage.pipe(Effect.timeout('2 seconds'), Effect.ignore)

            // Its Transcript, and what it spends, are told on by the claim that takes the Step again.
            if (input.leftAtWork?.(work.id) === true)
              return yield* relay.lastFlush.pipe(Effect.timeout('5 seconds'), Effect.ignore)

            if (Exit.isSuccess(exit) && 'restart' in exit.value && exit.value.restart?.reason === 'harness_error') {
              const sessionError = yield* relay.harnessError
              const logged = yield* harnessLogErrors(adapter?.id ?? '', sessions.home)

              loggedRefusal = loggedProviderRefusal(logged, yield* Clock.currentTimeMillis)

              harnessErrorSaid = harnessErrorDiagnosis({
                ...(sessionError === undefined ? undefined : { sessionError }),
                loggedErrors: logged
              })

              if (harnessErrorSaid !== undefined) {
                yield* Effect.logWarning('agent_harness_error', { attempt: work.id, said: harnessErrorSaid })
                yield* relay.record([{ kind: 'harness_error', text: harnessErrorSaid }])
              }
            }

            yield* logins.tell

            const spentNow = yield* relay
              .tokens(source)
              .pipe(Effect.timeoutOrElse({ duration: '5 seconds', orElse: () => relay.tokens(undefined) }))

            tokens = spentNow
            ranModel = yield* relay.ranModel

            // A release carries spend only for a Harness that ran, and Kitman takes it as proof that it did.
            if (launched && !(Exit.isSuccess(exit) && failedToStart(exit.value)))
              input.spending?.set(work.id, {
                tokens: spentNow,
                ...(ranModel === undefined ? undefined : { ranModel })
              })

            // A Runner cut off from Kitman still ends the attempt.
            yield* Effect.andThen(relay.record([{ kind: 'lifecycle', state }]), relay.lastFlush).pipe(
              Effect.timeout('5 seconds'),
              Effect.ignore
            )

            yield* journal.remove

            // A settled Step has no later attempt to send what is left.
            const sending = yield* Effect.forkIn(relay.sendRest, input.runnerScope ?? Scope.makeUnsafe())
            resending.set(work.id, sending)

            // Only a parked unit comes back under its id, on a sequence read at its claim, which this send may
            // pass after that: its next attempt needs the end of the send, however early the send finishes.
            if (state !== 'parked') sending.addObserver(() => resending.delete(work.id))

            // One found from here on, as in the last checkpoint or the push, is told once that send is done.
            logins.tellThrough(
              Effect.gen(function* () {
                yield* relay.recordOnce({ kind: 'login_removed' })
                yield* Fiber.await(sending)
                yield* relay.lastFlush
              }).pipe(Effect.timeout('5 seconds'), Effect.ignore)
            )
          })
        ),
        // Only its Harness may have been ended for memory, and what the agent did is on this machine then.
        Effect.tapError(error =>
          error instanceof CheckEnvironmentLost && error.outOfMemoryMib !== undefined
            ? Effect.andThen(endCheckpointing, lastCheckpoint)
            : Effect.void
        )
      )

      yield* endCheckpointing

      const spent =
        tokens === undefined || !launched
          ? undefined
          : { tokens, ...(ranModel === undefined ? undefined : { ranModel }) }

      if (ran.status === 'settled') return { status: 'settled' as const, ...spent }

      if (ran.status === 'parked' || isReplyTurn) {
        if (isReplyTurn)
          yield* Effect.uninterruptible(checkpoint(true)).pipe(
            Effect.catch(error =>
              controlFailureKind(error) === 'stale_lease'
                ? Effect.logDebug('runner_reply_checkpoint_skipped', error.message)
                : Effect.logWarning('runner_reply_checkpoint_failed', error.message)
            )
          )

        return { status: 'deferred' as const, ...spent }
      }

      // A failed attempt whose session last said its provider refused it, such as a quota line, ends on that provider.
      const refused =
        ran.status === 'failed' && !('harnessHold' in ran)
          ? ((relay === undefined ? undefined : yield* relay.refusal) ?? loggedRefusal)
          : undefined

      const deliversOutput = refused !== undefined && (yield* outputSubmitted)

      if (ran.status !== 'finished' && !deliversOutput) {
        yield* lastCheckpoint

        // The host enforces no block, and a provider that names a limit was reached.
        const explained = (summary: string, hold: HarnessHold['reason'] | undefined) => {
          const said =
            backend === 'host' || ran.status !== 'failed' || hold === 'out_of_quota' || hold === 'rate_limited'
              ? summary
              : withModelBlocks(agentWork, summary)

          return refusedPush === undefined || workCheckpoint === undefined
            ? said
            : `${said.slice(0, 3_000)}\n\n${refusedPush.message.slice(0, 700)} The work up to its last checkpoint is kept as a git bundle at ${workCheckpoint}.`
        }

        if (refused !== undefined)
          return withUsage({
            status: 'failed',
            failureSummary: explained(refused.summary, refused.kind),
            harnessHold: refusalHold(refused),
            ...spent
          } satisfies WorkUnitOutcome)

        if (
          (backend === 'docker' || (backend === 'vm' && work.wayIn === 'subscription')) &&
          'restart' in ran &&
          ran.restart?.reason === 'login_revoked'
        )
          return withUsage({
            status: 'failed',
            failureSummary: explained(ran.summary, undefined),
            harnessHold: refusalHold({ summary: ran.summary, kind: 'login_refused' }),
            ...spent
          } satisfies WorkUnitOutcome)

        const recordedWhy = ' Its Transcript records what the Harness said of the error.'

        return withUsage({
          status: ran.status,
          failureSummary: explained(
            harnessErrorSaid === undefined || ran.summary.length + recordedWhy.length > loopSafeTextMaxLength
              ? ran.summary
              : `${ran.summary}${recordedWhy}`,
            'harnessHold' in ran ? ran.harnessHold?.reason : undefined
          ),
          ...('harnessHold' in ran && ran.harnessHold !== undefined ? { harnessHold: ran.harnessHold } : undefined),
          ...('harnessStarted' in ran && ran.harnessStarted === false ? { harnessStarted: false as const } : undefined),
          ...('restart' in ran && ran.restart !== undefined ? { restart: ran.restart } : undefined),
          ...('failureClass' in ran && ran.failureClass !== undefined ? { failureClass: ran.failureClass } : undefined),
          ...('hostCause' in ran && ran.hostCause !== undefined ? { hostCause: ran.hostCause } : undefined),
          ...spent
        } satisfies WorkUnitOutcome)
      }

      const state = yield* input.heartbeat(work)

      if (state.settled) return { status: 'settled' as const, ...spent }

      if (state.outputSubmitted !== true)
        return withUsage({
          status: 'failed',
          failureSummary: 'The agent finished without submitting its Output',
          ...spent
        } satisfies WorkUnitOutcome)

      if (isSideAttempt || work.checkout !== 'write' || work.branch === undefined)
        return withUsage({ status: 'completed', ...spent } satisfies WorkUnitOutcome)

      const unmerged =
        merge === undefined ? undefined : yield* concludeMerge(worktree, merge, state.outputMerged === true)

      if (unmerged !== undefined)
        return withUsage({ status: 'failed', failureSummary: unmerged, ...spent } satisfies WorkUnitOutcome)

      const concluded =
        applied?.kind === 'conflict'
          ? yield* concludeApply(worktree, applied, signOff, state.outputMerged === true)
          : undefined

      if (concluded?.kind === 'failed')
        return withUsage({ status: 'failed', failureSummary: concluded.reason, ...spent } satisfies WorkUnitOutcome)

      if (concluded?.kind === 'already') appliedChange = { status: 'already' }

      if (concluded?.kind === 'applied')
        appliedChange = { status: 'applied', revision: concluded.revision, clean: false }

      const delivered = yield* deliver(work.branch, spent, workCheckpoint)

      return delivered.status === 'deferred' ? delivered : withUsage(delivered)
    }).pipe(Effect.scoped)

/**
 * Runs a program's agent Step: checks out the Step's base revision, or the workspace and Harness session an earlier
 * attempt checkpointed, and runs the agent, checkpointing at each SessionUpdate and every `checkpointEvery`. Once
 * the Output is in, it pushes a write checkout's work to the Run's branch and completes the Step with the revision.
 */
export const agentStepExecutor = (input: AgentStepExecutorInput) => {
  const resending = new Map<string, Fiber.Fiber<number>>()

  return (work: AgentStepWorkUnit) =>
    Effect.suspend(() => {
      const logins = loginGuard(input.logins)
      const { transcripts } = input

      // Until the attempt relays a session.
      if (transcripts !== undefined)
        logins.tellThrough(
          transcripts(work, [{ sequence: (work.transcriptSequence ?? 0) + 1, event: { kind: 'login_removed' } }]).pipe(
            Effect.timeout('5 seconds'),
            Effect.ignore
          )
        )

      return logins.refresh.pipe(
        Effect.andThen(
          Effect.repeat(stepAttempt(input, resending, logins)(work), {
            until: (outcome): outcome is Exclude<typeof outcome, typeof startsOver> => outcome !== startsOver
          })
        ),
        Effect.map(logins.json),
        Effect.catchTag('RunnerLoginInvalid', ({ message }) =>
          Effect.succeed({ status: 'failed', failureSummary: message } satisfies WorkUnitOutcome)
        ),
        Effect.mapError(logins.failure),
        Effect.ensuring(logins.tell)
      )
    })
}

/** Brings up the Surfaces the Step was given, for its scope; none for a Step given none. */
const stepSurfaces = (
  bringUp: BringUpStepSurfaces | undefined,
  work: AgentStepWorkUnit,
  checkouts: RunCheckouts,
  backend: RunnerExecutionBackend | undefined
) => {
  if (work.surfaces === undefined || work.surfaces.length === 0)
    return Effect.succeed({ notes: [], lost: Effect.never })

  const failed = (outcome: Pick<WorkUnitOutcome, 'failureSummary' | 'failureClass'>) => ({
    failed: { status: 'failed', harnessStarted: false, ...outcome } satisfies WorkUnitOutcome
  })

  if (bringUp === undefined)
    return Effect.succeed(failed({ failureSummary: 'This Runner brings no Surface up for a Step.' }))

  return bringUp(work, work.surfaces, checkouts, backend).pipe(
    Effect.catchTags({
      ForgeUnreachable: unreachable => Effect.succeed({ failed: forgeUnreachableOutcome(unreachable) }),
      StepSurfaceFailed: error =>
        Effect.succeed(
          failed({
            failureSummary: error.message.slice(0, 4_000),
            ...(error.failureClass === undefined ? undefined : { failureClass: error.failureClass })
          })
        )
    })
  )
}

const failedToStart = (ran: {
  readonly status: string
  readonly harnessHold?: HarnessHold
  readonly harnessStarted?: false
}) => ran.status === 'failed' && (ran.harnessHold?.reason === 'failed_to_start' || ran.harnessStarted === false)

/** The attempt's hidden ref: outside refs/heads, so it is no branch a ChangeRequest can be opened from. */
const checkpointRef = (work: Pick<AgentStepWorkUnit, 'id' | 'runId'>) =>
  `refs/kitman/checkpoints/${work.runId}/${work.id}`
