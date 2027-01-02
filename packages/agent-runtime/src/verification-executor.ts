import {
  changedFilesLimit,
  checkTests,
  failedTestOfLine,
  failedTestsOf,
  maxFailedTests,
  outputTailWithParallelFailures,
  parallelCommandOutput,
  parallelFailureOfLine,
  printedNotReported,
  reportedTestId,
  reportedTests,
  isStoredCompressed,
  runFileContentType,
  storableTests,
  testDigest,
  testFilesAmong,
  testOutcomes,
  testsNotRun,
  unfilteredTestCommand,
  isTestReportName,
  verificationNetworkAllowlist,
  makeCheckLogNormalizer,
  redactCredentials,
  BuildDigests,
  buildDigestsVariable,
  configErrorLimit,
  redactedOutputTail,
  type AgentSandboxPolicy,
  privateHostsIgnoredLine,
  type CheckEvidence,
  type CheckTests,
  type FailuresSince,
  MeasureSample,
  type ParallelFailure,
  type ParallelFailureOutput,
  type MeasureSpec,
  commandTimedOutSummary,
  commandTimeoutMillisDefault,
  commandTextLimit,
  buildCommandName,
  platformRefusal,
  type BuildPlatform,
  buildPlatformVariable,
  deployCommandName,
  releaseCommandArgs,
  releaseCommandEnv,
  releaseCommandName,
  releasePreviousTagVariable,
  releaseRevisionVariable,
  releaseTagVariable,
  releaseVersionVariable,
  type CommandResult,
  type CommandWork,
  type HeldConstraints,
  type HeldVerification,
  type ProfileChecks,
  type ProfileConstraints,
  type ProjectPlatform,
  type PushedImage,
  type RefusedPush,
  type ReleasedDeploy,
  type RepositoryCheck,
  type RunnerExecutionBackend,
  type SelectedCheck,
  testFilesCheck,
  wholeCheck,
  type ResolvedChecks,
  type SecretDestination,
  type VerificationWorkUnit,
  type VersionsSpec,
  type CompareSpec,
  type SurfacesSpec,
  type ProfileChangeSpec,
  type Train,
  type TrainSpec,
  type TreeEvidence,
  type VerificationEvidence,
  type WorkUnitOutcome,
  missingDirectoryOutput,
  noFailuresSeen,
  seeFailures
} from '@kitman/core'
import { matchesAnyPath } from '@kitman/core/check-paths'
import { hostCauseOfError, verifiedOnHost } from './runner-host-cause'
import type { DiskSpace } from './step-containers'
import * as Arr from 'effect/Array'
import * as Clock from 'effect/Clock'
import * as Data from 'effect/Data'
import * as Duration from 'effect/Duration'
import { ChildProcessSpawner } from 'effect/process'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as Result from 'effect/Result'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Predicate from 'effect/Predicate'
import * as Stream from 'effect/Stream'
import type * as SubscriptionRef from 'effect/SubscriptionRef'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as HttpClient from 'effect/http/HttpClient'
import type { RunnerRpcClient } from '@kitman/live/rpc/runner-client'
import {
  BranchConflict,
  ForgeUnreachable,
  gitFetch,
  nothingStaged,
  unmergedPaths,
  pushWork,
  replaceBranch,
  transferred,
  withForgeAccess,
  workUnitCredentials,
  unfetchable,
  repositoryClone,
  runChange,
  runCheckouts,
  holdProfileConstraints,
  holdRefusedWork,
  inClone,
  takeLanded,
  targetHead,
  type AfterMergeRun,
  type ForgeAccess,
  type RunCheckouts
} from './agent-step-executor'
import type { EnvironmentSecrets } from './egress/policy'
import { WorkflowPushRefused, type BundledSince } from './refused-push'
import type { SecretRegistry } from './secret-proxy'
import {
  environmentSecretRegistry,
  requireSecretHosts,
  requireSecretsInHeaders,
  secretReferences,
  stepSecretRegistry,
  type StepSecretRegistry
} from './step-secrets'
import { preparing, type ChecksUnderWay } from './checks-under-way'
import {
  CheckStalled,
  dockerContainerCpuTime,
  processTreeCpuTime,
  stallWatch,
  type CheckHistory,
  type StallBound
} from './check-stall'
import {
  ChangeNotBroughtBack,
  checkEnvironment,
  CheckEnvironmentLost,
  CheckRanOutOfMemory,
  checkRepository,
  environmentMemoryMibOf,
  readingLockfile,
  setupScript,
  runFileVariables,
  takeLeftChecks,
  type CheckEnvironment,
  type CheckEnvironmentSpec,
  type CheckRevisions,
  type EnvironmentLike,
  type EnvironmentResult,
  type OfferedSnapshots,
  type RunnerCertificate
} from './check-environment'
import type { CheckEnvironments } from './check-environments'
import { isKeepableCheckFile } from './check-files'
import { deployTag } from './deploy-script'
import { readProfileChange } from './profile-change'
import { failedSetup, refusedToStart, releasedDeployCommand, type NotStarted } from './released-deploy'
import {
  approvedCommand,
  openCommandRepositories,
  requireMerged,
  requireNoProgramEnvironment,
  type ApprovedCommand,
  type CommandRepositories
} from './command-repositories'
import {
  approvedImageBuild,
  ImagePushRefused,
  openImagePush,
  type ApprovedImageBuild,
  type ImagePush,
  type RegistryPush
} from './image-push'
import { readTagVersions } from './tag-versions'
import { readCommitHistory } from './commit-history'
import { changedFilesBetween, deletedFilesBetween } from './changed-checks'
import {
  checkDockerAlias,
  checkDockerClientConfig,
  checkDockerPort,
  type CheckDocker,
  type CheckDockerNetwork,
  type StartCheckDocker
} from './check-docker'
import {
  checkPostgresAlias,
  checkPostgresSocketUrl,
  postgresSocketForwarder,
  srtPostgresTunnel,
  type StartCheckPostgres
} from './check-postgres'
import { type CheckPostgres, checkPostgresSandboxPort, checkPostgresUrl } from './check-postgres-container'
import { startHalfCloseDecoder } from './half-close-relay'
import { helperScriptPath } from './helper-scripts'
import { type FollowNetworkHosts, hostsAtClaim } from './network-host-watch'
import { loopbackSocketForwarder, srtLoopbackTunnel } from './loopback-tunnel'
import { addFilesLast, addFilesLastWithin, restoreHistory, restoreHistoryWithin } from './changed-files-history'
import { forgetCheckouts, gitAlone, gitAt, gitIn, mergeInto, settleCheckout, stageAll } from './checkout-git'
import { runProcess, commandEnvironment, type OutputSink, type ProcessResult, withNotes } from './command'
import type { DockerSandbox } from './docker-sandbox'
import { type EngineValue, EnvironmentImage } from './environment/engine'
import type { EngineFiles } from './environment/engine-files'
import { setupCommandName } from './environment/reported-size'
import { environmentBudget, mostEnvironmentMemoryMib } from './environment-memory'
import { afterOutOfMemory } from '@kitman/core/runner-size'
import {
  type EnvironmentSnapshots,
  secretNamedIn,
  snapshotBase,
  type SnapshotKey,
  snapshotKey,
  SnapshotNotMade
} from './environment-snapshots'
import type { EnvironmentReports, UnclaimedWork, WantedEnvironment } from './environment-reports'
import type { EnvironmentRoom } from './environment-room'
import { blockedHostNames, runnerStateSandboxPolicy, type RunnerStatePaths } from './herdr-executor'
import { runSandboxCommand, type SandboxCommand, type SandboxSecretRegistry } from './sandbox-command'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { inheritedEnvironment, srtCacheEnvironment, srtInheritedEnv, type SrtCommand } from './srt-sandbox'
import { type DockerNeed, type ProjectImage, projectImageName, ProjectImageRefused } from './project-image'
import { stepHerdrCoreEnvironment } from './step-herdr-core'
import {
  stepScopeUnit,
  workProcessesByEnvironment,
  workUnitProcessEnvironment,
  type WorkProcesses
} from './step-processes'
import { openWorkspacePackageCache, runnerPackageCacheEnvironment } from './package-cache'
import { programLease, rpcRunFiles, uploadRunFile } from '@kitman-sh/sdk/program'
import { tempDirectoryScoped } from './temp-directory'
import * as Fiber from 'effect/Fiber'
import type * as Scope from 'effect/Scope'
import {
  verificationBudgetEnvironment,
  wrapArgvWithSystemdBudget,
  type VerificationBudget,
  type VerificationSystemdOptions
} from './resource-budget'
import { reservedSecretRefusal } from './reserved-secrets'
import { threadBudgetCollision, threadBudgetEnvironment } from './thread-budget'
import { forcedInstall, setupSteps, type SetupStep } from './repository-conventions'
import { unreadableLockfile, unresolvedDependencies } from './unresolved-dependencies'
import {
  approvedNetwork,
  approvedProfileVariable,
  checksSource,
  configProfile,
  headRef,
  isConventions,
  namesGivenPostgres,
  noRepositoryNetwork,
  postgresChecks,
  profileAtHead,
  surfacesAtBase,
  profileAtHeadOf,
  profileAtBaseWhere,
  profileChecks,
  profileImage,
  profileImageBuild,
  profileRepositories,
  profileSignsOff,
  readRepositoryProfile,
  releaseCommand,
  repositoryCommand,
  serializeApprovedProfile,
  setupCommand,
  withHosts,
  type ReadAt,
  type ReadRepository,
  type RepositoryCommandLine,
  type RepositoryNetwork,
  type WithPrivateHosts
} from './repository-profile'
import { ExtendsFetchTries, repositoryConfigFile } from '@kitman-sh/sdk/repository/evaluate'

/** Evidence Kitman already holds for a tree; that check is not run again. */
export type KnownEvidence = {
  readonly tree: string
  readonly name: string
  readonly command: string
  /** A digest of the setup it ran under; absent when that is not known. */
  readonly setup?: string
  /** A failure no fresh service has judged, so a check that uses one runs again at the head. */
  readonly unjudgedFailure?: boolean
  /** The head's stored evidence passed. */
  readonly passed?: boolean
  /** Stored skipped tests from a run with JUnit reports that ran tests; lets a head detect newly skipped tests. */
  readonly skippedTests?: readonly string[]
  /** Stored ran test digests from a run with JUnit reports that ran tests; lets a head tell dropped skips from new ones. */
  readonly ranDigests?: readonly string[]
  /** The head's stored evidence with JUnit reports, whose skips are compared with a baseline that may be newer than it. */
  readonly evidence?: CheckEvidence
}

/** What else a Runner says of the trees it asks for: the target's head, and the green commits that have the head's tree. */
export type EvidenceAt = { readonly targetHead?: string; readonly sameTree?: readonly string[] }

/** A Runner's SandboxBackend for checks, chosen as for its agent Steps; `undefined` when it offers neither. */
export type VerificationSandbox = {
  readonly apiUrl: string
  readonly runner: RunnerStatePaths
  /** Hosts beyond Kitman, the registries and the git host that the Runner's owner lets checks reach. */
  readonly hosts?: readonly string[]
  /** Paths beyond the checkout its checks may read, such as the git directory a worktree's objects are in. */
  readonly readable?: readonly string[]
} & (
  | {
      readonly backend: 'srt'
      readonly srtCommand?: SrtCommand
      /** Runs a command that holds Secret references; Kitman's srt-step by default. */
      readonly srtStepCommand?: SrtCommand
      /** The Runner's platform: srt on macOS shares the host's loopback, where on Linux it has its own. */
      readonly platform?: NodeJS.Platform
      /** Where a pipeline check reaches its daemon on srt's loopback on Linux; {@link checkDockerPort} by default. */
      readonly dockerPort?: number
    }
  | { readonly backend: 'docker'; readonly docker: DockerSandbox; readonly runnerId: string }
  | { readonly backend: undefined }
)

/** Runs each Work Unit's checks or commands in an Environment of their own, and what cannot run there yet `otherwise`. */
export type EnvironmentSandbox = {
  readonly backend: 'vm'
  readonly apiUrl: string
  /** Hosts beyond Kitman, the registries and the git host that the Runner's owner lets checks reach. */
  readonly hosts?: readonly string[]
  readonly engine: EngineValue
  readonly files: EngineFiles
  readonly runnerId: string
  /** By digest, or an archive in the Engine's `images` directory; Kitman's own image by default. */
  readonly image?: EnvironmentImage
  /** The Runner's own, for its checks to outlive its process. */
  readonly environments: CheckEnvironments
  /** The certificate of the Runner's authority, in PEM. */
  readonly certificate: RunnerCertificate
  /** The Runner's own. Without them every Environment starts from its image. */
  readonly snapshots?: EnvironmentSnapshots
  /** The Runner's own. Without it, an Environment that no claim is for starts whatever memory is free. */
  readonly room?: Pick<EnvironmentRoom, 'reserve' | 'startsNone'>
  /** The Runner's own. Without them Kitman is not told of an Environment that no claim is for. */
  readonly reports?: EnvironmentReports
  /** How long the Environment's Docker may take to answer; 60 seconds by default. */
  readonly dockerReadyWithin?: Duration.Input
  readonly otherwise: VerificationSandbox | undefined
}

const vmOf = (sandbox: VerificationSandbox | EnvironmentSandbox | undefined) =>
  sandbox?.backend === 'vm' ? sandbox : undefined

/** Where what cannot run in an Environment runs. */
const outsideEnvironment = (sandbox: VerificationSandbox | EnvironmentSandbox | undefined) =>
  sandbox?.backend === 'vm' ? sandbox.otherwise : sandbox

const imageBuildWithoutVm = (reason = 'this Runner has no `vm`: run it on a Runner that has.') =>
  `The \`build\` command names \`platforms\`, so it runs only in an Environment, and ${reason}`

/** Where a `build` with `platforms` runs, or why it cannot; undefined on a Runner without `vm`. */
type ImageBuildPlace = EnvironmentSandbox | { readonly noVmNow: string } | undefined

/** What a command or check holds its Secrets as: values, or references that its sandbox's proxy or its Egress swaps. */
type SecretsHeld = 'values' | 'for_proxy' | 'for_egress'

/** Tells Kitman that `work` wants an Environment, then waits for room: `memoryMib` if that may exceed its claim's. */
const wantedWithRoom = ({ reports, room }: EnvironmentSandbox, work: UnclaimedWork, memoryMib?: number) =>
  Effect.gen(function* () {
    const wanted = yield* reports?.want(work) ?? Effect.undefined
    yield* room?.reserve(memoryMib === undefined ? work : { ...work, memoryMib }) ?? Effect.void

    return wanted
  })

/** Gives back the memory the claim of `workUnitId` was given when it has no Environment after all. */
const givingRoomBack = (
  workUnitId: string,
  sandbox: VerificationSandbox | EnvironmentSandbox | undefined,
  inEnvironment: EnvironmentSandbox | undefined
) =>
  sandbox?.backend === 'vm' && inEnvironment === undefined
    ? (sandbox.room?.startsNone(workUnitId) ?? Effect.void)
    : Effect.void

/** A sandbox checks can run in. Who holds a `VerificationSandbox` with no backend has to refuse, never run on the host. */
export type RunnableSandbox = Exclude<VerificationSandbox, { readonly backend: undefined }>

const checkTimeout = Duration.minutes(30)

/** The capability procedures a check's files are kept through, under its verification's lease. */
export type CheckRunFiles = Pick<RunnerRpcClient, 'createRunFile' | 'runFileParts' | 'completeRunFile'>

/** A checkout's Postgres; on macOS srt its checks reach it through the Runner's socket in `socketDir`. */
type CheckDatabase = CheckPostgres & { readonly socketDir?: string }

/**
 * A pipeline check's own Docker daemon, `clientDir`, where its Docker CLI config and gitlab-ci-local home are, and
 * `route`, how the check reaches the daemon: as on the host or in Docker, through the Runner's socket in `dir` on macOS
 * srt, or through the Runner's half-close relay on `port`, which the check reaches with `encoder`, on Linux srt.
 */
type CheckDaemon = CheckDocker & {
  readonly clientDir: string
  readonly route:
    | { readonly kind: 'direct' }
    | { readonly kind: 'socket'; readonly dir: string }
    | { readonly kind: 'relay'; readonly port: number; readonly encoder: readonly string[] }
}

/** The base branch's approved resolved profile written to a scoped temp file, with its serialized JSON content. */
type ApprovedProfileFile = { readonly path: string; readonly content: string }

const approvedProfileFileName = 'approved-profile.json'

/**
 * Writes the base branch's resolved profile to a scoped temp file (cleaned up on scope exit) and returns its path and
 * serialized JSON content.
 */
const writeApprovedProfile = (read: Option.Option<ReadRepository>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const dir = yield* tempDirectoryScoped(fs, { prefix: 'kitman-approved-profile-' })
    const file = path.join(dir, approvedProfileFileName)
    const content = yield* serializeApprovedProfile(read)

    yield* fs.chmod(dir, 0o700)
    yield* fs.writeFileString(file, content, { mode: 0o600 })

    return { path: file, content } satisfies ApprovedProfileFile
  })

/**
 * One check script's run: `filesDir` is its `KITMAN_RUN_FILES_DIR`, `postgres` what its `POSTGRES_URL` reaches, and
 * `docker` what a pipeline check's `DOCKER_HOST` does.
 */
type CheckCall = {
  readonly command: string
  /** What an Environment measures its size under. */
  readonly name?: string
  readonly cwd: string
  readonly filesDir: string
  /** Names of files in `filesDir`, each by the variable that has its path. */
  readonly fileVariables?: Readonly<Record<string, string>>
  /** Files to place before the script runs in an Environment, by file name. */
  readonly inputFiles?: Readonly<Record<string, string>>
  /** Added to the check's environment. */
  readonly env?: Readonly<Record<string, string>>
  /** The base branch's approved resolved profile, exposed as `KITMAN_APPROVED_PROFILE`. */
  readonly approvedProfile?: ApprovedProfileFile
  readonly timeout?: Duration.Input
  /** The Secret references `env` holds; a sandbox's proxy swaps them for values. */
  readonly secretRegistry?: SandboxSecretRegistry
  /** As `secretRegistry`, for a script in an Environment, whose Egress swaps them. */
  readonly environmentSecrets?: SubscriptionRef.SubscriptionRef<EnvironmentSecrets>
  readonly onOutput?: OutputSink
  /** How long the check may go with no output and no CPU time before it is ended as stalled. */
  readonly stallAfter?: Duration.Input
  readonly postgres?: CheckDatabase
  readonly docker?: CheckDaemon
  /** Uses the Docker of the Environment it runs in. */
  readonly usesEnvironmentDocker?: boolean
  /** The files of the Docker configuration directory it has in an Environment, by their path in it. */
  readonly dockerConfig?: Readonly<Record<string, string>>
  /** Keeps the Runner user's git config, whose credential or `insteadOf` a deploy script clones the repository with. */
  readonly runnerGitConfig?: boolean
  /** Clears ambient `KITMAN_RELEASE_*` variables from the host process environment before adding the call's own. */
  readonly clearsReleaseEnv?: boolean
  /** Stops every process the command started once it ends. What a setup starts instead may serve the checks after it. */
  readonly reaped?: boolean
}

const releaseEnvVariables: ReadonlySet<string> = new Set([
  releaseTagVariable,
  releaseVersionVariable,
  releaseRevisionVariable,
  releasePreviousTagVariable
])

const withoutReleaseEnv = (env: Readonly<Record<string, string | undefined>>) =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !releaseEnvVariables.has(name)))

/**
 * The half-close encoder on `listenPort`, through `$HTTP_PROXY` to the Runner's decoder on `relayPort`. `encoder` is
 * the Runner's own Bun and the relay script, which `BUN_BE_BUN` makes a compiled Runner run.
 */
export const halfCloseListener = (encoder: readonly string[], listenPort: number, relayPort: number) =>
  `BUN_BE_BUN=1 ${encoder.map(quoted).join(' ')} ${listenPort} "$HTTP_PROXY" ${relayPort}`

/** The tunnel to a pipeline check's daemon in srt, through the half-close relay, once its API answers `_ping`. */
const srtDockerTunnel = (relayPort: number, encoder: readonly string[], listenPort: number) =>
  srtLoopbackTunnel({
    service: 'Docker daemon',
    hostPort: relayPort,
    listenPort,
    listener: halfCloseListener(encoder, listenPort, relayPort),
    probe: String.raw`printf 'GET /_ping HTTP/1.0\r\n\r\n'`,
    read: 'tail -c 2',
    answers: 'OK'
  })

/**
 * The environment a pipeline check's Docker CLI and gitlab-ci-local read: the check's daemon, and a config and home of
 * its own, so neither the Runner user's registry logins nor its `~/.gitlab-ci-local/variables.yml` reach the daemon.
 */
const pipelineEnvironment = (docker: CheckDaemon, dockerHost: string) => ({
  DOCKER_HOST: dockerHost,
  DOCKER_CONFIG: `${docker.clientDir}/docker`,
  GCL_HOME: `${docker.clientDir}/gitlab-ci-local-home`
})

/** How a check in its SandboxBackend reaches a pipeline check's daemon, and what its policy allows for that alone. */
const dockerRoute = (backend: 'srt' | 'docker', docker: CheckDaemon | undefined, srtDockerPort: number) => {
  if (docker === undefined) return { env: {}, hosts: [], unixSockets: [], services: [], tunnel: undefined }

  if (backend === 'docker')
    return {
      env: {
        ...pipelineEnvironment(docker, `tcp://${checkDockerAlias}:${checkDockerPort}`),
        // The check's container sends HTTP through its egress proxy, which would refuse the daemon.
        NO_PROXY: `localhost,127.0.0.1,${checkDockerAlias}`,
        no_proxy: `localhost,127.0.0.1,${checkDockerAlias}`
      },
      hosts: [],
      unixSockets: [],
      services: [{ container: docker.container, alias: checkDockerAlias }],
      tunnel: undefined
    }

  switch (docker.route.kind) {
    case 'socket':
      return {
        env: pipelineEnvironment(docker, `unix://${docker.route.dir}/docker.sock`),
        hosts: [],
        unixSockets: [docker.route.dir],
        services: [],
        tunnel: undefined
      }
    case 'relay':
      return {
        env: pipelineEnvironment(docker, `tcp://127.0.0.1:${srtDockerPort}`),
        hosts: [`127.0.0.1:${docker.route.port}`],
        unixSockets: [],
        services: [],
        tunnel: srtDockerTunnel(docker.route.port, docker.route.encoder, srtDockerPort)
      }
    case 'direct':
      throw new Error('A pipeline check in srt reaches its daemon through a socket or the relay, never directly.')
  }
}

/** What a check on the Runner's host keeps of its environment; a pipeline check's daemon is its only Docker. */
export const hostCheckEnvironment = (docker?: CheckDaemon) => {
  // A Runner's own POSTGRES_URL may be a database the suite drops tables in; a check reaches only its own.
  const { POSTGRES_URL: _runnerDatabase, ...runner } = commandEnvironment()

  if (docker === undefined) return runner

  // gitlab-ci-local mounts SSH_AUTH_SOCK into a job and reads GCL_ variables, so a pipeline check gets neither.
  return {
    ...Object.fromEntries(
      Object.entries(runner).filter(
        ([name]) => !name.startsWith('DOCKER_') && !name.startsWith('GCL_') && name !== 'SSH_AUTH_SOCK'
      )
    ),
    ...pipelineEnvironment(docker, `tcp://127.0.0.1:${docker.hostPort}`)
  }
}

/** How a check in its SandboxBackend reaches its checkout's Postgres, and what its policy allows for that alone. */
const postgresRoute = (backend: 'srt' | 'docker', postgres: CheckDatabase | undefined) => {
  if (postgres === undefined) return { url: undefined, hosts: [], unixSockets: [], services: [], tunnel: undefined }

  if (backend === 'docker')
    return {
      url: checkPostgresUrl(postgres, checkPostgresAlias, checkPostgresSandboxPort),
      hosts: [],
      unixSockets: [],
      services: [{ container: postgres.container, alias: checkPostgresAlias }],
      tunnel: undefined
    }

  if (postgres.socketDir !== undefined)
    return {
      url: checkPostgresSocketUrl(postgres, postgres.socketDir),
      hosts: [],
      unixSockets: [postgres.socketDir],
      services: [],
      tunnel: undefined
    }

  return {
    url: checkPostgresUrl(postgres, '127.0.0.1', checkPostgresSandboxPort),
    hosts: [`127.0.0.1:${postgres.hostPort}`],
    unixSockets: [],
    services: [],
    tunnel: srtPostgresTunnel(postgres.hostPort)
  }
}

/** What a check's sandbox reads of the work it runs for. */
type SandboxedWork = Pick<VerificationWorkUnit, 'id' | 'storageOrigin' | 'hosts'> &
  WithPrivateHosts & {
    readonly blockedHosts?: readonly { readonly host: string }[]
    /** `host` is the git host a sandboxed check may reach; none for a checkout without a remote. */
    readonly repoBinding: { readonly id: string; readonly host: string | undefined }
  }

/** A check's policy: its Run's agent read rules, its checkout writable, and Kitman, registries and the git host. */
const checkSandboxPolicy = (
  work: SandboxedWork,
  sandbox: RunnableSandbox,
  checkout: string,
  cache: string,
  checkDirectories: readonly string[],
  postgresHosts: readonly string[],
  docker?: CheckDaemon,
  packageCacheDir?: string,
  approvedProfilePath?: string
): AgentSandboxPolicy => ({
  ...runnerStateSandboxPolicy(sandbox.runner, [
    repositoryClone(sandbox.runner.workRoot, work.repoBinding.id),
    checkout,
    ...(packageCacheDir === undefined ? [] : [packageCacheDir]),
    ...(approvedProfilePath === undefined ? [] : [approvedProfilePath]),
    ...(sandbox.readable ?? []),
    ...(docker === undefined ? [] : [docker.clientDir]),
    ...(docker?.route.kind === 'relay' ? docker.route.encoder : [])
  ]),
  writablePaths: [
    checkout,
    cache,
    ...(packageCacheDir === undefined ? [] : [packageCacheDir]),
    ...checkDirectories,
    ...(docker === undefined ? [] : [docker.clientDir])
  ],
  network: verificationNetworkAllowlist({
    apiUrl: sandbox.apiUrl,
    storageOrigin: work.storageOrigin,
    repoBindingHost: work.repoBinding.host,
    hosts: [...(sandbox.hosts ?? []), ...(work.hosts ?? []), ...postgresHosts],
    blocked: blockedHostNames(work)
  }),
  blockedHosts: blockedHostNames(work),
  environment: {
    ...srtCacheEnvironment(cache),
    ...(packageCacheDir === undefined ? undefined : runnerPackageCacheEnvironment(packageCacheDir))
  }
})

/** Where a pipeline check's daemon lets its containers connect: where the check itself may, so anywhere on the host. */
const checkDaemonNetwork = (
  work: SandboxedWork,
  sandbox: RunnableSandbox | undefined,
  checkout: string,
  cache: string
): CheckDockerNetwork => {
  if (sandbox === undefined) return 'open'
  const { blockedHosts, network } = checkSandboxPolicy(work, sandbox, checkout, cache, [cache], [])

  return network === 'open' ? 'open' : { hosts: network.hosts, blockedHosts }
}

/**
 * A check answers for the repository, not for the Runner user's dotfiles: an operator's `url.<ssh>.insteadOf https://…`
 * would send a check's public fetch over SSH, which a Runner has no agent for. Git never prompts: it has no terminal.
 */
const checkGitEnvironment = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }

/** The environment that sends a host check's Docker clients through the Runner's Docker proxy, open for the scope. */
export type HostDocker = (checkId: string) => Effect.Effect<Readonly<Record<string, string>>, never, Scope.Scope>

/** The Environment a Work Unit's checks or commands run in. */
type OpenedEnvironment = { readonly backend: 'vm'; readonly environment: CheckEnvironment }

/** The branches `revisions` name on origin, as `origin/<branch>`. */
const originBranches = (revisions: readonly (string | undefined)[]) =>
  revisions.flatMap(revision => (revision?.startsWith('origin/') === true ? [revision.slice('origin/'.length)] : []))

/** What an Environment for `work` may reach whatever Kitman lists: what its checks may in any sandbox. */
const environmentNetwork = (
  sandbox: EnvironmentSandbox,
  work: Pick<SandboxedWork, 'storageOrigin' | 'repoBinding'>,
  { hosts, privateHosts }: RepositoryNetwork
): CheckEnvironmentSpec['network'] => ({
  apiUrl: sandbox.apiUrl,
  storageOrigin: work.storageOrigin,
  repoBindingHost: work.repoBinding.host,
  hosts: [...(sandbox.hosts ?? []), ...hosts],
  privateHosts
})

/**
 * An Environment for `work`, or the one an earlier attempt left, for checks that can be `carriedOn`. It may also reach
 * `repositoryNetwork`. What Kitman lists for the work is as `followHosts` keeps it, or stays what it was claimed with.
 */
const openEnvironment = (
  sandbox: EnvironmentSandbox,
  kind: CheckEnvironmentSpec['work']['kind'],
  work: Omit<SandboxedWork, 'blockedHosts'> & Parameters<FollowNetworkHosts>[0] & { readonly runId: string },
  repositoryNetwork: RepositoryNetwork,
  followHosts: FollowNetworkHosts = hostsAtClaim,
  budget: VerificationBudget | undefined,
  repository: Parameters<typeof checkRepository>[0],
  options?: Pick<CheckEnvironmentSpec, 'revisions' | 'left' | 'project' | 'startsFrom' | 'onStarted'>
) =>
  Effect.gen(function* () {
    const environment = yield* checkEnvironment({
      ...sandbox,
      repository: yield* checkRepository(repository),
      work: { kind, id: work.id, runId: work.runId, repoBindingId: work.repoBinding.id },
      network: environmentNetwork(sandbox, work, repositoryNetwork),
      listed: yield* followHosts(work),
      budget,
      ...options
    })

    return { backend: 'vm', environment } satisfies OpenedEnvironment
  })

/** The base branch the snapshots of a repository's Environments are of, as it was read `at` a commit. */
type SnapshotSource = {
  readonly read: Option.Option<ReadRepository>
  readonly at: ReadAt
  readonly network: RepositoryNetwork
}

/** What the snapshots are made of, as the base branch has it. */
const snapshotParts = (read: SnapshotSource['read']) =>
  Effect.gen(function* () {
    const checks = Option.isNone(read) ? [] : yield* profileChecks(read.value)
    const { services = [], image, dockerfile } = configProfile(read)?.profile.sandbox ?? {}

    return {
      setup: yield* setupCommand(read),
      directories: directoriesOf(checks),
      /** Those its checks have: one that only Surfaces have changes no check's Environment. */
      services: services.flatMap(({ kind, checks }) => (checks === undefined ? [] : [{ kind, checks }])),
      /** The names its checks have Secrets by. */
      secrets: [...new Set(checks.flatMap((check: RepositoryCheck) => check.secrets ?? []))],
      /** Whether it names an image of its own, which only its checks run in. */
      ownImage: image !== undefined || dockerfile !== undefined
    }
  })

/** A checkout of `revision` that belongs to no Run, in `directory` until the scope closes. */
const checkoutOfNoRun = (clone: string, revision: string, directory: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    yield* Effect.addFinalizer(() => Effect.ignore(inClone(clone)(gitIn(clone)('worktree', 'prune'))))

    const worktree = path.join(
      yield* tempDirectoryScoped(yield* FileSystem.FileSystem, { directory, prefix: 'checkout-' }),
      'worktree'
    )

    yield* inClone(clone)(gitIn(clone)('worktree', 'add', '--detach', worktree, revision))
    yield* Effect.acquireRelease(settleCheckout(worktree), () => forgetCheckouts(worktree))

    return worktree
  })

/**
 * The snapshots an Environment for `work` may start from. Without one that fits, the default branch has one built in the
 * background; a Run on another branch builds none, nor does an Environment whose image is not the checks' own.
 */
const offeredSnapshots = (
  sandbox: EnvironmentSandbox,
  work: VerificationWorkUnit,
  source: SnapshotSource,
  processes: WorkProcesses,
  clone: string,
  budget: VerificationBudget | undefined,
  threadBudget: number | undefined,
  kind: 'check' | 'measure' | 'command'
) =>
  Effect.gen(function* () {
    const { snapshots, engine, environments, runnerId, reports } = sandbox
    const { read, at, network } = source
    const { revision } = at

    if (snapshots === undefined || revision === undefined) return undefined
    const { setup, directories, services, secrets, ownImage } = yield* snapshotParts(read)
    const repoBindingId = work.repoBinding.id
    const preparation = { kind: 'preparation', repoBindingId } as const
    const owner = { workspaceId: work.workspaceId, repoBindingId }
    const base = yield* snapshotBase({ clone, revision, setup, directories, services, secrets })
    const builds = at.branch === work.repoBinding.defaultTargetBranch && (kind === 'check' || !ownImage)

    const prepare = (image: EnvironmentImage, file: string, wanted: WantedEnvironment | undefined) =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const worktree = yield* checkoutOfNoRun(clone, revision, path.dirname(file))
        const steps = yield* setupSteps(worktree, setup)
        const secret = secretNamedIn(steps, secrets)

        if (secret !== undefined)
          return yield* new SnapshotNotMade({
            reason: `its setup names the Secret ${secret}, and a snapshot must hold none, so its Environments all start from their image`
          })

        const environment = yield* checkEnvironment({
          ...sandbox,
          image,
          onStarted: wanted?.started,
          work: preparation,
          network: environmentNetwork(sandbox, work, network),
          listed: yield* hostsAtClaim(work),
          budget,
          repository: yield* checkRepository({
            clone,
            worktrees: [worktree],
            branches: [work.repoBinding.defaultTargetBranch]
          })
        })

        const run = checkRunner(
          { ...work, id: 'snapshot' },
          processes,
          { backend: 'vm', environment },
          '',
          {},
          threadBudget,
          undefined,
          budget
        )(worktree)

        yield* environment.checkOut(worktree)
        yield* runSetup(worktree, run, steps, directories)

        return yield* environment.save(file, { postgres: services.some(({ kind }) => kind === 'postgres') })
      }).pipe(Effect.scoped)

    /** Starts one from it, which has the Engine unpack it before the first check needs it. */
    const tried = (file: string) =>
      Effect.gen(function* () {
        const wanted = yield* reports?.want(preparation) ?? Effect.undefined

        const environment = yield* environments.using(
          { workUnitId: undefined, kind: 'preparation' },
          Effect.map(engine.restore(file, { runnerId, work: preparation }), ({ id }) => id)
        )

        yield* engine.start(environment)
        yield* wanted?.started(environment) ?? Effect.void
      }).pipe(Effect.scoped)

    const built = (key: SnapshotKey, image: EnvironmentImage) =>
      builds
        ? snapshots.build(owner, key, revision, file =>
            Effect.gen(function* () {
              const wanted = yield* wantedWithRoom(sandbox, preparation)
              const content = yield* prepare(image, file, wanted)
              yield* wanted?.ended ?? Effect.void
              yield* tried(file)

              return content
            }).pipe(Effect.scoped)
          )
        : Effect.void

    const keyOf = ({ image, cpus, memory }: EnvironmentLike) =>
      snapshotKey({ engine, owner, image, size: { cpus, memory }, base })

    const builtAgain = (like: EnvironmentLike) =>
      keyOf(like).pipe(
        Effect.flatMap(key => built(key, like.image)),
        Effect.ignore
      )

    return {
      find: like =>
        Effect.gen(function* () {
          const key = yield* keyOf(like)
          const found = yield* snapshots.find(owner, key)

          if (found === undefined) yield* built(key, like.image)

          return found
        }).pipe(
          Effect.catch(({ message }) =>
            Effect.as(
              Effect.logWarning('environment_snapshot_not_looked_for', { ...owner, reason: message }),
              undefined
            )
          )
        ),
      refused: (snapshot, like, reason) => Effect.andThen(snapshots.refuse(snapshot, reason), builtAgain(like)),
      used: snapshots.used,
      unusable: (snapshot, like, reason) =>
        Effect.flatMap(snapshots.unusable(snapshot, reason), isRefused => (isRefused ? builtAgain(like) : Effect.void)),
      withCheckout: kind === 'check'
    } satisfies OfferedSnapshots
  }).pipe(
    Effect.catch(({ message }) =>
      Effect.as(
        Effect.logWarning('environment_snapshot_not_looked_for', {
          repoBindingId: work.repoBinding.id,
          reason: message
        }),
        undefined
      )
    )
  )

const checkRunner =
  (
    work: SandboxedWork,
    processes: WorkProcesses,
    sandbox: RunnableSandbox | OpenedEnvironment | undefined,
    cache: string,
    inherited: Readonly<Record<string, string>>,
    threadBudget: number | undefined,
    hostDocker: HostDocker | undefined,
    budget?: VerificationBudget,
    systemdScope?: VerificationSystemdOptions,
    packageCacheDir?: string,
    checksUnderWay?: ChecksUnderWay
  ) =>
  (checkout: string) =>
  ({
    command,
    name,
    cwd,
    filesDir,
    fileVariables,
    inputFiles,
    env: added,
    approvedProfile,
    timeout = checkTimeout,
    secretRegistry,
    environmentSecrets,
    onOutput,
    stallAfter,
    postgres,
    docker,
    usesEnvironmentDocker = false,
    dockerConfig,
    runnerGitConfig,
    clearsReleaseEnv,
    reaped = false
  }: CheckCall) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { TMPDIR: declaredTmp, ...declared } = added ?? {}

        const checkTmp =
          declaredTmp ?? (yield* tempDirectoryScoped(yield* FileSystem.FileSystem, { prefix: 'kitman-check-tmp-' }))

        const ownTmp = declaredTmp === undefined ? checkTmp : undefined
        const processesId = reaped ? `check-${SecureRandom.uuidV4Unsafe()}` : work.id

        if (reaped && sandbox?.backend !== 'vm') yield* Effect.addFinalizer(() => processes.reap(processesId))

        const gitEnvironment = runnerGitConfig === true ? { GIT_TERMINAL_PROMPT: '0' } : checkGitEnvironment
        const onHost = sandbox === undefined
        const hostEnv = onHost ? hostCheckEnvironment(docker) : undefined

        const existingNodeOptions =
          declared['NODE_OPTIONS'] ??
          (onHost ? hostEnv?.['NODE_OPTIONS'] : sandbox.backend === 'vm' ? undefined : inherited['NODE_OPTIONS'])

        const budgetEnv =
          budget !== undefined
            ? verificationBudgetEnvironment(budget, existingNodeOptions)
            : threadBudgetEnvironment(threadBudget)

        const env = {
          ...declared,
          ...budgetEnv,
          ...gitEnvironment,
          ...workUnitProcessEnvironment(
            processes.runnerId,
            processesId,
            workUnitProcessEnvironment(processes.runnerId, work.id)
          ),
          ...runFileVariables(filesDir, fileVariables)
        }

        const output = onOutput === undefined ? undefined : { onOutput }

        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const spawning = Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)

        // A pipeline check's jobs run in its daemon's containers, outside the check's own processes.
        const stall: StallBound | undefined =
          stallAfter === undefined
            ? undefined
            : {
                after: stallAfter,
                ...(docker === undefined
                  ? undefined
                  : { outsideCpuTime: spawning(dockerContainerCpuTime(docker.container)) })
              }

        if (sandbox?.backend === 'vm')
          return yield* sandbox.environment.run(checkout, {
            command,
            cwd,
            name,
            env: {
              ...env,
              KITMAN_CHECK_SANDBOX: 'vm',
              ...(postgres === undefined
                ? undefined
                : { POSTGRES_URL: checkPostgresUrl(postgres, '127.0.0.1', postgres.hostPort) })
            },
            inputs: declared,
            usesDocker: usesEnvironmentDocker,
            processesId,
            reaped,
            filesDir,
            fileVariables:
              approvedProfile === undefined
                ? fileVariables
                : { ...fileVariables, [approvedProfileVariable]: approvedProfileFileName },
            inputFiles:
              approvedProfile === undefined
                ? inputFiles
                : { ...inputFiles, [approvedProfileFileName]: approvedProfile.content },
            timeout,
            onOutput,
            stall,
            secrets: environmentSecrets,
            dockerConfig
          })

        const asCheck = checksUnderWay?.running ?? (process => process)

        if (onHost) {
          const placedDocker = docker === undefined && hostDocker !== undefined ? yield* hostDocker(work.id) : {}

          const unit =
            systemdScope?.runnerId === undefined ? undefined : yield* stepScopeUnit(systemdScope.runnerId, processesId)

          const argv = wrapArgvWithSystemdBudget(
            ['sh', '-c', command],
            budget,
            systemdScope === undefined ? undefined : { ...systemdScope, unit }
          )

          const effectiveHostEnv =
            clearsReleaseEnv === true && hostEnv !== undefined ? withoutReleaseEnv(hostEnv) : hostEnv

          return yield* asCheck(
            runProcess(argv, {
              cwd,
              extendEnv: false,
              env: {
                ...effectiveHostEnv,
                ...(packageCacheDir === undefined ? undefined : runnerPackageCacheEnvironment(packageCacheDir)),
                ...placedDocker,
                ...env,
                ...(approvedProfile === undefined ? undefined : { [approvedProfileVariable]: approvedProfile.path }),
                TMPDIR: checkTmp,
                ...(postgres === undefined
                  ? undefined
                  : { POSTGRES_URL: checkPostgresUrl(postgres, '127.0.0.1', postgres.hostPort) })
              },
              timeout,
              ...output,
              ...(stall === undefined
                ? undefined
                : { stall: stallWatch(stall, pid => spawning(processTreeCpuTime(pid))) })
            })
          )
        }

        const route = postgresRoute(sandbox.backend, postgres)

        const daemon = dockerRoute(
          sandbox.backend,
          docker,
          (sandbox.backend === 'srt' ? sandbox.dockerPort : undefined) ?? checkDockerPort
        )

        const policy = checkSandboxPolicy(
          work,
          sandbox,
          checkout,
          cache,
          ownTmp === undefined ? [filesDir] : [filesDir, ownTmp],
          [...route.hosts, ...daemon.hosts],
          docker,
          packageCacheDir,
          approvedProfile?.path
        )

        const [tunnel, ...innerTunnels] = [route.tunnel, daemon.tunnel].filter(script => script !== undefined)

        // srt starts its bridge in the Runner's TMPDIR and sets the sandbox's, so the check's is set inside.
        const checkCommand =
          sandbox.backend === 'srt'
            ? `export TMPDIR="$KITMAN_CHECK_TMPDIR"\nunset KITMAN_CHECK_TMPDIR\n${command}`
            : command

        // Each tunnel runs the next, the check inside the last.
        const tunnelled = innerTunnels.reduceRight(
          (inner, script) => `sh -c ${quoted(script)} sh ${quoted(inner)}`,
          checkCommand
        )

        const sandboxCommand: SandboxCommand = {
          argv: tunnel === undefined ? ['sh', '-c', checkCommand] : ['sh', '-c', tunnel, 'sh', tunnelled],
          cwd,
          env: {
            ...env,
            ...(approvedProfile === undefined ? undefined : { [approvedProfileVariable]: approvedProfile.path }),
            KITMAN_CHECK_SANDBOX: sandbox.backend,
            ...(route.url === undefined ? undefined : { POSTGRES_URL: route.url }),
            ...daemon.env
          },
          timeout,
          ...output,
          ...(stall === undefined ? undefined : { stall })
        }

        const ran = yield* sandbox.backend === 'srt'
          ? runSandboxCommand({
              backend: 'srt',
              policy,
              command: {
                ...sandboxCommand,
                env: { ...inherited, ...sandboxCommand.env, KITMAN_CHECK_TMPDIR: checkTmp },
                extendEnv: false
              },
              process: asCheck,
              unixSockets: [...route.unixSockets, ...daemon.unixSockets],
              ...(sandbox.srtCommand === undefined ? undefined : { srtCommand: sandbox.srtCommand }),
              ...(sandbox.srtStepCommand === undefined ? undefined : { srtStepCommand: sandbox.srtStepCommand }),
              ...(secretRegistry === undefined ? undefined : { secretRegistry })
            })
          : runSandboxCommand({
              backend: 'docker',
              docker: sandbox.docker,
              runnerId: sandbox.runnerId,
              id: work.id,
              pool: 'compute',
              // The checkout is a worktree of the clone, so git needs the clone's objects and refs.
              readOnlyPaths: [
                repositoryClone(sandbox.runner.workRoot, work.repoBinding.id),
                ...(approvedProfile === undefined ? [] : [approvedProfile.path])
              ],
              policy,
              command: { ...sandboxCommand, env: { ...sandboxCommand.env, TMPDIR: checkTmp } },
              process: asCheck,
              services: [...route.services, ...daemon.services],
              ...(secretRegistry === undefined ? undefined : { secretRegistry })
            })

        const { privateHosts = [] } = work

        if (privateHosts.length === 0) return ran
        const ignored = privateHostsIgnoredLine({ sandbox: sandbox.backend, hosts: privateHosts })
        yield* Effect.logWarning('private_hosts_ignored', ignored)

        // What a command that ended well prints is its result.
        if (ran.exitCode === 0) return ran
        yield* onOutput?.(new TextEncoder().encode(`\n${ignored}\n`)) ?? Effect.void

        return withNotes(ran, ignored)
      })
    )

/** The regular files directly in `dir`, in name order; links and subdirectories are left out. */
const regularFiles = (dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const real = yield* fs.realPath(dir)

    return yield* Effect.filter((yield* fs.readDirectory(dir)).sort(), name =>
      Effect.gen(function* () {
        const entry = path.join(real, name)

        return (yield* fs.realPath(entry)) === entry && (yield* fs.stat(entry)).type === 'File'
      }).pipe(Effect.orElseSucceed(() => false))
    )
  })

const redactedCopy = (from: string, to: string, options: { readonly normalizeLog?: boolean } = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const normalize = (options.normalizeLog ?? true) ? makeCheckLogNormalizer() : (line: string) => line

    yield* fs.stream(from).pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.map(line => `${redactCredentials(normalize(line))}\n`),
      Stream.encodeText,
      Stream.run(fs.sink(to))
    )
  })

/**
 * Keeps, as Run Files under the verification's lease, each check's redacted output as `<check>.log` and what it left
 * in its `KITMAN_RUN_FILES_DIR` (including JUnit XML and structured check results), the baseline's names prefixed so
 * they don't take the head's. At most `checkFiles` files beyond the logs are kept, so every log fits the Run's file
 * limit. A file Kitman does not keep leaves the check's result as it is.
 */
const checkFileKeeper = (
  work: VerificationWorkUnit,
  runFiles: CheckRunFiles,
  storage: HttpClient.HttpClient,
  checkFiles?: number
) => {
  const files = rpcRunFiles(runFiles, programLease(work))
  let left = checkFiles

  const keep = (name: string, path: string) =>
    uploadRunFile(files, { step: work.stepKey, name, path }).pipe(
      Effect.provideService(HttpClient.HttpClient, storage),
      Effect.map(file => (file.status === 'available' ? [file.id] : [])),
      Effect.catch(error => Effect.as(Effect.logWarning('check_run_file_not_kept', `${name}: ${error.message}`), []))
    )

  return (input: {
    readonly check: string
    readonly prefix: string
    readonly output: string
    readonly filesDir: string
  }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const log = `${input.output}.log`
      const keepable = (yield* regularFiles(input.filesDir)).filter(isKeepableCheckFile)
      const taken = left === undefined ? keepable : keepable.slice(0, Math.max(0, left))

      if (left !== undefined) left = Math.max(0, left - taken.length)
      yield* redactedCopy(input.output, log)

      const staged = yield* Effect.forEach(taken, name =>
        Effect.gen(function* () {
          const source = path.join(input.filesDir, name)
          const contentType = runFileContentType(name)

          if (!isStoredCompressed(contentType)) return [name, source] as const

          // Redact credentials in kept text/XML/JSON artifacts without altering XML/JSON formatting.
          const copy = yield* fs.makeTempFileScoped({ prefix: 'kitman-check-file-' })
          yield* redactedCopy(source, copy, { normalizeLog: contentType === 'text/x-log' })

          return [name, copy] as const
        })
      )

      const kept = yield* Effect.forEach([[`${input.check}.log`, log] as const, ...staged], ([name, from]) =>
        keep(`${input.prefix}${name}`, from)
      )

      return kept.flat()
    }).pipe(
      Effect.scoped,
      Effect.catch(error =>
        Effect.as(Effect.logWarning('check_run_files_not_kept', `${input.check}: ${error.message}`), [])
      )
    )
}

type CheckFileKeeper = ReturnType<typeof checkFileKeeper>

/**
 * A check's tests, by the JUnit reports it left in `filesDir` and the failed ones it `printed`, and each reported test's
 * status by its full id; an unreadable report counts as none.
 */
const checkedTests = (filesDir: string, printed: readonly string[], failedBesidesTests: boolean) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const names = (yield* regularFiles(filesDir)).filter(isTestReportName)

    const reports = yield* Effect.forEach(names, name =>
      fs.readFileString(path.join(filesDir, name)).pipe(
        Effect.map(text => [text]),
        Effect.orElseSucceed(() => [])
      )
    )

    return { tests: checkTests(reports.flat(), printed, failedBesidesTests), statuses: testOutcomes(reports.flat()) }
  }).pipe(Effect.orElseSucceed(() => ({ tests: checkTests([], printed), statuses: testOutcomes([]) })))

/** Fails the verification: the checks cannot run as the repository declares them. */
class ServicesUnavailable extends Data.TaggedError('ServicesUnavailable')<{
  readonly reason: string
  /** The Runner's own Docker could not start what the checks need, or it cannot start the sandbox they run in. */
  readonly hostCause?: 'docker' | 'sandbox'
}> {
  override get message() {
    return this.reason
  }
}

/** The sandbox to run in, or `undefined` for the host; it fails where neither is what the Runner's settings say. */
const runnableSandbox = (sandbox: VerificationSandbox | undefined) =>
  sandbox !== undefined && sandbox.backend === undefined
    ? Effect.fail(
        new ServicesUnavailable({
          reason: 'A shared Runner runs verifications only in `srt` or `docker`.',
          hostCause: 'sandbox'
        })
      )
    : Effect.succeed(sandbox)

/**
 * The Postgres a checkout's checks share when its Repository Profile gives them one, started in their Environment, or by
 * the Runner outside the sandbox; a fresh one per checkout, so the head's schema never meets the baseline's.
 */
const checkoutPostgres = (services: CheckServices) =>
  Effect.gen(function* () {
    if (services.postgresChecks === undefined || services.postgresChecks.length === 0) return undefined

    const start = services.environment?.postgres ?? services.postgres

    if (start === undefined)
      return yield* new ServicesUnavailable({
        reason: `${repositoryConfigFile} gives checks a Postgres, and this Runner cannot start one.`
      })

    return yield* start(services.id).pipe(
      Effect.catchTag(
        'CheckPostgresUnavailable',
        error => new ServicesUnavailable({ reason: error.message, hostCause: 'docker' })
      )
    )
  })

type CheckServices = {
  readonly id: string
  readonly backend: VerificationSandbox['backend'] | undefined
  /** Where the checks run instead of `backend`, when they have an Environment. */
  readonly environment?: CheckEnvironment | undefined
  readonly platform: NodeJS.Platform
  readonly postgres: StartCheckPostgres | undefined
  readonly docker: StartCheckDocker | undefined
  /** Where a pipeline check's daemon lets its containers connect: the check's own allowlist. */
  readonly network: CheckDockerNetwork
  /** The checks the Repository Profile gives a Postgres; none without one. */
  readonly postgresChecks?: readonly string[]
  /** How long each check may run; 30 minutes by default. */
  readonly checkTimeout?: Duration.Input | undefined
  readonly secrets?: CheckSecrets
  /** The base branch's approved resolved profile, passed to each check as `KITMAN_APPROVED_PROFILE`. */
  readonly approvedProfile?: ApprovedProfileFile | undefined
  /** How long its checks have taken on this Runner, which bounds how long one may make no progress. */
  readonly history?: { readonly of: CheckHistory; readonly repository: string }
}

/**
 * The Secrets of a verification's checks, and what tells the registry of each which were revoked; or the values of a
 * person's own environment variables, which name no host.
 */
type CheckSecrets =
  | {
      readonly values: Readonly<Record<string, string>>
      readonly destinations: Readonly<Record<string, SecretDestination>>
      readonly held: SecretsHeld
      readonly watch: (
        values: Readonly<Record<string, string>>,
        registry: RevocableSecrets
      ) => Effect.Effect<void, never, Scope.Scope>
    }
  | { readonly values: Readonly<Record<string, string>>; readonly fromEnvironment: true }

const decodeListeningPort = Schema.decodeUnknownEffect(Schema.Struct({ port: Schema.Finite }))

/**
 * A pipeline check's own Docker daemon, started by the Runner outside the sandbox and removed once the check has run.
 * Its Docker CLI config sends the containers it creates through the daemon's egress proxy.
 */
export const pipelineDaemon = (services: CheckServices, check: string) =>
  Effect.gen(function* () {
    if (services.docker === undefined)
      return yield* new ServicesUnavailable({
        reason: `The pipeline check ${check} runs with a Docker daemon of its own, and this Runner cannot start one: set its checkDockerImage setting to a docker:*-dind-rootless image and its checkRegistryImage setting to a registry:3 image, each pinned by digest, then restart it.`
      })

    const fs = yield* FileSystem.FileSystem

    const started = yield* preparing(services.docker({ id: services.id, network: services.network })).pipe(
      Effect.mapError(error => new ServicesUnavailable({ reason: error.message, hostCause: 'docker' }))
    )

    const clientDir = yield* tempDirectoryScoped(fs, { prefix: 'kitman-check-docker-' })

    yield* fs.makeDirectory(`${clientDir}/docker`)
    yield* fs.makeDirectory(`${clientDir}/gitlab-ci-local-home`)
    yield* fs.writeFileString(
      `${clientDir}/docker/config.json`,
      encodeUnknownJsonStringSync(checkDockerClientConfig(started.proxy))
    )

    if (services.backend !== 'srt') return { ...started, clientDir, route: { kind: 'direct' } } as const

    if (services.platform !== 'darwin') {
      const relay = yield* Effect.acquireRelease(
        Effect.promise(() => startHalfCloseDecoder({ port: 0, targetPort: started.hostPort })),
        server => Effect.sync(() => server.close())
      )

      const { port } = yield* decodeListeningPort(relay.address()).pipe(
        Effect.mapError(
          () =>
            new ServicesUnavailable({
              reason: `The pipeline check ${check} cannot reach its Docker daemon: its relay has no port`
            })
        )
      )

      const encoder = [process.execPath, yield* helperScriptPath('half-close-relay.ts')]

      return { ...started, clientDir, route: { kind: 'relay', port, encoder } } as const
    }

    return {
      ...started,
      clientDir,
      route: {
        kind: 'socket',
        dir: yield* loopbackSocketForwarder(started.hostPort, 'docker.sock').pipe(
          Effect.mapError(
            error =>
              new ServicesUnavailable({
                reason: `The pipeline check ${check} cannot reach its Docker daemon: ${error.reason}`
              })
          )
        )
      }
    } as const
  })

/**
 * Makes sure the checks can reach `postgres` before any runs, so a route that does not work fails the verification
 * once, saying why, rather than failing each check as though the change broke it.
 */
const reachCheckPostgres = <E, R>(
  postgres: CheckPostgres,
  services: CheckServices,
  worktree: string,
  run: (call: CheckCall) => Effect.Effect<ProcessResult, E, R>
) =>
  Effect.gen(function* () {
    if (services.backend !== 'srt') return postgres

    if (services.platform === 'darwin')
      return {
        ...postgres,
        socketDir: yield* postgresSocketForwarder(postgres.hostPort).pipe(
          Effect.mapError(error => new ServicesUnavailable({ reason: error.message }))
        )
      }
    const fs = yield* FileSystem.FileSystem
    const filesDir = yield* tempDirectoryScoped(fs, { prefix: 'kitman-check-files-' })
    const reached = yield* run({ command: ':', cwd: worktree, filesDir, postgres })

    if (reached.exitCode !== 0)
      return yield* new ServicesUnavailable({
        reason: `The checks could not reach the Postgres ${repositoryConfigFile} gives them:\n${redactedOutputTail(reached.output, 2_000)}`
      })

    return postgres
  })

/** Fails the verification, not a check: a check failing the same way at the baseline would read as pre-existing. */
class InstallFailed extends Data.TaggedError('InstallFailed')<{ readonly command: string; readonly output: string }> {
  override get message() {
    return `\`${this.command}\` failed, so nothing could run in the checkout: ${this.output}`
  }
}

/** The prepare command of a measure failed in one of its checkouts. */
class PrepareFailed extends Data.TaggedError('PrepareFailed')<{ readonly output: string }> {
  override get message() {
    return `The prepare command failed: ${this.output}`
  }
}

/**
 * Prepares a fresh checkout, which starts with none of its dependencies: with the repository's `setup` command, or
 * without one with what the checkout's own devcontainer or lockfiles give. A Bun install that left a workspace's
 * dependency unlinked, though its store holds it, is forced once, so the checks see what a clean install gives.
 */
const installIn = <E, R>(
  worktree: string,
  run: (call: CheckCall) => Effect.Effect<ProcessResult, E, R>,
  setup: SetupStep | undefined
) =>
  Effect.flatMap(setupSteps(worktree, setup), steps =>
    Effect.forEach(steps, step => installStep(worktree, run, step), { discard: true })
  )

const installStep = <E, R>(
  worktree: string,
  run: (call: CheckCall) => Effect.Effect<ProcessResult, E, R>,
  step: SetupStep
) =>
  Effect.gen(function* () {
    const files = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const install = step.command
    const cwd = path.join(worktree, step.workingDirectory ?? '.')
    const filesDir = yield* tempDirectoryScoped(files, { prefix: 'kitman-check-files-' })

    const installWith = (command: string) =>
      Effect.gen(function* () {
        const installed = yield* run({ command, cwd, filesDir })

        if (installed.exitCode !== 0)
          return yield* new InstallFailed({ command, output: redactedOutputTail(installed.output, 2_000) })

        const finding = unresolvedDependencies(worktree)
        let found = finding.next()

        while (found.done !== true) {
          yield* Effect.yieldNow
          found = finding.next()
        }

        return found.value ?? (yield* new InstallFailed({ command: readingLockfile, output: unreadableLockfile }))
      })

    const forced = forcedInstall(install)

    if ((yield* installWith(install)).length === 0 || forced === undefined) return
    const unresolved = yield* installWith(forced)

    if (unresolved.length > 0) return yield* new InstallFailed({ command: forced, output: unresolved.join('; ') })
  })

const directoriesOf = (commands: readonly { readonly workingDirectory?: string }[]) =>
  commands.map(({ workingDirectory = '.' }) => workingDirectory)

const dockerNeedsOf = (checks: VerificationWorkUnit['checks'], postgresChecks: readonly string[] | undefined) =>
  checks.map(({ name, command, pipeline }): DockerNeed => ({
    name,
    command,
    givenDocker: pipeline === true || postgresChecks?.includes(name) === true
  }))

/**
 * Prepares `worktree` for what runs in `directories` of it: in an Environment as one named command, which first
 * installs the tools that the checkout's version files name.
 */
const setUp = <E, R>(
  worktree: string,
  run: (call: CheckCall) => Effect.Effect<ProcessResult, E, R>,
  setup: SetupStep | undefined,
  directories: readonly string[],
  environment: CheckEnvironment | undefined,
  dockerNeeds: readonly DockerNeed[] = []
) =>
  Effect.gen(function* () {
    if (environment === undefined) return yield* installIn(worktree, run, setup)
    yield* environment.checkOut(worktree)
    yield* environment.refuseWithoutDocker(dockerNeeds)
    yield* runSetup(worktree, run, yield* setupSteps(worktree, setup), directories)
  })

/**
 * Has `prepare` decide in an Environment made from the image when it fails in one that started from a snapshot: what the
 * base branch's `setup` left in it may be why. `prepare` makes every checkout that is used after it.
 */
const decidedWithoutSnapshot = <A, E, R>(environment: CheckEnvironment | undefined, prepare: Effect.Effect<A, E, R>) =>
  environment === undefined
    ? prepare
    : prepare.pipe(
        Effect.catchIf(
          error => error instanceof InstallFailed || error instanceof PrepareFailed,
          error => Effect.flatMap(environment.leaveSnapshot, isLeft => (isLeft ? prepare : Effect.fail(error)))
        )
      )

/** Runs `steps` in the Environment `run` runs in, once it has the tools version files name for `directories`. */
const runSetup = <E, R>(
  worktree: string,
  run: (call: CheckCall) => Effect.Effect<ProcessResult, E, R>,
  steps: readonly SetupStep[],
  directories: readonly string[]
) =>
  Effect.gen(function* () {
    const { command, commands, failed } = setupScript(steps, directories)

    const filesDir = yield* tempDirectoryScoped(yield* FileSystem.FileSystem, { prefix: 'kitman-check-files-' })

    const ran = yield* run({
      name: setupCommandName,
      command,
      cwd: worktree,
      filesDir,
      timeout: Duration.times(checkTimeout, commands)
    })

    if (ran.exitCode !== 0)
      return yield* new InstallFailed({
        command: failed(ran.exitCode),
        output: redactedOutputTail(ran.output, 2_000)
      })
  }).pipe(Effect.scoped)

/** At most this many failing lines of a check's output are read for the tests they name. */
const failingLinesRead = 1_000

/** The failed tests the whole output at `output` names. */
const printedFailures = (output: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    return yield* fs.stream(output).pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.map(failedTestOfLine),
      Stream.filter(name => name !== undefined),
      Stream.take(failingLinesRead),
      Stream.runCollect
    )
  }).pipe(Effect.orElseSucceed(() => []))

/** Whether the whole output at `output` shows anything failing besides tests; so too when it cannot be read. */
const failuresBesidesTests = (output: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    const seen = yield* fs.stream(output).pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.runFold(() => noFailuresSeen, seeFailures)
    )

    return seen.besidesTests
  }).pipe(Effect.orElseSucceed(() => true))

const maxParallelFailures = 10

/** Far more lines than the tail keeps, so a secret printed over several lines is redacted whole. */
const parallelLinesKept = 200

/** The parallel commands a failed check's whole `output` says failed, with the last lines each printed. */
const parallelFailures = (output: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const lines = () => fs.stream(output).pipe(Stream.decodeText, Stream.splitLines)

    const ended = yield* lines().pipe(
      Stream.map(parallelFailureOfLine),
      Stream.filter(failure => failure !== undefined),
      Stream.runFold(
        (): readonly ParallelFailure[] => [],
        (found, failure) =>
          found.length >= maxParallelFailures || found.some(known => known.command === failure.command)
            ? found
            : [...found, failure]
      )
    )

    if (ended.length === 0) return []

    return yield* lines().pipe(
      Stream.runFold(
        (): readonly ParallelFailureOutput[] => ended.map(failure => ({ ...failure, lines: [] })),
        (kept, line) =>
          kept.map(failure => {
            const text = parallelCommandOutput(line, failure.command)

            return text === undefined
              ? failure
              : { ...failure, lines: [...failure.lines, text].slice(-parallelLinesKept) }
          })
      )
    )
  }).pipe(Effect.orElseSucceed((): readonly ParallelFailureOutput[] => []))

type TestStatuses = ReturnType<typeof testOutcomes>

/** A check this Runner ran, with each test's outcome before any limit or redaction, so another run can be compared. */
type RanCheck = {
  readonly evidence: CheckEvidence & { readonly tests: CheckTests }
  readonly statuses: TestStatuses
  readonly printed: readonly string[]
  readonly onPostgres: boolean
}

/** The Postgres a checkout's checks share, started and reachable; `undefined` when it declares none. */
const startedCheckPostgres = <E, R>(
  worktree: string,
  services: CheckServices,
  run: (call: CheckCall) => Effect.Effect<ProcessResult, E, R>,
  checks: readonly { readonly name: string }[]
) =>
  Effect.gen(function* () {
    const { postgresChecks } = services

    if (postgresChecks === undefined || !checks.some(check => postgresChecks.includes(check.name))) return undefined

    const started = yield* preparing(checkoutPostgres(services))

    return started === undefined ? undefined : yield* reachCheckPostgres(started, services, worktree, run)
  })

/** `output` of a check that ran out of time, and last how many tests its reports show had finished by then. */
const withFinished = (output: string, { passed, failed, skipped }: Omit<CheckTests, 'failedTests'>) => {
  const finished = passed + failed + skipped

  return finished === 0
    ? output
    : `${output.trimEnd()}\nTests finished by then: ${finished} (${passed} passed, ${failed} failed, ${skipped} skipped)`
}

/**
 * Whether a check ran out of time: only then does it end with no exit code. How it ends elsewhere says nothing of the
 * tests it never reached, and would cost the whole of that time again.
 */
const ranOutOfTime = ({ evidence }: RanCheck) => evidence.status === 'failed' && evidence.exitCode === undefined

const runCheck = <E, R>(
  worktree: string,
  check: VerificationWorkUnit['checks'][number],
  run: (call: CheckCall) => Effect.Effect<EnvironmentResult, E, R>,
  keeper: { readonly keep: CheckFileKeeper; readonly prefix: string } | undefined,
  services: CheckServices,
  postgres: CheckDatabase | undefined
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const startedAt = yield* Clock.currentTimeMillis
    const filesDir = yield* tempDirectoryScoped(fs, { prefix: 'kitman-check-files-' })
    const output = path.join(yield* tempDirectoryScoped(fs, { prefix: 'kitman-check-output-' }), 'output')
    const sink = yield* fs.open(output, { flag: 'w' })
    const cwd = path.join(worktree, check.workingDirectory ?? '.')

    // A check can name a directory only its head has; elsewhere it cannot start, as a shell reports a missing command.
    const isDirectory =
      services.environment !== undefined ||
      (yield* fs.stat(cwd).pipe(
        Effect.map(info => info.type === 'Directory'),
        Effect.orElseSucceed(() => false)
      ))

    const held = yield* heldSecrets(check, services.secrets)

    const given = services.postgresChecks?.includes(check.name) === true
    const database = given ? postgres : undefined
    const history = services.history
    const historic = { repository: history?.repository ?? '', name: check.name, command: check.command }
    const stallAfter = history === undefined ? undefined : yield* history.of.stallBound(historic)

    const ranUnredacted: EnvironmentResult =
      'failed' in held
        ? { exitCode: 1, output: held.failed }
        : isDirectory
          ? yield* run({
              name: check.name,
              command: check.command,
              cwd,
              filesDir,
              ...(held.env === undefined ? undefined : { env: held.env }),
              ...(services.approvedProfile === undefined ? undefined : { approvedProfile: services.approvedProfile }),
              ...held.registry,
              ...(database === undefined ? undefined : { postgres: database }),
              ...(check.pipeline !== true
                ? undefined
                : services.environment === undefined
                  ? { docker: yield* pipelineDaemon(services, check.name) }
                  : { usesEnvironmentDocker: true }),
              onOutput: chunk => sink.writeAll(chunk),
              reaped: true,
              ...(services.checkTimeout === undefined ? undefined : { timeout: services.checkTimeout }),
              ...(stallAfter === undefined ? undefined : { stallAfter })
            })
          : { exitCode: 127, output: missingDirectoryOutput(check.workingDirectory ?? '.') }

    const durationMs = ranUnredacted.ranMillis ?? (yield* Clock.currentTimeMillis) - startedAt

    const exposed = 'exposed' in held ? held.exposed : []

    if (exposed.length > 0) yield* redactCheckFiles(output, filesDir, exposed)

    if ('stalled' in ranUnredacted) {
      yield* keeper?.keep({ check: check.name, prefix: keeper.prefix, output, filesDir }) ?? Effect.void

      return yield* new CheckStalled({ check: check.name, after: ranUnredacted.stalled })
    }

    if (history !== undefined && ranUnredacted.exitCode !== undefined)
      yield* history.of.ran(historic, Duration.millis(durationMs))
    const ran = { ...ranUnredacted, output: replacingSecrets(exposed)(ranUnredacted.output) }

    const printed = ran.exitCode === 0 ? [] : yield* printedFailures(output)
    const failedInParallel = ran.exitCode === 0 ? [] : yield* parallelFailures(output)
    const failedBesidesTests = ran.exitCode !== 0 && (yield* failuresBesidesTests(output))
    const { tests: checked, statuses } = yield* checkedTests(filesDir, printed, failedBesidesTests)
    const { failedTests, ...tests } = checked

    const fileIds =
      keeper === undefined
        ? undefined
        : yield* keeper.keep({ check: check.name, prefix: keeper.prefix, output, filesDir })

    const saidLast = ran.exitCode === undefined ? withFinished(ran.output, tests) : ran.output

    return {
      evidence: {
        name: check.name,
        command: check.command,
        status: ran.exitCode === 0 ? 'passed' : 'failed',
        ...(ran.exitCode === undefined ? undefined : { exitCode: ran.exitCode }),
        durationMs,
        outputTail: outputTailWithParallelFailures(failedInParallel, saidLast),
        ...(fileIds === undefined ? undefined : { fileIds }),
        tests: { ...tests, ...(ran.exitCode === 0 || failedTests === undefined ? undefined : { failedTests }) }
      },
      statuses,
      printed,
      onPostgres: database !== undefined
    } satisfies RanCheck
  }).pipe(Effect.scoped)

/** Rewrites `file` with the Secret `values` it holds replaced, decoded as `text` does. */
const redactSecretsIn = (file: string, values: readonly string[], text: TextDecoder) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const bytes = yield* fs.readFile(file)
    const read = yield* Effect.try(() => text.decode(bytes))
    const redacted = replacingSecrets(values)(read)

    if (redacted !== read) yield* fs.writeFileString(file, redacted)
  })

/** A check's output and the text files it left, with the Secret values it held on its host replaced. */
const redactCheckFiles = (output: string, filesDir: string, values: readonly string[]) =>
  Effect.gen(function* () {
    const path = yield* Path.Path

    yield* redactSecretsIn(output, values, new TextDecoder())

    // A file that is not text, such as a screenshot, is kept as it is.
    yield* Effect.forEach(
      yield* regularFiles(filesDir),
      name =>
        Effect.ignore(redactSecretsIn(path.join(filesDir, name), values, new TextDecoder('utf-8', { fatal: true }))),
      { discard: true }
    )
  })

/**
 * A check's Secrets for its environment: references, with the registry its sandbox's proxy swaps them from, or values on
 * the host. A Secret Kitman did not deliver, or one that names no host, fails the check before it starts.
 */
const heldSecrets = (check: RepositoryCheck, secrets: CheckSecrets | undefined) =>
  Effect.gen(function* () {
    const names = check.secrets ?? []

    if (names.length === 0) return {}

    const reserved = reservedSecretRefusal(names)

    if (reserved !== undefined) return { failed: reserved }

    const missing = names.filter(name => secrets?.values[name] === undefined)

    if (secrets === undefined || missing.length > 0)
      return {
        failed:
          secrets !== undefined && 'fromEnvironment' in secrets
            ? `No environment variable gives the Secrets ${missing.join(', ')} that ${check.name} names.`
            : `Kitman delivered no value for the Secrets ${missing.join(', ')} that ${check.name} names.`
      }

    const values = Object.fromEntries(names.map(name => [name, secrets.values[name] ?? '']))

    if ('fromEnvironment' in secrets) return { env: values, exposed: Object.values(values) }

    const bound = yield* Effect.result(requireSecretHosts(values, secrets.destinations))

    if (Result.isFailure(bound)) return { failed: bound.failure.summary }

    if (secrets.held === 'values') return { env: values, exposed: Object.values(values) }

    const inHeaders = yield* Effect.result(requireSecretsInHeaders(values, secrets.destinations))

    if (Result.isFailure(inHeaders)) return { failed: inHeaders.failure.summary }

    const { references, registry } = secretReferences(values, secrets.destinations)
    const opened = yield* openSecretRegistry(secrets.held, 'kitman-check-secrets-', registry, references)
    yield* secrets.watch(values, opened)

    return { env: references, registry: opened.given }
  })

/** Has `registry` swapped for a command or check, where it runs, for the scope; `given` is what its call takes. */
const openSecretRegistry = (
  held: Exclude<SecretsHeld, 'values'>,
  prefix: string,
  registry: SecretRegistry,
  references: Readonly<Record<string, string>>
) =>
  Effect.gen(function* () {
    if (held === 'for_egress') {
      const opened = yield* environmentSecretRegistry(registry, references)

      return { hold: opened.hold, revoke: opened.revoke, given: { environmentSecrets: opened.held } }
    }

    const path = yield* Path.Path
    const directory = yield* tempDirectoryScoped(yield* FileSystem.FileSystem, { prefix })
    const opened = yield* stepSecretRegistry(path.join(directory, 'registry'), registry, references)

    return {
      hold: opened.hold,
      revoke: opened.revoke,
      given: { secretRegistry: { file: opened.file, directory: opened.directory } }
    }
  })

/** Names how a checkout is set up: by the repository's `setup` command, or by what Kitman installs without one. */
const setupKeyOf = (setup: SetupStep | undefined) =>
  setup === undefined ? 'default' : `${setup.workingDirectory ?? '.'}:${setup.command}`

/** What the warm bases of a verification's repository are made from. */
type WarmBaseSource = {
  readonly repository: string
  readonly repoBindingId: string
  readonly trunk: string
  /** Whether the setup is the default branch's own; another branch's may leave what no merge approved. */
  readonly trunkSetup: boolean
  readonly bases: RunCheckouts['warmBases']
  readonly seededInfo: RunCheckouts['seededInfo']
  /** A checkout of the default branch, set up as `setupKey` says; none where that branch is set up another way. */
  readonly installTrunk: (
    setupKey: string
  ) => Effect.Effect<string | undefined, Error, Effect.Services<ReturnType<RunCheckouts['checkout']>>>
}

/** What a verification's checks have come to, by tree, for a stalled one to give back with it. */
const finishedChecks = () => {
  const trees: { readonly at: Omit<TreeEvidence, 'checks'>; readonly checks: Map<string, CheckEvidence> }[] = []

  return {
    /** Notes each result at a tree; a later one of the same check takes the place of the one before. */
    noting: (at: Omit<TreeEvidence, 'checks'>) => {
      const checks = new Map<string, CheckEvidence>()
      trees.push({ at, checks })

      return (evidence: CheckEvidence) =>
        Effect.sync(() => void checks.set(`${evidence.name}\u0000${evidence.command}`, evidence))
    },
    found: () => trees.flatMap(({ at, checks }) => (checks.size === 0 ? [] : [{ ...at, checks: [...checks.values()] }]))
  }
}

const runChecks = <E, R>(
  worktree: string,
  checks: VerificationWorkUnit['checks'],
  tree: string,
  known: readonly KnownEvidence[],
  run: (call: CheckCall) => Effect.Effect<ProcessResult, E, R>,
  keeper: { readonly keep: CheckFileKeeper; readonly prefix: string } | undefined,
  services: CheckServices,
  setup: SetupStep | undefined,
  warmBase?: WarmBaseSource,
  finished: (ran: RanCheck) => Effect.Effect<void> = () => Effect.void
) =>
  Effect.gen(function* () {
    const due = checks.filter(
      check => !known.some(entry => entry.tree === tree && entry.name === check.name && entry.command === check.command)
    )

    if (due.length === 0) return []

    const setupKey = setupKeyOf(setup)
    const seeded = warmBase?.seededInfo(worktree)
    const exactSeeded = seeded?.seeded === true && seeded.exact && seeded.setupKey === setupKey
    let trunkBaseFiber: Fiber.Fiber<void> | undefined

    if (!exactSeeded) {
      yield* decidedWithoutSnapshot(
        services.environment,
        setUp(
          worktree,
          run,
          setup,
          directoriesOf(due),
          services.environment,
          dockerNeedsOf(due, services.postgresChecks)
        )
      )

      if (warmBase !== undefined) {
        const { bases, repository, repoBindingId, trunk } = warmBase

        if (warmBase.trunkSetup)
          yield* bases.saveBase({ repoBindingId, worktree, trunk, setupKey }).pipe(preparing, Effect.ignore)

        // Fork trunk base creation so it overlaps with Postgres startup and check execution instead of blocking them.
        trunkBaseFiber = yield* bases
          .ensureTrunkBase({ repository, repoBindingId, trunk, setupKey, install: warmBase.installTrunk(setupKey) })
          .pipe(
            Effect.catch(error => Effect.logWarning('runner_warm_base_not_made', error)),
            preparing,
            Effect.forkChild
          )
      }
    }

    const postgres = yield* startedCheckPostgres(worktree, services, run, due)

    // One at a time: a check cannot take on more workers once the one beside it ends.
    const results = yield* Effect.forEach(due, check =>
      runCheck(worktree, check, run, keeper, services, postgres).pipe(Effect.tap(finished))
    )

    if (trunkBaseFiber !== undefined) yield* Fiber.await(trunkBaseFiber)

    return results
  })

/**
 * Writes text as it comes with each Secret value replaced, one split across writes too: the end of each write is held
 * back until it is too short to start a value, and `end` writes what is held.
 */
const redactingWriter = (values: readonly string[], write: (text: string) => Effect.Effect<void>) => {
  const replaced = replacingSecrets(values)
  const held = Math.max(0, (longestFirst(values)[0]?.length ?? 0) - 1)
  let carry = ''

  return {
    write: (chunk: string) =>
      Effect.suspend(() => {
        const text = replaced(carry + chunk)
        const cut = Math.max(0, text.length - held)
        carry = text.slice(cut)

        return cut === 0 ? Effect.void : write(text.slice(0, cut))
      }),
    end: Effect.suspend(() => {
      const rest = carry
      carry = ''

      return rest === '' ? Effect.void : write(rest)
    })
  }
}

/**
 * Runs `checks` in a person's own `checkout` as a verification runs them at its head: its `setup`, else what its
 * devcontainer or lockfiles install, the Postgres the checks ask for, then each check, on the host unless `sandbox` is
 * given. A check's Secrets are the values given for them in `secrets`. A check that cannot start fails, saying why.
 * Nothing is compared with a baseline or kept.
 */
export const runLocalChecks = (input: {
  readonly checkout: string
  readonly checks: readonly RepositoryCheck[]
  readonly setup: SetupStep | undefined
  /** The checks the Repository Profile gives a Postgres; none without one. */
  readonly postgresChecks?: readonly string[] | undefined
  /** What its checks may reach beyond the default. */
  readonly network: RepositoryNetwork
  /** The hosts the Workspace and Team of the Step that asked for the checks block. */
  readonly blockedHosts?: readonly string[]
  readonly secrets: Readonly<Record<string, string>>
  /** The host of the repository's git remote, which a sandboxed check may reach; none without one. */
  readonly repositoryHost: string | undefined
  /** Where the checks run; the host without one. */
  readonly sandbox?: RunnableSandbox
  readonly postgres?: StartCheckPostgres
  readonly threadBudget?: number | undefined
  readonly budget?: VerificationBudget | undefined
  readonly systemdScope?: VerificationSystemdOptions | undefined
  readonly hostDocker?: HostDocker | undefined
  /** Stops what a check, and at the end the setup, left running; found by their environment alone by default. */
  readonly processes?: WorkProcesses | undefined
  readonly onCheck?: (check: RepositoryCheck) => Effect.Effect<void>
  /** Each command's output as it prints it, with the `secrets` values replaced. */
  readonly onOutput?: (text: string) => Effect.Effect<void>
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const id = `verify-run-${SecureRandom.uuidV4Unsafe()}`
    const cache = yield* tempDirectoryScoped(fs, { prefix: 'kitman-verify-cache-' })
    const inherited = yield* inheritedEnvironment(srtInheritedEnv)

    const work = {
      id,
      repoBinding: { id: 'local', host: input.repositoryHost },
      hosts: input.network.hosts,
      privateHosts: input.network.privateHosts,
      blockedHosts: (input.blockedHosts ?? []).map(host => ({ host }))
    }

    const processes = input.processes ?? (yield* workProcessesByEnvironment)

    yield* Effect.addFinalizer(() => processes.reap(id))

    const run = checkRunner(
      work,
      processes,
      input.sandbox,
      cache,
      inherited,
      input.threadBudget,
      input.hostDocker,
      input.budget,
      input.systemdScope
    )(input.checkout)

    const { onOutput } = input
    const exposed = Object.values(input.secrets)

    const shown =
      onOutput === undefined
        ? run
        : (call: CheckCall) =>
            Effect.gen(function* () {
              const writer = redactingWriter(exposed, onOutput)
              const text = new TextDecoder()

              const ran = yield* run({
                ...call,
                onOutput: chunk =>
                  Effect.andThen(
                    call.onOutput?.(chunk) ?? Effect.void,
                    writer.write(text.decode(chunk, { stream: true }))
                  )
              })

              yield* writer.write(text.decode())
              yield* writer.end

              return ran
            })

    const { sandbox } = input

    const services: CheckServices = {
      id,
      backend: sandbox?.backend,
      platform: (sandbox?.backend === 'srt' ? sandbox.platform : undefined) ?? process.platform,
      postgres: input.postgres,
      docker: undefined,
      network: checkDaemonNetwork(work, sandbox, input.checkout, cache),
      secrets: { values: input.secrets, fromEnvironment: true },
      ...(input.postgresChecks === undefined ? undefined : { postgresChecks: input.postgresChecks })
    }

    if (input.checks.length === 0) return []

    yield* installIn(input.checkout, shown, input.setup)

    const postgres = yield* startedCheckPostgres(input.checkout, services, shown, input.checks).pipe(
      Effect.catchTag('ServicesUnavailable', error => Effect.succeed({ unavailable: error.message }))
    )

    const startedPostgres = postgres !== undefined && 'unavailable' in postgres ? undefined : postgres

    const unstarted = (check: RepositoryCheck) => {
      if (check.pipeline === true && sandbox !== undefined)
        return `The pipeline check ${check.name} runs with Docker, which kitman verify run --sandbox cannot give it; run it without --sandbox to use this machine's Docker.`

      if (postgres === undefined || !('unavailable' in postgres)) return undefined

      return input.postgresChecks?.includes(check.name) === true ? postgres.unavailable : undefined
    }

    return yield* Effect.forEach(input.checks, check =>
      Effect.andThen(
        input.onCheck?.(check) ?? Effect.void,
        Effect.suspend(() => {
          const reason = unstarted(check)

          if (reason !== undefined) return Effect.succeed(unstartedEvidence(check, reason))

          // On the host a pipeline check reaches this machine's own Docker, as gitlab-ci-local does for a person.
          const local = check.pipeline === true ? { ...check, pipeline: false } : check

          return runCheck(input.checkout, local, shown, undefined, services, startedPostgres).pipe(
            Effect.map(ran => ran.evidence),
            Effect.catchTag('ServicesUnavailable', error => Effect.succeed(unstartedEvidence(check, error.message)))
          )
        })
      )
    )
  }).pipe(Effect.scoped)

/**
 * Prepares a person's own `checkout` on the host as `runLocalChecks` does before its checks. What its setup leaves
 * running stops when the scope closes.
 */
export const setUpLocalCheckout = (input: {
  readonly checkout: string
  readonly setup: SetupStep | undefined
  readonly onOutput?: OutputSink
  /** The Work Unit its processes are marked as; one of its own by default. */
  readonly workUnitId?: string
  /** Stops what its setup left running; found by their environment alone by default. */
  readonly processes?: WorkProcesses | undefined
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const id = input.workUnitId ?? `setup-${SecureRandom.uuidV4Unsafe()}`
    const processes = input.processes ?? (yield* workProcessesByEnvironment)
    const { onOutput } = input

    yield* Effect.addFinalizer(() => processes.reap(id))

    yield* Effect.scoped(
      Effect.gen(function* () {
        const cache = yield* tempDirectoryScoped(fs, { prefix: 'kitman-setup-cache-' })
        const work = { id, repoBinding: { id: 'local', host: undefined } }
        const run = checkRunner(work, processes, undefined, cache, {}, undefined, undefined)(input.checkout)

        yield* installIn(input.checkout, onOutput === undefined ? run : call => run({ ...call, onOutput }), input.setup)
      })
    )
  })

/** A check that could not start, failed with why. */
const unstartedEvidence = (check: RepositoryCheck, reason: string): CheckEvidence & { readonly tests: CheckTests } => ({
  name: check.name,
  command: check.command,
  status: 'failed',
  durationMs: 0,
  outputTail: redactedOutputTail(reason, 2_000),
  tests: checkTests([])
})

const maxCheckFileIds = 51

const maxRanDigests = 100_000

const maxSkippedTests = 10_000

/** A run's failed tests: by their reports' ids, and those only its output names. */
type Failures = { readonly reported: readonly string[]; readonly printed: readonly string[] }

const withStatus = (statuses: TestStatuses, status: 'passed' | 'failed' | 'skipped') =>
  [...statuses].flatMap(([id, is]) => (is === status ? [id] : []))

const failuresOf = (ran: RanCheck): Failures => {
  const reported = withStatus(ran.statuses, 'failed')

  return { reported, printed: printedNotReported(reported, ran.printed) }
}

const hasNone = (failures: Failures) => failures.reported.length === 0 && failures.printed.length === 0

const without = (failures: Failures, taken: Failures): Failures => {
  const reported = new Set(taken.reported)
  const printed = new Set(taken.printed)

  return {
    reported: failures.reported.filter(id => !reported.has(id)),
    printed: failures.printed.filter(name => !printed.has(name))
  }
}

/**
 * Whether the failed `suite` holds test `id`. vitest reports a suite whose setup hook failed by its file and its own
 * name alone, `file > file` for the file's hooks, where each of its tests' ids holds every suite above it.
 */
const holds = (suite: string, id: string) => {
  const at = suite.indexOf(' > ')

  if (at === -1) return false
  const file = suite.slice(0, at)
  const name = suite.slice(at + 3)

  if (!id.startsWith(`${file} > `)) return false
  const path = id.slice(file.length + 3)

  return name === file || path.startsWith(`${name} > `) || path.includes(` > ${name} > `)
}

/**
 * A test's outcome in `statuses`. A suite with no outcome of its own, as vitest reports one only when its setup fails,
 * has its tests': failed, else passed when any ran, else skipped.
 */
const outcomeIn = (statuses: TestStatuses, id: string) => {
  const own = statuses.get(id)

  if (own !== undefined) return own
  const inside = [...statuses].flatMap(([test, is]) => (holds(id, test) ? [is] : []))

  if (inside.length === 0) return undefined

  return inside.includes('failed') ? 'failed' : inside.includes('passed') ? 'passed' : 'skipped'
}

/** The failed suites of a run whose tests it skipped, as vitest reports a suite whose setup hook failed. */
const failedInSetup = (ran: RanCheck) => {
  const skipped = withStatus(ran.statuses, 'skipped')

  return withStatus(ran.statuses, 'failed').filter(suite => skipped.some(id => holds(suite, id)))
}

/**
 * Those of `failures` that `ran` shows passed. A test's report must say so; a test only output named also passes in a
 * passing run that left no report. A test `ran` skipped, or did not run, did not pass.
 */
const passedIn = (ran: RanCheck, failures: Failures): Failures => {
  const passed = withStatus(ran.statuses, 'passed')
  const unmatched = new Set(printedNotReported(passed, failures.printed))
  const passedUnreported = ran.statuses.size === 0 && ran.evidence.status === 'passed'

  return {
    reported: failures.reported.filter(id => outcomeIn(ran.statuses, id) === 'passed'),
    printed: failures.printed.filter(name => passedUnreported || !unmatched.has(name))
  }
}

/** Those of `failures` that `ran` shows failed too. */
const failedIn = (ran: RanCheck, failures: Failures): Failures => {
  const unmatched = new Set(
    printedNotReported([...withStatus(ran.statuses, 'failed'), ...ran.printed], failures.printed)
  )

  return {
    reported: failures.reported.filter(id => outcomeIn(ran.statuses, id) === 'failed'),
    printed: failures.printed.filter(name => !unmatched.has(name))
  }
}

/**
 * Whether a check's head run's failed tests each passed at the baseline; whether the baseline passed, when the head names
 * none or the baseline left no report. Such a failure is only run again, so that run still has to show each test passed.
 */
const passedAtBaseline = (head: RanCheck, baseline: RanCheck) => {
  const failures = failuresOf(head)

  return hasNone(failures) || baseline.evidence.tests.reports === 0
    ? baseline.evidence.status === 'passed'
    : hasNone(without(failures, passedIn(baseline, failures)))
}

/** The tests `again` failed that `first` did not, by report id or by a name of first's output. */
const failedOnlyIn = (again: RanCheck, first: Failures): Failures => {
  const failed = failuresOf(again)
  const printedFirst = (id: string) => printedNotReported([id], first.printed).length < first.printed.length

  return without(
    {
      reported: failed.reported.filter(id => !printedFirst(id)),
      printed: printedNotReported(first.reported, failed.printed)
    },
    first
  )
}

const named = (failures: Failures) => failedTestsOf(failures.reported, failures.printed)

const bothFileIds = (shown: CheckEvidence, other: CheckEvidence) => {
  const fileIds = [...(shown.fileIds ?? []), ...(other.fileIds ?? [])].slice(0, maxCheckFileIds)

  return fileIds.length === 0 ? undefined : { fileIds }
}

const asJudged = (evidence: RanCheck['evidence']): RanCheck['evidence'] => ({
  ...evidence,
  tests: { ...evidence.tests, environmentJudged: true }
})

/** The evidence Kitman holds of a check at the head, as the first run a rerun of its skipped tests is judged with. */
const heldRun = ({ evidence }: KnownEvidence): RanCheck | undefined =>
  evidence?.tests === undefined
    ? undefined
    : {
        evidence: { ...evidence, tests: reportedTests(evidence.tests) },
        statuses: new Map(),
        printed: evidence.tests.failedTests ?? [],
        onPostgres: false
      }

/** `held` with the outcome of each test `again` names, which stored evidence keeps only as digests. */
const withOutcomesOf = (held: RanCheck, again: RanCheck): RanCheck => {
  const { skippedRerun: _settledBefore, ...tests } = held.evidence.tests
  const ran = new Set(tests.ranDigests)
  const failed = new Set(tests.failedTests)

  const ranBefore = [...again.statuses.keys(), ...again.printed].filter(id => ran.has(testDigest(id)))

  return {
    ...held,
    evidence: { ...held.evidence, tests },
    statuses: new Map([
      ...ranBefore.map(id => [id, failed.has(id) ? 'failed' : 'passed'] as const),
      ...tests.skippedTests.map(id => [id, 'skipped'] as const)
    ])
  }
}

const skippedIn = (ran: RanCheck) =>
  ran.statuses.size > 0 ? withStatus(ran.statuses, 'skipped') : ran.evidence.tests.skippedTests

/** What the baseline is asked of a check: all it covers, only the tests the head failed or skipped, or nothing. */
type BaselineAsk = { readonly asks: 'whole' | 'nothing' } | FilesAsk

/** A check asked of only the files that hold some tests. */
type FilesAsk = {
  readonly asks: 'files'
  /** The files that hold those tests in the checkout it runs in; none when each is new. */
  readonly files: readonly string[]
  /** As the evidence names it: its command is a key of its own, as it answers for these files alone. */
  readonly check: SelectedCheck
  readonly runs: string
  /** Whether that run told of each of the tests: by its own outcome, or by its file's others when it is new there. */
  readonly toldBy: (ran: RanCheck) => boolean
}

/** The most a command that names the files takes, well below what a shell accepts as one argument. */
const longestFileList = 64_000

/** Asks the baseline of `tests` alone; undefined when the file of one is unknown, or there are too many. */
const askedOfFiles = (
  check: SelectedCheck,
  tests: readonly string[],
  tracked: { readonly baseline: readonly string[]; readonly head: readonly string[] }
): FilesAsk | undefined => {
  const atBaseline = testFilesAmong(tracked.baseline)
  const atHead = testFilesAmong(tracked.head)
  const found = tests.map(id => ({ id, files: atBaseline(id) }))

  if (found.some(({ id, files }) => files.length === 0 && atHead(id).length === 0)) return undefined
  const files = [...new Set(found.flatMap(test => test.files))].sort()

  if (files.join(' ').length > longestFileList) return undefined
  const digest = testDigest(encodeUnknownJsonStringSync([check.command, check.workingDirectory ?? '.', files]))

  return {
    asks: 'files',
    files,
    check: testFilesCheck(check, digest),
    runs: check.command,
    toldBy: ran => {
      const reported = new Set(
        [...ran.statuses.keys()].flatMap(id => {
          const [file, ...others] = atBaseline(id)

          return file === undefined || others.length > 0 ? [] : [file]
        })
      )

      // An id that can be of several files' tests is told only by its own outcome.
      return found.every(
        test =>
          test.files.length === 0 ||
          ran.statuses.has(test.id) ||
          (test.files.length === 1 && test.files.every(file => reported.has(file)))
      )
    }
  }
}

/** Known evidence as the tests it is of; undefined when it says nothing of them. */
const knownTests = (entry: KnownEvidence | undefined): CheckTests | undefined =>
  entry?.skippedTests === undefined || entry.ranDigests === undefined
    ? undefined
    : {
        reports: 1,
        passed: 0,
        failed: 0,
        skipped: entry.skippedTests.length,
        skippedTests: entry.skippedTests,
        ranDigests: entry.ranDigests
      }

const noTests: CheckTests = { reports: 1, passed: 0, failed: 0, skipped: 0, skippedTests: [], ranDigests: [] }

const boundOrdered = (limit: number, ...groups: readonly (readonly string[])[]) => {
  const kept = new Set<string>()

  for (const group of groups)
    for (const item of [...new Set(group)].sort()) {
      if (kept.size >= limit) return [...kept].sort()
      kept.add(item)
    }

  return [...kept].sort()
}

/**
 * A check judged by its run `again` on a fresh service, on the first run's failed tests in `judging` (all by default)
 * and any baseline-run tests `skipped` on the first run: failed tests `again` shows passed were the environment's, and
 * skipped tests `again` ran are cleared (or recorded in `skippedRerun` when `again` still skips or fails them). Once
 * every failure was the environment's, it passes, unless `again` failed tests the first run did not show passing. A
 * failure that named no test needs `again` to pass, and stands when `judging` is empty. The run shown, and its log
 * first, is `again` whenever `first` passed or any failed test cleared, else the first.
 */
export const afterFreshService = (
  first: RanCheck,
  again: RanCheck,
  judging?: Failures,
  skipped: readonly string[] = []
): RanCheck['evidence'] => {
  const evidence = judgedByBoth(first, again, judging, skipped)
  const { timedOut: _timedOut, ...tests } = evidence.tests

  const timedOut =
    evidence.status === 'failed' &&
    [first, again].every(ran => ran.evidence.status === 'passed' || ran.evidence.tests.timedOut === true)

  return { ...evidence, tests: { ...tests, ...(timedOut ? { timedOut } : undefined) } }
}

const judgedByBoth = (
  first: RanCheck,
  again: RanCheck,
  judging: Failures | undefined,
  skipped: readonly string[]
): RanCheck['evidence'] => {
  const failures = failuresOf(first)
  const judged = judging ?? failures
  const firstPassed = first.evidence.status === 'passed'
  const judgesStatus = firstPassed || judging === undefined || !hasNone(judging)
  const cleared = passedIn(again, judged)
  const remaining = without(failures, cleared)
  const newlyFailed = failedOnlyIn(again, failures)
  const passedBefore = passedIn(first, newlyFailed)
  const charged = without(newlyFailed, passedBefore)
  const againPassed = again.evidence.status === 'passed'
  // A failure left unjudged runs again at a later verify against a baseline where its tests pass.
  const environmentJudged = judgesStatus && hasNone(without(failures, judged))

  const ranFirst = new Set(first.evidence.tests.ranDigests)
  const ranAgain = new Set(again.evidence.tests.ranDigests)
  const againHasReports = again.evidence.tests.reports > 0
  const unreportedAgain = printedNotReported([...again.statuses.keys()], again.printed)

  const failedPrintedInAgain = (id: string) =>
    !again.statuses.has(id) && printedNotReported([id], unreportedAgain).length < unreportedAgain.length

  const failedInAgain = (id: string) => again.statuses.get(id) === 'failed' || failedPrintedInAgain(id)

  const ranInAgain = (id: string) =>
    again.statuses.get(id) === 'passed' || failedInAgain(id) || (againHasReports && ranAgain.has(testDigest(id)))

  const ranInFirst = (id: string) => {
    const outcome = first.statuses.get(id)

    return outcome === 'passed' || outcome === 'failed' || ranFirst.has(testDigest(id))
  }

  const rerunSkipped = againHasReports
    ? [...new Set(skipped.filter(id => !ranInAgain(id) && again.statuses.get(id) === 'skipped'))]
        .sort()
        .slice(0, maxSkippedTests)
    : []

  const rerunFailed = failedTestsOf(skipped.filter(failedInAgain), [])

  const unresolvedMissed = skipped.filter(
    id => !ranInAgain(id) && (!againHasReports || again.statuses.get(id) !== 'skipped')
  )

  const rerunMissed = unresolvedMissed.length > 0

  const skippedRerun =
    rerunSkipped.length === 0 && rerunFailed.length === 0 && !rerunMissed
      ? undefined
      : {
          ...(rerunSkipped.length === 0 ? undefined : { skippedTests: rerunSkipped }),
          ...(rerunFailed.length === 0 ? undefined : { failedTests: rerunFailed }),
          ...(rerunMissed ? { rerunFailed: true } : undefined)
        }

  const firstSkippedAll = skippedIn(first)

  const stillSkippedFromFirst = firstSkippedAll.filter(id => !ranInAgain(id))
  const firstCleared = firstSkippedAll.length - stillSkippedFromFirst.length
  const ranSkippedDigests = skipped.flatMap(id => (ranInAgain(id) ? [testDigest(id)] : []))

  const extraJunitPassed =
    again.statuses.size > 0
      ? [...again.statuses].filter(([id, status]) => status === 'passed' && !ranInFirst(id)).length
      : againHasReports
        ? firstSkippedAll.filter(id => ranAgain.has(testDigest(id))).length
        : 0

  const extraJunitFailed =
    again.statuses.size > 0
      ? [...again.statuses].filter(([id, status]) => status === 'failed' && !ranInFirst(id)).length
      : 0

  const extraPrintedFailed = unreportedAgain.length === 0 ? 0 : firstSkippedAll.filter(failedPrintedInAgain).length

  const recovered = firstPassed
    ? hasNone(charged)
    : judgesStatus &&
      hasNone(remaining) &&
      hasNone(charged) &&
      (againPassed || (!hasNone(failures) && !hasNone(newlyFailed)))

  if (!firstPassed && !recovered && hasNone(cleared)) {
    const base = environmentJudged ? asJudged(first.evidence) : first.evidence

    if (skipped.length === 0)
      return {
        ...base,
        ...bothFileIds(first.evidence, again.evidence)
      }

    const firstSkipped = boundOrdered(maxSkippedTests, rerunSkipped, unresolvedMissed, stillSkippedFromFirst)
    const firstSkippedCount = Math.max(firstSkipped.length, base.tests.skipped - firstCleared)

    const mergedFailed = named({
      reported: [...failures.reported, ...charged.reported],
      printed: [...failures.printed, ...charged.printed]
    })

    return {
      ...base,
      ...bothFileIds(first.evidence, again.evidence),
      tests: {
        ...base.tests,
        passed: base.tests.passed + extraJunitPassed,
        failed: base.tests.failed + extraJunitFailed + extraPrintedFailed,
        skipped: firstSkippedCount,
        skippedTests: firstSkipped,
        ranDigests: boundOrdered(maxRanDigests, ranSkippedDigests, [
          ...base.tests.ranDigests,
          ...again.evidence.tests.ranDigests
        ]),
        ...(mergedFailed.length === 0 ? undefined : { failedTests: mergedFailed }),
        ...(skippedRerun === undefined ? undefined : { skippedRerun })
      }
    }
  }

  // A rerun added only to recheck skipped tests that exited without naming any failed test keeps the passing first run.
  const keepFirst = firstPassed && recovered && (!againHasReports || (!againPassed && hasNone(newlyFailed)))

  const { failedTests: _failedAgain, ...againTests } = again.evidence.tests
  const { failedTests: _failedFirst, ...firstTests } = first.evidence.tests
  const useFirstBase = keepFirst || !againHasReports
  const testsBase = useFirstBase ? firstTests : againTests

  const againSkippedAll = againHasReports
    ? again.statuses.size > 0
      ? withStatus(again.statuses, 'skipped')
      : againTests.skippedTests
    : []

  const stillSkippedFromAgain = againHasReports ? againSkippedAll.filter(id => !ranInFirst(id)) : []
  const againCleared = againSkippedAll.length - stillSkippedFromAgain.length

  const allSkippedUnion = useFirstBase
    ? []
    : [...new Set([...stillSkippedFromAgain, ...stillSkippedFromFirst, ...rerunSkipped, ...unresolvedMissed])]

  const skippedTests = useFirstBase
    ? boundOrdered(maxSkippedTests, rerunSkipped, unresolvedMissed, stillSkippedFromFirst)
    : boundOrdered(maxSkippedTests, rerunSkipped, unresolvedMissed, allSkippedUnion)

  const skippedCount = useFirstBase
    ? Math.max(skippedTests.length, first.evidence.tests.skipped - firstCleared)
    : Math.max(
        allSkippedUnion.length,
        againTests.skipped - againCleared + (allSkippedUnion.length - stillSkippedFromAgain.length)
      )

  const extraPassedFromFirst =
    !useFirstBase && first.statuses.size > 0
      ? [...first.statuses].filter(([id, status]) => status === 'passed' && !ranInAgain(id)).length
      : 0

  const passedCount = useFirstBase ? firstTests.passed + extraJunitPassed : againTests.passed + extraPassedFromFirst

  const failedCount = useFirstBase
    ? firstTests.failed + extraJunitFailed + extraPrintedFailed
    : againTests.failed + extraPrintedFailed

  const failedTests = recovered
    ? []
    : named({
        reported: [...remaining.reported, ...charged.reported],
        printed: [...remaining.printed, ...charged.printed]
      })

  const clearedNames = named(cleared)
  const retryFailedTests = named(passedBefore)
  const { exitCode: _exitCode, ...shownEvidence } = keepFirst ? first.evidence : again.evidence
  const shownExitCode = keepFirst ? first.evidence.exitCode : again.evidence.exitCode
  const includeEnvironmentFailure = !firstPassed || retryFailedTests.length > 0

  return {
    ...shownEvidence,
    status: recovered ? 'passed' : 'failed',
    ...(shownExitCode === undefined || (!keepFirst && recovered && !againPassed)
      ? undefined
      : { exitCode: shownExitCode }),
    durationMs: first.evidence.durationMs + again.evidence.durationMs,
    ...bothFileIds(keepFirst ? first.evidence : again.evidence, keepFirst ? again.evidence : first.evidence),
    tests: {
      ...testsBase,
      passed: passedCount,
      failed: failedCount,
      skipped: skippedCount,
      skippedTests,
      ranDigests: boundOrdered(maxRanDigests, ranSkippedDigests, [
        ...againTests.ranDigests,
        ...first.evidence.tests.ranDigests
      ]),
      ...(failedTests.length === 0 ? undefined : { failedTests }),
      ...(includeEnvironmentFailure
        ? {
            environmentFailure: {
              ...(clearedNames.length === 0 ? undefined : { failedTests: clearedNames }),
              ...(first.evidence.exitCode === undefined ? undefined : { exitCode: first.evidence.exitCode }),
              outputTail: first.evidence.outputTail,
              ...(retryFailedTests.length === 0 ? undefined : { retryFailedTests })
            }
          }
        : undefined),
      ...(skippedRerun === undefined ? undefined : { skippedRerun }),
      ...(environmentJudged && (!firstPassed || !recovered) ? { environmentJudged } : undefined)
    }
  }
}

/**
 * A filtered check's evidence once its file ran without its title filter for `newSkipped` (new tests it skipped that
 * no other check at the head reported on). Only outcomes for `newSkipped` are applied: passing ones move to
 * `ranDigests`, failing ones fail the check with them named in `failedTests` (never in `skippedRerun.failedTests`,
 * which is only for baseline-run tests), and ones still skipped stay in `skippedTests` and are noted in
 * `skippedRerun.skippedTests` so a later verify of the held evidence does not run them again.
 */
const withNewSkippedRerun = (first: RanCheck, again: RanCheck, newSkipped: readonly string[]): RanCheck['evidence'] => {
  const ranAgain = new Set(again.evidence.tests.ranDigests)
  const againHasReports = again.evidence.tests.reports > 0
  const unreportedAgain = printedNotReported([...again.statuses.keys()], again.printed)

  const failedPrintedInAgain = (id: string) =>
    !again.statuses.has(id) && printedNotReported([id], unreportedAgain).length < unreportedAgain.length

  const failedInAgain = (id: string) => again.statuses.get(id) === 'failed' || failedPrintedInAgain(id)

  const ranInAgain = (id: string) =>
    again.statuses.get(id) === 'passed' || failedInAgain(id) || (againHasReports && ranAgain.has(testDigest(id)))

  const newlyPassed = newSkipped.filter(id => ranInAgain(id) && !failedInAgain(id))
  const newlyFailed = newSkipped.filter(failedInAgain)

  const stillSkipped = againHasReports
    ? newSkipped.filter(id => !ranInAgain(id) && again.statuses.get(id) === 'skipped')
    : []

  const cleared = new Set([...newlyPassed, ...newlyFailed])
  const clearedDigests = [...newlyPassed, ...newlyFailed].map(testDigest)
  const firstTests = first.evidence.tests
  const firstSkippedAll = skippedIn(first)
  const remainingSkipped = firstSkippedAll.filter(id => !cleared.has(id))
  const skippedTests = boundOrdered(maxSkippedTests, remainingSkipped)

  const skippedCount = Math.max(
    skippedTests.length,
    firstTests.skipped - (firstSkippedAll.length - remainingSkipped.length)
  )

  const firstPassed = first.evidence.status === 'passed'
  const showAgain = firstPassed && newlyFailed.length > 0

  const mergedFailed =
    newlyFailed.length === 0
      ? firstTests.failedTests
      : failedTestsOf([...(firstTests.failedTests ?? []), ...newlyFailed], [])

  const skippedRerun =
    stillSkipped.length === 0
      ? firstTests.skippedRerun
      : {
          ...firstTests.skippedRerun,
          skippedTests: boundOrdered(maxSkippedTests, firstTests.skippedRerun?.skippedTests ?? [], stillSkipped)
        }

  const exitCode = showAgain ? (again.evidence.exitCode ?? 1) : first.evidence.exitCode

  return {
    ...first.evidence,
    status: newlyFailed.length > 0 ? 'failed' : first.evidence.status,
    ...(exitCode === undefined ? undefined : { exitCode }),
    durationMs: first.evidence.durationMs + again.evidence.durationMs,
    outputTail: showAgain ? again.evidence.outputTail : first.evidence.outputTail,
    ...bothFileIds(showAgain ? again.evidence : first.evidence, showAgain ? first.evidence : again.evidence),
    tests: {
      ...firstTests,
      passed: firstTests.passed + newlyPassed.length,
      failed: firstTests.failed + newlyFailed.length,
      skipped: skippedCount,
      skippedTests,
      ranDigests: boundOrdered(maxRanDigests, clearedDigests, firstTests.ranDigests),
      ...(mergedFailed === undefined || mergedFailed.length === 0 ? undefined : { failedTests: mergedFailed }),
      ...(skippedRerun === undefined ? undefined : { skippedRerun })
    }
  }
}

const timesMarker = '__kitman_times__'

const rssMarker = '__kitman_peak_rss_kb__'

const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`

/**
 * One sample: the command, then the shell's `times`, whose second line is its children's CPU time. Where the Runner
 * has a `time` program (GNU's or busybox's), the command runs under it and its peak resident memory follows.
 */
const sampleCommand = (command: string) =>
  [
    `rss=$(mktemp)`,
    // A shell keyword (bash's) is no path, so a shell without the program runs the command as it is.
    't=$(command -v time)',
    `if [ -x "$t" ]; then "$t" -f '%M' -o "$rss" sh -c ${quoted(command)}; else (\n${command}\n); fi`,
    'status=$?',
    `printf '\\n${timesMarker}\\n'`,
    'times',
    `if [ -s "$rss" ]; then printf '${rssMarker} '; tail -n 1 "$rss"; fi`,
    'rm -f "$rss"',
    'exit $status'
  ].join('\n')

const seconds = (text: string) =>
  [...text.matchAll(/(\d+)m([\d.]+)s/g)].reduce(
    (sum, [, minutes, rest]) => sum + Number(minutes) * 60 + Number(rest),
    0
  )

/**
 * A sample's numbers: its CPU time from `times`, its peak memory where a `time` program gave it, and those of a JSON
 * object its last output line prints.
 */
export const sampleMetrics = (output: string): typeof MeasureSample.Type => {
  const marker = output.lastIndexOf(timesMarker)
  const printed = (marker === -1 ? output : output.slice(0, marker)).trimEnd().split('\n').at(-1) ?? ''
  const after = marker === -1 ? undefined : output.slice(marker + timesMarker.length).trim()
  const children = after?.split('\n')[1]
  const peak = after?.match(new RegExp(`${rssMarker} (\\d+)`))?.[1]

  const decoded = Option.getOrUndefined(Schema.decodeOption(Schema.fromJsonString(MeasureSample))(printed.trim()))

  // The host measures these itself; a benchmark that prints them never replaces them.
  const { wall_ms: _wall, cpu_ms: _cpu, peak_rss_kb: _peak, ...printedMetrics } = decoded ?? {}

  return {
    ...printedMetrics,
    ...(children === undefined ? undefined : { cpu_ms: Math.round(seconds(children) * 1000) }),
    ...(peak === undefined ? undefined : { peak_rss_kb: Number(peak) })
  }
}

/**
 * Benchmarks the verification's revision against the measure's base: the install and the prepare command once in each
 * checkout, then warmup and samples alternating which side goes first, with the base measured against itself too when
 * calibrating. Every sample reports `wall_ms` and `cpu_ms`; a sample that exits non-zero fails the measurement.
 */
const measureRevisions = <E, R>(
  work: VerificationWorkUnit,
  measure: MeasureSpec,
  checkouts: ReturnType<typeof runCheckouts>,
  /** A warm base holds what an install left on this machine. */
  seed: boolean,
  /** Where both revisions run, given the checkout of each. */
  place: (checkouts: readonly [string, string]) => Effect.Effect<
    {
      readonly environment: CheckEnvironment | undefined
      readonly runIn: (checkout: string) => (call: CheckCall) => Effect.Effect<ProcessResult, E, R>
    },
    E,
    R | Scope.Scope
  >
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const filesDir = yield* tempDirectoryScoped(fs, { prefix: 'kitman-measure-files-' })

    const head = yield* checkouts.checkout(
      { runId: work.runId, id: work.id, baseRevision: work.revision },
      work.repoBinding,
      undefined,
      { seed }
    )

    const base = yield* checkouts.checkout(
      { runId: work.runId, id: `${work.id}-base`, baseRevision: measure.base },
      work.repoBinding,
      undefined,
      { seed, removeOnClose: true }
    )

    const { environment, runIn } = yield* place([base, head])

    const call = (checkout: string, command: string) =>
      runIn(checkout)({ command, cwd: path.join(checkout, measure.plan.workingDirectory ?? '.'), filesDir })

    // The measure's base gives both sides its setup command.
    const setup = yield* setupCommand(yield* readRepositoryProfile(base, work.repoBinding.pathPrefix))

    yield* decidedWithoutSnapshot(
      environment,
      Effect.gen(function* () {
        for (const checkout of [base, head]) {
          yield* setUp(checkout, runIn(checkout), setup, directoriesOf([measure.plan]), environment)

          if (measure.plan.prepare === undefined) continue
          const prepared = yield* call(checkout, measure.plan.prepare)

          if (prepared.exitCode !== 0)
            return yield* new PrepareFailed({ output: redactedOutputTail(prepared.output, 2_000) })
        }
      })
    )

    const taken = {
      base: Array.of<typeof MeasureSample.Type>(),
      head: Array.of<typeof MeasureSample.Type>(),
      baseAgain: Array.of<typeof MeasureSample.Type>()
    }

    const warmup = measure.plan.warmup ?? 0

    for (let round = 0; round < warmup + measure.samples; round++) {
      const sides = [
        ...(round % 2 === 0 ? (['base', 'head'] as const) : (['head', 'base'] as const)),
        ...(measure.calibrate ? (['baseAgain'] as const) : [])
      ]

      for (const side of sides) {
        const startedAt = yield* Clock.currentTimeMillis
        const ran = yield* call(side === 'head' ? head : base, sampleCommand(measure.plan.command))
        const wall = (yield* Clock.currentTimeMillis) - startedAt

        if (ran.exitCode !== 0)
          return {
            failed: `A ${side === 'head' ? 'head' : 'base'} sample failed: ${redactedOutputTail(ran.output, 2_000)}`
          } as const

        if (round >= warmup) taken[side].push({ ...sampleMetrics(ran.output), wall_ms: wall })
      }
    }

    return {
      measured: {
        head: { revision: work.revision, tree: yield* treeOf(head), checks: [] },
        measurement: {
          base: taken.base,
          head: taken.head,
          ...(measure.calibrate ? { baseAgain: taken.baseAgain } : undefined)
        }
      }
    } as const
  })

/**
 * Makes `worktree` a repository of its own, at its revision, with `origin/HEAD` on `targetBranch`: gitlab-ci-local
 * copies a checkout's `.git` into each job's container, where a worktree's link to the Runner's clone leads nowhere.
 * It copies the clone's objects rather than linking them, as the check may write to its checkout.
 */
const ownRepository = (worktree: string, clone: string, targetBranch: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    // Beside the worktree, as a rename cannot cross filesystems.
    const scratch = yield* tempDirectoryScoped(fs, {
      directory: path.dirname(worktree),
      prefix: 'kitman-check-git-'
    })

    const gitDir = path.join(scratch, 'git')
    const git = gitIn(gitDir)
    const revision = (yield* gitAt(worktree)('rev-parse', 'HEAD')).trim()
    // The stored URL: `remote get-url` applies the host's `insteadOf` rewrites, which may hold a credential.
    const originUrl = (yield* gitIn(clone)('config', '--get', 'remote.origin.url')).trim()

    yield* gitAlone('clone', '--quiet', '--bare', '--no-hardlinks', clone, gitDir)
    yield* git('fetch', '--quiet', clone, '+refs/remotes/origin/*:refs/remotes/origin/*')
    yield* git('remote', 'set-url', 'origin', originUrl)
    yield* git('symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${targetBranch}`)
    yield* git('update-ref', '--no-deref', 'HEAD', revision)
    yield* git.with({ workTree: worktree })('reset', '--quiet')
    yield* git('config', 'core.bare', 'false')
    yield* fs.remove(path.join(worktree, '.git'))
    yield* fs.rename(gitDir, path.join(worktree, '.git'))
  }).pipe(Effect.scoped)

/** The commit each revision names in a checkout of the verification's revision, or the first that names none. */
const resolveRevisions = (
  work: VerificationWorkUnit,
  revisions: readonly string[],
  checkouts: ReturnType<typeof runCheckouts>
) =>
  Effect.gen(function* () {
    const checkout = yield* checkouts.checkout(
      { runId: work.runId, id: work.id, baseRevision: work.revision },
      work.repoBinding,
      undefined,
      { seed: false, removeOnClose: true }
    )

    const commits: string[] = []

    for (const revision of revisions) {
      const commit = yield* Effect.exit(
        gitAt(checkout)('rev-parse', '--verify', '--quiet', '--end-of-options', `${revision}^{commit}`)
      )

      if (Exit.isFailure(commit)) {
        const unresolved: WorkUnitOutcome = {
          status: 'failed',
          failureSummary: `\`${revision}\` names no commit in ${work.repoBinding.id}'s clone`
        }

        return unresolved
      }

      commits.push(commit.value.trim())
    }

    const resolved: WorkUnitOutcome = {
      status: 'completed',
      evidence: {
        head: {
          revision: (yield* gitAt(checkout)('rev-parse', 'HEAD')).trim(),
          tree: yield* treeOf(checkout),
          checks: []
        },
        resolved: { commits }
      }
    }

    return resolved
  })

/**
 * The Run's checkout with every tag on origin fetched, as a fetch follows only some, and none that is not on origin: one
 * deleted there, or made in a worktree of the shared clone, is pruned. `completed` reports `evidence` with its head.
 */
const checkoutWithTags = (work: VerificationWorkUnit, checkouts: ReturnType<typeof runCheckouts>) =>
  Effect.gen(function* () {
    const checkout = yield* checkouts.checkout(
      { runId: work.runId, id: work.id, baseRevision: work.revision },
      work.repoBinding,
      undefined,
      { seed: false, removeOnClose: true }
    )

    const access = yield* checkouts.transferAccess(work.repoBinding, 'fetch')

    yield* gitFetch(gitAt(checkout), access, ['--force', '--prune', 'origin', '+refs/tags/*:refs/tags/*'], {
      timeout: '5 minutes'
    })

    const completed = (evidence: Omit<VerificationEvidence, 'head'>) =>
      Effect.gen(function* () {
        const outcome: WorkUnitOutcome = {
          status: 'completed',
          evidence: {
            head: {
              revision: (yield* gitAt(checkout)('rev-parse', 'HEAD')).trim(),
              tree: yield* treeOf(checkout),
              checks: []
            },
            ...evidence
          }
        }

        return outcome
      })

    return { checkout, completed }
  })

/** What the repository's tags say of the revision. */
const readVersions = (work: VerificationWorkUnit, spec: VersionsSpec, checkouts: ReturnType<typeof runCheckouts>) =>
  Effect.gen(function* () {
    const { checkout, completed } = yield* checkoutWithTags(work, checkouts)

    const read = yield* Effect.exit(readTagVersions(checkout, { ...spec, revision: spec.revision ?? work.revision }))

    if (Exit.isFailure(read)) {
      const unread: WorkUnitOutcome = {
        status: 'failed',
        failureSummary: `\`${spec.revision ?? work.revision}\` names no commit in ${work.repoBinding.id}'s clone, or its tags could not be read`
      }

      return unread
    }

    return yield* completed({ versions: read.value })
  })

/** What `spec.base` and `spec.head` each have that the other lacks, so each may be a tag. */
const compareRevisions = (work: VerificationWorkUnit, spec: CompareSpec, checkouts: ReturnType<typeof runCheckouts>) =>
  Effect.gen(function* () {
    const { checkout, completed } = yield* checkoutWithTags(work, checkouts)

    const read = yield* readCommitHistory(checkout, spec).pipe(
      Effect.map(history => ({ history })),
      Effect.catchTag('HistoryUnread', error => Effect.succeed({ unread: error.message }))
    )

    if ('unread' in read) {
      const unread: WorkUnitOutcome = {
        status: 'failed',
        failureSummary: `Cannot compare \`${spec.base}\` with \`${spec.head}\` in ${work.repoBinding.id}'s clone: ${read.unread}`
      }

      return unread
    }

    return yield* completed({ history: read.history })
  })

/**
 * The Surfaces the repository declares at the Run's base branch head, which of those named a change touches, or which
 * of the files named it deletes.
 */
const readSurfacesOf = (work: VerificationWorkUnit, spec: SurfacesSpec, checkouts: ReturnType<typeof runCheckouts>) =>
  Effect.gen(function* () {
    if (spec.kind === 'describe') {
      const { surfaces, tree } = yield* surfacesAtBase(work, checkouts)

      const described: WorkUnitOutcome = {
        status: 'completed',
        evidence: { head: { revision: surfaces.baseCommit, tree, checks: [] }, surfaces }
      }

      return described
    }

    const { checkout, completed } = yield* checkoutWithTags(work, checkouts)

    for (const commit of [spec.from, spec.to]) yield* checkouts.hold(work.repoBinding, commit)

    if (spec.kind === 'deleted') {
      const deleted = new Set(yield* deletedFilesBetween(gitAt(checkout), spec.from, spec.to))

      return yield* completed({ surfaces: { kind: 'deleted', files: spec.files.filter(file => deleted.has(file)) } })
    }

    const changed = yield* changedFilesBetween(gitAt(checkout), spec.from, spec.to)

    return yield* completed({
      surfaces: {
        kind: 'changed',
        surfaces: spec.surfaces.filter(({ paths }) => matchesAnyPath(changed, paths)).map(({ name }) => name)
      }
    })
  }).pipe(
    Effect.catchTag('RepositoryConfigInvalid', error =>
      Effect.succeed<WorkUnitOutcome>({ status: 'failed', failureSummary: error.message })
    )
  )

/** What `spec.head` changed of the Repository Profile since it left `spec.base`. */
const profileChanged = (
  work: VerificationWorkUnit,
  spec: ProfileChangeSpec,
  checkouts: ReturnType<typeof runCheckouts>
) =>
  Effect.gen(function* () {
    const checkout = yield* checkouts.checkout(
      { runId: work.runId, id: work.id, baseRevision: work.revision },
      work.repoBinding,
      undefined,
      { seed: false, removeOnClose: true }
    )

    const read: WorkUnitOutcome = {
      status: 'completed',
      evidence: {
        head: {
          revision: (yield* gitAt(checkout)('rev-parse', 'HEAD')).trim(),
          tree: yield* treeOf(checkout),
          checks: []
        },
        profileChange: yield* readProfileChange(work, spec, checkout, checkouts)
      }
    }

    return read
  }).pipe(
    Effect.catchTag('ProfileChangeUnread', ({ message }) => {
      const unread: WorkUnitOutcome = { status: 'failed', failureSummary: message }

      return Effect.succeed(unread)
    })
  )

/** How often a tag's `extends` entry is fetched before its config counts as one that does not evaluate. */
const tagExtendsTries = 3

/** The commit the release tag names and the platforms its own Repository Profile builds, or why that does not evaluate. */
const readTagBuild = (work: VerificationWorkUnit, tag: string, checkouts: RunCheckouts) =>
  Effect.gen(function* () {
    const { checkout, completed } = yield* checkoutWithTags(work, checkouts)
    const git = gitAt(checkout)
    const ref = `refs/tags/${tag}`
    // Compared whole, as git also reads the name as a pattern, and `v1.0.0~1` as another commit.
    const named = (yield* git('for-each-ref', '--format=%(refname)', ref)).split('\n').includes(ref)

    const commit = named
      ? yield* Effect.option(git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`))
      : Option.none()

    if (Option.isNone(commit))
      return {
        status: 'failed',
        failureSummary: named
          ? `The tag \`${tag}\` names no commit in ${work.repoBinding.id}'s clone`
          : `There is no tag \`${tag}\` in ${work.repoBinding.id}'s clone`
      } satisfies WorkUnitOutcome

    const tagCommit = commit.value.trim()

    const built = yield* profileAtHeadOf(work, checkouts, tag, tagCommit).pipe(
      Effect.provideService(ExtendsFetchTries, tagExtendsTries),
      Effect.map(({ read }) => ({ platforms: profileImageBuild(read)?.platforms ?? [] })),
      Effect.catchTag('RepositoryConfigInvalid', error =>
        Effect.succeed({ platforms: [], configError: redactCredentials(error.message).slice(0, configErrorLimit) })
      )
    )

    return yield* completed({ tagBuild: { ...built, tagCommit } })
  })

/** A verification given back while a person is asked about its push: Kitman offers it again once they answer. */
export type HeldBack = { readonly status: 'deferred' } & {
  readonly [Field in Exclude<keyof WorkUnitOutcome, 'status'>]?: never
}

/**
 * Records in Kitman where the commit of a finished command or train is kept, with what it reports once pushed, and asks a
 * person about the push the forge refused.
 */
export type HoldRefusedPush = (
  work: VerificationWorkUnit,
  held: HeldVerification & RefusedPush & { readonly commit: string }
) => Effect.Effect<void, Error>

/** Keeps the worktree's HEAD, whose push the forge refused for a workflow file, and gives the verification back. */
const holdPush = (
  work: VerificationWorkUnit,
  worktree: string,
  refused: WorkflowPushRefused,
  evidence: VerificationEvidence,
  base: BundledSince['base'],
  checkouts: RunCheckouts,
  holdRefusedPush: HoldRefusedPush | undefined
) =>
  holdRefusedWork({
    worktree,
    work,
    refused,
    pushAccess: checkouts.transferAccess(work.repoBinding, 'push'),
    bundle: { since: targetHead(work), base },
    record:
      holdRefusedPush === undefined
        ? undefined
        : kept => holdRefusedPush(work, { ...kept, file: refused.file, missing: refused.missing, evidence })
  }).pipe(
    Effect.map((failureSummary): WorkUnitOutcome | HeldBack =>
      failureSummary === undefined ? { status: 'deferred' } : { status: 'failed', failureSummary }
    )
  )

/** Pushes the train the checkout is at as its branch, which is Kitman's alone, and reports it. */
const deliverTrain = (
  work: VerificationWorkUnit,
  spec: TrainSpec,
  checkout: string,
  evidence: VerificationEvidence,
  checkouts: RunCheckouts,
  holdRefusedPush: HoldRefusedPush | undefined
) =>
  Effect.gen(function* () {
    yield* replaceBranch(checkout, spec.branch, yield* checkouts.transferAccess(work.repoBinding, 'push'))

    const built: WorkUnitOutcome | HeldBack = { status: 'completed', evidence }

    return built
  }).pipe(
    Effect.catchTag('WorkflowPushRefused', refused =>
      holdPush(work, checkout, refused, evidence, `origin/${spec.target}`, checkouts, holdRefusedPush)
    )
  )

/**
 * Merges the train's heads onto its target's head and pushes them as its branch, in a detached checkout of the target.
 * A head another branch no longer holds is asked of origin by its SHA, which GitHub and GitLab serve.
 */
const buildTrain = (
  work: VerificationWorkUnit,
  spec: TrainSpec,
  checkouts: RunCheckouts,
  holdRefusedPush: HoldRefusedPush | undefined
) =>
  Effect.gen(function* () {
    const checkout = yield* checkouts.checkout(
      { runId: work.runId, id: work.id, baseRevision: `origin/${spec.target}` },
      work.repoBinding,
      undefined,
      { seed: false, removeOnClose: true }
    )

    const git = gitAt(checkout)
    const at = Effect.map(git('rev-parse', 'HEAD'), revision => revision.trim())

    const succeeds = (effect: Effect.Effect<unknown, Error, ChildProcessSpawner.ChildProcessSpawner>) =>
      Effect.map(Effect.exit(effect), Exit.isSuccess)

    const target = yield* at
    const cars: Train['cars'][number][] = []
    const left: Train['left'][number][] = []

    for (const head of spec.heads) {
      const present =
        (yield* succeeds(git('cat-file', '-e', `${head}^{commit}`))) ||
        (yield* transferred(
          Effect.flatMap(checkouts.transferAccess(work.repoBinding, 'fetch'), access =>
            withForgeAccess(access, env => git.with({ env, timeout: '5 minutes' })('fetch', '--quiet', 'origin', head))
          )
        ))

      if (!present) {
        left.push({ head, reason: 'missing' })
        continue
      }

      const merged = yield* mergeInto(checkout, head, {
        message: `Merge ${head} onto ${spec.target} for its train`,
        noFastForward: true
      })

      if (merged.status !== 'conflicts') {
        cars.push({ head, revision: yield* at })
        continue
      }

      const files = yield* unmergedPaths(git)

      yield* git('reset', '--hard', '--quiet', 'HEAD')
      left.push({ head, reason: 'conflicts', files: files.slice(0, 100) })
    }

    const revision = yield* at

    const evidence: VerificationEvidence = {
      head: { revision, tree: yield* treeOf(checkout), checks: [] },
      train: { target, revision, cars, left }
    }

    const unmoved: WorkUnitOutcome = { status: 'completed', evidence }

    return cars.length === 0 ? unmoved : yield* deliverTrain(work, spec, checkout, evidence, checkouts, holdRefusedPush)
  })

const redactionMarker = '[REDACTED:secret]'

const longestFirst = (values: readonly string[]) =>
  values.filter(value => value.length > 0).sort((left, right) => right.length - left.length)

const replacingSecrets = (values: readonly string[]) => {
  const ordered = longestFirst(values)

  return (text: string) => ordered.reduce((redacted, value) => redacted.replaceAll(value, redactionMarker), text)
}

/** `text` with each of the Run's Secret `values` and any credentials replaced. */
export const redactedWith = (values: readonly string[]) => {
  const replaced = replacingSecrets(values)

  return (text: string) => redactCredentials(replaced(text))
}

/**
 * A text stream with each Secret value replaced, one split across chunks or lines too: each chunk's end is held back
 * until it is too short to start a value.
 */
export const redactingSecrets = (values: readonly string[]) => {
  const replaced = replacingSecrets(values)
  const held = Math.max(0, (longestFirst(values)[0]?.length ?? 0) - 1)

  return <E, R>(stream: Stream.Stream<string, E, R>) =>
    stream.pipe(
      Stream.mapAccum(
        () => '',
        (carry: string, chunk: string) => {
          const text = replaced(carry + chunk)
          const cut = Math.max(0, text.length - held)

          return [text.slice(cut), cut === 0 ? [] : [text.slice(0, cut)]] as const
        },
        { onHalt: carry => (carry === '' ? [] : [carry]) }
      )
    )
}

/**
 * The command line with each argument appended as a quoted variable, which the shell expands to exactly one
 * argument and never parses: a space, `;` or `$(...)` in an argument stays in it.
 */
export const commandScript = (command: string, args: readonly string[]) => ({
  script: [command, ...args.map((_, index) => `"$KITMAN_COMMAND_ARG_${index + 1}"`)].join(' '),
  env: Object.fromEntries(args.map((arg, index) => [`KITMAN_COMMAND_ARG_${index + 1}`, arg]))
})

/** Why a base sync's `after-merge` command could not run. */
export class AfterMergeUnrun extends Data.TaggedError('AfterMergeUnrun')<{ readonly message: string }> {}

/** The files in `worktree` that git neither tracks nor ignores; a repository nested in it is one, its name ending in `/`. */
const untrackedFiles = (worktree: string) =>
  Effect.map(gitAt(worktree)('ls-files', '-z', '--others', '--exclude-standard'), listed =>
    listed.split('\0').filter(Boolean)
  )

/** Removes untracked files with git, which does not follow a link a sandboxed command put in their path. */
const removeUntracked = (worktree: string, files: readonly string[]) =>
  Effect.forEach(
    Arr.chunksOf(files, 200),
    some =>
      gitAt(worktree)(
        'clean',
        '--force',
        '--force',
        '-d',
        '--quiet',
        '--',
        ...some.map(file => `:(literal,top)${file}`)
      ),
    { discard: true }
  )

/** What an Environment for `after-merge` may have of the machine's memory. */
type AfterMergeMemory = {
  /** What Kitman expects it to need for a repository; undefined while it does not say. */
  readonly expectedMemoryMib: (repoBindingId: string) => Effect.Effect<number | undefined>
  readonly machineMemoryBytes: number
}

/** An `after-merge` command that runs out of memory this many times counts as failed. */
const afterMergeOutOfMemoryLimit = 3

/**
 * Runs a base sync's `after-merge` command in its agent Step's worktree, in the sandbox and network a check gets, after
 * preparing it with the target's `setup` command or its own devcontainer or lockfiles, as `verify` does. Tracked files
 * the install changed are put back before the command, and what else it left that git does not ignore is removed after,
 * so the push commits only what the command changed. A shared Runner without a sandbox refuses it, as it refuses checks.
 * In an Environment all of that happens to a copy of the worktree, which gets only what a command that exits 0 changed. One
 * that runs out of memory there runs again in another with more, as far as this machine has it.
 */
export const afterMergeRunner =
  (
    chosen: VerificationSandbox | EnvironmentSandbox | undefined,
    threadBudget?: number,
    hostDocker?: HostDocker,
    budget?: VerificationBudget,
    systemdScope?: VerificationSystemdOptions,
    processes?: WorkProcesses,
    followHosts?: FollowNetworkHosts,
    memory?: AfterMergeMemory
  ): AfterMergeRun =>
  (work, repositoryNetwork, worktree, command, args, setup) => {
    const { repoBinding } = work

    if (repoBinding === undefined) return new AfterMergeUnrun({ message: 'The Step has no repository' })

    const inEnvironment = vmOf(chosen)

    const ranWith = (budget: VerificationBudget | undefined, ranOut: boolean) =>
      Effect.gen(function* () {
        const sandbox = inEnvironment === undefined ? outsideEnvironment(chosen) : undefined

        if (sandbox !== undefined && sandbox.backend === undefined)
          return yield* new AfterMergeUnrun({ message: 'A shared Runner runs commands only in `srt` or `docker`.' })

        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const cache = yield* tempDirectoryScoped(fs, { prefix: 'kitman-after-merge-cache-' })
        const filesDir = yield* tempDirectoryScoped(fs, { prefix: 'kitman-after-merge-files-' })
        const inherited = yield* inheritedEnvironment(srtInheritedEnv)

        const { hosts, privateHosts } = withHosts(work, repositoryNetwork)

        const sandboxedWork = {
          id: work.id,
          runId: work.runId,
          repoBinding,
          ...(work.storageOrigin === undefined ? undefined : { storageOrigin: work.storageOrigin }),
          ...(hosts === undefined ? undefined : { hosts }),
          ...(privateHosts === undefined ? undefined : { privateHosts }),
          ...(work.blockedHosts === undefined ? undefined : { blockedHosts: work.blockedHosts })
        }

        const wanted =
          inEnvironment === undefined
            ? undefined
            : yield* wantedWithRoom(
                inEnvironment,
                { kind: 'after_merge', workUnitId: work.id, repoBindingId: repoBinding.id },
                ranOut && budget !== undefined ? environmentMemoryMibOf(budget) : undefined
              )

        const opened =
          inEnvironment === undefined
            ? undefined
            : yield* openEnvironment(
                inEnvironment,
                'after_merge',
                { ...work, repoBinding },
                repositoryNetwork,
                followHosts,
                budget,
                {
                  clone: (yield* gitAt(worktree)('rev-parse', '--path-format=absolute', '--git-common-dir')).trim(),
                  worktrees: [worktree],
                  branches: [
                    repoBinding.defaultTargetBranch,
                    ...(work.mergeTarget === undefined ? [] : [work.mergeTarget])
                  ]
                },
                { onStarted: wanted?.started }
              )

        const run = checkRunner(
          sandboxedWork,
          processes ?? (yield* workProcessesByEnvironment),
          opened ?? sandbox,
          cache,
          inherited,
          threadBudget,
          hostDocker,
          budget,
          systemdScope
        )(worktree)

        const { script, env } = commandScript(command.command, args)

        const afterMerge = run({
          command: script,
          cwd: path.join(worktree, command.workingDirectory ?? '.'),
          filesDir,
          env,
          timeout: Duration.millis(commandTimeoutMillisDefault)
        })

        if (opened !== undefined) {
          const { environment } = opened
          yield* setUp(worktree, run, setup, directoriesOf([command]), environment)
          yield* environment.startChange(worktree)
          const ran = yield* afterMerge

          if (ran.exitCode === 0) yield* environment.bringChange(worktree)

          return ran
        }

        yield* installIn(worktree, run, setup)
        yield* gitAt(worktree)('reset', '--hard', '--quiet', 'HEAD')

        const installed = yield* untrackedFiles(worktree)
        const ran = yield* afterMerge

        const left = new Set(yield* untrackedFiles(worktree))
        yield* removeUntracked(
          worktree,
          installed.filter(file => left.has(file))
        )

        return ran
      }).pipe(
        Effect.scoped,
        Effect.mapError(error =>
          error instanceof AfterMergeUnrun ||
          error instanceof ChangeNotBroughtBack ||
          error instanceof CheckEnvironmentLost ||
          error instanceof CheckRanOutOfMemory
            ? error
            : new AfterMergeUnrun({ message: error.message })
        )
      )

    if (inEnvironment === undefined) return Effect.catchTag(ranWith(budget, false), 'CheckRanOutOfMemory', Effect.die)

    return Effect.gen(function* () {
      let expected = yield* memory?.expectedMemoryMib(repoBinding.id) ?? Effect.undefined

      for (let times = 1; ; times += 1) {
        const given =
          budget === undefined || memory === undefined
            ? budget
            : environmentBudget(budget, { expectedMemoryMib: expected, machineMemoryBytes: memory.machineMemoryBytes })

        const ran = yield* ranWith(given, times > 1).pipe(Effect.catchTag('CheckRanOutOfMemory', Effect.succeed))

        if (!(ran instanceof CheckRanOutOfMemory)) return ran
        const mostMib = memory === undefined ? 0 : mostEnvironmentMemoryMib(memory.machineMemoryBytes)

        if (times === afterMergeOutOfMemoryLimit || mostMib <= ran.memoryMib)
          return { exitCode: undefined, output: ran.message }
        yield* Effect.logWarning('after_merge_out_of_memory', { workUnitId: work.id, memoryMib: ran.memoryMib })
        expected = afterOutOfMemory({ memoryMib: 0 }, ran.memoryMib).memoryMib
      }
    })
  }

/** Interpreters whose first operand is the file they run, and the options that give them code to run instead. */
const interpreterInlineOptions = new Map<string, readonly string[]>([
  ...['sh', 'bash', 'zsh', 'dash'].map((shell): [string, readonly string[]] => [shell, ['-c']]),
  ...['node', 'bun', 'deno', 'tsx'].map((runtime): [string, readonly string[]] => [
    runtime,
    ['-e', '--eval', '-p', '--print']
  ]),
  ...['python', 'python3'].map((python): [string, readonly string[]] => [python, ['-c', '-m']]),
  ...['ruby', 'perl'].map((interpreter): [string, readonly string[]] => [interpreter, ['-e', '-E']])
])

/**
 * The file the command line runs, past any leading `NAME=value`: its program when that names a path, such as
 * `.kitman/changelog`, or an interpreter's script, such as `bash smoke.sh` or `bun run scripts/release.ts`. A program
 * on PATH, or a script named without a `/` or `.`, such as `bun run build`, names none.
 */
export const commandFile = (command: string) => {
  const words = command.trim().split(/\s+/u)
  const start = words.findIndex(word => !/^[A-Za-z_][A-Za-z0-9_]*=/u.test(word))
  const [program, ...args] = start === -1 ? [] : words.slice(start)

  if (program === undefined || program === '') return undefined

  if (program.includes('/')) return program

  const inline = interpreterInlineOptions.get(program)

  if (inline === undefined) return undefined

  const operands = (program === 'bun' || program === 'deno') && args[0] === 'run' ? args.slice(1) : args
  const operand = operands.find(word => inline.includes(word) || !word.startsWith('-'))

  return operand === undefined || inline.includes(operand) || !/[/.]/u.test(operand) ? undefined : operand
}

/** The Secrets a command or check holds, by name and version, that Kitman says were deleted or replaced since. */
export type CommandRevocations = (
  work: VerificationWorkUnit,
  held: readonly { readonly name: string; readonly version: string }[]
) => Effect.Effect<readonly string[], Error>

type RevocableSecrets = Pick<StepSecretRegistry, 'revoke'>

/** What is waited for Kitman to say what it revoked before work starts all the same. */
const revocationsWithin = '10 seconds'

/**
 * Revokes in `registry` those of the Secrets `values` that Kitman did, which are refused from then on: now, so that work
 * shorter than `every` starts without them, and then each `every` for the scope.
 */
const watchRevocations = (
  work: VerificationWorkUnit,
  values: Readonly<Record<string, string>>,
  destinations: Readonly<Record<string, SecretDestination>> | undefined,
  registry: RevocableSecrets,
  revocations: { readonly revoked: CommandRevocations; readonly every: Duration.Input }
) => {
  const held = Object.entries(destinations ?? {}).flatMap(([name, destination]) =>
    values[name] === undefined ? [] : [{ name, version: destination.version }]
  )

  const revokeNow = revocations.revoked(work, held).pipe(
    Effect.timeout(revocationsWithin),
    Effect.flatMap(registry.revoke),
    Effect.tap(revoked =>
      revoked.length === 0 ? Effect.void : Effect.logWarning('secret_references_revoked', revoked.join(', '))
    ),
    Effect.catch(error => Effect.logWarning('secret_revocation_unchecked', error.message))
  )

  return Effect.andThen(
    revokeNow,
    Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep(revocations.every), revokeNow)))
  )
}

/** What running a `command` Step came to: its result, with a tag's build the digests it wrote, or why the Step fails. */
type CommandRan = { readonly result: CommandResult; readonly buildDigests?: BuildDigests } | NotStarted

const commandRan = (ran: CommandRan) => ran

/** Whether the file a command runs is in the checkout; a command that names no file always is. */
const commandFileFound = (command: RunnableCommand, checkout: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = commandFile(command.command)

    if (file === undefined) return true

    return yield* fs
      .exists(path.resolve(path.join(checkout, command.workingDirectory ?? '.'), file))
      .pipe(Effect.orElseSucceed(() => false))
  })

/** What was approved for a command with further repositories, and who gives access to them. */
type FurtherAccess = Pick<Parameters<typeof openCommandRepositories>[0], 'source' | 'renewEvery'> & {
  readonly approved: ApprovedCommand
}

/** A `build` with `platforms`; without a Registry Connection it has nothing to push with. */
type ImageBuild = { readonly push: ImagePush | undefined }

/** Opens the push of an approved `build`, once `checkout` is known to hold merged code alone. */
const openApprovedPush = (
  source: RegistryPush | undefined,
  work: VerificationWorkUnit,
  approved: ApprovedImageBuild,
  env: CommandWork['env'],
  checkout: string
) =>
  Effect.gen(function* () {
    yield* requireNoProgramEnvironment(approved, env)
    yield* requireMerged(approved, checkout, [])

    return { opened: yield* openImagePush({ source, work, connection: approved.connection }) }
  })

const notStartedOutcome = ({ failed, failureClass }: NotStarted) =>
  ({
    status: 'failed',
    failureSummary: failed,
    ...(failureClass === undefined ? undefined : { failureClass })
  }) satisfies WorkUnitOutcome

/** A command that could not be set up to run fails: nothing ran, so it is not interrupted. */
const notStarted = (run: string, released?: ReleasedDeploy) =>
  failedSetup(`${run} could not be set up to run`, released)

/**
 * Runs a `command` Step's Repository Command once in the checkout, with its arguments, environment and Secrets, and keeps
 * its redacted log as a Run File. Missing, running nothing, when the file it runs is not in the checkout. In a sandbox
 * or an Environment the command holds its Secrets, and the credentials of its further repositories, as references, which
 * are swapped for values toward their hosts only. A `build` with `platforms` pushes images with `images`.
 */
const runApprovedCommand = <E, R>(
  work: VerificationWorkUnit,
  command: RunnableCommand,
  checkout: string,
  held: SecretsHeld,
  /** Runs a call that may also reach `hosts`. */
  run: (hosts: readonly string[]) => (call: CheckCall) => Effect.Effect<EnvironmentResult, E, R>,
  runFiles: { readonly client: CheckRunFiles; readonly storage: HttpClient.HttpClient } | undefined,
  revocations: { readonly revoked: CommandRevocations; readonly every: Duration.Input } | undefined,
  /** None for a command without further repositories. */
  further: FurtherAccess | undefined,
  /** None for a command that builds no images. */
  images: ImageBuild | undefined,
  /** Makes ready where `run` runs, once the command is known to start; its time is not the command's. */
  ready: Effect.Effect<void, E, R>
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const { secretValues = {}, deploySecrets = {} } = command

    const prepared = yield* Effect.gen(function* () {
      const cwd = path.join(checkout, command.workingDirectory ?? '.')

      if (!(yield* commandFileFound(command, checkout))) return commandRan({ result: { status: 'missing' } })

      const reserved =
        threadBudgetCollision('variables', Object.keys(command.env ?? {})) ??
        reservedSecretRefusal([...Object.keys(secretValues), ...Object.keys(deploySecrets)])

      if (reserved !== undefined) return commandRan({ failed: reserved })

      const bound = yield* Effect.result(requireSecretHosts(secretValues, command.secretDestinations))

      if (Result.isFailure(bound)) return commandRan({ failed: bound.failure.summary })

      const sandboxed = held !== 'values'

      if (sandboxed) {
        const inHeaders = yield* Effect.result(requireSecretsInHeaders(secretValues, command.secretDestinations))

        if (Result.isFailure(inHeaders)) return commandRan({ failed: inHeaders.failure.summary })
      }

      const referenced = sandboxed ? secretReferences(secretValues, command.secretDestinations ?? {}) : undefined

      const filesDir = yield* tempDirectoryScoped(fs, { prefix: 'kitman-command-files-' })
      // A deploy script may write its target's Secrets where no proxy swaps a reference, so it holds the values.
      const secretEnv = { ...(referenced?.references ?? secretValues), ...deploySecrets }

      if (further !== undefined) {
        yield* requireNoProgramEnvironment(further.approved, command.env)
        yield* requireMerged(further.approved, checkout, command.run === deployCommandName ? (command.args ?? []) : [])
      }

      const repositories =
        further === undefined
          ? undefined
          : yield* openCommandRepositories({
              source: further.source,
              renewEvery: further.renewEvery,
              listed: further.approved.listed,
              work,
              directory: filesDir,
              sandboxed,
              given: { ...(sandboxed ? undefined : commandEnvironment()), ...command.env, ...secretEnv }
            })

      const pushRegistry = images?.push === undefined ? undefined : yield* images.push.registry
      const swapped = { ...referenced?.registry, ...repositories?.registry, ...pushRegistry }

      const registry =
        held === 'values' || Object.keys(swapped).length === 0
          ? undefined
          : yield* openSecretRegistry(held, 'kitman-command-secrets-', swapped, referenced?.references ?? {})

      if (registry !== undefined && revocations !== undefined && Object.keys(secretValues).length > 0)
        yield* watchRevocations(work, secretValues, command.secretDestinations, registry, revocations)

      if (repositories !== undefined)
        yield* Effect.forkScoped(repositories.renewing(registry?.hold ?? (() => Effect.void)))

      if (images?.push !== undefined && registry !== undefined)
        yield* Effect.forkScoped(images.push.renewing(registry.hold))

      const output = path.join(yield* tempDirectoryScoped(fs, { prefix: 'kitman-command-output-' }), 'output')
      const inputDigests = command.digests === undefined ? undefined : encodeUnknownJsonStringSync(command.digests)

      if (inputDigests !== undefined) yield* fs.writeFileString(path.join(filesDir, buildDigestsFile), inputDigests)

      return {
        cwd,
        filesDir,
        output,
        sink: yield* fs.open(output, { flag: 'w' }),
        repositories,
        inputDigests,
        env: { ...command.env, ...secretEnv, ...repositories?.env },
        registry: registry?.given
      }
    }).pipe(Effect.catch(notStarted(command.run, command.released)))

    if ('result' in prepared || 'failed' in prepared) return prepared

    const { cwd, filesDir, output, sink, repositories, inputDigests, registry } = prepared
    const { script, env } = commandScript(command.command, command.args ?? [])
    const timeoutMillis = command.timeoutMillis ?? commandTimeoutMillisDefault
    yield* ready
    const startedAt = yield* Clock.currentTimeMillis

    const isReleaseCommand = command.run === releaseCommandName

    const ran = yield* run(repositories?.hosts ?? [])({
      command: script,
      cwd,
      filesDir,
      env: isReleaseCommand
        ? {
            ...withoutReleaseEnv(prepared.env),
            ...env,
            ...(command.release === undefined ? undefined : releaseCommandEnv(command.release))
          }
        : {
            ...prepared.env,
            ...env,
            ...(command.platform === undefined ? undefined : { [buildPlatformVariable]: command.platform })
          },
      // A build writes its digests here (reaped so an Environment copies them back); a deploy reads its tag's here.
      ...(command.platform !== undefined
        ? { fileVariables: { [buildDigestsVariable]: buildDigestsFile }, reaped: true }
        : inputDigests !== undefined
          ? {
              fileVariables: { [buildDigestsVariable]: buildDigestsFile },
              inputFiles: { [buildDigestsFile]: inputDigests }
            }
          : undefined),
      timeout: Duration.millis(timeoutMillis),
      ...registry,
      ...(isReleaseCommand ? { clearsReleaseEnv: true } : undefined),
      ...(images === undefined ? undefined : { usesEnvironmentDocker: true }),
      ...(images?.push === undefined ? undefined : { dockerConfig: images.push.dockerConfig }),
      onOutput: chunk => sink.writeAll(chunk)
    }).pipe(
      Effect.mapError(error =>
        error instanceof CheckRanOutOfMemory ? withImages(error, images?.push?.pushed(error.images ?? [])) : error
      )
    )

    const durationMs = (yield* Clock.currentTimeMillis) - startedAt

    const hidden = [
      ...Object.values(secretValues),
      ...Object.values(deploySecrets),
      ...(repositories?.secretValues() ?? []),
      ...(images?.push?.secretValues() ?? [])
    ]

    const pushedImages = images?.push?.pushed(ran.pushedImages ?? []) ?? []
    const logFileId = runFiles === undefined ? undefined : yield* keepCommandLog(work, runFiles, output, hidden)

    if (ran.exitCode === undefined)
      return commandRan({
        failed: `${commandTimedOutSummary(command.run, Duration.format(Duration.millis(timeoutMillis)))}${alreadyPushed(pushedImages)}`
      })

    const redacted = redactedWith(hidden)
    const printed = redacted(ran.printed ?? ran.output)

    const written =
      command.platform === undefined || ran.exitCode !== 0
        ? undefined
        : yield* Effect.result(writtenBuildDigests(filesDir))

    if (written !== undefined && Result.isFailure(written))
      return commandRan({
        failed: `${command.run} exited with 0, but Kitman has no digests of its images: ${redacted(written.failure).slice(0, buildDigestsReasonLimit)}${alreadyPushed(pushedImages)}`
      })

    return commandRan({
      ...(written === undefined ? undefined : { buildDigests: written.success }),
      result: {
        status: 'exited',
        exitCode: ran.exitCode,
        lastLine: (printed.trimEnd().split('\n').at(-1) ?? '').slice(-commandTextLimit),
        outputTail: redacted(ran.output).slice(-commandTextLimit),
        durationMs,
        ...(logFileId === undefined ? undefined : { logFileId }),
        ...(pushedImages.length === 0 ? undefined : { images: pushedImages })
      }
    })
  }).pipe(Effect.scoped)

const withImages = ({ work, memoryMib }: CheckRanOutOfMemory, images: readonly PushedImage[] = []) =>
  new CheckRanOutOfMemory({ work, memoryMib, ...(images.length === 0 ? undefined : { images }) })

const buildDigestsFile = 'kitman-build-digests.json'

const buildDigestsLimitBytes = 256 * 1024

const buildDigestsReasonLimit = 2_000

const decodeBuildDigests = Schema.decodeEffect(Schema.fromJsonString(BuildDigests))

/** The digests a `build` wrote to the file `KITMAN_BUILD_DIGESTS` names, or why they cannot be read. */
const writtenBuildDigests = (filesDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const file = (yield* Path.Path).join(filesDir, buildDigestsFile)

    if (!(yield* regularFiles(filesDir)).includes(buildDigestsFile))
      return yield* Effect.fail(`it wrote no file at the path in ${buildDigestsVariable}`)

    if ((yield* fs.stat(file)).size > buildDigestsLimitBytes)
      return yield* Effect.fail(`the file at ${buildDigestsVariable} is larger than 256 KiB`)

    return yield* decodeBuildDigests(yield* fs.readFileString(file)).pipe(
      Effect.mapError(
        error => `the file at ${buildDigestsVariable} is no JSON object from image name to digest: ${error.message}`
      )
    )
  }).pipe(Effect.mapError(error => (Predicate.isString(error) ? error : error.message)))

/** Far below what a failure's summary may hold. */
const alreadyPushedLimit = 3_000

/** The images a `build` that did not end had pushed, newest first, for its failure's summary. */
const alreadyPushed = (images: readonly PushedImage[]) => {
  const names = images
    .map(({ host, repository, tag, digest }) => `${host}/${repository}${tag === undefined ? '' : `:${tag}`}@${digest}`)
    .toReversed()

  const fitting = names.filter((_, index) => names.slice(0, index + 1).join(', ').length <= alreadyPushedLimit)
  const left = names.length - fitting.length

  return names.length === 0 ? '' : `. It had pushed ${fitting.join(', ')}${left === 0 ? '' : ` and ${left} more`}`
}

/**
 * Keeps a command's whole output as the Run File `<step>.log`, its Secret values replaced across lines and any
 * credentials in each line; a log Kitman does not keep is left out.
 */
const keepCommandLog = (
  work: VerificationWorkUnit,
  runFiles: { readonly client: CheckRunFiles; readonly storage: HttpClient.HttpClient },
  output: string,
  secretValues: readonly string[]
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const log = `${output}.log`
    const normalize = makeCheckLogNormalizer()

    yield* fs.stream(output).pipe(
      Stream.decodeText,
      redactingSecrets(secretValues),
      Stream.splitLines,
      Stream.map(line => `${redactCredentials(normalize(line))}\n`),
      Stream.encodeText,
      Stream.run(fs.sink(log))
    )

    const file = yield* uploadRunFile(rpcRunFiles(runFiles.client, programLease(work)), {
      step: work.stepKey,
      name: `${work.stepKey}.log`,
      path: log
    }).pipe(Effect.provideService(HttpClient.HttpClient, runFiles.storage))

    return file.status === 'available' ? file.id : undefined
  }).pipe(
    Effect.catch(error =>
      Effect.as(Effect.logWarning('command_log_not_kept', `${work.stepKey}: ${error.message}`), undefined)
    )
  )

/** How often what a command changed is pushed again when the branch it goes to cannot be fetched. */
const commandPushRetries = 5

/**
 * Commits what a command left in the worktree and pushes it to the Run's branch, never by force: commits pushed meanwhile
 * are merged in. While the branch cannot be fetched only the push is tried again, after `retryWait` and then twice as
 * long each time: the command itself may not run twice.
 */
const pushChange = (
  checkouts: RunCheckouts,
  work: VerificationWorkUnit,
  worktree: string,
  branch: string,
  signOff: boolean,
  retryWait: Duration.Input
) =>
  preparing(
    pushWork(worktree, branch, work.stepKey, true, signOff, purpose =>
      checkouts.transferAccess(work.repoBinding, purpose)
    ).pipe(
      Effect.retry({
        schedule: Schedule.exponential(retryWait),
        times: commandPushRetries,
        while: error => error instanceof ForgeUnreachable
      })
    )
  )

/** Pushes what a command changed as `pushChange` does; undefined when it changed nothing. */
const pushCommandChange = (
  checkouts: RunCheckouts,
  work: VerificationWorkUnit,
  worktree: string,
  branch: string,
  signOff: boolean,
  retryWait: Duration.Input
) =>
  Effect.gen(function* () {
    yield* stageAll(worktree)

    if (yield* nothingStaged(gitAt(worktree))) return undefined

    return yield* pushChange(checkouts, work, worktree, branch, signOff, retryWait)
  })

/** Runs `push` for a command that ended as `evidence` says, and reports what came of it. */
const deliverChange = <R>(
  work: VerificationWorkUnit,
  command: Pick<CommandWork, 'run' | 'runBase'> & { readonly branch: string },
  worktree: string,
  evidence: VerificationEvidence,
  push: Effect.Effect<string | undefined, Error, R>,
  checkouts: RunCheckouts,
  holdRefusedPush: HoldRefusedPush | undefined,
  heldAt?: string
) =>
  Effect.gen(function* () {
    const pushed = yield* Effect.result(push)

    if (Result.isFailure(pushed)) {
      const { failure } = pushed

      if (failure instanceof CheckEnvironmentLost) return yield* failure

      if (failure instanceof CheckRanOutOfMemory) {
        const { commanded } = evidence

        return yield* withImages(failure, commanded?.status === 'exited' ? commanded.images : undefined)
      }

      if (failure instanceof WorkflowPushRefused)
        return yield* holdPush(work, worktree, failure, evidence, command.runBase, checkouts, holdRefusedPush)

      const conflicts = failure instanceof BranchConflict

      const whereabouts = (conflict: BranchConflict) =>
        heldAt === undefined ? unfetchable(conflict) : `Its commit is kept as a git bundle at ${heldAt}.`

      const unpushed: WorkUnitOutcome = {
        status: 'failed',
        failureSummary: redactCredentials(
          `What ${command.run} changed could not be pushed to ${command.branch}: ${failure.message}${conflicts ? ` ${whereabouts(failure)} The command starts again from the same base, so it conflicts again until the branch is settled.` : ''}`
        ),
        ...(conflicts ? { failureClass: 'BranchConflict' } : undefined)
      }

      return unpushed
    }

    // Without it Kitman records the boundary's rules as unchecked, never as passing.
    const boundary =
      pushed.success === undefined || command.runBase === undefined
        ? undefined
        : yield* runChange(worktree, command.runBase).pipe(
            Effect.catch(error => Effect.as(Effect.logWarning('runner_boundary_unread', error.message), undefined))
          )

    const delivered: WorkUnitOutcome = {
      status: 'completed',
      evidence: {
        ...evidence,
        ...(pushed.success === undefined ? undefined : { pushed: pushed.success }),
        ...(boundary === undefined ? undefined : { boundary })
      }
    }

    return delivered
  })

/** Pushes the commit an earlier claim held for a person, or finds that they pushed it. The command or train runs no more. */
const deliverHeld = (
  work: VerificationWorkUnit,
  { ref, revision, evidence }: HeldVerification,
  checkouts: RunCheckouts,
  holdRefusedPush: HoldRefusedPush | undefined,
  retryWait: Duration.Input
) =>
  Effect.gen(function* () {
    const worktree = yield* checkouts.checkout(
      { runId: work.runId, id: work.id },
      work.repoBinding,
      { ref, revision },
      { finished: true, seed: false, removeOnClose: true }
    )

    if (work.train !== undefined)
      return yield* deliverTrain(work, work.train, worktree, evidence, checkouts, holdRefusedPush)

    const { command } = work

    if (command?.branch === undefined) {
      const nowhere: WorkUnitOutcome = {
        status: 'failed',
        failureSummary: `Kitman holds finished work of this Step at ${ref}, but the Step pushes to no branch`
      }

      return nowhere
    }

    const { run, runBase, branch } = command
    yield* takeLanded(checkouts, work, worktree, branch)

    return yield* deliverChange(
      work,
      { run, branch, ...(runBase === undefined ? undefined : { runBase }) },
      worktree,
      evidence,
      // It was committed, and signed off where the repository asks for it, before it was held.
      pushChange(checkouts, work, worktree, branch, false, retryWait),
      checkouts,
      holdRefusedPush,
      ref
    )
  })

const treeOf = (worktree: string) => Effect.map(gitAt(worktree)('rev-parse', 'HEAD^{tree}'), tree => tree.trim())

const commitOf = (worktree: string) => Effect.map(gitAt(worktree)('rev-parse', 'HEAD'), commit => commit.trim())

/** The commit `revision` names in `worktree`; undefined when it names none. */
const commitAt = (worktree: string, revision: string) =>
  gitAt(worktree)('rev-parse', '--quiet', '--verify', `${revision}^{commit}`).pipe(
    Effect.map(commit => commit.trim()),
    Effect.orElseSucceed(() => undefined)
  )

/** Where the head in `worktree` left `branch`: their merge base; undefined when they share none or the branch has gone. */
const branchPointIn = (worktree: string, branch: string) =>
  gitAt(worktree)('merge-base', 'HEAD', branch).pipe(
    Effect.map(commit => commit.trim()),
    Effect.orElseSucceed(() => undefined)
  )

/** Those of `commits` whose tree is `tree`. One the clone lacks is fetched, and passed over when the forge has it no more. */
const commitsOfTree = (
  work: VerificationWorkUnit,
  worktree: string,
  tree: string,
  commits: readonly string[],
  checkouts: RunCheckouts
) =>
  Effect.gen(function* () {
    const treeAt = (commit: string) =>
      gitAt(worktree)('rev-parse', '--quiet', '--verify', `${commit}^{tree}`).pipe(
        Effect.map(read => read.trim()),
        Effect.orElseSucceed(() => undefined)
      )

    const held = yield* Effect.filter(commits, commit => Effect.map(treeAt(commit), read => read === tree))

    if (held.length > 0) return held

    const lacked = yield* Effect.filter(commits, commit => Effect.map(treeAt(commit), read => read === undefined))

    // Newest first, so a few find a train whose branch another has replaced; the rest are not worth the wait.
    return yield* Effect.filter(lacked.slice(0, 5), commit =>
      Effect.gen(function* () {
        const access = yield* checkouts.transferAccess(work.repoBinding, 'fetch')

        yield* withForgeAccess(access, env =>
          gitAt(worktree).with({ env, timeout: '1 minute' })('fetch', '--quiet', 'origin', commit)
        ).pipe(Effect.ignore)

        return (yield* treeAt(commit)) === tree
      })
    )
  })

/**
 * The checks of the Repository Profile at the Run's base branch head, and its `setup` command; a file that does not
 * evaluate fails.
 */
const checksAtBase = (work: VerificationWorkUnit, checkouts: RunCheckouts) =>
  Effect.gen(function* () {
    const { read, at } = yield* profileAtBaseWhere(work, checkouts)
    const setup = yield* setupCommand(read)

    const constraints = profileAtHead(read, at.branch)
    const none: ProfileChecks = { checks: [], ...at }

    if (Option.isNone(read))
      return { setup, profile: none, constraints, snapshots: { read, at, network: noRepositoryNetwork } }

    const checks = yield* profileChecks(read.value)

    if (isConventions(read.value)) {
      const conventional: ProfileChecks = { file: checksSource(read.value), checks, conventional: true, ...at }

      return {
        setup,
        profile: checks.length === 0 ? none : conventional,
        constraints,
        snapshots: { read, at, network: noRepositoryNetwork }
      }
    }

    const network = yield* approvedNetwork(work, checkouts, read)

    return {
      setup,
      image: { declared: yield* profileImage(read.value), at },
      profile: { file: checksSource(read.value), checks, ...at } satisfies ProfileChecks,
      postgresChecks: postgresChecks(read.value.profile),
      network,
      constraints,
      snapshots: { read, at, network }
    }
  }).pipe(Effect.catchTag('RepositoryConfigInvalid', error => Effect.succeed({ failed: error.message })))

/** The project's image as its base branch has it. */
const projectImageAtBase = (
  work: VerificationWorkUnit,
  checkouts: RunCheckouts,
  clone: string,
  {
    declared,
    at: { branch, revision }
  }: { readonly declared: Effect.Success<ReturnType<typeof profileImage>>; readonly at: ReadAt }
) =>
  Effect.gen(function* () {
    if (declared === undefined) return undefined

    if (declared.image !== undefined) return { image: EnvironmentImage.make(declared.image) } satisfies ProjectImage

    const { dockerfile } = declared

    if (revision === undefined)
      return yield* new CheckEnvironmentLost({ reason: `git could not name the commit ${branch} is at` })

    const git = gitIn(clone)
    const tree = (yield* git('rev-parse', `${revision}^{tree}`)).trim()

    yield* git('rev-parse', '--quiet', '--verify', `${revision}:${dockerfile}`).pipe(
      Effect.mapError(
        () =>
          new ProjectImageRefused({
            reason: `\`sandbox.dockerfile\` in kitman.config.ts names ${dockerfile}, which ${branch} does not have. Kitman builds the project's image from that branch, so merge the Dockerfile first.`
          })
      )
    )

    return {
      dockerfile,
      tree,
      files: checkouts
        .checkout({ runId: work.runId, id: `${work.id}-image`, baseRevision: revision }, work.repoBinding, undefined, {
          seed: false,
          removeOnClose: true
        })
        .pipe(Effect.mapError(({ message }) => new CheckEnvironmentLost({ reason: message })))
    } satisfies ProjectImage
  })

/** What the Repository Profile at the Run's base branch head adds to a measure; a file that does not evaluate fails. */
const measureProfileAtBase = (work: VerificationWorkUnit, checkouts: RunCheckouts) =>
  Effect.gen(function* () {
    const { read, at } = yield* profileAtBaseWhere(work, checkouts)
    const network = yield* approvedNetwork(work, checkouts, read)

    return {
      network,
      constraints: profileAtHead(read, at.branch),
      snapshots: { read, at, network }
    }
  }).pipe(Effect.catchTag('RepositoryConfigInvalid', error => Effect.succeed({ failed: error.message })))

/**
 * The command line a `command` Step runs: the base branch's Repository Profile's command of its name, or without a
 * `kitman.config.ts` its conventional task. None, so the Step is missing, when neither gives one; a file that does not
 * evaluate fails. A command with further repositories, or a `build` that pushes images, runs
 * as the default branch has it.
 */
const commandAtBase = (work: VerificationWorkUnit, command: CommandWork, checkouts: RunCheckouts) =>
  Effect.gen(function* () {
    const { read, at } = yield* profileAtBaseWhere(work, checkouts)

    const listed = profileRepositories(read, command.run)

    const approved = listed.length === 0 ? undefined : yield* approvedCommand(work, command.run, listed, checkouts)
    const config = configProfile(read)
    const images = command.run === buildCommandName ? profileImageBuild(read) : undefined

    if (images !== undefined && approved !== undefined) return yield* buildListsRepositories

    const approvedBuild =
      images?.connection === undefined ? undefined : yield* approvedImageBuild(work, checkouts, images.connection)

    const merged = approved ?? approvedBuild
    const line = merged?.line ?? (yield* repositoryCommand(read, command.run))
    const constraints = profileAtHead(read, at.branch)

    // A warm base and the package cache hold what unmerged code installed.
    const from = {
      revision: work.revision,
      platform: constraints.platform,
      constraints,
      seeds: merged === undefined
    }

    if (line === undefined) return { missing: true as const, ...from }

    const network = merged?.network ?? (yield* approvedNetwork(work, checkouts, read))

    return {
      resolved: runnable(command, line),
      network,
      approved,
      images: images === undefined ? undefined : { approved: approvedBuild },
      signOff: config !== undefined && profileSignsOff(config.profile),
      snapshots: merged === undefined ? { read, at, network } : undefined,
      ...from
    }
  }).pipe(Effect.catchTag('RepositoryConfigInvalid', error => Effect.succeed({ failed: error.message })))

const buildListsRepositories = new ImagePushRefused({
  message:
    'a `build` with `platforms` runs in an Environment, where a command with further `repositories` cannot run yet; leave out one of them'
})

/**
 * The `build` command for one `platform`, as the Step's own revision has it: another revision may build other platforms,
 * or in another way. The Run is still held to the constraints of its base branch's Profile, not that revision's.
 */
const buildAtRevision = (
  work: VerificationWorkUnit,
  { branch: _branch, ...command }: CommandWork,
  platform: BuildPlatform,
  checkouts: RunCheckouts
) =>
  Effect.gen(function* () {
    const { read, at } = yield* profileAtHeadOf(work, checkouts, work.revision, work.revision)
    const base = yield* profileAtBaseWhere(work, checkouts)
    const line = yield* repositoryCommand(read, buildCommandName)
    const images = profileImageBuild(read)

    const from = {
      // The commit its Profile was read at, as a branch or tag can move meanwhile.
      revision: at.revision ?? work.revision,
      platform: profileAtHead(read, work.revision).platform,
      constraints: profileAtHead(base.read, base.at.branch)
    }

    if (line === undefined) return { missing: true as const, ...from, seeds: false }

    if (images === undefined || !images.platforms.includes(platform))
      return yield* new ImagePushRefused({
        message: `the \`${buildCommandName}\` command at ${work.revision} does not list ${platform}: ${
          images === undefined ? 'it names no `platforms`' : `its \`platforms\` are ${images.platforms.join(' and ')}`
        }`
      })

    // Refused on every Runner, not only on one that would emulate, so the Step ends the same wherever it runs.
    if (command.emulate === true && !images.emulates)
      return yield* new ImagePushRefused({
        message: `the Step lets ${platform} be emulated, and the \`${buildCommandName}\` command at ${work.revision} has no \`emulate: true\``
      })

    if (profileRepositories(read, buildCommandName).length > 0) return yield* buildListsRepositories

    const approvedBuild =
      images.connection === undefined ? undefined : yield* approvedImageBuild(work, checkouts, images.connection, line)

    // An unmerged revision may not choose the hosts it reaches.
    const network = approvedBuild?.network ?? (yield* approvedNetwork(work, checkouts, base.read))

    return {
      resolved: runnable(command, line),
      network,
      approved: undefined,
      images: { approved: approvedBuild },
      signOff: false,
      ...from,
      seeds: approvedBuild === undefined
    }
  }).pipe(Effect.catchTag('RepositoryConfigInvalid', error => Effect.succeed({ failed: error.message })))

/** Why a `release` command could not start from the work unit it was given. */
class ReleaseCommandRefused extends Data.TaggedError('ReleaseCommandRefused')<{ readonly message: string }> {}

/**
 * The `release` command as the proved revision itself has it, never from the base branch. It is `kitman.config.ts`-only
 * (conventional task runners are ignored), pushes no Run branch change, and holds the Run to the constraints and
 * network of its base branch's Profile.
 */
const releaseAtRevision = (
  work: VerificationWorkUnit,
  { branch: _branch, ...command }: CommandWork,
  checkouts: RunCheckouts
) =>
  Effect.gen(function* () {
    const { read, at } = yield* profileAtHeadOf(work, checkouts, work.revision, work.revision)
    const base = yield* profileAtBaseWhere(work, checkouts)
    const line = yield* releaseCommand(read)

    const from = {
      // The commit its Profile was read at, as a branch or tag can move meanwhile.
      revision: at.revision ?? work.revision,
      platform: profileAtHead(read, work.revision).platform,
      constraints: profileAtHead(base.read, base.at.branch),
      seeds: false
    }

    if (line === undefined) return { missing: true as const, ...from }

    const release = command.release

    if (release === undefined)
      return yield* new ReleaseCommandRefused({
        message: `\`${releaseCommandName}\` requires release metadata with \`tag\` and \`revision\``
      })

    const resolvedRevision = at.revision ?? work.revision

    if (release.revision.toLowerCase() !== resolvedRevision.toLowerCase())
      return yield* new ReleaseCommandRefused({
        message: `\`${releaseCommandName}\` metadata revision ${release.revision} does not match checked-out revision ${resolvedRevision}`
      })

    const resolved = runnable(
      {
        ...command,
        args: releaseCommandArgs(release),
        release
      },
      line
    )

    // An unmerged or non-base revision may not choose the hosts it reaches.
    const network = yield* approvedNetwork(work, checkouts, base.read)

    return {
      resolved,
      network,
      approved: undefined,
      signOff: false,
      ...from
    }
  }).pipe(
    Effect.catchTags({
      RepositoryConfigInvalid: error => Effect.succeed({ failed: error.message }),
      ReleaseCommandRefused: error => Effect.succeed({ failed: error.message })
    })
  )

/**
 * The `deploy` command as the released tag that supplies its script has it. It pushes no change, and holds the Run to no
 * constraints of that tag's Profile, which may be older than the base branch's.
 */
const commandAtRelease = (
  work: VerificationWorkUnit,
  { branch: _branch, ...command }: CommandWork,
  released: ReleasedDeploy,
  checkouts: RunCheckouts
) =>
  Effect.gen(function* () {
    const { line, network, platform, approved } = yield* releasedDeployCommand(work, released, checkouts)
    const at = { revision: released.script.revision, platform, constraints: undefined, seeds: false }

    return line === undefined
      ? { missing: true as const, ...at }
      : { resolved: runnable(command, line), network, approved, signOff: false, ...at }
  }).pipe(Effect.catchTag('DeployRefused', refusedToStart))

const runnable = (command: CommandWork, line: RepositoryCommandLine): RunnableCommand => ({
  ...command,
  command: line.command,
  ...(line.workingDirectory === undefined ? undefined : { workingDirectory: line.workingDirectory })
})

/** A `command` Step with the command line it runs. */
type RunnableCommand = CommandWork & { readonly command: string; readonly workingDirectory?: string }

/**
 * The files changed between the verification's `changedSince` and its revision, which Kitman selects its checks by; none,
 * so every check runs, when it is not change-scoped, git cannot list them or there are too many to send. Read in the
 * clone, as the checks selected decide where the head is checked out.
 */
const changedFilesOf = ({ changedSince, revision, repoBinding }: VerificationWorkUnit, checkouts: RunCheckouts) =>
  changedSince === undefined
    ? Effect.undefined
    : Effect.gen(function* () {
        for (const commit of [changedSince, revision]) yield* checkouts.hold(repoBinding, commit)

        return yield* changedFilesBetween(gitIn(yield* checkouts.clone(repoBinding)), changedSince, revision)
      }).pipe(
        Effect.map(files => (files.length > changedFilesLimit ? undefined : files)),
        Effect.catch(error =>
          Effect.as(Effect.logWarning('verification_changed_files_unread', error.message), undefined)
        )
      )

/**
 * Without Kitman to select from a Profile, a verification runs the checks it was given, and none from a
 * `kitman.config.ts`.
 */
const unresolvedChecks = (work: VerificationWorkUnit, profile: ProfileChecks | undefined) =>
  Effect.succeed<ResolvedChecks>(
    profile?.file === undefined || profile.conventional === true
      ? { checks: work.checks }
      : { refused: `This Runner cannot ask Kitman to select checks from ${profile.file}.` }
  )

/**
 * Runs a verification: the checks Kitman selects from the base branch's Repository Profile at the revision, and at the
 * baseline, where it left its base branch, which marks failures pre-existing. Evidence holds per tree, so checks a tree
 * already has evidence for are skipped. Without `sandbox`, as on a personal Runner, checks run on the host. With
 * `runFiles`, each check's log and what it records are kept as Run Files.
 */
export const verificationExecutor =
  (input: {
    /** Holds the Run, under the verification's lease, to the standing constraints of the Profile the Runner read. */
    readonly holdConstraints?: (
      work: VerificationWorkUnit,
      profile: ProfileConstraints
    ) => Effect.Effect<HeldConstraints, Error>
    /** Kitman's selection of the checks to run from the base's Repository Profile. */
    readonly resolveChecks?: (
      work: VerificationWorkUnit,
      profile: ProfileChecks | undefined,
      changedFiles: readonly string[] | undefined
    ) => Effect.Effect<ResolvedChecks, Error>
    readonly rootDir: string
    readonly known: (
      work: VerificationWorkUnit,
      trees: readonly string[],
      at: EvidenceAt
    ) => Effect.Effect<readonly KnownEvidence[], Error>
    /** Where commands, measures and checks run; given the project's platform as its base branch states it. */
    readonly sandbox?:
      | VerificationSandbox
      | EnvironmentSandbox
      | ((projectPlatform: ProjectPlatform | undefined) => VerificationSandbox | EnvironmentSandbox | undefined)
    /** The platforms whose projects the Runner runs; it fails the work of any other. */
    readonly projectPlatforms?: readonly ProjectPlatform[]
    readonly runFiles?: { readonly client: CheckRunFiles; readonly storage: HttpClient.HttpClient }
    readonly forgeAccess?: ForgeAccess
    /** Without it, a command or train whose push the forge refuses for a workflow file fails. */
    readonly holdRefusedPush?: HoldRefusedPush
    /** Gives a command the further repositories its Repository Profile lists for it; without it such a command fails. */
    readonly commandRepositories?: CommandRepositories
    /**
     * Where a `build` with `platforms` runs, whatever `sandbox` says; without one, it fails unless that is an
     * Environment. It may wait until a VM can start.
     */
    readonly imageBuilds?: (projectPlatform: ProjectPlatform | undefined) => Effect.Effect<ImageBuildPlace>
    /** Gives a `build` a token for its Registry Connection's repository; without it such a `build` fails. */
    readonly registryPush?: RegistryPush
    /** How often a command's credentials for its further repositories are renewed; before they expire by default. */
    readonly repositoryRenewalEvery?: Duration.Input
    /** Starts the Postgres a repository's checks may declare they need. */
    readonly postgres?: StartCheckPostgres
    /** Starts a pipeline check's own Docker daemon. */
    readonly docker?: StartCheckDocker
    /** Runs a repository's deploy script with this process's environment when the deploy says it `runsScript`. */
    readonly runsDeployScripts?: boolean
    /** How long each check may run; 30 minutes by default. */
    readonly checkTimeout?: Duration.Input
    /** How long a deploy script may run; `deployTimeout` by default. */
    readonly deployTimeout?: Duration.Input
    /** Which of the Secrets a command or check holds were deleted or replaced since they were delivered, as its heartbeat asks. */
    readonly revokedSecrets?: CommandRevocations
    /** How often their Secrets are checked for revocation; every 30 seconds by default. */
    readonly revocationEvery?: Duration.Input
    /** The first wait before what a command changed is pushed again when its branch cannot be fetched; a minute by default. */
    readonly commandPushRetryWait?: Duration.Input
    /** The threads each check may use; this host's budget at concurrency 1 by default. */
    readonly threadBudget?: number | undefined
    /** Per-verification CPU, RAM, and worker budget enforced via env vars and (on Linux) systemd scopes. */
    readonly budget?: VerificationBudget | undefined
    /** `budget` for work in an Environment; the same by default. */
    readonly environmentBudget?: VerificationBudget | undefined
    /** Linux systemd user scope options for enforcing `CPUQuota`/`MemoryHigh`/`MemoryMax` on verification checks. */
    readonly systemdScope?: VerificationSystemdOptions | undefined
    /** Where a check or deploy script on the host, other than a pipeline check, sends its Docker clients; the host's Docker by default. */
    readonly hostDocker?: HostDocker
    /** Told once what the checks, command or measure of `work` run in, as the first of them starts. */
    readonly startsIn?: (work: VerificationWorkUnit, backend: RunnerExecutionBackend) => Effect.Effect<void>
    /** Where the Runner keeps each Workspace's package cache, which its Verifications and agent Steps share. */
    readonly packageCacheDir?: string
    /** Watches a Verification that runs checks, and each check process it runs while that runs. */
    readonly checksUnderWay?: ChecksUnderWay
    /** Stops what a check left running once it ends; found by its environment alone by default. */
    readonly processes?: WorkProcesses
    /** How long checks have taken on this Runner, which bounds how long one may make no progress; none, unbounded. */
    readonly checkHistory?: CheckHistory
    /** Keeps what Kitman lets work in an Environment reach as it is now; the list at its claim holds by default. */
    readonly followHosts?: FollowNetworkHosts
    /** The host's disks, measured before a verification's own files are removed; not looked at by default. */
    readonly disks?: Effect.Effect<readonly DiskSpace[]>
  }) =>
  (work: VerificationWorkUnit) =>
    Effect.gen(function* () {
      // Asked again for each platform and each time, as the Runner's settings may change while it verifies.
      const sandboxFor = (projectPlatform: ProjectPlatform | undefined) =>
        Predicate.isFunction(input.sandbox) ? input.sandbox(projectPlatform) : input.sandbox

      const chosenAtStart = sandboxFor(work.projectPlatform)

      // A `build` may have to run in an Environment, which only its Repository Profile says.
      if (chosenAtStart?.backend !== 'vm' && work.command?.run !== buildCommandName)
        yield* runnableSandbox(chosenAtStart)

      const cache = yield* tempDirectoryScoped(yield* FileSystem.FileSystem, { prefix: 'kitman-verify-cache-' })

      const packageCache =
        input.packageCacheDir === undefined
          ? undefined
          : yield* openWorkspacePackageCache(input.packageCacheDir, work.workspaceId)

      const threadBudget = input.threadBudget
      const environmentBudget = input.environmentBudget ?? input.budget
      const processes = input.processes ?? (yield* workProcessesByEnvironment)

      const inherited = yield* inheritedEnvironment(srtInheritedEnv)

      const checkouts = runCheckouts(input.rootDir, workUnitCredentials(input.forgeAccess, work))

      let toldStart = false

      const tellStartIn = (backend: RunnerExecutionBackend) =>
        Effect.suspend(() => {
          if (toldStart) return Effect.void
          toldStart = true

          return input.startsIn?.(work, backend) ?? Effect.void
        })

      // A check or command may also reach the hosts the base branch's Repository Profile names.
      const hostedRunner = (
        network: RepositoryNetwork,
        sandbox: RunnableSandbox | OpenedEnvironment | undefined,
        sharesPackages = true
      ) => {
        const runIn = checkRunner(
          withHosts(work, network),
          processes,
          sandbox,
          cache,
          inherited,
          threadBudget,
          input.hostDocker,
          sandbox?.backend === 'vm' ? environmentBudget : input.budget,
          input.systemdScope,
          sharesPackages ? packageCache : undefined,
          input.checksUnderWay
        )

        return (checkout: string) => {
          const run = runIn(checkout)

          return (call: CheckCall) => Effect.andThen(tellStartIn(sandbox?.backend ?? 'host'), run(call))
        }
      }

      const snapshotsFor = (
        sandbox: EnvironmentSandbox,
        source: SnapshotSource | undefined,
        kind: Parameters<typeof offeredSnapshots>[7]
      ) =>
        source === undefined
          ? Effect.undefined
          : offeredSnapshots(
              sandbox,
              work,
              source,
              processes,
              repositoryClone(input.rootDir, work.repoBinding.id),
              environmentBudget,
              threadBudget,
              kind
            )

      const commandPushRetryWait = input.commandPushRetryWait ?? '1 minute'

      if (work.heldWork !== undefined)
        return yield* deliverHeld(work, work.heldWork, checkouts, input.holdRefusedPush, commandPushRetryWait)

      if (work.resolve !== undefined) return yield* resolveRevisions(work, work.resolve.revisions, checkouts)

      if (work.versions !== undefined) return yield* readVersions(work, work.versions, checkouts)

      if (work.compare !== undefined) return yield* compareRevisions(work, work.compare, checkouts)

      if (work.surfaces !== undefined) return yield* readSurfacesOf(work, work.surfaces, checkouts)

      if (work.profileChange !== undefined) return yield* profileChanged(work, work.profileChange, checkouts)

      if (work.releaseBuild !== undefined) return yield* readTagBuild(work, work.releaseBuild.tag, checkouts)

      if (work.train !== undefined) return yield* buildTrain(work, work.train, checkouts, input.holdRefusedPush)

      if (work.deploy !== undefined) {
        const { deploy } = work
        const { deploySecrets = {} } = deploy
        const runsScript = input.runsDeployScripts === true && deploy.runsScript === true
        const reserved = reservedSecretRefusal(Object.keys(deploySecrets))

        if (reserved !== undefined) return notStartedOutcome({ failed: reserved })

        const ran = yield* Effect.scoped(
          Effect.gen(function* () {
            const placedDocker = runsScript && input.hostDocker !== undefined ? yield* input.hostDocker(work.id) : {}

            const env = {
              ...threadBudgetEnvironment(threadBudget),
              ...placedDocker,
              ...stepHerdrCoreEnvironment(processes.runnerId, work.id),
              ...deploySecrets
            }

            return yield* deployTag(
              work,
              deploy,
              checkouts,
              runsScript,
              { env, redact: redactedWith(Object.values(deploySecrets)) },
              listed =>
                Effect.gen(function* () {
                  const opened = yield* openCommandRepositories({
                    source: input.commandRepositories,
                    renewEvery: input.repositoryRenewalEvery,
                    work,
                    listed,
                    directory: yield* tempDirectoryScoped(yield* FileSystem.FileSystem, {
                      prefix: 'kitman-deploy-repositories-'
                    }),
                    sandboxed: false,
                    given: { ...commandEnvironment(), ...env }
                  })

                  yield* Effect.forkScoped(opened.renewing(() => Effect.void))

                  return { env: opened.env, redact: (output: string) => redactedWith(opened.secretValues())(output) }
                }),
              input.deployTimeout
            )
          })
        )

        if ('failed' in ran) return notStartedOutcome(ran)

        return {
          status: 'completed',
          evidence:
            'found' in ran ? { head: ran.ranAt, deployScriptFound: true } : { head: ran.ranAt, deployed: ran.deployed }
        } satisfies WorkUnitOutcome
      }

      const revocations =
        input.revokedSecrets === undefined
          ? undefined
          : { revoked: input.revokedSecrets, every: input.revocationEvery ?? '30 seconds' }

      // Only a Verification that runs a command, a measure or checks is watched: the modes above run no check process.
      const watched = input.checksUnderWay?.watching(work.id) ?? (execution => execution)
      const finished = finishedChecks()

      return yield* watched(
        Effect.scoped(
          Effect.gen(function* () {
            if (work.command !== undefined) {
              const { released, platform: buildsFor } = work.command
              const misplaced = platformRefusal(work.command)

              if (misplaced !== undefined) return notStartedOutcome({ failed: misplaced })

              if (work.command.run === releaseCommandName && released !== undefined)
                return notStartedOutcome({
                  failed: `\`${releaseCommandName}\` does not take \`released\` deploy metadata`
                })

              const declared =
                released !== undefined
                  ? yield* commandAtRelease(work, work.command, released, checkouts).pipe(
                      Effect.catch(notStarted(work.command.run))
                    )
                  : work.command.run === releaseCommandName
                    ? yield* releaseAtRevision(work, work.command, checkouts).pipe(
                        Effect.catch(notStarted(work.command.run))
                      )
                    : buildsFor !== undefined
                      ? yield* buildAtRevision(work, work.command, buildsFor, checkouts).pipe(
                          Effect.catch(notStarted(work.command.run))
                        )
                      : yield* commandAtBase(work, work.command, checkouts).pipe(
                          Effect.catch(notStarted(work.command.run))
                        )

              if ('failed' in declared) return notStartedOutcome(declared)

              const holding = yield* holdProfileConstraints(input, work, declared.constraints)

              if ('failed' in holding)
                return { status: 'failed', failureSummary: holding.failed } satisfies WorkUnitOutcome

              const chosen = sandboxFor(declared.platform)

              const images = 'images' in declared ? declared.images : undefined

              // A deploy or release stays a process of the Runner's user. Credentials for further repositories are swapped as Secrets are.
              const staysOutside =
                work.command.run === deployCommandName ||
                work.command.run === releaseCommandName ||
                ('approved' in declared && declared.approved !== undefined)

              const place: ImageBuildPlace = staysOutside
                ? undefined
                : (vmOf(chosen) ??
                  (images === undefined
                    ? undefined
                    : yield* input.imageBuilds?.(declared.platform) ?? Effect.undefined))

              if (place !== undefined && 'noVmNow' in place)
                return notStartedOutcome({ failed: imageBuildWithoutVm(place.noVmNow) })

              const inEnvironment = place

              if (images !== undefined && inEnvironment === undefined)
                return notStartedOutcome({ failed: imageBuildWithoutVm() })

              yield* givingRoomBack(work.id, chosen, inEnvironment)

              const checkedOut = yield* checkouts
                .checkout(
                  { runId: work.runId, id: work.id, baseRevision: declared.revision },
                  work.repoBinding,
                  undefined,
                  { seed: declared.seeds && inEnvironment === undefined }
                )
                .pipe(
                  Effect.flatMap(head =>
                    Effect.map(Effect.all([gitAt(head)('rev-parse', 'HEAD'), treeOf(head)]), ([revision, tree]) => ({
                      head,
                      ranAt: { revision: revision.trim(), tree, checks: [] }
                    }))
                  ),
                  Effect.map(checkout => ({ checkout })),
                  Effect.catch(notStarted(work.command.run))
                )

              if ('failed' in checkedOut)
                return { status: 'failed', failureSummary: checkedOut.failed } satisfies WorkUnitOutcome

              const { head, ranAt } = checkedOut.checkout

              if ('missing' in declared)
                return {
                  status: 'completed',
                  evidence: { head: ranAt, commanded: { status: 'missing' } }
                } satisfies WorkUnitOutcome

              const { resolved: command, approved } = declared

              if (command.findsOnly === true)
                return {
                  status: 'completed',
                  evidence: (yield* commandFileFound(command, head))
                    ? { head: ranAt, deployScriptFound: true }
                    : { head: ranAt, commanded: { status: 'missing' } }
                } satisfies WorkUnitOutcome

              const push =
                images?.approved === undefined
                  ? undefined
                  : yield* openApprovedPush(input.registryPush, work, images.approved, command.env, head).pipe(
                      Effect.catch(notStarted(command.run))
                    )

              if (push !== undefined && 'failed' in push) return notStartedOutcome(push)

              const network = {
                ...declared.network,
                hosts: [...declared.network.hosts, ...(push?.opened.hosts ?? [])]
              }

              // Where checks run elsewhere, no claim counted the memory of its Environment.
              if (images !== undefined)
                yield* (
                  inEnvironment?.room?.reserve({
                    kind: 'command',
                    workUnitId: work.id,
                    repoBindingId: work.repoBinding.id
                  }) ?? Effect.void
                )

              const opened =
                inEnvironment === undefined
                  ? undefined
                  : yield* openEnvironment(
                      inEnvironment,
                      'command',
                      work,
                      network,
                      input.followHosts,
                      environmentBudget,
                      {
                        clone: repositoryClone(input.rootDir, work.repoBinding.id),
                        worktrees: [head],
                        branches: [
                          work.repoBinding.defaultTargetBranch,
                          ...originBranches([work.revision, work.baseline, command.runBase]),
                          ...(command.branch === undefined ? [] : [command.branch])
                        ]
                      },
                      {
                        startsFrom: yield* snapshotsFor(
                          inEnvironment,
                          'snapshots' in declared ? declared.snapshots : undefined,
                          'command'
                        )
                      }
                    )

              const sandbox = opened ?? (yield* runnableSandbox(outsideEnvironment(chosen)))

              // The API hands a full deploy or release command only to an authorized Runner or the Run owner's personal one.
              const runsAsOwner =
                input.runsDeployScripts === true &&
                (command.run === deployCommandName || command.run === releaseCommandName)

              const run = (hosts: readonly string[]) =>
                hostedRunner({ ...network, hosts: [...network.hosts, ...hosts] }, sandbox, declared.seeds)(head)

              const commanded = yield* runApprovedCommand(
                work,
                command,
                head,
                opened === undefined ? (sandbox === undefined ? 'values' : 'for_proxy') : 'for_egress',
                runsAsOwner ? hosts => (call: CheckCall) => run(hosts)({ ...call, runnerGitConfig: true }) : run,
                input.runFiles,
                revocations,
                approved === undefined
                  ? undefined
                  : {
                      source: input.commandRepositories,
                      approved,
                      renewEvery: input.repositoryRenewalEvery
                    },
                images === undefined ? undefined : { push: push?.opened },
                opened === undefined
                  ? Effect.void
                  : Effect.gen(function* () {
                      yield* decidedWithoutSnapshot(
                        opened.environment,
                        Effect.andThen(
                          opened.environment.checkOut(head),
                          runSetup(head, run([]), [], directoriesOf([command]))
                        )
                      )

                      if (command.branch !== undefined) yield* opened.environment.startChange(head)
                    })
              )

              if ('failed' in commanded) return notStartedOutcome(commanded)

              const evidence: VerificationEvidence = {
                head: ranAt,
                commanded: commanded.result,
                ...(commanded.buildDigests === undefined ? undefined : { buildDigests: commanded.buildDigests })
              }

              const { branch } = command

              // A command that failed leaves the Run's branch as it was.
              if (branch === undefined || commanded.result.status !== 'exited' || commanded.result.exitCode !== 0)
                return { status: 'completed', evidence } satisfies WorkUnitOutcome

              return yield* deliverChange(
                work,
                { ...command, branch },
                head,
                evidence,
                Effect.andThen(
                  opened?.environment.bringChange(head) ?? Effect.void,
                  pushCommandChange(checkouts, work, head, branch, declared.signOff, commandPushRetryWait)
                ),
                checkouts,
                input.holdRefusedPush
              )
            }

            if (work.measure !== undefined) {
              const atBase = yield* measureProfileAtBase(work, checkouts)

              if ('failed' in atBase)
                return { status: 'failed', failureSummary: atBase.failed } satisfies WorkUnitOutcome

              const holding = yield* holdProfileConstraints(input, work, atBase.constraints)

              if ('failed' in holding)
                return { status: 'failed', failureSummary: holding.failed } satisfies WorkUnitOutcome

              const { measure } = work
              const chosen = sandboxFor(atBase.constraints.platform)
              const inEnvironment = vmOf(chosen)

              const outside =
                inEnvironment === undefined ? yield* runnableSandbox(outsideEnvironment(chosen)) : undefined

              const startsFrom =
                inEnvironment === undefined
                  ? undefined
                  : yield* snapshotsFor(inEnvironment, atBase.snapshots, 'measure')

              const measured = yield* measureRevisions(
                work,
                measure,
                checkouts,
                inEnvironment === undefined,
                worktrees =>
                  Effect.gen(function* () {
                    const opened =
                      inEnvironment === undefined
                        ? undefined
                        : yield* openEnvironment(
                            inEnvironment,
                            'measure',
                            work,
                            atBase.network,
                            input.followHosts,
                            environmentBudget,
                            {
                              clone: repositoryClone(input.rootDir, work.repoBinding.id),
                              worktrees,
                              branches: [work.repoBinding.defaultTargetBranch, ...originBranches([measure.base])]
                            },
                            { startsFrom }
                          )

                    return {
                      environment: opened?.environment,
                      runIn: hostedRunner(atBase.network, opened ?? outside)
                    }
                  })
              )

              const outcome: WorkUnitOutcome =
                'failed' in measured
                  ? { status: 'failed', failureSummary: measured.failed }
                  : { status: 'completed', evidence: measured.measured }

              return outcome
            }

            const atBase = yield* checksAtBase(work, checkouts)

            if ('failed' in atBase) return { status: 'failed', failureSummary: atBase.failed } satisfies WorkUnitOutcome

            const holding = yield* holdProfileConstraints(input, work, atBase.constraints)

            if ('failed' in holding)
              return { status: 'failed', failureSummary: holding.failed } satisfies WorkUnitOutcome

            const approvedProfile = yield* Effect.result(writeApprovedProfile(atBase.snapshots.read))

            if (Result.isFailure(approvedProfile))
              return {
                status: 'failed',
                failureSummary: `Could not write ${approvedProfileVariable}: ${approvedProfile.failure.message}`
              } satisfies WorkUnitOutcome

            const resolved = yield* (input.resolveChecks ?? unresolvedChecks)(
              work,
              atBase.profile,
              yield* changedFilesOf(work, checkouts)
            )

            if ('refused' in resolved)
              return {
                status: 'failed',
                failureSummary: resolved.refused,
                ...(resolved.failureClass === undefined ? undefined : { failureClass: resolved.failureClass })
              } satisfies WorkUnitOutcome

            const { checks: given } = resolved
            const checkedWork = withHosts(work, atBase.network ?? noRepositoryNetwork)
            const chosen = sandboxFor(atBase.constraints.platform)

            const inEnvironment = vmOf(chosen)

            const sandbox = inEnvironment === undefined ? yield* runnableSandbox(outsideEnvironment(chosen)) : undefined

            // A warm base holds what an install left on this machine.
            const seed = inEnvironment === undefined

            /** Those Kitman revoked since it delivered them, for the checks that start later. */
            const revoked = new Set<string>()

            const checkSecrets: CheckSecrets = {
              values: resolved.secretValues ?? {},
              destinations: resolved.secretDestinations ?? {},
              held: inEnvironment === undefined ? (sandbox === undefined ? 'values' : 'for_proxy') : 'for_egress',
              watch: (values, registry) =>
                revocations === undefined
                  ? Effect.void
                  : Effect.gen(function* () {
                      yield* Effect.ignore(registry.revoke([...revoked]))
                      yield* watchRevocations(work, values, resolved.secretDestinations, registry, {
                        ...revocations,
                        revoked: (asked, held) =>
                          Effect.tap(revocations.revoked(asked, held), names =>
                            Effect.sync(() => names.forEach(name => revoked.add(name)))
                          )
                      })
                    })
            }

            const keep =
              input.runFiles === undefined
                ? undefined
                : checkFileKeeper(
                    work,
                    input.runFiles.client,
                    input.runFiles.storage,
                    resolved.checkFiles ?? work.checkFiles
                  )

            const keeper = (prefix: string) => (keep === undefined ? undefined : { keep, prefix })

            const fetchedRepos = new Set<string>()

            const isCommitSha = (revision: string | undefined) =>
              revision !== undefined && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision)

            const checkoutOnce = (
              checkoutWork: Parameters<RunCheckouts['checkout']>[0],
              options?: { readonly seed?: boolean; readonly removeOnClose?: boolean }
            ) =>
              Effect.gen(function* () {
                const alreadyFetched = fetchedRepos.has(work.repoBinding.id)

                const alreadyHeldSha =
                  isCommitSha(checkoutWork.baseRevision) &&
                  (yield* checkouts.holds(work.repoBinding, checkoutWork.baseRevision))

                const shouldFetch = !alreadyFetched && !alreadyHeldSha

                const worktree = yield* checkouts.checkout(checkoutWork, work.repoBinding, undefined, {
                  ...options,
                  fetch: shouldFetch
                })

                if (shouldFetch) fetchedRepos.add(work.repoBinding.id)

                return worktree
              })

            const headAt = (baseRevision: string | undefined) =>
              checkoutOnce(
                { runId: work.runId, id: work.id, ...(baseRevision === undefined ? undefined : { baseRevision }) },
                { seed }
              )

            const baselineAt = (baseRevision?: string) =>
              checkoutOnce(
                {
                  runId: work.runId,
                  id: `${work.id}-baseline`,
                  ...(baseRevision === undefined ? undefined : { baseRevision })
                },
                { removeOnClose: true, seed }
              )

            const pathsSkipped = resolved.skipped !== undefined && resolved.skipped.length > 0

            // A pipeline reports its head alone; the agent that fixes a failure compares it with the target itself.
            const pipelineOnly = !pathsSkipped && given.length > 0 && given.every(check => check.pipeline === true)

            const baseBranch = work.baseline ?? `origin/${work.repoBinding.defaultTargetBranch}`

            // Read before any check reads it: should it move meanwhile, their evidence counts for the older head alone.
            const targetHeadIn = (worktree: string) =>
              given.some(check => check.readsTarget === true) ? commitAt(worktree, baseBranch) : Effect.undefined

            const checkedOut = Effect.gen(function* () {
              const worktree = yield* headAt(work.revision)
              const targetHead = yield* targetHeadIn(worktree)

              if (pipelineOnly) return { head: worktree, targetHead, baseline: worktree }

              const branchPoint = yield* branchPointIn(worktree, baseBranch)

              return {
                head: worktree,
                targetHead,
                // A base branch merged and deleted leaves the default branch's head: once squashed, the merge base with
                // that branch would lack the base branch's own changes.
                baseline: yield* baselineAt(branchPoint ?? work.baseline).pipe(Effect.catch(() => baselineAt()))
              }
            })

            const ownImage =
              inEnvironment === undefined || atBase.image === undefined
                ? undefined
                : yield* projectImageAtBase(
                    work,
                    checkouts,
                    repositoryClone(input.rootDir, work.repoBinding.id),
                    atBase.image
                  )

            const leftBehind =
              inEnvironment === undefined
                ? undefined
                : yield* takeLeftChecks({
                    ...inEnvironment,
                    network: environmentNetwork(inEnvironment, work, atBase.network ?? noRepositoryNetwork),
                    listed: yield* hostsAtClaim(work),
                    budget: environmentBudget,
                    project: ownImage,
                    workUnitId: work.id
                  })

            /** The commits an earlier attempt checks, whatever its branches name now. */
            const checkedOutAt = (revisions: CheckRevisions) =>
              Effect.gen(function* () {
                const worktree = yield* headAt(revisions.head)

                return {
                  head: worktree,
                  targetHead: revisions.targetHead ?? (yield* targetHeadIn(worktree)),
                  baseline: yield* baselineAt(revisions.baseline)
                }
              })

            const { head, targetHead, baseline, left } = yield* leftBehind === undefined
              ? Effect.map(checkedOut, at => ({ ...at, left: undefined }))
              : checkedOutAt(leftBehind.revisions).pipe(
                  Effect.map(at => ({ ...at, left: leftBehind })),
                  Effect.catch(error =>
                    Effect.gen(function* () {
                      yield* Effect.logWarning('check_environment_not_taken_up', error.message)
                      yield* inEnvironment?.environments.remove(leftBehind.environment) ?? Effect.void

                      return { ...(yield* checkedOut), left: undefined }
                    })
                  )
                )

            /** A checkout in an Environment is a repository of its own already. */
            const ownRepositoryFor = (worktree: string, due: readonly RepositoryCheck[]) =>
              inEnvironment === undefined && due.some(check => check.pipeline === true)
                ? ownRepository(
                    worktree,
                    repositoryClone(input.rootDir, work.repoBinding.id),
                    work.repoBinding.defaultTargetBranch
                  )
                : Effect.void

            yield* ownRepositoryFor(head, given)

            const opened =
              inEnvironment === undefined
                ? undefined
                : yield* openEnvironment(
                    inEnvironment,
                    'check',
                    work,
                    atBase.network ?? noRepositoryNetwork,
                    input.followHosts,
                    environmentBudget,
                    {
                      clone: repositoryClone(input.rootDir, work.repoBinding.id),
                      worktrees: [head, baseline],
                      branches: [work.repoBinding.defaultTargetBranch, ...originBranches([work.baseline])]
                    },
                    {
                      project: ownImage,
                      startsFrom:
                        left === undefined ? yield* snapshotsFor(inEnvironment, atBase.snapshots, 'check') : undefined,
                      left,
                      revisions: {
                        head: yield* commitOf(head),
                        baseline: yield* commitOf(baseline),
                        ...(targetHead === undefined ? undefined : { targetHead })
                      }
                    }
                  )

            const environment = opened?.environment
            const runChecksIn = hostedRunner(atBase.network ?? noRepositoryNetwork, opened ?? sandbox)

            const headTree = yield* treeOf(head)
            const baselineTree = yield* treeOf(baseline)
            const trees = headTree === baselineTree ? [headTree] : [headTree, baselineTree]
            const setupKey = setupKeyOf(atBase.setup)
            const setup = testDigest(ownImage === undefined ? setupKey : `${setupKey}:${projectImageName(ownImage)}`)

            const sameTree = yield* commitsOfTree(work, head, headTree, resolved.greenCommits ?? [], checkouts)

            // What a check showed in a checkout set up another way, or in another image, may not hold in this one.
            const known = (yield* input.known(work, trees, {
              ...(targetHead === undefined ? undefined : { targetHead }),
              ...(sameTree.length === 0 ? undefined : { sameTree })
            })).filter(entry => entry.setup === undefined || entry.setup === setup)

            const daemonNetwork = checkDaemonNetwork(checkedWork, sandbox, head, cache)

            const onServices = namesGivenPostgres(given, atBase.postgresChecks)

            const services = (id: string): CheckServices => ({
              id,
              backend: sandbox?.backend,
              environment,
              checkTimeout: input.checkTimeout,
              platform: (sandbox?.backend === 'srt' ? sandbox.platform : undefined) ?? process.platform,
              postgres: input.postgres,
              docker: input.docker,
              network: daemonNetwork,
              secrets: checkSecrets,
              approvedProfile: approvedProfile.success,
              ...(input.checkHistory === undefined
                ? undefined
                : { history: { of: input.checkHistory, repository: work.repoBinding.id } }),
              postgresChecks: onServices
            })

            const sameCheck = (a: { readonly name: string; readonly command: string }) => (b: typeof a) =>
              a.name === b.name && a.command === b.command

            const usesServices = (check: { readonly name: string; readonly command: string }) =>
              given.some(
                entry =>
                  (sameCheck(entry)(check) || sameCheck(wholeCheck(entry))(check)) &&
                  entry.pipeline !== true &&
                  onServices.includes(entry.name)
              )

            const comparable = headTree !== baselineTree
            const headRevision = yield* commitOf(head)
            const noteAtHead = finished.noting({ revision: headRevision, tree: headTree, setup })

            const baselineRevision = comparable ? yield* commitOf(baseline) : undefined

            const noteAtBaseline = finished.noting({
              revision: baselineRevision ?? headRevision,
              tree: baselineTree,
              setup
            })

            // A failure stored before a fresh service could judge it, as a baseline's is, runs again at the head.
            const headKnown = known.filter(
              entry => !(comparable && entry.tree === headTree && entry.unjudgedFailure === true && usesServices(entry))
            )

            // A tree with nothing changed has nothing affected, and one the whole check already ran on needs no part of it.
            const checks = given.map(check => {
              const whole = wholeCheck(check)

              return !comparable || headKnown.some(entry => entry.tree === headTree && sameCheck(whole)(entry))
                ? whole
                : check
            })

            const runHeadChecksIn = (worktree: string) => (call: CheckCall) =>
              runChecksIn(worktree)(
                baselineRevision === undefined
                  ? call
                  : { ...call, env: { KITMAN_BASE_REVISION: baselineRevision, ...call.env } }
              )

            const machineWarmBase: WarmBaseSource = {
              repository: repositoryClone(input.rootDir, work.repoBinding.id),
              repoBindingId: work.repoBinding.id,
              trunk: headRef(work.repoBinding.defaultTargetBranch),
              trunkSetup: atBase.profile.branch === work.repoBinding.defaultTargetBranch,
              bases: checkouts.warmBases,
              seededInfo: checkouts.seededInfo,
              installTrunk: setupKey =>
                Effect.gen(function* () {
                  const trunk = yield* checkoutOnce(
                    { runId: work.runId, id: `${work.id}-trunk` },
                    { removeOnClose: true }
                  )

                  // Its own setup: the Run's base branch can name another, which only counts for that branch.
                  const own = yield* setupCommand(yield* readRepositoryProfile(trunk, work.repoBinding.pathPrefix))

                  if (setupKeyOf(own) !== setupKey) return undefined
                  yield* installIn(trunk, runChecksIn(trunk), own)

                  return trunk
                })
            }

            const warmBaseContext = seed ? machineWarmBase : undefined

            const firstHead = yield* runChecks(
              head,
              checks,
              headTree,
              headKnown,
              runHeadChecksIn(head),
              keeper(''),
              services(work.id),
              atBase.setup,
              warmBaseContext,
              ran => noteAtHead(ran.evidence)
            ).pipe(Effect.scoped)

            const failedOnPostgres = firstHead.filter(
              ran =>
                ran.evidence.status === 'failed' && !ranOutOfTime(ran) && ran.onPostgres && usesServices(ran.evidence)
            )

            const heldAtHead = (check: { readonly name: string; readonly command: string }) =>
              headKnown.find(held => held.tree === headTree && sameCheck(check)(held))

            const heldHead = checks.flatMap(check => {
              const entry = heldAtHead(check)
              const held = entry === undefined ? undefined : heldRun(entry)

              return held === undefined ? [] : [held]
            })

            // A test one check skipped at the head ran there when another check ran it.
            const ranAtHead = new Set([...firstHead, ...heldHead].flatMap(ran => ran.evidence.tests.ranDigests))

            const ranInAnyHead = (id: string) =>
              firstHead.some(other => {
                const outcome = other.statuses.get(id)

                return outcome === 'passed' || outcome === 'failed'
              }) || ranAtHead.has(testDigest(id))

            const trackedIn = (worktree: string) =>
              Effect.map(gitAt(worktree)('ls-files', '-z'), listed => listed.split('\0').filter(file => file !== ''))

            const trackedAtHead = yield* Effect.cached(trackedIn(head))

            const trackedFiles = yield* Effect.cached(
              Effect.all({ baseline: trackedIn(baseline), head: trackedAtHead })
            )

            const askOfBaseline = (
              check: SelectedCheck
            ): Effect.Effect<BaselineAsk, Effect.Error<typeof trackedFiles>, Effect.Services<typeof trackedFiles>> =>
              Effect.gen(function* () {
                const ran = [...firstHead, ...heldHead].find(entry => sameCheck(entry.evidence)(check))

                // What Kitman holds of the whole check there still tells whether it passed.
                if (ran !== undefined && ranOutOfTime(ran)) return { asks: 'nothing' }

                // A pipeline check runs there only where it failed at the head, to tell a failure the baseline shares.
                if (check.pipeline === true) return { asks: ran?.evidence.status === 'failed' ? 'whole' : 'nothing' }

                if (check.fullCommand === undefined) return { asks: 'whole' }

                // Stored evidence without a report names no test to ask of.
                if (ran === undefined) return { asks: heldAtHead(check)?.passed === true ? 'nothing' : 'whole' }

                const { status, tests } = ran.evidence
                const failures = failuresOf(ran)
                const skipped = skippedIn(ran).filter(id => !ranInAnyHead(id))

                if (status === 'failed') {
                  if (tests.failuresSince?.baselineTree === baselineTree) return { asks: 'nothing' }

                  if (tests.reports === 0 || hasNone(failures) || named(failures).length >= maxFailedTests)
                    return { asks: 'whole' }
                } else if (skipped.length === 0 || tests.skipsSince?.baselineTree === baselineTree)
                  return { asks: 'nothing' }

                // What is stored of the whole check there does for any but a failure that needs each test's outcome, and
                // for skipped tests when it names those that ran.
                if (
                  !failedOnPostgres.some(failed => failed === ran) &&
                  known.some(
                    entry =>
                      entry.tree === baselineTree &&
                      sameCheck(wholeCheck(check))(entry) &&
                      (status === 'failed' || knownTests(entry) !== undefined)
                  )
                )
                  return { asks: 'whole' }

                const failed = status === 'failed' ? [...failures.reported, ...failures.printed] : []

                return askedOfFiles(check, [...failed, ...skipped], yield* trackedFiles) ?? { asks: 'whole' }
              })

            const asked = yield* Effect.forEach(checks, check =>
              Effect.map(askOfBaseline(check), ask => ({ check, ask }))
            )

            const wholeOf = (evidence: { readonly name: string; readonly command: string }) => {
              const check = checks.find(sameCheck(evidence))

              return check === undefined ? evidence : wholeCheck(check)
            }

            const narrowed = asked.flatMap(({ check, ask }) =>
              ask.asks === 'files' && ask.files.length > 0 ? [{ ...ask, of: check }] : []
            )

            const failedAtHead = (check: SelectedCheck) =>
              [...firstHead, ...heldHead].some(
                ran => ran.evidence.status === 'failed' && sameCheck(check)(ran.evidence)
              )

            // The baseline's evidence of such a failure is run again, for the outcome of each of its tests.
            const rejudged = (entry: KnownEvidence) =>
              entry.tree === baselineTree &&
              (failedOnPostgres.some(ran => sameCheck(wholeOf(ran.evidence))(entry)) ||
                narrowed.some(ask => failedAtHead(ask.of) && sameCheck(ask.check)(entry)))

            const atBaselineToo = [
              ...asked.flatMap(({ check, ask }) => (ask.asks === 'whole' ? [wholeCheck(check)] : [])),
              ...narrowed.map(ask => ask.check)
            ]

            const saysNothing = (entry: KnownEvidence) =>
              entry.tree === baselineTree &&
              knownTests(entry) === undefined &&
              narrowed.some(ask => sameCheck(ask.check)(entry))

            /** Runs the check `ask` is of in `worktree`, with the files it names as the only ones changed. */
            const runFilesIn =
              (worktree: string, run: ReturnType<typeof runChecksIn>, ask: FilesAsk) => (call: CheckCall) =>
                Effect.gen(function* () {
                  const within = (command: string) => run({ command, cwd: worktree, filesDir: call.filesDir })
                  const revision = (yield* gitAt(worktree)('rev-parse', 'HEAD')).trim()

                  const before = yield* environment === undefined
                    ? addFilesLast(worktree, ask.files)
                    : addFilesLastWithin(within, ask.files)

                  const ran = yield* run({
                    ...call,
                    command: ask.runs,
                    env: { ...call.env, KITMAN_BASE_REVISION: before }
                  })

                  yield* environment === undefined
                    ? restoreHistory(worktree, revision)
                    : restoreHistoryWithin(within, revision)

                  return ran
                })

            const runBaselineChecks = (call: CheckCall) =>
              Effect.gen(function* () {
                const run = runChecksIn(baseline)

                const ask = narrowed.find(({ check }) => check.name === call.name && check.command === call.command)

                return yield* ask === undefined ? run(call) : runFilesIn(baseline, run, ask)(call)
              })

            const baselineKnown = known.filter(entry => !rejudged(entry) && !saysNothing(entry))

            const baselineDue = atBaselineToo.filter(
              check => !baselineKnown.some(entry => entry.tree === baselineTree && sameCheck(check)(entry))
            )

            if (comparable) yield* ownRepositoryFor(baseline, baselineDue)

            /** Whether a run of some tests' files alone says too little of them, so the whole check runs instead. */
            const isUntoldRun = (ran: RanCheck) =>
              narrowed.some(ask => sameCheck(ask.check)(ran.evidence) && !ask.toldBy(ran))

            const runAtBaseline = (due: readonly SelectedCheck[], name: string, stored = baselineKnown) =>
              runChecks(
                baseline,
                due,
                baselineTree,
                stored,
                runBaselineChecks,
                keeper(`${name}-`),
                services(`${work.id}-${name}`),
                atBase.setup,
                warmBaseContext,
                ran => (isUntoldRun(ran) ? Effect.void : noteAtBaseline(ran.evidence))
              ).pipe(Effect.scoped)

            const firstAtBaseline = comparable ? yield* runAtBaseline(atBaselineToo, 'baseline') : []

            const untold = firstAtBaseline.filter(isUntoldRun)

            const isUntold = (ask: BaselineAsk) =>
              ask.asks === 'files' && untold.some(ran => sameCheck(ask.check)(ran.evidence))

            const askWhole: BaselineAsk = { asks: 'whole' }
            const compared = asked.map(({ check, ask }) => ({ check, ask: isUntold(ask) ? askWhole : ask }))
            const wholeInstead = asked.flatMap(({ check, ask }) => (isUntold(ask) ? [wholeCheck(check)] : []))

            const baselineRan = [
              ...firstAtBaseline.filter(ran => !untold.includes(ran)),
              ...(yield* runAtBaseline(wholeInstead, 'baseline-whole'))
            ]

            const askOf = (evidence: { readonly name: string; readonly command: string }) =>
              compared.find(({ check }) => sameCheck(check)(evidence))?.ask

            /** The check a result at the head is of, as it runs at the baseline. */
            const atBaselineOf = (evidence: { readonly name: string; readonly command: string }) => {
              const ask = askOf(evidence)

              return ask?.asks === 'files' ? ask.check : wholeOf(evidence)
            }

            // A rerun that fails a test the first run did not has the whole check run there after all.
            const mayRunLater = compared.some(({ check, ask }) => check.pipeline !== true && ask.asks !== 'whole')

            if (!pipelineOnly && !mayRunLater)
              yield* Effect.ignore(
                checkouts.removeWorktree({ runId: work.runId, id: `${work.id}-baseline` }, work.repoBinding)
              )

            /** The check run once more at the head's revision, in a clean checkout with a fresh install and service. */
            const onFreshService = (
              check: VerificationWorkUnit['checks'][number],
              attempt: string,
              onPostgres: boolean,
              files?: FilesAsk
            ) =>
              Effect.gen(function* () {
                const worktree = yield* checkoutOnce(
                  { runId: work.runId, id: `${work.id}-rerun-${attempt}`, baseRevision: headRevision },
                  { removeOnClose: true, seed }
                )

                yield* ownRepositoryFor(worktree, [check])

                const run = runHeadChecksIn(worktree)
                const fresh = services(`${work.id}-rerun-${attempt}`)
                const seeded = seed ? checkouts.seededInfo(worktree) : undefined
                const exactSeeded = seeded?.seeded === true && seeded.exact && seeded.setupKey === setupKey

                if (!exactSeeded)
                  yield* decidedWithoutSnapshot(
                    environment,
                    setUp(
                      worktree,
                      run,
                      atBase.setup,
                      directoriesOf([check]),
                      environment,
                      dockerNeedsOf([check], fresh.postgresChecks)
                    )
                  )

                const postgres = yield* startedCheckPostgres(worktree, fresh, run, [check])

                if (postgres === undefined && onPostgres) return undefined

                if (files === undefined) return yield* runCheck(worktree, check, run, keeper('rerun-'), fresh, postgres)

                const ran = yield* runCheck(
                  worktree,
                  files.check,
                  runFilesIn(worktree, run, files),
                  keeper('rerun-'),
                  fresh,
                  postgres
                )

                return { ...ran, evidence: { ...ran.evidence, name: check.name, command: check.command } }
              }).pipe(Effect.scoped)

            /**
             * The files at the head that hold the tests a fresh service judges. Undefined when only the whole check can
             * tell: it takes no files, was not run just now, or did not name each test that failed.
             */
            const filesToRejudge = (check: SelectedCheck, ran: RanCheck, skipped: readonly string[]) =>
              Effect.gen(function* () {
                if (check.fullCommand === undefined || check.pipeline === true || heldHead.includes(ran))
                  return undefined
                const failures = failuresOf(ran)

                const isFailed = ran.evidence.status === 'failed'

                if (isFailed && (hasNone(failures) || named(failures).length >= maxFailedTests)) return undefined
                const failed = isFailed ? [...failures.reported, ...failures.printed] : []

                // The baseline's checkout may be gone by now.
                const atHead = yield* trackedAtHead
                const ask = askedOfFiles(check, [...failed, ...skipped], { baseline: atHead, head: atHead })

                return ask === undefined || ask.files.length === 0 ? undefined : ask
              })

            const baselineKnownPassed = (check: { readonly name: string; readonly command: string }) =>
              comparable &&
              known.some(
                entry =>
                  entry.tree === baselineTree && sameCheck(atBaselineOf(check))(entry) && entry.unjudgedFailure !== true
              )

            /** A head check's evidence once what it needs run again has been; `ran` itself when that is nothing. */
            const settledHead = (ran: RanCheck, attempt: number) =>
              Effect.gen(function* () {
                const check = checks.find(sameCheck(ran.evidence))
                const atBaseline = baselineRan.find(other => sameCheck(other.evidence)(atBaselineOf(ran.evidence)))

                const knownBaseline = known.find(
                  entry => entry.tree === baselineTree && sameCheck(atBaselineOf(ran.evidence))(entry)
                )

                if (check === undefined || ranOutOfTime(ran)) return ran.evidence

                const postgresJudgesFailure =
                  atBaseline !== undefined &&
                  failedOnPostgres.some(failed => failed === ran) &&
                  passedAtBaseline(ran, atBaseline)

                const pipelineJudgesFailure =
                  check.pipeline === true &&
                  ran.evidence.status === 'failed' &&
                  ((atBaseline !== undefined && passedAtBaseline(ran, atBaseline)) ||
                    (atBaseline === undefined && baselineKnownPassed(ran.evidence)))

                const judgesFailure = postgresJudgesFailure || pipelineJudgesFailure

                // A suite whose setup failed at the baseline too, or whose tests it skipped all, leaves the gate as it is.
                const setupFailed =
                  comparable && check.pipeline !== true && ran.evidence.status === 'failed'
                    ? failedInSetup(ran).filter(suite => {
                        const before = atBaseline === undefined ? undefined : outcomeIn(atBaseline.statuses, suite)

                        return before !== 'failed' && before !== 'skipped'
                      })
                    : []

                const skippedOnHead = (() => {
                  if (!comparable || ran.evidence.tests.reports === 0) return []

                  const headSkipped = skippedIn(ran)

                  if (headSkipped.length === 0) return []

                  const before = ran.evidence.tests.skipsSince

                  if (askOf(ran.evidence)?.asks === 'nothing' && before?.baselineTree === baselineTree) {
                    const since = new Set(before.skippedSinceBaseline)

                    return headSkipped.filter(id => since.has(id) && !ranInAnyHead(id))
                  }

                  if (atBaseline !== undefined) {
                    if (atBaseline.evidence.tests.reports === 0) return []

                    if (atBaseline.statuses.size > 0)
                      return headSkipped.filter(id => {
                        if (ranInAnyHead(id)) return false
                        const before = atBaseline.statuses.get(id)

                        return before === 'passed' || before === 'failed'
                      })

                    return (
                      testsNotRun(
                        storableTests(ran.evidence.tests),
                        storableTests(atBaseline.evidence.tests),
                        ranAtHead
                      )?.skippedSinceBaseline.map(reportedTestId) ?? []
                    )
                  }

                  if (knownBaseline?.skippedTests === undefined || knownBaseline.ranDigests === undefined) return []

                  const skippedOnBaseline = new Set(knownBaseline.skippedTests.map(reportedTestId))
                  const ranOnBaseline = new Set(knownBaseline.ranDigests)
                  const baselineTruncated = knownBaseline.ranDigests.length >= maxRanDigests

                  return headSkipped.filter(
                    id =>
                      !skippedOnBaseline.has(id) &&
                      !ranInAnyHead(id) &&
                      (ranOnBaseline.has(testDigest(id)) || baselineTruncated)
                  )
                })()

                const settledBefore = new Set(ran.evidence.tests.skippedRerun?.skippedTests)
                const unsettled = skippedOnHead.some(id => !settledBefore.has(id))

                const unfiltered =
                  check.pipeline === true || check.fullCommand !== undefined
                    ? undefined
                    : unfilteredTestCommand(check.command)

                const newSkippedOnHead = (() => {
                  if (unfiltered === undefined || !comparable || ran.evidence.tests.reports === 0) return []
                  const headSkipped = skippedIn(ran)

                  if (headSkipped.length === 0) return []
                  const before = ran.evidence.tests.skipsSince

                  if (askOf(ran.evidence)?.asks === 'nothing' && before?.baselineTree === baselineTree) {
                    const since = new Set(before.newNotRun)

                    return headSkipped.filter(id => since.has(id) && !ranInAnyHead(id))
                  }

                  if (atBaseline !== undefined) {
                    if (atBaseline.evidence.tests.reports === 0) return []

                    return (
                      testsNotRun(
                        storableTests(ran.evidence.tests),
                        storableTests(atBaseline.evidence.tests),
                        ranAtHead
                      )?.newNotRun.map(reportedTestId) ?? []
                    )
                  }

                  if (
                    knownBaseline?.skippedTests === undefined ||
                    knownBaseline.ranDigests === undefined ||
                    knownBaseline.ranDigests.length >= maxRanDigests
                  )
                    return []

                  const skippedOnBaseline = new Set(knownBaseline.skippedTests.map(reportedTestId))
                  const ranOnBaseline = new Set(knownBaseline.ranDigests)

                  return headSkipped.filter(
                    id => !skippedOnBaseline.has(id) && !ranInAnyHead(id) && !ranOnBaseline.has(testDigest(id))
                  )
                })()

                const unsettledNew = newSkippedOnHead.filter(id => !settledBefore.has(id))

                if (!judgesFailure && setupFailed.length === 0 && !unsettled && unsettledNew.length === 0)
                  return ran.evidence

                const onPostgres = ran.onPostgres || atBaseline?.onPostgres === true

                const runUnfiltered = (current: RanCheck['evidence'], targets: readonly string[]) =>
                  Effect.gen(function* () {
                    if (unfiltered === undefined || targets.length === 0) return current
                    const unfilteredCheck = { ...check, command: unfiltered }

                    const again = yield* onFreshService(unfilteredCheck, `${attempt}-unfiltered`, onPostgres).pipe(
                      Effect.catchIf(
                        error => !(error instanceof CheckRanOutOfMemory),
                        () => Effect.undefined
                      )
                    )

                    return again === undefined
                      ? current
                      : withNewSkippedRerun(
                          current === ran.evidence ? ran : { ...ran, evidence: current, statuses: new Map() },
                          again,
                          targets
                        )
                  })

                if (!judgesFailure && setupFailed.length === 0 && !unsettled)
                  return yield* runUnfiltered(ran.evidence, unsettledNew)

                const skippedOnlyRerun = !judgesFailure && setupFailed.length === 0
                const files = yield* filesToRejudge(check, ran, skippedOnHead)

                const rerun = Effect.gen(function* () {
                  if (files === undefined) return yield* onFreshService(check, `${attempt}`, onPostgres)
                  const some = yield* onFreshService(check, `${attempt}`, onPostgres, files)

                  return some === undefined || ranOutOfTime(some) || files.toldBy(some)
                    ? some
                    : yield* onFreshService(check, `${attempt}-whole`, onPostgres)
                })

                const again = yield* skippedOnlyRerun
                  ? rerun.pipe(
                      Effect.catchIf(
                        error => !(error instanceof CheckRanOutOfMemory),
                        () => Effect.undefined
                      )
                    )
                  : rerun

                const settled =
                  again === undefined
                    ? skippedOnHead.length === 0
                      ? ran.evidence
                      : {
                          ...ran.evidence,
                          tests: {
                            ...ran.evidence.tests,
                            skippedRerun: { ...ran.evidence.tests.skippedRerun, rerunFailed: true }
                          }
                        }
                    : afterFreshService(
                        heldHead.includes(ran) ? withOutcomesOf(ran, again) : ran,
                        again,
                        judgesFailure ? undefined : { reported: setupFailed, printed: [] },
                        skippedOnHead
                      )

                const settledRan = new Set(settled.tests.ranDigests)

                return yield* runUnfiltered(
                  settled,
                  unsettledNew.filter(id => !settledRan.has(testDigest(id)))
                )
              })

            /** `first`'s settled evidence with how its skips compare with a baseline asked of them alone. */
            const withSkipsSince = (first: RanCheck, evidence: RanCheck['evidence']): RanCheck['evidence'] => {
              const ask = askOf(evidence)
              const held = first.evidence.tests.skipsSince

              // A rerun's evidence lacks the comparison the baseline was not asked for again.
              if (ask?.asks === 'nothing' && held?.baselineTree === baselineTree && evidence !== first.evidence)
                return { ...evidence, tests: { ...evidence.tests, skipsSince: held } }

              if (ask?.asks !== 'files') return evidence
              const ran = baselineRan.find(other => sameCheck(other.evidence)(ask.check))

              const atBaseline =
                ask.files.length === 0
                  ? noTests
                  : ran === undefined
                    ? knownTests(known.find(entry => entry.tree === baselineTree && sameCheck(ask.check)(entry)))
                    : storableTests(ran.evidence.tests)

              const notRun = testsNotRun(storableTests(evidence.tests), atBaseline, ranAtHead)

              return notRun === undefined
                ? evidence
                : {
                    ...evidence,
                    tests: {
                      ...evidence.tests,
                      skipsSince: {
                        baselineTree,
                        skippedSinceBaseline: notRun.skippedSinceBaseline.map(reportedTestId),
                        newNotRun: notRun.newNotRun.map(reportedTestId)
                      }
                    }
                  }
            }

            /** A failure's settled evidence with how its failed tests compare with a baseline asked of them alone. */
            const withFailuresSince = (first: RanCheck, evidence: RanCheck['evidence']): RanCheck['evidence'] => {
              const ask = askOf(evidence)
              const failed = evidence.tests.failedTests ?? []
              const failures = failuresOf(first)
              const asked = new Set(named(failures))

              const compared = (atBaseline: FailuresSince['atBaseline']) => ({
                ...evidence,
                tests: { ...evidence.tests, failuresSince: { baselineTree, atBaseline } }
              })

              if (evidence.status !== 'failed' || first.evidence.status !== 'failed') return evidence

              if (ask?.asks === 'nothing' && evidence === first.evidence) return evidence

              if (failed.length === 0 || !failed.every(name => asked.has(name))) {
                if (evidence.tests.failuresSince === undefined) return evidence
                const { failuresSince: _ofOtherFailures, ...tests } = evidence.tests

                return { ...evidence, tests }
              }

              if (ask?.asks === 'nothing') {
                const held = first.evidence.tests.failuresSince

                return held?.baselineTree === baselineTree ? compared(held.atBaseline) : evidence
              }

              if (ask?.asks !== 'files') return evidence

              if (ask.files.length === 0) return compared('notAllRan')
              const ran = baselineRan.find(other => sameCheck(other.evidence)(ask.check))

              if (ran === undefined) return evidence
              const failedThere = new Set(named(failedIn(ran, failures)))
              const passedThere = new Set(named(passedIn(ran, failures)))

              if (failed.every(name => failedThere.has(name))) return compared('failed')

              if (failed.some(name => failedThere.has(name))) return compared('someFailed')

              return compared(failed.every(name => passedThere.has(name)) ? 'passed' : 'notAllRan')
            }

            const withComparison = (first: RanCheck, evidence: RanCheck['evidence']) =>
              withFailuresSince(first, withSkipsSince(first, evidence))

            const ranHeadChecks = yield* Effect.forEach(firstHead, (ran, index) =>
              settledHead(ran, index + 1).pipe(
                Effect.map(settled => withComparison(ran, settled)),
                Effect.tap(noteAtHead)
              )
            )

            const recheckedHeadChecks = yield* Effect.forEach(heldHead, (held, index) =>
              Effect.gen(function* () {
                const evidence = withComparison(held, yield* settledHead(held, firstHead.length + index + 1))

                if (evidence === held.evidence) return []
                const rechecked = { ...evidence, rechecked: true }
                yield* noteAtHead(rechecked)

                return [rechecked]
              })
            )

            const headChecks = [...ranHeadChecks, ...recheckedHeadChecks.flat()]

            // A failure those files say nothing of is compared with the whole check, so one the baseline shares is not
            // charged to the change.
            const uncompared = compared.filter(
              ({ check, ask }) =>
                check.pipeline !== true &&
                ask.asks !== 'whole' &&
                headChecks.some(
                  evidence =>
                    evidence.status === 'failed' &&
                    evidence.exitCode !== undefined &&
                    sameCheck(check)(evidence) &&
                    evidence.tests.failuresSince?.baselineTree !== baselineTree
                )
            )

            const ofUncompared = (evidence: RanCheck['evidence']) =>
              uncompared.some(({ ask }) => ask.asks === 'files' && sameCheck(ask.check)(evidence))

            const wholeOfFailed = yield* runAtBaseline(
              uncompared.map(({ check }) => wholeCheck(check)),
              'baseline-whole',
              known
            )

            const baselineChecks = [...baselineRan, ...wholeOfFailed].flatMap(({ evidence }) =>
              ofUncompared(evidence) || known.some(entry => entry.tree === baselineTree && sameCheck(evidence)(entry))
                ? []
                : [evidence]
            )

            return {
              status: 'completed',
              evidence: {
                // The commit checked, which a branch name asked for would no longer name once the branch moves.
                head: {
                  revision: headRevision,
                  tree: headTree,
                  setup,
                  checks: headChecks
                },
                ...(baselineRevision === undefined
                  ? undefined
                  : {
                      baseline: {
                        revision: baselineRevision,
                        tree: baselineTree,
                        setup,
                        checks: baselineChecks
                      }
                    }),
                ...(pathsSkipped ? { skipped: resolved.skipped } : undefined)
              }
            } satisfies WorkUnitOutcome
          })
        )
      ).pipe(
        Effect.catchTag('CheckStalled', ({ check, after }) =>
          Effect.fail(new CheckStalled({ check, after, finished: finished.found() }))
        )
      )
    }).pipe(
      Effect.catchTags({
        InstallFailed: error => Effect.succeed<WorkUnitOutcome>({ status: 'failed', failureSummary: error.message }),
        PrepareFailed: error => Effect.succeed<WorkUnitOutcome>({ status: 'failed', failureSummary: error.message }),
        ProjectImageRefused: error =>
          Effect.succeed<WorkUnitOutcome>({ status: 'failed', failureSummary: error.message }),
        CheckRanOutOfMemory: ({ message, work: ranOut, memoryMib, images }) =>
          Effect.succeed<WorkUnitOutcome>({
            status: 'failed',
            failureSummary: message,
            outOfMemory: { work: ranOut, memoryMib, ...(images === undefined ? undefined : { images }) }
          }),
        ServicesUnavailable: error =>
          Effect.succeed<WorkUnitOutcome>({
            status: 'failed',
            failureSummary: error.message,
            // A sandbox the Runner lacks is none of the services a check needs.
            ...(error.hostCause === 'sandbox' ? undefined : { failureClass: 'ServicesUnavailable' }),
            ...(error.hostCause === undefined ? undefined : { hostCause: error.hostCause })
          })
      }),
      // A command's error on a Runner that is still running fails its Step; only a Runner that stops interrupts it.
      Effect.catch(error => {
        // A command meets `ForgeUnreachable` here only before it runs, so it can be offered again.
        if (work.command === undefined || error instanceof CheckEnvironmentLost || error instanceof ForgeUnreachable)
          return Effect.fail(error)
        const hostCause = hostCauseOfError(error)

        return Effect.succeed<WorkUnitOutcome>({
          status: 'failed',
          failureSummary: redactCommandError(work.command, error.message),
          ...(hostCause === undefined ? undefined : { hostCause })
        })
      }),
      Effect.flatMap((outcome: WorkUnitOutcome | HeldBack) =>
        Effect.map(input.disks ?? Effect.succeed([]), disks =>
          outcome.status === 'deferred' ? outcome : verifiedOnHost(outcome, disks)
        )
      ),
      Effect.scoped
    )

const redactCommandError = (command: CommandWork, message: string) =>
  redactedWith(Object.values(command.secretValues ?? {}))(`${command.run} failed on its Runner: ${message}`)

/**
 * Asks Kitman to select a verification's checks, under its lease, from the Profile its Runner read and the files its
 * change touched.
 */
export const rpcResolveChecks =
  (rpc: RunnerRpcClient) =>
  (work: VerificationWorkUnit, profile: ProfileChecks | undefined, changedFiles: readonly string[] | undefined) =>
    rpc.resolveChecks({
      lease: programLease(work),
      ...(profile === undefined ? undefined : { profile }),
      ...(changedFiles === undefined ? undefined : { changedFiles: [...changedFiles] })
    })

/** Asks Kitman over the Runner RPC channel, under the verification's lease. */
export const rpcKnownEvidence =
  (rpc: RunnerRpcClient) => (work: VerificationWorkUnit, trees: readonly string[], at: EvidenceAt) =>
    rpc.knownEvidence({ lease: programLease(work), trees: [...trees], ...at })

/** Asks Kitman over the Runner RPC channel, under the verification's lease. */
export const rpcHoldRefusedPush =
  (rpc: Pick<RunnerRpcClient, 'holdRefusedPush'>): HoldRefusedPush =>
  (work, held) =>
    rpc.holdRefusedPush({ lease: programLease(work), ...held })
