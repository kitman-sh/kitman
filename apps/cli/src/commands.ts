import { cpus, homedir, hostname, tmpdir, totalmem } from 'node:os'
import { currentDate, toIso } from '@kitman/core/time'
import { Compression } from '@kitman/core/compression'
import { waitingOnWords, type WaitingOn } from '@kitman/core/waiting-on'
import { drainWaitRunLabel, otherRunsWords, queueWords } from '@kitman/core/run-queue'
import { type JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import type {
  AcceptedDeploy,
  DeliveryTargetSetting,
  ReleaseTriggerSetting,
  Release,
  ReleaseChangeRequest,
  ReleaseListItem,
  RepositoryReleaseStatus,
  UnreleasedBranch,
  UnreleasedBranches,
  Deploy,
  DeployTargets,
  DeployTargetRunner,
  DeployTargetView,
  DeployTargetsView,
  WaitingRelease,
  TargetBranchSetting,
  DeliveryMode,
  AgentEvent,
  StepAttempt,
  TranscriptEntry,
  TranscriptPage,
  RunAlignment,
  RunClosure,
  RunDrift,
  RunFileList,
  RunIntent,
  RunIntentAmend,
  RunClosureKind,
  ProjectedRunner,
  Runner,
  RunnerEmbedderReport,
  RunnerHarnessModelReport,
  RunnerModelsList,
  RunnerReplicaEmbedders,
  TeamEmbedder,
  WorkspaceEmbedder,
  WorkspaceEmbedderInstanceStatus,
  WorkspaceEmbedderStatus,
  WorkspaceEmbedderFailed,
  WorkspaceEmbedderRetryResult,
  WorkspaceEmbedderUsage,
  ModelProfile,
  ModelProfileDeleted,
  ModelProfileHistory,
  ModelProfileList,
  ModelProfileSaved,
  ModelPriceHistory,
  ModelPriceList,
  ModelPriceShow,
  Budget,
  BudgetHistory,
  BudgetList,
  BudgetPeriod,
  QuotaBucketView,
  QuotaView,
  Classifier,
  ClassifierDeleted,
  ClassifierCorrectionResult,
  ClassifierHistory,
  TaskClassifierTagsResponse,
  ClassifierList,
  Experiment,
  ExperimentDeleted,
  ExperimentHistory,
  ExperimentList,
  ExperimentShow,
  AgentResolveResponse,
  AgentRule,
  AgentRuleList,
  AgentRuleMatch,
  AgentEffort,
  RunnerRole,
  RunnerOwnership,
  RunnerRescope,
  RunnerReplica,
  RunnerHarnessHoldEntry,
  RunnerHarnessUsageEntry,
  RunnerCapabilities,
  ContextPackMode,
  FixFlowRecoveryAction,
  Decision,
  KitmanAgentCapabilityName,
  MemoryListQuery,
  MemoryPropose,
  Proposal,
  ProposalTargetType,
  RepoBindingCreate,
  BuildArchitecture,
  HarnessProviders,
  HarnessWaysIn,
  ProjectPlatform,
  RepoBindingCredentialRef,
  RepoTokenPurpose,
  RepoBindingProvider,
  Task,
  TaskAssetCreate,
  TaskDependencyTaskReference,
  TaskDependencyView,
  AgentStepWorkUnit,
  VerificationWorkUnit,
  StepBrief,
  WorkUnit,
  WorkUnitLeaseInput,
  InboxFilter,
  InboxItem,
  Question,
  RunProjectedStatus,
  RunShow,
  TokenUsage,
  RunGraphColumn,
  RunGraphNode,
  RunGraphTicket,
  RunDisplayState,
  GraphlessRunListItem,
  RunListItem,
  KitPlanResult,
  ChoiceExplainResponse,
  KitList,
  KitSummary,
  AgentReport,
  AgentReportDimension,
  SignalGroupDimension,
  SignalName,
  SignalQueryResult,
  ProgramAgent,
  ProgramAgentScopedRule,
  ProgramLoop,
  LoopDetail,
  MyTeams,
  OwnerMoved,
  RunWaitUntil,
  RunnerAppliedSettingsReport,
  RunnerExecutionBackend,
  RunnerProblemReport,
  RunnerSettings,
  RunnerSettingsUpdate,
  RunnerServicesUpdateReport,
  RunnerUpdateDrainReport,
  RunnerVmWork,
  RunSandbox,
  ResourceClaimList,
  SentFeedback,
  SecretSummary
} from '@kitman/core'
import {
  DefaultReleaseChannel,
  EnvironmentDefaultHosts,
  deliveryProviderActions,
  type ReleaseChannel,
  ReleaseChannels,
  poolConcurrency,
  defaultRunnerSettings,
  vmWorkOf,
  type ResourceClass,
  type SshAgentState,
  resourcePool,
  type ResourcePool,
  MaxCarriedOnWorkUnits,
  acceptedDeployText,
  changeRequestReference,
  releaseDeployState,
  releaseTasks,
  RepoTokenPurposes,
  repoTokenSetCommand,
  servesRepository,
  RunnerExecutionBackendKinds,
  RunSandboxes,
  runSandboxLabels,
  sandboxOfNode
} from '@kitman/core'
import {
  alignCheckLogColumns,
  baseBranchLayerWords,
  AgentEfforts,
  AgentRuleFactPredicate,
  choiceSourceWords,
  ClassifierCreate,
  createFactCatalogue,
  WorkFactCatalogue,
  canonicalAgentRuleMatch,
  describeEmbedderRoute,
  isValidEmbedderUsageDay,
  EmbedderQueryDisclosure,
  ExperimentCreate,
  ExperimentErrorRateHelp,
  ExperimentUpdate,
  formatExperimentVerdictLines,
  formatQuotaWindowDuration,
  formatAgentRuleFlags,
  formatAgentRuleMatch,
  isBranchName,
  isRunFileRefusalReason,
  maxRunFileTextBytes,
  inputSourceWords,
  loopInputFields,
  commandOutOfMemoryLine,
  loginOnlyProvidersIgnoredLine,
  loginRemovedLine,
  terminalOpenedLine,
  noWebSearchLine,
  openNetworkIgnoredLine,
  privateHostsIgnoredLine,
  refusedNetworkHostText,
  type PolicyBlockSummary,
  policyLevelNames,
  PolicyName,
  type PolicyScope,
  whenClauseName,
  runFileRefusalWords,
  runFileTryWords
} from '@kitman/core'
import type { KitInstall } from '@kitman/core/kit-install'
import { KitmanAgentCapabilityNames } from '@kitman/core/agent-capabilities'
import { ContextPackModes, DefaultContextPackMode } from '@kitman/core/context-pack'
import { DecisionStatuses } from '@kitman/core/decision'
import { FixFlowRecoveryActions } from '@kitman/core/fix-flow'
import { createId } from '@kitman/core/id'
import { TaskKey } from '@kitman/core/task-key'
import { RunDisplayStates } from '@kitman/core/loop'
import { MaxMemoryListLimit, MemoryScopes, MemoryStatuses } from '@kitman/core/memory'
import { ProposalStatuses, ProposalTargetTypes } from '@kitman/core/proposal'
import { webAddress } from '@kitman/core/web-address'
import { RepoBindingCredentialProviderTypes, RepoBindingProviders } from '@kitman/core/repo-binding'
import { runDisplayLabels } from '@kitman/core/run-display'
import { runGraphLayout, ticketOutcomeLabels } from '@kitman/core/run-tickets'
import { checkStallWords } from '@kitman/core/check-stall'
import { stepFallbackWords } from '@kitman/core/step-fallback'
import { tokenCountWords, type TokenTotal } from '@kitman/core/tokens'
import { repositoryKey } from '@kitman/core/run-launch'
import { defaultRunnerCapabilities } from '@kitman/core/runner'
import type {
  AppliedPriority,
  applyRunnerPriority,
  CheckStalled,
  DiskSpace,
  DockerProbe,
  DockerStepContainerOptions,
  HarnessSpend,
  HerdrLoopStepExecutionResult,
  HostPressureSample,
  HostProbe,
  KitmanMcpLaunch,
  OthersUse,
  RepositoryReached,
  RunnerContainers,
  RunnerMachineSize,
  ClaimOptions,
  RunnerReplicaControl,
  RunningWork,
  StepContainers,
  ProcessTable,
  StepScopes,
  WorkProcesses
} from '@kitman/agent-runtime'
import {
  KitmanClientError,
  type KitmanEffectClient,
  type MilestoneMapping,
  type ProposalApplicationInput,
  type ProposalDetail,
  type TeamDetail
} from '@kitman-sh/sdk/effect'
import {
  agentCredentialForApi,
  normalizeApiUrl,
  readAuthStore,
  removeAllSessions,
  removeSession,
  sessionForApi,
  storeSession,
  type StoredAgentCredential,
  type StoredSession
} from './auth'
import { cliSessionChecker, cliSessionExpired } from './cli-session'
import { createSdkClient, refreshSession, shouldRefresh } from './client'
import { formatWorkspaceModelRouting, parseRoutingArgs } from './routing-command'
import { formatSimilarResult, parseSimilarArgs, type SimilarTarget } from './similar-command'
import { commandHelp, Usage } from './command-help'
import {
  createHerdrRunnerClient,
  readRunnerCredentialFile,
  runnerNoteKey,
  storedHerdrRunnerCredential
} from './herdr-runner-credential'
import { kitmanVersion } from './kitman-version'
import {
  ClientProtocolOutdated,
  credentialMissing,
  herdrCoreMissing,
  herdrCoreSession,
  herdrCoreUpdateFailed,
  OpenHerdrCore,
  personalCheckBackend,
  refusedForClientProtocol,
  RunnerStopped,
  startupStep,
  stopOnRefusal,
  stopWhenRefused,
  UpdateHerdrCore,
  updateRequired
} from './runner-startup'
import {
  AllowFullAccessVariable,
  appliedCheckSandbox,
  type AppliedSandbox,
  appliedSandbox,
  changesRoom,
  deprecationWarnings,
  environmentSettings,
  fullAccessAllowed,
  type HarnessVersionChoices,
  harnessVersionFromFlag,
  isRunnerSettingFlag,
  keepsSetting,
  previousHarnessesAfter,
  roomRow,
  roomStartsNothing,
  joinedProblems,
  settingChangeRows,
  settingFromFlag,
  settingRows,
  settingVariables
} from './runner-settings'
import { RunningKitmanVersion } from './running-kitman-version'
import {
  HandoffFailed,
  containerSiblings,
  noSiblings,
  type PreparedRelease,
  type RunnerSiblings,
  supervisedSiblings
} from './runner-siblings'
import { noVmForImageBuild, type VmHold } from './image-build-vm'
import { runRunnerSupervisor } from './runner-supervisor'
import { takeWorkerEnvironment, type WorkerHeld } from './runner-supervisor-ipc'
import { holdsUpdateDrain, RequiredRetryAfter, RunnerDrained, type RunnerUpdated, runnerUpdater } from './runner-update'

import {
  acceptedDeploys,
  dockerRootWarning,
  isKeptToDeploys,
  keepToDeploys,
  runnerDeploysCommand
} from './accepted-deploys'
import {
  apiUrlFromEnv,
  DefaultApiUrl,
  mcpCredentialNameFromEnv,
  localConfigPath,
  readUserConfig,
  resolveConfig,
  bundleCacheDir,
  runnerReleaseChannelPath,
  stepCredentialFromEnv,
  userAuthPath,
  userConfigPath,
  webUrlFor,
  writeUserConfig
} from './config'
import { syncKits } from './harness-sync'
import { setupMcpAgentCredential } from './mcp-auth'
import { createAgentAuthSignedFetch } from '@kitman/mcp/agent-auth'
import { browserLogin, openBrowser, parseCallbackUrl, revokeToken, toStoredSession } from './oauth'
import { downloadVerified, localFileName, putPresignedAsset, send } from './assets'
import { printJson, table } from './output'
import { createOperationalCliClient, idempotencyKey, CapabilityUnsupported, parseJsonInput } from './operational'
import {
  answerPrompt,
  inlineValue,
  questionLines as questionPromptLines,
  readReply,
  valueLines
} from './question-prompt'
import { printableText, terminalText } from './terminal-text'
import {
  foreignRunnerServiceFile,
  initCommand,
  pairCommand,
  restartOwnRunnerService,
  runnerServiceFile,
  runnerServiceIntoSlice,
  runnerServiceStopTimeout,
  runnerServiceName,
  runnerServiceState,
  ServiceManager
} from './init'
import { keepSignIn } from './joined-machine'
import { machineEngineCommand, machineRunnerCommand } from './machine-runners'
import { watchRemoval } from './removal-note'
import { recordRunner } from './runner-record'
import { runnerLoginCommand } from './runner-login-command'
import { removeMachineRunner } from './runner-removal'
import { hostCauseOfReason } from '@kitman/agent-runtime/host-cause-reasons'
import { RunnerEgressProblem } from './runner-egress'
import { podKvmFix } from './runner-pod-advice'
import {
  engineVersionInUse,
  engineVmsRun,
  openMeasuredEngine,
  OpenRunnerEngine,
  runnerEngineFix,
  runnerEnvironments,
  runnerHarnesses,
  runnerProgramEnvironments,
  servicesWaitFile,
  serviceUpdates
} from './runner-engine'
import { joinedUpdateFailures, servicesUpdater } from './services-update'
import { environmentsRow, unclaimedEnvironmentsRow } from './runner-environments'
import { formatRunnerRoom } from './runner-room'
import { sizeRows } from './runner-sizes'
import type { DockerBuildSupport, probeDockerBuild } from '@kitman/agent-runtime/docker-build-probe'
import type { EgressLook, KvmDevice } from '@kitman/agent-runtime/kvm-host'
import type { EnvironmentDisk } from '@kitman/agent-runtime/environment/environment-disk'
import type { EnvironmentRoom } from '@kitman/agent-runtime/environment-room'
import { claudeKeyVariable, codexKeyVariable, piKeyVariables } from '@kitman/agent-runtime/env'
import { harnessKeysIn } from '@kitman/agent-runtime/harness-keys'
import { hasRunnerLogin, runnerLoginFile, runnerLoginTexts, runnerWaysInVm } from '@kitman/agent-runtime/runner-logins'
import { parkedStep } from '@kitman/agent-runtime/environment/parked-step'
import type { EnvironmentSnapshots } from '@kitman/agent-runtime/environment-snapshots'
import {
  environmentLostIn,
  stepOfferedSnapshots,
  type StepEnvironments
} from '@kitman/agent-runtime/environment/step-environment'
import type { CheckEnvironmentLost } from '@kitman/agent-runtime/environment-shell'
import { reservedSecretRefusal } from '@kitman/agent-runtime/reserved-secrets'
import type { ProgramEnvironments } from '@kitman/agent-runtime/program-environments'
import type { KitWorkUnit, ProgramSandbox } from '@kitman/agent-runtime/program-process'
import type { LocalVerificationQueueServer } from '@kitman/agent-runtime/local-verification-queue'
import { runnerServiceOutsideSlice, runnerSliceName } from '@kitman/agent-runtime/runner-slice'
import type { WorkExecutor } from '@kitman/agent-runtime/runner-replica'
import { scaffoldKit } from './scaffold'
import { Git, repoBindingInputFromCurrentRepo } from './repo-binding-setup'
import type { buildKit } from '@kitman-sh/sdk/build'
import { Base64 } from 'effect/encoding'
import * as BunServices from '@effect/platform-bun/BunServices'
import { outlineMermaid, outlineText, type LoopOutline } from '@kitman/core/loop-outline'
import { runOutlineText } from '@kitman/core/run-outline'
import * as Console from 'effect/Console'
import { ChildProcessSpawner } from 'effect/process'
import * as Config from 'effect/Config'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Terminal from 'effect/Terminal'
import { feedbackPayloadText } from '@kitman/core/kitman-feedback'
import * as Stdio from 'effect/Stdio'
import * as Stream from 'effect/Stream'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import { digestSha256 } from '@kitman/core/crypto'
import {
  decodeJsonString,
  decodeJsonStringOption,
  encodeJsonStringSync,
  encodePrettyJsonString
} from '@kitman/core/json'
import * as Layer from 'effect/Layer'
import * as Context from 'effect/Context'
import type * as Scope from 'effect/Scope'
import type { RunnerRpcClient } from '@kitman/live/rpc/runner-client'
import { CliError } from './errors'
import {
  loopInputCommand,
  missionCommand,
  missionDeliveryTarget,
  missionNamed,
  missionReleaseTrigger,
  missionTargetBranchCommand
} from './mission-commands'
import { missionNoun } from './mission-noun'
import { validateCommand } from './validate'
import { visionCommand } from './vision-commands'
import { pmCommand } from './pm-commands'
import { attachConversation, endConversation } from './converse-attach'
import { openRunTerminalCommand } from './run-terminal'
import {
  closeRunPortCommand,
  listRunPortsCommand,
  openPortsFile,
  openRunPortCommand,
  reconcileOpenPorts
} from './run-ports'
import type * as TuiModule from './tui/index'

export type CommandFlags = {
  apiUrl?: string
  /** `loop input`'s Project, by id or name. */
  project?: string
  vision?: string
  mission?: string
  /** `loop input`'s When Clause, by name. */
  when?: string
  /** `project release --milestone`: the Milestone whose close Release now acts as, by name or id. */
  milestone?: string
  /** `project release --repository`: the one repository to release, as owner/name. */
  repository?: string
  /** `repo token --purpose`: what the token is for. */
  purpose?: RepoTokenPurpose
  /** `project update --planned-version`: the version its Releases cut, or `none`. */
  plannedVersion?: string
  /** `mission update --promise`: what it promises, or `none`. */
  promise?: string
  /** `mission update --gate`: its gate Task by key or id, or `none`. */
  gate?: string
  /** `mission update --status`: planned, active, paused, completed or canceled. */
  missionStatus?: string
  /** `mission delivery-grant set --ceiling`: merge, tag or deploy. */
  ceiling?: string
  /** `mission delivery-grant set --target`: every Deploy Target given, in order. */
  grantTargets?: string[]
  /** `mission delivery-grant set --expires`: a date or a time. */
  expires?: string
  clear?: boolean
  /** `loop input --when <name> --off|--on`: turns that When Clause off or back on for the layer. */
  whenOff?: boolean
  all?: boolean
  /** Start on a new branch, replacing the Task's open ChangeRequest instead of continuing it. */
  fresh?: boolean
  takeOver?: boolean
  end?: boolean
  /** `run start --no-team`: launch in the Workspace, not the active Team nor the checkout's. */
  noTeam?: boolean
  /** `run list --no-graph`: leave out each Run's mini graph and Step states. */
  noGraph?: boolean
  overrideBlockers?: boolean
  /** `run start --sandbox`: where the Run and its Child Runs work, over what a Runner's settings say. */
  runSandbox?: RunSandbox
  json?: boolean
  verbose?: boolean
  local?: boolean
  name?: string
  title?: string
  description?: string
  summary?: string
  rationale?: string
  content?: string
  source?: string
  contentType?: string
  stdin?: boolean
  filename?: string
  scopeType?: string
  scopeId?: string
  sessionId?: string
  team?: string
  workspace?: string
  branch?: string
  taskType?: string
  status?: string
  loop?: string
  states?: RunDisplayState[]
  reason?: string
  /** A note the Step a resume retries reads first. */
  steer?: string
  closure?: RunClosureKind
  constraints?: string[]
  setGoal?: string
  addConstraints?: string[]
  removeConstraints?: string[]
  corrections?: boolean
  dismiss?: string
  unread?: boolean
  snoozed?: boolean
  done?: boolean
  snoozeUntil?: string
  follow?: boolean
  limit?: number
  maxWait?: number
  mode?: ContextPackMode
  capabilities?: KitmanAgentCapabilityName[]
  targetType?: ProposalTargetType
  provider?: RepoBindingProvider
  host?: string
  /** Every `--host` given, in order. */
  hosts?: string[]
  owner?: string
  repositoryUrl?: string
  deployTarget?: string
  defaultBranch?: string
  expectedBranch?: string
  expectedCommitSha?: string
  credentialRefs?: RepoBindingCredentialRef[]
  fromCurrentRepo?: boolean
  /** `--workspace` without a value, as `network-host` and `policy` take it: the Workspace's own level. */
  workspaceLevel?: boolean
  /** `network-host list`: what every Environment reaches with nothing set. */
  defaults?: boolean
  /** `registry add`: the user name the credential logs in with. */
  username?: string
  /** `registry add`: the repositories the connection pushes to are this path and those below it. */
  pathPrefix?: string
  apply?: boolean
  yes?: boolean
  me?: boolean
  plan?: boolean
  harness?: string
  model?: string
  effort?: string
  contextWindow?: number
  priceOutput?: number
  priceCache?: number
  budgetAmount?: number
  budgetPeriod?: BudgetPeriod
  budgetAgent?: string
  revision?: number
  file?: string
  errorRate?: number
  arm?: string
  foreground?: boolean
  teamAccess?: 'all' | 'selected'
  /** `runner register`: what the Runner is for, when not any work. */
  role?: RunnerRole
  /** `agent set`/`agent unset`: the Loop's own name for the Agent (the Step's role). */
  agentRole?: string
  /** `agent resolve`: repeatable `--fact <name>=<value>` overrides. */
  facts?: string[]
  /** `agent set`/`agent unset`: match every Agent in every Loop (omit `match.agent`). */
  allAgents?: boolean
  /** `agent set`: fields to remove from an existing rule (`candidates`, `effort`, `skills`, `instructions`). */
  clearFields?: string[]
  /** `agent set`: skill names to add to the rule's `skills.add`. */
  addSkills?: string[]
  /** `agent set`: skill names to add to the rule's `skills.remove`. */
  removeSkills?: string[]
  /** `agent set`: `## Heading` section name for `--instructions-file`. */
  instructionsSection?: string
  /** `agent set`: file path holding the instruction section body for `--instructions-section`. */
  instructionsFile?: string
  /** `agent set`: merge mode for `--instructions-section` (`append` or `replace`). */
  instructionsMode?: 'append' | 'replace'
  /** `release targets`: the Runners a Deploy Target names from now on; empty for `none`. */
  runners?: string[]
  /** `runner deploys accept`: what each `--allow` names. */
  allowed?: string[]
  runnerId?: string
  credentialFile?: string
  /** `runner login add`: the file that holds the login, instead of a prompt for it. */
  loginFile?: string
  port?: number
  directory?: string
  iterations?: number
  pollIntervalMs?: number
  taskId?: string
  input?: string
  /** Every `--input` given, in order, for a command that takes several `<field>=<value>`. */
  inputs?: string[]
  awaitResult?: boolean
  detach?: boolean
  idempotencyKey?: string
  after?: string
  waitSeconds?: number
  includeDescendants?: boolean
  version?: string
  alias?: string
  expectedResourceVersion?: number
  profile?: string
  backend?: string
  event?: string
  cascade?: string
  kindValue?: string
  replicaId?: string
  runId?: string
  out?: string
  once?: boolean
  drain?: boolean
  noWait?: boolean
  force?: boolean
  allowReadinessRepair?: boolean
  fixFlowAction?: FixFlowRecoveryAction
  stepKey?: string
  attempt?: number
  until?: RunWaitUntil
  question?: string
  /** `loop outline` writes a Mermaid diagram instead of a list. */
  mermaid?: boolean
  to?: string
  /** `kitman runner settings`: the settings to change. */
  runnerSettings?: RunnerSettingsUpdate
  harnessVersions?: HarnessVersionChoices
  since?: string
  timeUntil?: string
  days?: number
  exact?: boolean
  by?: readonly string[]
  withoutPrereleases?: boolean
  regex?: boolean
  caseSensitive?: boolean
  align?: boolean
  offset?: number
  length?: number
  check?: string
  test?: string
  cursor?: string
  changeRequestId?: string
}

export type ParsedCommand = { group: string; action: string; args: string[]; flags: CommandFlags }

export type CliEffect = Effect.Effect<void, Error, BunServices.BunServices>

const ClientId = 'kitman-cli'

/** The Runner side loads only for the commands that sync or run one; every other command starts without it. */
const agentRuntime = Effect.promise(() => import('@kitman/agent-runtime'))

/** Opens the interactive TUI; `kitman` with no arguments on a terminal runs it. */
export const TuiLauncher = Context.Reference<Effect.Effect<void, CliError>>('kitman/cli/TuiLauncher', {
  defaultValue: () =>
    Effect.gen(function* () {
      // The module path stays opaque so runner binaries do not bundle the interactive UI.
      const tui: typeof TuiModule = yield* Effect.tryPromise({
        // The Solid transform loads here, not as a Bun preload, so other commands do not pay for it.
        try: () => import(solidTransformModulePath).then(() => import(tuiModulePath)),
        catch: error => new CliError({ message: `Could not load the TUI: ${String(error)}` })
      })

      yield* tui.runTui
    })
})

export function runEffect(args: readonly string[]) {
  return Effect.gen(function* () {
    if (args.length === 0) {
      if (yield* isInteractiveTty) return yield* yield* TuiLauncher

      yield* Console.log(Usage)

      return
    }

    if (args[0] === '--help' || args[0] === '-h') {
      yield* Console.log(Usage)

      return
    }

    if (args[0] === '--version') return yield* Console.log(kitmanVersion ?? 'dev')

    const help = commandHelp(args)

    if (help !== undefined) return yield* Console.log(help)

    const [command, ...rest] = args

    if (command === 'init' && rest[0] === '--kit') return yield* scaffoldKit(rest[1] ?? '.')

    if (command === 'init') return yield* initCommand(rest)

    if (command === 'pair') return yield* pairCommand(rest)

    if (command === 'docs') return yield* docsCommand(args)

    if (command === 'login') return yield* login(rest)

    if (command === 'logout') return yield* logout(rest)

    if (command === 'whoami') return yield* whoami(rest)

    if (command === 'config') return yield* configCommand(args)

    if (command === 'workspace') return yield* workspaceCommand(args)

    if (command === 'routing') return yield* routingCommand(rest)

    if (command === 'similar') return yield* similarCommand(rest)

    if (command === 'signals') return yield* signalsCommand(rest)

    if (command === 'profile') return yield* profileCommand(args)

    if (command === 'price') return yield* priceCommand(args)

    if (command === 'budget') return yield* budgetCommand(args)

    if (command === 'quota') return yield* quotaCommand(rest)

    if (command === 'classifier') return yield* classifierCommand(args)

    if (command === 'experiment') return yield* experimentCommand(args)

    if (command === 'embedder') return yield* embedderCommand(args)

    if (command === 'feedback') return yield* feedbackCommand(args)

    if (command === 'team') return yield* teamCommand(args)

    if (command === 'repo') return yield* repoCommand(args)

    if (command === 'runner') return yield* runnerCommand(args)

    if (command === 'egress') {
      const { action, flags } = parseCommand(args)
      const { egressCommand } = yield* Effect.promise(() => import('./egress-command'))

      return yield* egressCommand({ action, runnerId: flags.runnerId, port: flags.port, directory: flags.directory })
    }

    if (command === 'mcp') return yield* mcpCommand(args)

    if (command === 'kit') return yield* kitCommand(args)

    if (command === 'validate')
      return yield* validateCommand(rest, { build: yield* KitBuilder, warn: reportUndescribedInputs })

    if (command === 'task') return yield* taskCommand(args)

    if (command === 'memory') return yield* memoryCommand(args)

    if (command === 'proposal') return yield* proposalCommand(args)

    if (command === 'decision') return yield* decisionCommand(args)

    if (command === 'context') return yield* contextCommand(args)

    if (command === 'loop') return yield* loopCommand(args)

    if (command === 'agent') return yield* agentCommand(args)

    if (command === 'run') return yield* runCommand(args)

    if (command === 'transcript') return yield* transcriptCommand(['transcript', 'read', ...rest])

    if (command === 'inbox') return yield* inboxCommand(args)

    if (command === 'verify') return yield* verifyCommand(args)

    if (command === 'surface') return yield* (yield* loadSurface).surfaceCommand(rest)

    if (command === 'secret') return yield* secretCommand(args)

    if (command === 'registry') return yield* registryCommand(args)

    if (command === 'network-host') return yield* networkHostCommand(args)

    if (command === 'policy') return yield* policyCommand(args)

    if (command === 'claim') return yield* claimCommand(args)

    if (command === 'cr') return yield* changeRequestCommand(args)

    if (command === 'finding') return yield* findingCommand(args)

    if (command === 'deploy')
      return yield* rest[0] === 'bind' || rest[0] === 'bindings' || rest[0] === 'unbind'
        ? deployBindingCommand(args)
        : deployCommand(['deploy', 'deploy', ...rest])

    if (command === 'dev') return yield* devCommand(['dev', 'dev', ...rest])

    if (command === 'trigger') return yield* triggerCommand(args)

    if (command === 'schedule') return yield* scheduleCommand(args)

    if (command === 'work-unit') return yield* workUnitCommand(args)

    if (command === 'delivery' || command === 'reconcile') return yield* deliveryCommand(args)

    if (command === 'release') return yield* releaseTriggerCommand(args)

    if (command === missionNoun.command) return yield* missionCommand(args)

    if (command === 'vision') return yield* visionCommand(args)

    if (command === 'pm') return yield* pmCommand(args)

    if (command === 'deploy-target') return yield* deployTargetCommand(args)

    if (command === 'land') return yield* deliveryTargetCommand(args)

    if (command === 'lifecycle') return yield* lifecycleCommand(args)

    if (command === 'sync') return yield* harnessSync(args)

    return yield* new CliError({ message: `Unknown command: ${args.join(' ')}` })
  })
}

const isInteractiveTty = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio

  return (yield* stdio.stdinIsTerminal) && (yield* stdio.stdoutIsTerminal)
})

const tuiModulePath = './tui/index'

const solidTransformModulePath = '@opentui/solid/preload'

/** Options a Team rename replaced, refused with the name to use. */
const renamedOptions = new Map([['--project-access', '--team-access']])

export function parseCommand(args: readonly string[]): ParsedCommand {
  const group = args[0]
  const action = args[1]

  if (!group || !action) throw new Error(`Invalid command: ${args.join(' ')}`)

  const values: string[] = []
  const flags: CommandFlags = {}

  for (let index = 2; index < args.length; index += 1) {
    const arg = args[index]

    if (arg === '--json') flags.json = true
    else if (arg === '--verbose' || arg === '-v') flags.verbose = true
    else if (arg === '--all') flags.all = true
    else if (arg === '--fresh') flags.fresh = true
    else if (arg === '--take-over') flags.takeOver = true
    else if (arg === '--end') flags.end = true
    else if (arg === '--no-team') flags.noTeam = true
    else if (arg === '--no-graph') flags.noGraph = true
    else if (arg === '--override-blockers') flags.overrideBlockers = true
    else if (arg === '--local') flags.local = true
    else if (arg === '--stdin') flags.stdin = true
    else if (arg === '--from-current-repo') flags.fromCurrentRepo = true
    else if (arg === '--workspace' && (group === 'network-host' || group === 'policy')) flags.workspaceLevel = true
    else if (arg === '--defaults' && group === 'network-host') flags.defaults = true
    else if (arg === '--apply') flags.apply = true
    else if (arg === '--await') flags.awaitResult = true
    else if (arg === '--detach') flags.detach = true
    else if (arg === '--foreground') flags.foreground = true
    else if (arg === '--include-descendants') flags.includeDescendants = true
    else if (arg === '--once') flags.once = true
    else if (arg === '--drain') flags.drain = true
    else if (group === 'runner' && action === 'drain' && arg === '--no-wait') flags.noWait = true
    else if (group === 'runner' && action === 'remove' && arg === '--force') flags.force = true
    else if (arg === '--allow-readiness-repair') flags.allowReadinessRepair = true
    else if (arg === '--yes' || arg === '-y') flags.yes = true
    else if (arg === '--me') flags.me = true
    else if (arg === '--plan') flags.plan = true
    else if (arg === '--unread') flags.unread = true
    else if (arg === '--snoozed') flags.snoozed = true
    else if (arg === '--done') flags.done = true
    else if (arg === '--follow') flags.follow = true
    else if (arg === '--mermaid') flags.mermaid = true
    else if (arg === '--regex') flags.regex = true
    else if (arg === '--case-sensitive') flags.caseSensitive = true
    else if (arg === '--align') flags.align = true
    else if (group === 'release' && arg === '--no-prereleases') flags.withoutPrereleases = true
    else if (group === 'release' && arg === '--since') {
      const value = args[++index]

      if (!value) throw new Error('--since requires a tag')
      flags.since = value
    } else if (group === 'embedder' && action === 'usage' && arg === '--since') {
      const value = args[++index]

      if (!value || value.startsWith('-')) throw new Error('--since requires a YYYY-MM-DD date')
      flags.since = value
    } else if (
      arg === '--exact' &&
      ((group === 'agent' && action === 'report') || (group === 'budget' && action === 'set'))
    )
      flags.exact = true
    else if (arg === '--by' && group === 'agent' && action === 'report') {
      const value = args[++index]

      if (value === undefined) throw new Error('--by requires a comma-separated list of agent, harness, model, effort')
      flags.by = value === '' ? [] : value.split(',').map(part => part.trim())
    } else if (group === 'runner' && action === 'room' && arg === '--days') {
      const value = args[++index]
      const parsed = value === undefined ? Number.NaN : Number(value)

      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 30)
        throw new Error('--days requires an integer from 1 to 30')
      flags.days = parsed
    } else if (
      ((group === 'run' && (action === 'file' || action === 'test-failures')) ||
        (group === 'runner' && action === 'show') ||
        (group === 'agent' && action === 'report')) &&
      arg === '--since'
    ) {
      const value = args[++index]
      const parsed = value === undefined ? Number.NaN : Date.parse(value)

      if (Number.isNaN(parsed)) throw new Error('--since requires an ISO timestamp, such as 2026-12-18T00:00:00Z')
      flags.since = toIso(parsed)
    } else if (
      ((group === 'run' && (action === 'file' || action === 'test-failures')) ||
        (group === 'agent' && action === 'report')) &&
      arg === '--until'
    ) {
      const value = args[++index]
      const parsed = value === undefined ? Number.NaN : Date.parse(value)

      if (Number.isNaN(parsed)) throw new Error('--until requires an ISO timestamp, such as 2026-12-18T23:59:59Z')
      flags.timeUntil = toIso(parsed)
    } else if (arg === '--offset') {
      const value = args[++index]
      const parsed = value === undefined ? Number.NaN : Number(value)

      if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`Invalid --offset: ${value ?? ''}`)
      flags.offset = parsed
    } else if (arg === '--length') {
      const value = args[++index]

      if (!value) throw new Error('--length requires a value')
      flags.length = parsePositiveIntegerFlag('--length', value)
    } else if (group === 'loop' && action === 'input' && (arg === '--clear' || arg === '--off' || arg === '--on')) {
      if (arg === '--clear') flags.clear = true
      else flags.whenOff = arg === '--off'
    } else if (group === 'agent' && action === 'set' && arg === '--clear') {
      const value = args[++index]

      if (!value || value.startsWith('--'))
        throw new Error('--clear requires candidates, effort, skills, or instructions')

      const fields = value
        .split(',')
        .map(part => part.trim())
        .filter(part => part !== '')

      if (fields.length === 0) throw new Error('--clear requires candidates, effort, skills, or instructions')
      flags.clearFields = [...(flags.clearFields ?? []), ...fields]
    } else if (group === 'agent' && action === 'set' && (arg === '--add-skill' || arg === '--remove-skill')) {
      const value = args[++index]

      if (!value || value.startsWith('--')) throw new Error(`${arg} requires a skill name`)

      const names = value
        .split(',')
        .map(part => part.trim())
        .filter(part => part !== '')

      if (names.length === 0) throw new Error(`${arg} requires a skill name`)

      if (arg === '--add-skill') flags.addSkills = [...(flags.addSkills ?? []), ...names]
      else flags.removeSkills = [...(flags.removeSkills ?? []), ...names]
    } else if (
      group === 'agent' &&
      action === 'set' &&
      (arg === '--instructions-section' || arg === '--instructions-file')
    ) {
      const value = args[++index]

      if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value`)

      if (arg === '--instructions-section') flags.instructionsSection = value
      else flags.instructionsFile = value
    } else if (group === 'agent' && (action === 'set' || action === 'unset') && arg === '--all-agents') {
      flags.allAgents = true
    } else if (group === 'agent' && action === 'resolve' && arg === '--fact') {
      const value = args[++index]

      if (value === undefined || value === '') throw new Error('--fact requires <name>=<value>')
      flags.facts = [...(flags.facts ?? []), value]
    } else if (group === 'agent' && (action === 'set' || action === 'unset') && arg === '--when') {
      const value = args[++index]

      if (!value) throw new Error('--when requires a JSON predicate or @file')
      flags.when = value
    } else if (group === 'agent' && action === 'set' && (arg === '--append' || arg === '--replace')) {
      const mode = arg === '--append' ? 'append' : 'replace'

      if (flags.instructionsMode !== undefined && flags.instructionsMode !== mode)
        throw new Error('Cannot pass both --append and --replace')
      flags.instructionsMode = mode
    } else if (
      group === missionNoun.command &&
      action === 'release' &&
      (arg === '--milestone' || arg === '--repository' || arg === '--when')
    ) {
      const value = args[++index]

      if (!value) throw new Error(`${arg} requires a value`)

      if (arg === '--milestone') flags.milestone = value
      else if (arg === '--when') flags.when = value
      else flags.repository = value
    } else if (
      group === 'registry' &&
      action === 'add' &&
      (arg === '--username' || arg === '--path-prefix' || arg === '--repository')
    ) {
      const value = args[++index]

      if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value`)

      if (arg === '--username') flags.username = value
      else if (arg === '--path-prefix') flags.pathPrefix = value
      else flags.repository = value
    } else if (group === 'secret' && (arg === '--deploy-target' || arg === '--repository')) {
      const value = args[++index]

      if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value`)

      if (arg === '--deploy-target') flags.deployTarget = value
      else flags.repository = value
    } else if (group === 'run' && action === 'start' && arg === '--sandbox') {
      const value = args[++index]
      const sandbox = RunSandboxes.find(known => known === value)

      if (sandbox === undefined) throw new Error('--sandbox is vm or current')

      flags.runSandbox = sandbox
    } else if (group === 'repo' && action === 'token' && arg === '--purpose') {
      const value = args[++index]
      const purpose = RepoTokenPurposes.find(known => known === value)

      if (purpose === undefined) throw new Error('--purpose is fetch, push or agent')

      flags.purpose = purpose
    } else if (group === missionNoun.command && action === 'update' && arg === '--planned-version') {
      const value = args[++index]

      if (!value) throw new Error(`${arg} requires a version, or none`)

      flags.plannedVersion = value
    } else if (
      group === missionNoun.command &&
      action === 'update' &&
      (arg === '--promise' || arg === '--gate' || arg === '--status')
    ) {
      const value = args[++index]

      if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value`)

      if (arg === '--promise') flags.promise = value
      else if (arg === '--gate') flags.gate = value
      else flags.missionStatus = value
    } else if (
      group === missionNoun.command &&
      action === 'delivery-grant' &&
      (arg === '--ceiling' || arg === '--target' || arg === '--expires')
    ) {
      const value = args[++index]

      if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value`)

      if (arg === '--ceiling') flags.ceiling = value
      else if (arg === '--target') flags.grantTargets = [...(flags.grantTargets ?? []), value]
      else flags.expires = value
    } else if (group === 'loop' && action === 'input' && (arg === missionNoun.flag || arg === '--when')) {
      const value = args[++index]

      if (!value) throw new Error(`${arg} requires a value`)

      if (arg === missionNoun.flag) flags.project = value
      else flags.when = value
    } else if (group === 'memory' && (arg === '--vision' || arg === missionNoun.flag)) {
      const value = args[++index]

      if (!value) throw new Error(`${arg} requires a value`)

      if (arg === '--vision') flags.vision = value
      else flags.mission = value
    } else if (arg === '--constraint' || arg === '--add-constraint' || arg === '--remove-constraint') {
      const value = args[++index]

      if (!value) throw new Error(`${arg} requires a value`)

      if (arg === '--constraint') flags.constraints = [...(flags.constraints ?? []), value]
      else if (arg === '--add-constraint') flags.addConstraints = [...(flags.addConstraints ?? []), value]
      else flags.removeConstraints = [...(flags.removeConstraints ?? []), value]
    } else if (arg === '--set-goal') {
      const value = args[++index]

      if (!value) throw new Error('--set-goal requires a value')
      flags.setGoal = value
    } else if (arg === '--corrections') {
      const value = args[++index]

      if (value !== 'on' && value !== 'off') throw new Error('--corrections takes on or off')
      flags.corrections = value === 'on'
    } else if (arg === '--complete' || arg === '--abandoned') {
      const kind = arg === '--complete' ? 'complete' : 'abandoned'

      if (flags.closure !== undefined && flags.closure !== kind)
        throw new Error('run close takes one of --complete or --abandoned')
      flags.closure = kind
    } else if (group === 'runner' && action === 'settings' && arg === '--harness-version') {
      const value = args[++index]

      if (value === undefined) throw new Error(`${arg} requires a value`)
      flags.harnessVersions = { ...flags.harnessVersions, ...harnessVersionFromFlag(value) }
    } else if (group === 'runner' && action === 'settings' && arg !== undefined && isRunnerSettingFlag(arg)) {
      const value = args[++index]

      if (value === undefined) throw new Error(`${arg} requires a value`)
      flags.runnerSettings = { ...flags.runnerSettings, ...settingFromFlag(arg, value) }
    } else if (group === 'runner' && action === 'deploys' && arg === '--allow') {
      const value = args[++index]

      if (!value) throw new Error('--allow requires variable names')
      flags.allowed = [...(flags.allowed ?? []), value]
    } else if (group === 'runner' && action === 'login' && arg === '--login-file') {
      const value = args[++index]

      if (!value) throw new Error(`${arg} requires a value`)
      flags.loginFile = value
    } else if (arg === '--runner' || arg === '--credential-file') {
      const value = args[++index]

      if (!value) throw new Error(`${arg} requires a value`)

      if (arg === '--runner') flags.runnerId = value
      else flags.credentialFile = value
    } else if (group === 'egress' && arg === '--directory') {
      const value = args[++index]

      if (!value) throw new Error(`${arg} requires a value`)
      flags.directory = value
    } else if (group === 'egress' && arg === '--port') {
      const value = args[++index]
      const port = Number(value)

      if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port takes a port from 1 to 65535')
      flags.port = port
    } else if (arg === '--iterations') {
      if (group === 'runner' && action === 'start') throw new Error('runner start accepts only a Runner identity')
      const value = args[++index]

      if (!value) throw new Error('--iterations requires a value')
      flags.iterations = parsePositiveIntegerFlag('--iterations', value)
    } else if (arg === '--attempt') {
      const value = args[++index]

      if (!value) throw new Error('--attempt requires a value')
      flags.attempt = parsePositiveIntegerFlag('--attempt', value)
    } else if (arg === '--poll-interval-ms') {
      if (group === 'runner' && action === 'start') throw new Error('runner start accepts only a Runner identity')
      const value = args[++index]

      if (!value) throw new Error('--poll-interval-ms requires a value')
      flags.pollIntervalMs = parsePositiveIntegerFlag('--poll-interval-ms', value)
    } else if (arg === '--wait-seconds') {
      const value = args[++index]

      if (!value) throw new Error(`${arg} requires a value`)
      flags.waitSeconds = parsePositiveIntegerFlag('--wait-seconds', value)
    } else if (arg === '--if-match') {
      const value = args[++index]

      if (!value) throw new Error('--if-match requires a value')
      flags.expectedResourceVersion = parsePositiveIntegerFlag('--if-match', value)
    } else if (arg === '--until' && group === 'inbox') {
      const value = args[++index]
      const until = value === undefined ? Number.NaN : Date.parse(value)

      if (Number.isNaN(until)) throw new Error('--until requires a time, such as 2026-10-16T09:00')
      flags.snoozeUntil = toIso(until)
    } else if (arg === '--until') {
      const value = args[++index]

      if (value !== 'attention' && value !== 'finished') throw new Error('--until must be attention or finished')
      flags.until = value
    } else if (arg === '--question') {
      const value = args[++index]

      if (!value) throw new Error('--question requires a value')
      flags.question = value
    } else if (arg === '--harness') {
      const value = args[++index]

      if (!value) throw new Error('--harness requires a value')
      flags.harness = value
    } else if (arg === '--model' && group === 'profile') {
      const value = args[++index]

      if (!value) throw new Error('--model requires a value')
      flags.model = value
    } else if (arg === '--effort' && (group === 'profile' || (group === 'agent' && action === 'set'))) {
      const value = args[++index]

      if (!value) throw new Error('--effort requires a value')
      flags.effort = value
    } else if (arg === '--context-window' && group === 'profile') {
      const value = args[++index]

      if (!value) throw new Error('--context-window requires a value')
      flags.contextWindow = parsePositiveIntegerFlag('--context-window', value)
    } else if (arg === '--output' && group === 'price') {
      const value = args[++index]

      if (!value) throw new Error('--output requires a value')
      flags.priceOutput = parseNonNegativeNumberFlag('--output', value)
    } else if (arg === '--cache' && group === 'price') {
      const value = args[++index]

      if (!value) throw new Error('--cache requires a value')
      flags.priceCache = parseNonNegativeNumberFlag('--cache', value)
    } else if (arg === '--amount' && group === 'budget') {
      const value = args[++index]

      if (!value) throw new Error('--amount requires a positive USD number')
      const parsed = Number(value)

      if (!Number.isFinite(parsed) || parsed <= 0)
        throw new Error(`Invalid --amount "${value}": must be a finite number greater than 0.`)
      flags.budgetAmount = parsed
    } else if (arg === '--period' && group === 'budget') {
      const value = args[++index]

      if (value !== 'day' && value !== 'week' && value !== 'month')
        throw new Error(`Invalid --period "${value ?? ''}": must be day, week, or month.`)
      flags.budgetPeriod = value
    } else if (arg === '--agent' && group === 'budget') {
      const value = args[++index]

      if (!value) throw new Error('--agent requires an Agent id')
      flags.budgetAgent = value
    } else if (group === 'classifier' && action === 'correct' && arg === '--clear') {
      flags.clear = true
    } else if (arg === '--revision' && (group === 'profile' || group === 'classifier')) {
      const value = args[++index]

      if (!value) throw new Error('--revision requires a value')
      flags.revision = parsePositiveIntegerFlag('--revision', value)
    } else if (arg === '--file' && (group === 'classifier' || group === 'experiment')) {
      const value = args[++index]

      if (!value) throw new Error('--file requires a value')
      flags.file = value
    } else if (arg === '--error-rate' && group === 'experiment') {
      const value = args[++index]

      if (!value) throw new Error(`--error-rate requires a number strictly between 0 and 1. ${ExperimentErrorRateHelp}`)
      const parsed = Number(value)

      if (!Number.isFinite(parsed) || parsed <= 0 || parsed >= 1)
        throw new Error(
          `Invalid --error-rate "${value}": must be a finite number strictly between 0 and 1. ${ExperimentErrorRateHelp}`
        )
      flags.errorRate = parsed
    } else if (arg === '--arm' && group === 'experiment') {
      const value = args[++index]

      if (!value) throw new Error('--arm requires a value')
      flags.arm = value
    } else if (arg === '--api-url') {
      const apiUrl = args[++index]

      if (!apiUrl) throw new Error('--api-url requires a value')
      flags.apiUrl = apiUrl
    } else if (arg === '--backend') {
      if (group === 'runner' && action === 'start') throw new Error('runner start accepts only a Runner identity')
      const value = args[++index]

      if (!value) throw new Error('--backend requires a value')
      flags.backend = value
    } else if (arg === '--limit') {
      const value = args[++index]

      if (!value) throw new Error('--limit requires a value')
      flags.limit =
        group === 'run' && (action === 'file' || action === 'test-failures')
          ? parsePositiveIntegerFlag('--limit', value)
          : parseLimit(value)
    } else if (arg === '--max-wait') {
      const value = args[++index]

      if (!value) throw new Error('--max-wait requires a value')
      flags.maxWait = parsePositiveIntegerFlag('--max-wait', value)
    } else if (arg === '--mode') {
      const value = args[++index]

      if (!value) throw new Error('--mode requires a value')
      flags.mode = validateContextPackMode(value)
    } else if (arg === '--capabilities') {
      const value = args[++index]

      if (!value) throw new Error('--capabilities requires a value')
      flags.capabilities = validateAgentCapabilities(value)
    } else if (
      arg === '--name' ||
      arg === '--title' ||
      arg === '--description' ||
      arg === '--summary' ||
      arg === '--rationale' ||
      arg === '--content' ||
      arg === '--source' ||
      arg === '--content-type' ||
      arg === '--filename' ||
      arg === '--session' ||
      arg === '--team' ||
      arg === '--workspace' ||
      arg === '--branch' ||
      arg === '--team' ||
      arg === '--type' ||
      arg === '--status' ||
      arg === '--loop' ||
      arg === '--state' ||
      arg === '--reason' ||
      arg === '--steer' ||
      arg === '--dismiss' ||
      arg === '--action' ||
      arg === '--step-key' ||
      arg === '--step' ||
      arg === '--risk' ||
      arg === '--target-type' ||
      arg === '--scope-type' ||
      arg === '--scope-id' ||
      arg === '--team-access' ||
      arg === '--role' ||
      arg === '--runners' ||
      arg === '--provider' ||
      arg === '--task' ||
      arg === '--input' ||
      arg === '--idempotency-key' ||
      arg === '--key' ||
      arg === '--after' ||
      arg === '--version' ||
      arg === '--alias' ||
      arg === '--profile' ||
      arg === '--event' ||
      arg === '--cascade' ||
      arg === '--run' ||
      arg === '--run-id' ||
      arg === '--change-request' ||
      arg === '--out' ||
      arg === '--replica' ||
      arg === '--work-unit-kind' ||
      arg === '--kind' ||
      arg === '--host' ||
      arg === '--owner' ||
      arg === '--repository-url' ||
      arg === '--default-branch' ||
      arg === '--expected-branch' ||
      arg === '--expected-commit-sha' ||
      arg === '--credential' ||
      arg === '--to' ||
      arg === '--check' ||
      arg === '--test' ||
      arg === '--cursor'
    ) {
      const value = args[++index]

      if (!value) throw new Error(`${arg} requires a value`)

      if (arg === '--name') flags.name = value
      else if (arg === '--title') flags.title = value
      else if (arg === '--description') flags.description = value
      else if (arg === '--summary') flags.summary = value
      else if (arg === '--rationale') flags.rationale = value
      else if (arg === '--content') flags.content = value
      else if (arg === '--source') flags.source = value
      else if (arg === '--content-type') flags.contentType = value
      else if (arg === '--filename') flags.filename = value
      else if (arg === '--session') flags.sessionId = value
      else if (arg === '--team') flags.team = value
      else if (arg === '--workspace') flags.workspace = value
      else if (arg === '--branch') flags.branch = value
      else if (arg === '--type') flags.taskType = value
      else if (arg === '--status') flags.status = value
      else if (arg === '--loop') flags.loop = value
      else if (arg === '--state') flags.states = validateRunDisplayStates(value)
      else if (arg === '--reason') flags.reason = value
      else if (arg === '--steer') flags.steer = value
      else if (arg === '--dismiss') flags.dismiss = value
      else if (arg === '--action') flags.fixFlowAction = validateFixFlowAction(value)
      else if (arg === '--step-key' || arg === '--step') flags.stepKey = value
      else if (arg === '--target-type') flags.targetType = validateProposalTargetType(value)
      else if (arg === '--scope-type') flags.scopeType = value
      else if (arg === '--scope-id') flags.scopeId = value
      else if (arg === '--team-access') {
        if (value !== 'all' && value !== 'selected') throw new Error('--team-access must be all or selected')
        flags.teamAccess = value
      } else if (arg === '--role') {
        if (group === 'agent' && (action === 'set' || action === 'unset' || action === 'resolve'))
          flags.agentRole = value
        else {
          if (value !== 'deploy') throw new Error('--role must be deploy')
          flags.role = value
        }
      } else if (arg === '--runners') {
        flags.runners = value === 'none' ? [] : namedRunners(value)
      } else if (arg === '--provider') flags.provider = validateRepoBindingProvider(value)
      else if (arg === '--task') flags.taskId = value
      else if (arg === '--input') {
        flags.input = value
        flags.inputs = [...(flags.inputs ?? []), value]
      } else if (arg === '--idempotency-key' || arg === '--key') flags.idempotencyKey = value
      else if (arg === '--after') flags.after = value
      else if (arg === '--version') flags.version = value
      else if (arg === '--alias') flags.alias = value
      else if (arg === '--profile') flags.profile = value
      else if (arg === '--event') flags.event = value
      else if (arg === '--cascade') flags.cascade = value
      else if (arg === '--run') flags.runId = value
      else if (arg === '--run-id') flags.runId = value
      else if (arg === '--change-request') flags.changeRequestId = value
      else if (arg === '--out') flags.out = value
      else if (arg === '--replica') flags.replicaId = value
      else if (arg === '--work-unit-kind' || arg === '--kind') flags.kindValue = value
      else if (arg === '--host') {
        flags.host = value
        flags.hosts = [...(flags.hosts ?? []), value]
      } else if (arg === '--owner') flags.owner = value
      else if (arg === '--repository-url') flags.repositoryUrl = value
      else if (arg === '--default-branch') flags.defaultBranch = value
      else if (arg === '--expected-branch') flags.expectedBranch = value
      else if (arg === '--expected-commit-sha') flags.expectedCommitSha = value
      else if (arg === '--to') flags.to = value
      else if (arg === '--check') flags.check = value
      else if (arg === '--test') flags.test = value
      else if (arg === '--cursor') flags.cursor = value
      else flags.credentialRefs = [...(flags.credentialRefs ?? []), parseRepoBindingCredentialRef(value)]
    } else if (arg !== undefined && renamedOptions.has(arg)) throw new Error(`${arg} is now ${renamedOptions.get(arg)}`)
    else if (arg?.startsWith('--')) throw new Error(`Unknown option: ${arg}`)
    else if (arg) values.push(arg)
  }

  return { group, action, args: values, flags }
}

/** `kitman sync [--harness <id>]`: the logged-in person's Kits into this machine's Harnesses. */
export function harnessSync(args: readonly string[]) {
  return Effect.gen(function* () {
    const command = parseCommand(['sync', 'run', ...args.slice(1)])
    const { config } = yield* resolveCommandConfig(command.flags)

    if (!config.activeWorkspaceId)
      return yield* new CliError({ message: 'No active workspace. Run kitman workspace use <workspace>.' })

    const session = yield* sessionForApiWithRefresh(config.apiUrl)

    if (!session) return yield* new CliError({ message: `Not logged in for ${config.apiUrl}. Run kitman login.` })

    return yield* syncKits({
      client: yield* clientFor(config.apiUrl, session),
      workspaceId: config.activeWorkspaceId,
      harness: command.flags.harness
    })
  })
}

/** All of stdin, trimmed. */
const readStdin = Stdio.Stdio.pipe(
  Effect.flatMap(stdio => Stream.mkString(Stream.decodeText(stdio.stdin))),
  Effect.map(text => text.trim())
)

export function promptLine(prompt: string) {
  return Effect.gen(function* () {
    const terminal = yield* Terminal.Terminal
    yield* terminal.display(printableText(prompt))

    return yield* terminal.readLine
  })
}

function login(args: readonly string[]) {
  return Effect.gen(function* () {
    const flags = parseFlags(args)
    const apiUrl = yield* resolveApiUrl(flags.apiUrl)

    const session = yield* browserSession(apiUrl)

    const client = yield* clientFor(apiUrl, session)
    const workspaces = yield* client.listWorkspaces()

    if (workspaces.items.length === 1) {
      const workspace = workspaces.items[0]

      if (!workspace) return yield* new CliError({ message: 'Workspace list changed while logging in' })
      const existing = yield* readUserConfig()
      yield* writeUserConfig({ ...existing, apiUrl, activeWorkspaceId: workspace.id })
      yield* Console.log(`Logged in. Active workspace: ${workspace.name}`)
    } else {
      yield* Console.log(`Logged in. ${workspaces.items.length} workspaces available.`)
    }
  })
}

/** Fails when `apiUrl` is the hosted Kitman and a page of its host answers for it, as it does everyone until it opens. */
export const requireOpenApi = (apiUrl: string) =>
  Effect.gen(function* () {
    if (apiUrl !== DefaultApiUrl) return

    const unreachable = (cause: unknown) => new CliError({ message: String(cause) })

    const closed = yield* send(HttpClientRequest.get(`${apiUrl}/v1/health`), unreachable).pipe(
      Effect.map(
        ({ headers, status }) => status < 500 && !(headers['content-type'] ?? '').includes('application/json')
      ),
      Effect.timeout('30 seconds'),
      // What cannot be reached says so itself when it is asked for more.
      Effect.orElseSucceed(() => false)
    )

    if (closed)
      return yield* new CliError({
        message:
          "The hosted Kitman isn't open yet. Run your own (https://kitman.sh/docs/start/first-fetch), and name its API: --api-url http://localhost:3002"
      })
  })

/** Logs in through the browser and stores the session for `apiUrl`. */
export function browserSession(apiUrl: string) {
  return Effect.gen(function* () {
    yield* requireOpenApi(apiUrl)

    const token = yield* browserLogin({
      apiUrl,
      clientId: ClientId,
      onUrl: url => Effect.andThen(Console.log(`Open this URL to log in:\n${url}`), openBrowser(url)),
      onTimeout: state =>
        promptLine('Paste the full callback URL: ').pipe(
          Effect.mapError(() => new CliError({ message: 'No callback URL provided' })),
          Effect.flatMap(line => parseCallbackUrl(line.trim(), state))
        )
    })

    const session = toStoredSession(token)
    yield* storeSession(apiUrl, session)
    yield* keepSignIn(normalizeApiUrl(apiUrl))

    return session
  })
}

function logout(args: readonly string[]) {
  return Effect.gen(function* () {
    const flags = parseFlags(args)

    if (flags.all) {
      yield* removeAllSessions()
      yield* Console.log('Logged out of all Kitman APIs.')

      return
    }

    const apiUrl = yield* resolveApiUrl(flags.apiUrl)
    const auth = yield* readAuthStore()
    const session = sessionForApi(auth, apiUrl)

    if (session) {
      yield* Effect.ignore(
        revokeToken({ apiUrl, clientId: ClientId, token: session.refreshToken ?? session.accessToken })
      )
    }

    yield* removeSession(apiUrl)
    yield* Console.log(`Logged out of ${apiUrl}.`)
  })
}

/** Asks to override, refused where a Runner launched this process: the agent of a Run may not start past blockers. */
const blockerOverride = (flags: CommandFlags) =>
  Effect.gen(function* () {
    if (flags.overrideBlockers !== true) return {}

    if ((yield* stepCredentialFromEnv) !== undefined)
      return yield* new CliError({ message: 'An agent in a Run cannot override blockers; a person can.' })

    return { overrideBlockers: true }
  })

function whoami(args: readonly string[]) {
  return Effect.gen(function* () {
    const flags = parseFlags(args)
    const resolved = yield* resolveCommandConfig(flags)
    const apiUrl = normalizeResolvedApiUrl(resolved.config.apiUrl)
    const config = resolved.config
    const session = yield* requiredSessionForApi(apiUrl)

    const client = yield* clientFor(apiUrl, session)

    const me = yield* client.whoami(config.activeWorkspaceId ? { workspaceId: config.activeWorkspaceId } : undefined)

    const output = {
      user: 'userId' in me ? me.userId : me.actorId,
      apiUrl,
      activeWorkspace: me.activeWorkspaceId ?? config.activeWorkspaceId ?? me.workspaceId ?? null,
      activeTeam: config.activeTeamId ?? null,
      workspaceRole: me.workspaceRole ?? null,
      credentialType: me.credentialType,
      tokenExpires: session.expiresAt ?? null
    }

    if (flags.json) {
      yield* Console.log(yield* encodePrettyJsonString(RuntimeType.toJsonValue(output)))

      return
    }

    yield* Console.log(`User: ${output.user}`)
    yield* Console.log(`API URL: ${output.apiUrl}`)
    yield* Console.log(`Active workspace: ${output.activeWorkspace ?? 'none'}`)
    yield* Console.log(`Active team: ${output.activeTeam ?? 'none'}`)
    yield* Console.log(`Workspace role: ${output.workspaceRole ?? 'unknown'}`)
    yield* Console.log(`Credential type: ${output.credentialType}`)
    yield* Console.log(`Token expires: ${output.tokenExpires ?? 'unknown'}`)
  })
}

function configCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const command = parseCommand(args)

    if (command.action !== 'show') return yield* new CliError({ message: `Unknown command: ${args.join(' ')}` })

    const resolved = yield* resolveCommandConfig(command.flags)
    const config = resolved.config

    const output = {
      apiUrl: normalizeResolvedApiUrl(config.apiUrl),
      activeWorkspace: config.activeWorkspaceId ?? null,
      activeTeam: config.activeTeamId ?? null,
      sources: resolved.sources,
      userConfigPath: resolved.userConfigPath,
      ...(resolved.localConfigPath ? { localConfigPath: resolved.localConfigPath } : undefined)
    }

    if (command.flags.json) {
      yield* printJson(output)

      return
    }

    const rows = [
      {
        'API URL': output.apiUrl,
        'Active workspace': output.activeWorkspace ?? 'none',
        'Active workspace source': output.sources.activeWorkspace,
        'Active team': output.activeTeam ?? 'none',
        'Active team source': output.sources.activeTeam,
        'API URL source': output.sources.apiUrl,
        'User config path': output.userConfigPath,
        ...(output.localConfigPath ? { 'Local config path': output.localConfigPath } : undefined)
      }
    ]

    const text = table(rows)

    if (text) yield* Console.log(text)
  })
}

const feedbackAgentsOptions = new Set(['--workspace', '--api-url', '--json'])

function feedbackCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    // List reads its own flags, which the shared parser does not know.
    if (args[1] === 'list') return yield* feedbackList(args.slice(2))

    const command = parseCommand(args)

    if (command.action === 'send') return yield* feedbackSend(args.slice(2))

    if (command.action !== 'agents') return yield* new CliError({ message: `Unknown command: ${args.join(' ')}` })

    const options = args.slice(2).filter(arg => arg.startsWith('-'))
    const unsupported = options.find(option => !feedbackAgentsOptions.has(option))
    const repeated = options.find((option, index) => options.indexOf(option) !== index)

    if (unsupported !== undefined)
      return yield* new CliError({ message: `kitman feedback agents does not take ${unsupported}` })

    if (repeated !== undefined) return yield* new CliError({ message: `kitman feedback agents takes ${repeated} once` })

    const { workspace, apiUrl: apiUrlFlag } = command.flags

    if (workspace?.startsWith('-')) return yield* new CliError({ message: '--workspace requires a value' })

    if (apiUrlFlag?.startsWith('-')) return yield* new CliError({ message: '--api-url requires a value' })

    if (apiUrlFlag !== undefined && !isHttpUrl(apiUrlFlag))
      return yield* new CliError({ message: `--api-url takes an http or https URL, not ${apiUrlFlag}` })

    if (command.args.length > 1)
      return yield* new CliError({ message: 'Usage: kitman feedback agents [on|off] [--workspace <id>]' })

    const chosen = command.args[0]
    const agentFeedbackBugs = chosen === 'on' || chosen === 'off' ? chosen : undefined

    if (chosen !== undefined && agentFeedbackBugs === undefined)
      return yield* new CliError({ message: `Agents' Kitman Feedback bugs are on or off, not ${chosen}` })

    if (agentFeedbackBugs !== undefined && (yield* stepCredentialFromEnv) !== undefined)
      return yield* new CliError({
        message: 'An agent in a Run cannot change whether agents send Kitman Feedback bugs; an owner or admin can.'
      })

    const apiUrl = yield* resolveApiUrl(apiUrlFlag)
    const session = yield* requiredSessionForApi(apiUrl)
    const client = yield* clientFor(apiUrl, session)
    const workspaceId = yield* activeWorkspaceId(command.flags)

    const setting =
      agentFeedbackBugs === undefined
        ? yield* client.getAgentFeedback(workspaceId)
        : yield* client.setAgentFeedback(workspaceId, { agentFeedbackBugs })

    if (command.flags.json)
      return yield* printRows([{ id: workspaceId, ...setting, stored: setting.stored ?? 'unset' }], true)

    const state = setting.agentFeedbackBugs === 'on' ? 'send' : 'do not send'

    const source =
      setting.stored === null
        ? `, the default when ${setting.hosting === 'cloud' ? "on Kitman's cloud" : 'self-hosted'}`
        : ''

    return yield* Console.log(`Agents in this Workspace ${state} Kitman Feedback bugs${source}`)
  })
}

const feedbackListUsage = 'Usage: kitman feedback list [--limit <n>] [--cursor <cursor>] [--workspace <id>]'

const feedbackCursorPattern = /^[A-Za-z0-9_-]+$/

const commandWord = (text: string) => (/^[\w.:/@%+=,-]+$/.test(text) ? text : shellWord(text))

const isOneTerminalLine = (text: string) => /^[\x20-\x7e]+$/.test(text)

const feedbackSummaryLines = (item: SentFeedback) => {
  if (item.payload === undefined) return ['  Sent by someone else in this Workspace; only its sender sees what it said']

  if ('text' in item.payload) return valueLines(item.payload.text, '    ')

  return [`  An agent's bug report from ${item.payload.evidence.failures.length} failed Run(s)`]
}

const sentFeedbackLines = (item: SentFeedback) => [
  `${item.kind}  ${item.status}  ${inlineValue(item.createdAt.slice(0, 10))}  ${inlineValue(item.id)}`,
  ...feedbackSummaryLines(item),
  ...(item.failureReason === undefined ? [] : ['  Not sent:', ...valueLines(item.failureReason, '    ')]),
  ...(item.resolution === undefined ? [] : ['  Resolution:', ...valueLines(item.resolution, '    ')]),
  ...(item.fixReleaseTag === undefined ? [] : ['  Fixed in:', ...valueLines(item.fixReleaseTag, '    ')])
]

function feedbackList(args: readonly string[]) {
  return Effect.gen(function* () {
    const flags: CommandFlags = {}
    let limit: number | undefined
    let cursor: string | undefined

    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index] ?? ''
      const value = args[index + 1]

      if (!['--workspace', '--api-url', '--limit', '--cursor'].includes(arg))
        return yield* new CliError({ message: feedbackListUsage })

      if (value === undefined || value.startsWith('-'))
        return yield* new CliError({ message: `${arg} requires a value` })
      index += 1

      if (arg === '--workspace') flags.workspace = value
      else if (arg === '--api-url') flags.apiUrl = value
      else if (arg === '--cursor') cursor = value
      else {
        limit = Number(value)

        if (!Number.isInteger(limit) || limit < 1 || limit > 100)
          return yield* new CliError({ message: `--limit takes a whole number from 1 to 100, not ${value}` })
      }
    }

    if (flags.apiUrl !== undefined && !isHttpUrl(flags.apiUrl))
      return yield* new CliError({ message: `--api-url takes an http or https URL, not ${flags.apiUrl}` })

    const apiUrl = yield* resolveApiUrl(flags.apiUrl)
    const session = yield* requiredSessionForApi(apiUrl)
    const client = yield* clientFor(apiUrl, session)

    const workspaceId = yield* activeWorkspaceId(flags)

    const { items, nextCursor } = yield* client.listFeedback(workspaceId, {
      ...(limit === undefined ? undefined : { limit }),
      ...(cursor === undefined ? undefined : { cursor })
    })

    if (items.length === 0 && cursor === undefined)
      return yield* Console.log('This Workspace has sent no Kitman Feedback')

    for (const item of items) yield* Console.log(sentFeedbackLines(item).join('\n'))

    if (nextCursor === undefined) return

    if (!feedbackCursorPattern.test(nextCursor))
      return yield* new CliError({ message: 'The API sent a next-page cursor that is not base64url; not printing it' })

    if (!isOneTerminalLine(workspaceId) || (flags.apiUrl !== undefined && !isOneTerminalLine(flags.apiUrl)))
      return yield* Console.log(`More: repeat this command with --cursor ${nextCursor}`)

    const continuation = [
      'kitman feedback list',
      ...(flags.apiUrl === undefined ? [] : ['--api-url', commandWord(flags.apiUrl)]),
      '--workspace',
      commandWord(workspaceId),
      ...(limit === undefined ? [] : ['--limit', String(limit)]),
      '--cursor',
      nextCursor
    ]

    yield* Console.log(`More: ${continuation.join(' ')}`)
  })
}

const feedbackSendUsage = 'Usage: kitman feedback send bug|idea "<text>" [--run <run>...] [--workspace <id>]'

function feedbackSend(args: readonly string[]) {
  return Effect.gen(function* () {
    const positional: string[] = []
    const runIds: string[] = []
    const flags: CommandFlags = {}

    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index] ?? ''
      const value = args[index + 1]

      if (arg === '--run' || arg === '--workspace' || arg === '--api-url') {
        if (value === undefined || value.startsWith('-'))
          return yield* new CliError({ message: `${arg} requires a value` })
        index += 1

        if (arg === '--run') runIds.push(value)
        else if (arg === '--workspace') flags.workspace = value
        else flags.apiUrl = value
      } else if (arg.startsWith('-'))
        return yield* new CliError({ message: `kitman feedback send does not take ${arg}` })
      else positional.push(arg)
    }

    const [kind, text, ...surplus] = positional

    if ((kind !== 'bug' && kind !== 'idea') || text === undefined || text.trim() === '' || surplus.length > 0)
      return yield* new CliError({ message: feedbackSendUsage })

    if (flags.apiUrl !== undefined && !isHttpUrl(flags.apiUrl))
      return yield* new CliError({ message: `--api-url takes an http or https URL, not ${flags.apiUrl}` })

    const apiUrl = yield* resolveApiUrl(flags.apiUrl)
    const session = yield* requiredSessionForApi(apiUrl)
    const client = yield* clientFor(apiUrl, session)
    const workspaceId = yield* activeWorkspaceId(flags)

    const preview = yield* client.previewFeedback(workspaceId, {
      kind,
      text,
      ...(runIds.length === 0 ? undefined : { runIds })
    })

    yield* Console.log(`Kitman Feedback will send exactly this:\n${feedbackPayloadText(preview.payload)}`)

    const answer = (yield* promptLine('Send it to Kitman? [y/N] ')).trim().toLowerCase()

    if (answer !== 'y' && answer !== 'yes') return yield* Console.log('Nothing sent')

    const receipt = yield* client.sendFeedback(workspaceId, { previewToken: preview.previewToken })

    return yield* Console.log(`Sent your ${receipt.kind} to Kitman (${receipt.id})`)
  })
}

function isHttpUrl(value: string) {
  if (!URL.canParse(value)) return false

  const { protocol, hostname } = new URL(value)

  return (protocol === 'http:' || protocol === 'https:') && hostname !== ''
}

function parseQuotaArgs(args: readonly string[]):
  | {
      readonly ok: true
      readonly options: {
        readonly harness?: string
        readonly team?: string
        readonly workspace?: string
        readonly apiUrl?: string
        readonly json: boolean
      }
    }
  | { readonly ok: false; readonly message: string } {
  let harness: string | undefined
  let team: string | undefined
  let workspace: string | undefined
  let apiUrl: string | undefined
  let json = false

  for (let index = 0; index < args.length; index++) {
    const arg = args[index]

    if (arg === undefined) continue

    if (arg === '--json') {
      json = true
      continue
    }

    if (arg === '--harness' || arg === '--team' || arg === '--workspace' || arg === '--api-url') {
      const value = args[index + 1]

      if (value === undefined || value.startsWith('--')) return { ok: false, message: `${arg} requires a value.` }
      index += 1

      if (arg === '--harness') harness = value
      else if (arg === '--team') team = value
      else if (arg === '--workspace') workspace = value
      else apiUrl = value
      continue
    }

    return {
      ok: false,
      message: `Unknown argument "${arg}". Usage: kitman quota [--harness <h>] [--team <team>] [--json]`
    }
  }

  return {
    ok: true,
    options: {
      json,
      ...(harness === undefined ? undefined : { harness }),
      ...(team === undefined ? undefined : { team }),
      ...(workspace === undefined ? undefined : { workspace }),
      ...(apiUrl === undefined ? undefined : { apiUrl })
    }
  }
}

function formatQuotaRow(item: QuotaBucketView) {
  const usage = item.usageSinceLastReset

  const price =
    usage === null
      ? '—'
      : usage.priceUsd === null
        ? usage.unpricedAttempts > 0
          ? `unknown (${usage.unpricedAttempts} unpriced)`
          : '—'
        : usage.unpricedAttempts > 0
          ? `$${usage.priceUsd.toFixed(4)} (${usage.unpricedAttempts} unpriced)`
          : `$${usage.priceUsd.toFixed(4)}`

  return {
    runner: item.runnerName,
    account: `${item.account.label} (${item.account.identity})`,
    harness: item.harness,
    model: item.model ?? 'all (harness-wide)',
    hold: item.currentHold === null ? 'none' : `${item.currentHold.reason} until ${item.currentHold.until}`,
    lastReset: item.recentResets[0]?.reportedResetAt ?? 'none',
    estimatedWindow:
      item.estimatedWindow === null
        ? '—'
        : `${formatQuotaWindowDuration(item.estimatedWindow.lengthMs)} ${item.estimatedWindow.label}`,
    tokens: usage === null ? '—' : String(usage.totalTokens),
    priceUsd: price
  }
}

function quotaCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const parsed = parseQuotaArgs(args)

    if (!parsed.ok) return yield* new CliError({ message: parsed.message })

    const { harness, team, workspace, apiUrl: apiUrlFlag, json } = parsed.options

    if (apiUrlFlag !== undefined && !isHttpUrl(apiUrlFlag))
      return yield* new CliError({ message: `--api-url takes an http or https URL, not ${apiUrlFlag}` })

    const apiUrl = yield* resolveApiUrl(apiUrlFlag)
    const session = yield* requiredSessionForApi(apiUrl)
    const client = yield* clientFor(apiUrl, session)

    const workspaceId = yield* activeWorkspaceId({
      ...(apiUrlFlag === undefined ? undefined : { apiUrl: apiUrlFlag }),
      ...(workspace === undefined ? undefined : { workspace })
    })

    const teamId = team === undefined ? undefined : (yield* teamNamed(client, workspaceId, team)).id

    const view: QuotaView = yield* client.viewQuota(workspaceId, {
      ...(teamId === undefined ? undefined : { teamId }),
      ...(harness === undefined ? undefined : { harness })
    })

    if (json) return yield* printJson(view)

    if (view.items.length === 0)
      return yield* Console.log(
        harness === undefined
          ? 'No quota holds or reset events found.'
          : `No quota holds or reset events found for Harness "${harness}".`
      )

    return yield* printRows(view.items.map(formatQuotaRow), false)
  })
}

function routingCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const parsed = parseRoutingArgs(args)

    if (!parsed.ok) return yield* new CliError({ message: parsed.message })

    const { domain, json, apiUrl: apiUrlFlag, workspace } = parsed.options
    const apiUrl = yield* resolveApiUrl(apiUrlFlag)
    const session = yield* requiredSessionForApi(apiUrl)
    const client = yield* clientFor(apiUrl, session)

    const workspaceId = yield* activeWorkspaceId({
      ...(apiUrlFlag === undefined ? undefined : { apiUrl: apiUrlFlag }),
      ...(workspace === undefined ? undefined : { workspace })
    })

    const routing = yield* client.getWorkspaceModelRouting(workspaceId, domain === undefined ? undefined : { domain })

    if (json) return yield* printJson(routing)

    return yield* Console.log(formatWorkspaceModelRouting(routing))
  })
}

function resolveSimilarTarget(client: KitmanEffectClient, flags: CommandFlags, target: SimilarTarget) {
  return Effect.gen(function* () {
    if (target.kind === 'text') return { text: target.text }

    if (target.kind === 'source') return { kind: target.sourceKind, id: target.id }

    const task = yield* teamTaskIn(client, flags, target.key)

    if (task === undefined) return yield* new CliError({ message: `Task not found: ${target.key}` })

    return { kind: 'task' as const, id: task.id }
  })
}

const formatSignalsLines = (result: SignalQueryResult): readonly string[] => {
  if (result.groups.length === 0) return ['No signals matched.']

  const lines: string[] = []

  for (const group of result.groups) {
    const keyParts = result.by.map(dimension => `${dimension}=${group.key[dimension] ?? 'unknown'}`)
    const header = keyParts.length === 0 ? group.signal : `${group.signal} (${keyParts.join(', ')})`
    const stats: string[] = [`count=${group.count}`]

    if (group.sum !== undefined) stats.push(`sum=${group.sum}`)

    if (group.mean !== undefined) stats.push(`mean=${group.mean}`)

    if (group.median !== undefined) stats.push(`median=${group.median}`)

    if (group.p90 !== undefined) stats.push(`p90=${group.p90}`)

    if (group.unknown > 0) stats.push(`unknown=${group.unknown}`)

    if (group.counts !== undefined) stats.push(`counts=${formatAgentReportCounts(group.counts)}`)

    lines.push(`${header}: ${stats.join(' ')}`)
  }

  return lines
}

function signalsCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const signalNames: string[] = []
    let agent: string | undefined
    let exact: boolean | undefined
    let loop: string | undefined
    let teamRef: string | undefined
    let since: string | undefined
    let until: string | undefined
    let by: string[] | undefined
    let json = false
    let apiUrlFlag: string | undefined
    let workspace: string | undefined

    for (let index = 0; index < args.length; index++) {
      const arg = args[index]

      if (arg === undefined) continue

      if (arg === '--json') json = true
      else if (arg === '--exact') exact = true
      else if (arg === '--agent') {
        const value = args[++index]

        if (!value) return yield* new CliError({ message: '--agent requires an Agent id' })
        agent = value
      } else if (arg === '--loop') {
        const value = args[++index]

        if (!value) return yield* new CliError({ message: '--loop requires a Loop id' })
        loop = value
      } else if (arg === '--team') {
        const value = args[++index]

        if (!value) return yield* new CliError({ message: '--team requires a Team' })
        teamRef = value
      } else if (arg === '--since') {
        const value = args[++index]
        const parsed = value === undefined ? Number.NaN : Date.parse(value)

        if (Number.isNaN(parsed))
          return yield* new CliError({ message: '--since requires an ISO timestamp, such as 2026-12-18T00:00:00Z' })
        since = toIso(parsed)
      } else if (arg === '--until') {
        const value = args[++index]
        const parsed = value === undefined ? Number.NaN : Date.parse(value)

        if (Number.isNaN(parsed))
          return yield* new CliError({ message: '--until requires an ISO timestamp, such as 2026-12-18T23:59:59Z' })
        until = toIso(parsed)
      } else if (arg === '--by') {
        const value = args[++index]

        if (value === undefined)
          return yield* new CliError({
            message: '--by requires a comma-separated list of harness, model, effort, profile, agent, arm, loop'
          })
        by =
          value === ''
            ? []
            : value
                .split(',')
                .map(part => part.trim())
                .filter(part => part.length > 0)
      } else if (arg === '--api-url') {
        const value = args[++index]

        if (!value) return yield* new CliError({ message: '--api-url requires a URL' })
        apiUrlFlag = value
      } else if (arg === '--workspace') {
        const value = args[++index]

        if (!value) return yield* new CliError({ message: '--workspace requires a Workspace' })
        workspace = value
      } else if (arg.startsWith('-'))
        return yield* new CliError({ message: `Unknown option for kitman signals: ${arg}` })
      else signalNames.push(arg)
    }

    if (signalNames.length === 0)
      return yield* new CliError({
        message:
          'kitman signals requires at least one signal name. Usage: kitman signals <signal>... [--agent <agent>] [--loop <loop>] --since <time> [--by <dim,...>] [--json]'
      })

    if (since === undefined) return yield* new CliError({ message: 'kitman signals requires --since <time>' })

    if (apiUrlFlag !== undefined && !isHttpUrl(apiUrlFlag))
      return yield* new CliError({ message: `--api-url takes an http or https URL, not ${apiUrlFlag}` })

    const flags: CommandFlags = {
      ...(apiUrlFlag === undefined ? undefined : { apiUrl: apiUrlFlag }),
      ...(workspace === undefined ? undefined : { workspace })
    }

    const apiUrl = yield* resolveApiUrl(apiUrlFlag)
    const session = yield* requiredSessionForApi(apiUrl)
    const client = yield* clientFor(apiUrl, session)
    const workspaceId = yield* activeWorkspaceId(flags)

    const result = yield* client
      .signalsQuery(workspaceId, {
        // SAFETY: validated server-side against the closed SignalNames set.
        signal: signalNames as readonly SignalName[],
        since,
        ...(until === undefined ? undefined : { until }),
        ...(teamRef === undefined ? undefined : { teamId: teamRef }),
        ...(agent === undefined ? undefined : { agent }),
        ...(exact === undefined ? undefined : { exact }),
        ...(loop === undefined ? undefined : { loop }),
        // SAFETY: validated server-side against SignalGroupDimensions and run/task refusal rules.
        ...(by === undefined ? undefined : { by: by as readonly SignalGroupDimension[] })
      })
      .pipe(
        Effect.catchIf(
          error => teamRef !== undefined && error.status === 404,
          () => Effect.fail(new CliError({ message: `No Team ${teamRef} in the Workspace` }))
        )
      )

    if (json) return yield* printJson(result)

    return yield* Effect.forEach(formatSignalsLines(result), line => Console.log(line), { discard: true })
  })
}

function similarCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const parsed = parseSimilarArgs(args)

    if (!parsed.ok) return yield* new CliError({ message: parsed.message })

    const { target, kinds, team: teamRef, limit, json, apiUrl: apiUrlFlag, workspace } = parsed.options

    if (apiUrlFlag !== undefined && !isHttpUrl(apiUrlFlag))
      return yield* new CliError({ message: `--api-url takes an http or https URL, not ${apiUrlFlag}` })

    const flags: CommandFlags = {
      ...(apiUrlFlag === undefined ? undefined : { apiUrl: apiUrlFlag }),
      ...(workspace === undefined ? undefined : { workspace })
    }

    const apiUrl = yield* resolveApiUrl(apiUrlFlag)
    const session = yield* requiredSessionForApi(apiUrl)
    const client = yield* clientFor(apiUrl, session)
    const workspaceId = yield* activeWorkspaceId(flags)
    const to = yield* resolveSimilarTarget(client, flags, target)

    const team = teamRef === undefined ? undefined : yield* teamNamed(client, workspaceId, teamRef)
    const scope = team === undefined ? ('workspace' as const) : { teamId: team.id }
    const teamKeys = team === undefined ? undefined : new Map([[team.id, team.key]])

    const result = yield* client.findSimilar(workspaceId, {
      scope,
      to,
      kinds,
      ...(limit === undefined ? undefined : { limit })
    })

    if (json) return yield* printJson(result)

    return yield* Console.log(formatSimilarResult(result, teamKeys))
  })
}

const embedderSpaceKeyPattern = /^[a-f0-9]{64}$/u

function formatEmbedderRoute(route: { readonly kind: 'runner_host' | 'network'; readonly host: string }) {
  return describeEmbedderRoute(route)
}

function formatWorkspaceEmbedder(result: WorkspaceEmbedder): string {
  const lines: string[] = []

  if (result.selected === null) {
    lines.push('Selected: none')
  } else {
    const { selected } = result

    const availability =
      selected.onlineRunnerCount === 0
        ? 'no Runner online'
        : `${selected.onlineRunnerCount} Runner${selected.onlineRunnerCount === 1 ? '' : 's'} online`

    lines.push(
      `Selected: ${selected.model} (${selected.revision}, ${selected.dimensions} dimensions) [${selected.state}] · ${availability}`
    )
    lines.push(`  spaceKey: ${selected.spaceKey}`)
  }

  lines.push('')
  lines.push('Disclosure:')
  lines.push(
    `  Source kinds: ${result.disclosure.sourceKinds.length === 0 ? 'none' : result.disclosure.sourceKinds.join(', ')}`
  )
  lines.push(
    `  Search queries: ${result.disclosure.searchQueriesSent ? EmbedderQueryDisclosure : 'Not sent while no Embedder space is selected.'}`
  )

  if (result.selected !== null) {
    if (result.disclosure.runners.length === 0) {
      lines.push('  Routes: no Runners currently report the selected space.')
    } else {
      lines.push('  Routes:')

      for (const runner of result.disclosure.runners) {
        const runnerRoutes = runner.routes.map(formatEmbedderRoute).join(', ')
        lines.push(
          `    - ${runner.runnerName} (${runner.online ? 'online' : 'offline'})${runnerRoutes ? ` · ${runnerRoutes}` : ''}`
        )
      }
    }
  }

  lines.push(`  ${result.disclosure.optOutNote}`)

  if (result.optedOutPrivateTeams.length > 0) {
    lines.push('')
    lines.push('Opted-out Private Teams:')

    for (const team of result.optedOutPrivateTeams) {
      lines.push(`  - ${team.teamKey === undefined ? team.teamName : `${team.teamName} (${team.teamKey})`}`)
    }
  }

  lines.push('')

  if (result.spaces.length === 0) {
    lines.push('Catalogue: no Embedder spaces reported by attached Runners.')

    return lines.join('\n')
  }

  lines.push('Catalogue:')

  for (const space of result.spaces) {
    const availability =
      space.onlineRunnerCount === 0
        ? 'no Runner online'
        : `${space.onlineRunnerCount} of ${space.runnerCount} Runner${space.runnerCount === 1 ? '' : 's'} online`

    const routes = space.routes.map(formatEmbedderRoute).join(', ')
    const marker = result.selected?.spaceKey === space.spaceKey ? '* ' : '  '

    lines.push(
      `${marker}${space.model} (${space.revision}, ${space.dimensions} dimensions) · ${availability}${routes ? ` · routes: ${routes}` : ''}`
    )
    lines.push(`    spaceKey: ${space.spaceKey}`)

    for (const runner of space.runners) {
      const runnerRoutes = runner.routes.map(formatEmbedderRoute).join(', ')
      lines.push(
        `    - ${runner.runnerName} (${runner.online ? 'online' : 'offline'})${runnerRoutes ? ` · ${runnerRoutes}` : ''}`
      )
    }
  }

  return lines.join('\n')
}

function formatEmbedderInstanceStatus(label: string, status: WorkspaceEmbedderInstanceStatus): string[] {
  const availability =
    status.onlineRunnerCount === 0
      ? 'no Runner online'
      : `${status.onlineRunnerCount} Runner${status.onlineRunnerCount === 1 ? '' : 's'} online`

  const lines = [
    `${label}: ${status.model} (${status.revision}, ${status.dimensions} dimensions) [${status.state}] · ${availability}`,
    `  spaceKey: ${status.spaceKey}`,
    `  Counts: total=${status.counts.total} pending=${status.counts.pending} active=${status.counts.active} stale=${status.counts.stale} failed=${status.counts.failed}`
  ]

  if (status.byKind.length === 0) {
    lines.push('  By kind: none')
  } else {
    lines.push('  By kind:')

    for (const row of status.byKind) {
      lines.push(
        `    - ${row.sourceType}: total=${row.total} pending=${row.pending} active=${row.active} stale=${row.stale} failed=${row.failed}`
      )
    }
  }

  if (status.enumerations.length === 0) {
    lines.push('  Enumeration: none recorded')
  } else {
    lines.push('  Enumeration:')

    for (const row of status.enumerations) {
      const done = row.completedAt === null ? '' : ` (${row.completedAt})`
      lines.push(`    - ${row.kind}: ${row.status}${done}`)
    }
  }

  return lines
}

function formatWorkspaceEmbedderStatus(status: WorkspaceEmbedderStatus): string {
  const lines: string[] = []

  const availability = status.runnerOnline
    ? `${status.onlineRunnerCount} Runner${status.onlineRunnerCount === 1 ? '' : 's'} online`
    : 'no Runner online'

  lines.push(`Runner status: ${availability}`)

  if (status.active === null && status.backfilling === null) {
    lines.push('Active: none')
    lines.push('Backfilling: none')

    return lines.join('\n')
  }

  if (status.active === null) {
    lines.push('Active: none')
  } else {
    lines.push('')
    lines.push(...formatEmbedderInstanceStatus('Active', status.active))
  }

  if (status.backfilling !== null) {
    lines.push('')
    lines.push(...formatEmbedderInstanceStatus('Backfilling', status.backfilling))
  }

  return lines.join('\n')
}

function formatWorkspaceEmbedderUsage(usage: WorkspaceEmbedderUsage): string {
  const lines: string[] = []

  if (usage.since !== null) lines.push(`Since: ${usage.since}`)

  if (usage.rows.length === 0) {
    lines.push('No embedding usage recorded.')
    lines.push(
      `Totals: tokens=${usage.totals.inputTokens} requests=${usage.totals.requests} unreported=${usage.totals.unreportedRequests} cost=${usage.totals.cost}`
    )

    return lines.join('\n')
  }

  for (const row of usage.rows) {
    lines.push(
      `${row.day}  ${row.purpose}  tokens=${row.inputTokens}  requests=${row.requests}  unreported=${row.unreportedRequests}  cost=${row.cost}`
    )
  }

  lines.push(
    `Totals: tokens=${usage.totals.inputTokens} requests=${usage.totals.requests} unreported=${usage.totals.unreportedRequests} cost=${usage.totals.cost}`
  )

  return lines.join('\n')
}

function formatWorkspaceEmbedderFailed(failed: WorkspaceEmbedderFailed): string {
  if (failed.byKind.length === 0) return 'No failed embedding sources.'

  const lines: string[] = []

  for (const group of failed.byKind) {
    lines.push(`${group.kind} (${group.sources.length}):`)

    for (const source of group.sources) {
      const errorText = source.error === null ? 'unknown error' : source.error
      lines.push(
        `  ${source.sourceType}:${source.sourceId}  [${source.embedderState}]  gen=${source.generation}  ${source.title}  — ${errorText}`
      )
    }
  }

  lines.push(`Total: ${failed.total}`)

  return lines.join('\n')
}

function formatWorkspaceEmbedderRetryResult(result: WorkspaceEmbedderRetryResult): string {
  const parts = [`Re-queued: ${result.requeued}`, `Removed: ${result.removed}`]

  if (result.skipped > 0) parts.push(`Skipped: ${result.skipped}`)

  return parts.join('  ')
}

function parseEmbedderSourceTarget(
  value: string
): { readonly sourceType: string; readonly sourceId: string } | undefined {
  const separator = value.indexOf(':')

  if (separator <= 0 || separator === value.length - 1) return undefined

  const sourceType = value.slice(0, separator).trim()
  const sourceId = value.slice(separator + 1).trim()

  if (sourceType.length === 0 || sourceId.length === 0) return undefined

  return { sourceType, sourceId }
}

function formatTeamEmbedder(teamKey: string, result: TeamEmbedder): string {
  const lines: string[] = []
  const state = result.optedOut ? 'off (opted out)' : 'on'

  lines.push(`Team ${teamKey} embedding: ${state}`)

  if (result.selected === null) {
    lines.push('Selected: none')
  } else {
    const { selected } = result

    const availability =
      selected.onlineRunnerCount === 0
        ? 'no Runner online'
        : `${selected.onlineRunnerCount} Runner${selected.onlineRunnerCount === 1 ? '' : 's'} online`

    lines.push(
      `Selected: ${selected.model} (${selected.revision}, ${selected.dimensions} dimensions) [${selected.state}] · ${availability}`
    )
  }

  lines.push(
    `Source kinds: ${result.disclosure.sourceKinds.length === 0 ? 'none' : result.disclosure.sourceKinds.join(', ')}`
  )
  lines.push(
    `Search queries: ${
      result.optedOut
        ? 'Not sent (this Team is opted out).'
        : result.disclosure.searchQueriesSent
          ? EmbedderQueryDisclosure
          : 'Not sent while no Embedder space is selected.'
    }`
  )

  if (result.disclosure.runners.length === 0) {
    lines.push('Eligible Runner routes: none')
  } else {
    lines.push('Eligible Runner routes:')

    for (const runner of result.disclosure.runners) {
      const runnerRoutes = runner.routes.map(formatEmbedderRoute).join(', ')
      lines.push(
        `  - ${runner.runnerName} (${runner.online ? 'online' : 'offline'})${runnerRoutes ? ` · ${runnerRoutes}` : ''}`
      )
    }
  }

  lines.push(result.disclosure.optOutNote)

  return lines.join('\n')
}

function printModelProfileSaved(saved: ModelProfileSaved) {
  return Effect.gen(function* () {
    const p = saved.profile
    const owner = p.owner.teamId === undefined ? 'workspace' : `team ${p.owner.teamId}`
    const effort = p.effort === undefined ? '' : ` effort=${p.effort}`
    const ctx = p.contextWindow === undefined ? '' : ` contextWindow=${p.contextWindow}`

    yield* Console.log(`${p.name} (rev ${p.revision}, ${owner}): ${p.harness}/${p.model}${effort}${ctx}`)

    for (const warning of saved.warnings) yield* Console.error(`Warning: ${warning.message}`)
  })
}

function profileListRows(list: ModelProfileList) {
  return list.items.map(item => ({
    name: item.name,
    owner: item.owner.teamId === undefined ? 'workspace' : `team:${item.owner.teamId}`,
    harness: item.harness,
    model: item.model,
    effort: item.effort ?? '',
    contextWindow: item.contextWindow === undefined ? '' : String(item.contextWindow),
    revision: String(item.revision),
    createdBy: item.createdBy,
    createdAt: item.createdAt
  }))
}

function profileHistoryRows(history: ModelProfileHistory) {
  return history.items.map(item => ({
    revision: String(item.revision),
    action: item.action,
    harness: item.harness,
    model: item.model,
    effort: item.effort ?? '',
    contextWindow: item.contextWindow === undefined ? '' : String(item.contextWindow),
    restoredFrom: item.restoredFromRevision === undefined ? '' : String(item.restoredFromRevision),
    createdBy: item.createdBy,
    createdAt: item.createdAt
  }))
}

function formatModelProfile(profile: ModelProfile) {
  const owner = profile.owner.teamId === undefined ? 'workspace' : `team:${profile.owner.teamId}`
  const effort = profile.effort === undefined ? '' : ` effort=${profile.effort}`
  const ctx = profile.contextWindow === undefined ? '' : ` contextWindow=${profile.contextWindow}`

  return `${profile.name} (rev ${profile.revision}, ${owner}): ${profile.harness}/${profile.model}${effort}${ctx} by ${profile.createdBy} at ${profile.createdAt}`
}

function formatModelProfileDeleted(deleted: ModelProfileDeleted) {
  const owner = deleted.owner.teamId === undefined ? 'workspace' : `team:${deleted.owner.teamId}`
  const base = `Deleted ${deleted.name} (rev ${deleted.revision}, ${owner}) by ${deleted.createdBy} at ${deleted.createdAt}`

  if (deleted.shadowedRules === undefined || deleted.shadowedRules.length === 0) return base

  const rules = deleted.shadowedRules.map(rule => `${rule.id} (${rule.summary})`).join(', ')

  return `${base}\nNote: These Team rules now resolve to the Workspace Profile "${deleted.name}": ${rules}`
}

const parseAgentEffort = (value: string): AgentEffort | undefined => AgentEfforts.find(candidate => candidate === value)

function parseNonNegativeNumberFlag(flag: string, value: string): number {
  const parsed = Number(value)

  if (value.trim().length === 0 || !Number.isFinite(parsed) || parsed < 0)
    throw new Error(`Invalid ${flag} "${value}": must be a finite non-negative USD number (0 allowed).`)

  return parsed
}

function formatPriceField(
  field:
    | {
        readonly usdPerMillion: number
        readonly layer: string
        readonly overrideRevisionId?: string
        readonly catalogueVersion?: string
      }
    | undefined
): string {
  if (field === undefined) return 'unknown'
  const ref = field.overrideRevisionId !== undefined ? field.overrideRevisionId : (field.catalogueVersion ?? '')

  return ref.length > 0
    ? `$${field.usdPerMillion}/1M (${field.layer}:${ref})`
    : `$${field.usdPerMillion}/1M (${field.layer})`
}

function formatModelPriceShow(show: ModelPriceShow): string {
  const scope =
    show.profileName === undefined ? show.canonicalModel : `${show.canonicalModel} (profile=${show.profileName})`

  const harnessPart = show.harness === undefined ? '' : ` [${show.harness}]`

  return [
    `${scope}${harnessPart} (catalogue=${show.catalogueVersion})`,
    `  input:  ${formatPriceField(show.effective.input)}`,
    `  output: ${formatPriceField(show.effective.output)}`,
    `  cache:  ${formatPriceField(show.effective.cache)}`
  ].join('\n')
}

function priceListRows(list: ModelPriceList) {
  return list.items.map(item => ({
    harness: item.harness,
    model: item.model,
    input: item.effective.input === undefined ? 'unknown' : `$${item.effective.input.usdPerMillion}`,
    output: item.effective.output === undefined ? 'unknown' : `$${item.effective.output.usdPerMillion}`,
    cache: item.effective.cache === undefined ? 'unknown' : `$${item.effective.cache.usdPerMillion}`,
    contextWindow: item.contextWindow === undefined ? '' : String(item.contextWindow),
    source: item.hasOverrides ? 'override' : 'catalogue'
  }))
}

function priceHistoryRows(history: ModelPriceHistory) {
  return history.items.map(item => ({
    revision: String(item.revision),
    id: item.id,
    scope: item.owner.teamId === undefined ? 'workspace' : `team:${item.owner.teamId}`,
    profile: item.profileName ?? '',
    harness: item.harness ?? '',
    input: item.prices.input === undefined ? 'inherit' : `$${item.prices.input}`,
    output: item.prices.output === undefined ? 'inherit' : `$${item.prices.output}`,
    cache: item.prices.cache === undefined ? 'inherit' : `$${item.prices.cache}`,
    createdBy: item.createdBy,
    createdAt: item.createdAt
  }))
}

function formatBudgetLine(budget: Budget) {
  const scope = budget.owner.teamId === undefined ? 'workspace' : `team:${budget.owner.teamId}`
  const status = budget.status

  const matchParts = [
    ...(budget.match?.agent === undefined
      ? []
      : [`agent=${budget.match.agent}${budget.match.exact === true ? ' (exact)' : ''}`]),
    ...(budget.match?.loop === undefined ? [] : [`loop=${budget.match.loop}`])
  ]

  const matchText = matchParts.length === 0 ? 'all attempts' : matchParts.join(' ')

  if (status === undefined) {
    return `${budget.name} (${scope}, ${budget.period}, $${budget.amountUsd.toFixed(2)}, ${matchText}, r${budget.revision})`
  }

  const completeness = status.complete ? 'complete' : `incomplete (${status.unpriced} unpriced)`

  return [
    `${budget.name} (${scope}, ${budget.period}, r${budget.revision})`,
    `  amount:    $${budget.amountUsd.toFixed(2)}`,
    `  spent:     $${status.spentUsd.toFixed(4)} (${(status.spentShare * 100).toFixed(1)}%)`,
    `  remaining: $${status.remainingUsd.toFixed(4)}${status.complete ? '' : ' (upper bound)'}`,
    `  status:    ${completeness}`,
    `  period:    ${status.periodStart} .. ${status.periodEnd}`,
    `  match:     ${matchText}`
  ].join('\n')
}

function budgetListRows(list: BudgetList) {
  return list.items.map(budget => {
    const status = budget.status

    return {
      name: budget.name,
      scope: budget.owner.teamId === undefined ? 'workspace' : `team:${budget.owner.teamId}`,
      period: budget.period,
      amount: `$${budget.amountUsd.toFixed(2)}`,
      spent: status === undefined ? '—' : `$${status.spentUsd.toFixed(4)}`,
      remaining: status === undefined ? '—' : `$${status.remainingUsd.toFixed(4)}`,
      spentShare: status === undefined ? '—' : `${(status.spentShare * 100).toFixed(1)}%`,
      complete: status === undefined ? '—' : status.complete ? 'yes' : `no (${status.unpriced} unpriced)`,
      revision: String(budget.revision)
    }
  })
}

function budgetHistoryRows(history: BudgetHistory) {
  return history.items.map(item => {
    const matchParts = [
      ...(item.match?.agent === undefined
        ? []
        : [`agent=${item.match.agent}${item.match.exact === true ? ' (exact)' : ''}`]),
      ...(item.match?.loop === undefined ? [] : [`loop=${item.match.loop}`])
    ]

    return {
      revision: String(item.revision),
      action: item.action,
      period: item.period,
      amount: `$${item.amountUsd.toFixed(2)}`,
      match: matchParts.length === 0 ? 'all attempts' : matchParts.join(' '),
      createdBy: item.createdBy,
      createdAt: item.createdAt
    }
  })
}

function budgetCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const { apiUrl: apiUrlFlag, team, json, budgetAmount, budgetPeriod, budgetAgent, exact, loop } = command.flags

    if (apiUrlFlag !== undefined && !isHttpUrl(apiUrlFlag))
      return yield* new CliError({ message: `--api-url takes an http or https URL, not ${apiUrlFlag}` })

    const apiUrl = yield* resolveApiUrl(apiUrlFlag)
    const session = yield* requiredSessionForApi(apiUrl)
    const client = yield* clientFor(apiUrl, session)
    const workspaceId = yield* activeWorkspaceId(command.flags)
    const teamId = team === undefined ? undefined : (yield* teamNamed(client, workspaceId, team)).id
    const query = teamId === undefined ? {} : { teamId }

    const usage =
      'Usage: kitman budget <list|show <name>|set <name> --amount <usd> --period <day|week|month> [--agent <a>] [--exact] [--loop <l>]|delete <name>|history <name>> [--team <team>] [--json]'

    if (command.action === 'list') {
      const list = yield* client.listBudgets(workspaceId, query)

      if (json) return yield* printJson(list)

      const rows = budgetListRows(list)

      if (rows.length === 0) return yield* Console.log('No budgets configured.')

      return yield* printRows(rows, false)
    }

    const name = command.args[0]

    if (name === undefined) return yield* new CliError({ message: usage })

    if (command.action === 'show') {
      const budget = yield* client.showBudget(workspaceId, name, query)

      if (json) return yield* printJson(budget)

      return yield* Console.log(formatBudgetLine(budget))
    }

    if (command.action === 'set') {
      if (budgetAmount === undefined || budgetPeriod === undefined) return yield* new CliError({ message: usage })

      const match =
        budgetAgent !== undefined || loop !== undefined
          ? {
              ...(budgetAgent === undefined ? undefined : { agent: budgetAgent }),
              ...(budgetAgent !== undefined && exact === true ? { exact: true } : undefined),
              ...(loop === undefined ? undefined : { loop })
            }
          : undefined

      const saved = yield* client.setBudget(workspaceId, name, {
        ...(teamId === undefined ? undefined : { teamId }),
        amountUsd: budgetAmount,
        period: budgetPeriod,
        ...(match === undefined ? undefined : { match })
      })

      if (json) return yield* printJson(saved)

      return yield* Console.log(formatBudgetLine(saved))
    }

    if (command.action === 'delete') {
      const deleted = yield* client.deleteBudget(workspaceId, name, query)

      if (json) return yield* printJson(deleted)

      return yield* Console.log(`Deleted budget "${deleted.name}" (revision ${deleted.revision}).`)
    }

    if (command.action === 'history') {
      const history = yield* client.budgetHistory(workspaceId, name, query)

      if (json) return yield* printJson(history)

      const rows = budgetHistoryRows(history)

      if (rows.length === 0) return yield* Console.log(`No revisions for budget "${name}".`)

      return yield* printRows(rows, false)
    }

    return yield* new CliError({ message: usage })
  })
}

function priceCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const command = parseCommand(args)

    const { apiUrl: apiUrlFlag, team, json, harness, profile, input, priceOutput, priceCache } = command.flags

    if (apiUrlFlag !== undefined && !isHttpUrl(apiUrlFlag))
      return yield* new CliError({ message: `--api-url takes an http or https URL, not ${apiUrlFlag}` })

    const apiUrl = yield* resolveApiUrl(apiUrlFlag)
    const session = yield* requiredSessionForApi(apiUrl)
    const client = yield* clientFor(apiUrl, session)
    const workspaceId = yield* activeWorkspaceId(command.flags)
    const teamId = team === undefined ? undefined : (yield* teamNamed(client, workspaceId, team)).id

    if (command.action === 'list') {
      const list = yield* client.listModelPrices(workspaceId, {
        ...(teamId === undefined ? undefined : { teamId }),
        ...(harness === undefined ? undefined : { harness })
      })

      if (json) return yield* printJson(list)

      const rows = priceListRows(list)

      if (rows.length === 0) return yield* Console.log('No model prices found.')

      return yield* printRows(rows, false)
    }

    const model = command.args[0]

    if (model === undefined)
      return yield* new CliError({
        message:
          'Usage: kitman price <list [--harness <h>]|show <model> [--harness <h>] [--profile <p>]|set <model> [--harness <h>] [--profile <p>] [--input <usd>] [--output <usd>] [--cache <usd>]|history <model> [--harness <h>] [--profile <p>]> [--team <team>] [--json]'
      })

    if (command.action === 'show') {
      const shown = yield* client.showModelPrice(workspaceId, model, {
        ...(teamId === undefined ? undefined : { teamId }),
        ...(harness === undefined ? undefined : { harness }),
        ...(profile === undefined ? undefined : { profile })
      })

      if (json) return yield* printJson(shown)

      return yield* Console.log(formatModelPriceShow(shown))
    }

    if (command.action === 'set') {
      const parsedInput = input === undefined ? undefined : parseNonNegativeNumberFlag('--input', input)

      if (parsedInput === undefined && priceOutput === undefined && priceCache === undefined)
        return yield* new CliError({
          message:
            'Usage: kitman price set <model> [--harness <h>] [--profile <p>] [--input <usd>] [--output <usd>] [--cache <usd>] [--team <team>] [--json]'
        })

      const saved = yield* client.overrideModelPrice(workspaceId, model, {
        ...(teamId === undefined ? undefined : { teamId }),
        ...(harness === undefined ? undefined : { harness }),
        ...(profile === undefined ? undefined : { profile }),
        ...(parsedInput === undefined ? undefined : { input: parsedInput }),
        ...(priceOutput === undefined ? undefined : { output: priceOutput }),
        ...(priceCache === undefined ? undefined : { cache: priceCache })
      })

      if (json) return yield* printJson(saved)

      return yield* Console.log(formatModelPriceShow(saved))
    }

    if (command.action === 'history') {
      const history = yield* client.modelPriceHistory(workspaceId, model, {
        ...(teamId === undefined ? undefined : { teamId }),
        ...(harness === undefined ? undefined : { harness }),
        ...(profile === undefined ? undefined : { profile })
      })

      if (json) return yield* printJson(history)

      const rows = priceHistoryRows(history)

      if (rows.length === 0) return yield* Console.log(`No price override revisions for "${model}".`)

      return yield* printRows(rows, false)
    }

    return yield* new CliError({
      message:
        'Usage: kitman price <list [--harness <h>]|show <model> [--harness <h>] [--profile <p>]|set <model> [--harness <h>] [--profile <p>] [--input <usd>] [--output <usd>] [--cache <usd>]|history <model> [--harness <h>] [--profile <p>]> [--team <team>] [--json]'
    })
  })
}

function profileCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const { apiUrl: apiUrlFlag, team, json, harness, model, effort, contextWindow, revision } = command.flags

    if (apiUrlFlag !== undefined && !isHttpUrl(apiUrlFlag))
      return yield* new CliError({ message: `--api-url takes an http or https URL, not ${apiUrlFlag}` })

    const apiUrl = yield* resolveApiUrl(apiUrlFlag)
    const session = yield* requiredSessionForApi(apiUrl)
    const client = yield* clientFor(apiUrl, session)
    const workspaceId = yield* activeWorkspaceId(command.flags)
    const teamId = team === undefined ? undefined : (yield* teamNamed(client, workspaceId, team)).id
    const query = teamId === undefined ? {} : { teamId }

    if (command.action === 'list') {
      const list = yield* client.listModelProfiles(workspaceId, query)

      if (json) return yield* printJson(list)

      const rows = profileListRows(list)

      if (rows.length === 0) return yield* Console.log('No Model Profiles configured.')

      return yield* printRows(rows, false)
    }

    const name = command.args[0]

    if (name === undefined)
      return yield* new CliError({
        message:
          'Usage: kitman profile <list|show <name>|set <name> --harness <h> --model <m> [--effort <e>] [--context-window <n>]|delete <name>|history <name>|restore <name> --revision <n>> [--team <team>] [--json]'
      })

    if (command.action === 'show') {
      const profile = yield* client.showModelProfile(workspaceId, name, query)

      if (json) return yield* printJson(profile)

      return yield* Console.log(formatModelProfile(profile))
    }

    if (command.action === 'set') {
      if (harness === undefined || model === undefined)
        return yield* new CliError({
          message:
            'Usage: kitman profile set <name> --harness <h> --model <m> [--effort <e>] [--context-window <n>] [--team <team>] [--json]'
        })

      const typedEffort = effort === undefined ? undefined : parseAgentEffort(effort)

      if (effort !== undefined && typedEffort === undefined)
        return yield* new CliError({ message: `Invalid --effort "${effort}". Expected low, medium, high, or xhigh.` })

      const saved = yield* client
        .createModelProfile(workspaceId, {
          ...query,
          name,
          harness,
          model,
          ...(typedEffort === undefined ? undefined : { effort: typedEffort }),
          ...(contextWindow === undefined ? undefined : { contextWindow })
        })
        .pipe(
          Effect.catchIf(
            error => error instanceof KitmanClientError && error.code === 'model_profile_name_taken',
            () =>
              client.updateModelProfile(workspaceId, name, {
                ...query,
                harness,
                model,
                effort: typedEffort ?? null,
                contextWindow: contextWindow ?? null
              })
          )
        )

      if (json) return yield* printJson(saved)

      return yield* printModelProfileSaved(saved)
    }

    if (command.action === 'delete') {
      const deleted = yield* client.deleteModelProfile(workspaceId, name, query)

      if (json) return yield* printJson(deleted)

      return yield* Console.log(formatModelProfileDeleted(deleted))
    }

    if (command.action === 'history') {
      const history = yield* client.modelProfileHistory(workspaceId, name, query)

      if (json) return yield* printJson(history)

      const rows = profileHistoryRows(history)

      if (rows.length === 0) return yield* Console.log(`No revisions for Model Profile "${name}".`)

      return yield* printRows(rows, false)
    }

    if (command.action === 'restore') {
      if (revision === undefined)
        return yield* new CliError({
          message: 'Usage: kitman profile restore <name> --revision <n> [--team <team>] [--json]'
        })

      const saved = yield* client.restoreModelProfile(workspaceId, name, { ...query, revision })

      if (json) return yield* printJson(saved)

      return yield* printModelProfileSaved(saved)
    }

    return yield* new CliError({
      message: `Unknown profile action "${command.action}". Expected list, show, set, delete, history, or restore.`
    })
  })
}

function classifierListRows(list: ClassifierList) {
  return list.items.map(item => ({
    name: item.name,
    owner: item.owner.teamId === undefined ? 'workspace' : `team:${item.owner.teamId}`,
    cardinality: item.cardinality,
    tags: item.tags.map(tag => tag.name).join(','),
    stages: item.stages.map(stage => stage.kind).join(','),
    revision: String(item.revision),
    createdBy: item.createdBy,
    createdAt: item.createdAt
  }))
}

function classifierHistoryRows(history: ClassifierHistory) {
  return history.items.map(item => ({
    revision: String(item.revision),
    action: item.action,
    cardinality: item.cardinality,
    tags: item.tags.map(tag => tag.name).join(','),
    stages: item.stages.map(stage => stage.kind).join(','),
    restoredFrom: item.restoredFromRevision === undefined ? '' : String(item.restoredFromRevision),
    createdBy: item.createdBy,
    createdAt: item.createdAt
  }))
}

function formatClassifier(classifier: Classifier) {
  const owner = classifier.owner.teamId === undefined ? 'workspace' : `team:${classifier.owner.teamId}`
  const tags = classifier.tags.map(tag => tag.name).join(', ')

  const stages = classifier.stages
    .map(stage => {
      if (stage.kind !== 'model') return stage.kind

      const rate = stage.agreementErrorRate === undefined ? '' : `, agreementErrorRate=${stage.agreementErrorRate}`

      return `model(${stage.mode}${rate})`
    })
    .join(' -> ')

  const lines = [
    `${classifier.name} (rev ${classifier.revision}, ${owner}, ${classifier.cardinality}): tags=[${tags}] stages=[${stages}] by ${classifier.createdBy} at ${classifier.createdAt}`
  ]

  if (classifier.agreementExperimentId !== undefined) {
    lines.push(`  agreementExperiment: ${classifier.agreementExperimentId}`)
  }

  if (classifier.shadowSkippedNotice !== undefined) {
    lines.push(`  note: ${classifier.shadowSkippedNotice}`)
  }

  return lines.join('\n')
}

function formatClassifierDeleted(deleted: ClassifierDeleted) {
  const owner = deleted.owner.teamId === undefined ? 'workspace' : `team:${deleted.owner.teamId}`
  const base = `Deleted ${deleted.name} (rev ${deleted.revision}, ${owner}) by ${deleted.createdBy} at ${deleted.createdAt}`

  if (deleted.shadowedRules === undefined || deleted.shadowedRules.length === 0) return base

  const rules = deleted.shadowedRules
    .map(
      ref =>
        `rule ${ref.id} (${ref.owner.teamId === undefined ? 'workspace' : `team ${ref.owner.teamId}`}, ${ref.summary})`
    )
    .join('; ')

  return `${base}\nNow reading Workspace Classifier: ${rules}`
}

const ClassifierFileSchema = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.optionalKey(Schema.String),
    description: Schema.Unknown,
    cardinality: Schema.Unknown,
    tags: Schema.Unknown,
    stages: Schema.Unknown
  })
)

function readClassifierFile(filePath: string, name: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    const raw = yield* fs.readFileString(filePath).pipe(
      Effect.mapError(
        error =>
          new CliError({
            message: `Could not read Classifier file "${filePath}": ${error instanceof Error ? error.message : String(error)}`
          })
      )
    )

    const parsed = yield* Schema.decodeEffect(ClassifierFileSchema)(raw).pipe(
      Effect.mapError(
        error =>
          new CliError({
            message: `Classifier file "${filePath}" is not valid JSON object: ${error.message}`
          })
      )
    )

    if (parsed.name !== undefined && parsed.name !== name)
      return yield* new CliError({
        message: `Classifier file "${filePath}" names "${parsed.name}", which does not match "${name}".`
      })

    const candidate = {
      name,
      description: parsed.description,
      cardinality: parsed.cardinality,
      tags: parsed.tags,
      stages: parsed.stages
    }

    return yield* Schema.decodeUnknownEffect(ClassifierCreate)(candidate).pipe(
      Effect.mapError(
        error =>
          new CliError({
            message: `Invalid Classifier definition in "${filePath}": ${error.message}`
          })
      )
    )
  })
}

function formatTaskClassifierTags(response: TaskClassifierTagsResponse): string {
  if (response.items.length === 0) return 'No Classifiers apply to this Task.'

  const lines: string[] = []

  for (const item of response.items) {
    const tagText = item.tags === 'unknown' ? 'unknown' : item.tags.length === 0 ? '(none)' : item.tags.join(', ')
    const stageText = item.stage === undefined ? 'undecided' : item.stage
    const marks: string[] = []

    if (item.correction?.outdated === true) marks.push('outdated')

    if (item.model?.stale === true) marks.push('stale')

    if (item.model?.mode === 'shadow') marks.push('shadow')

    if (item.model?.redacted === true) marks.push('redacted')

    if (item.tentativeTags !== undefined && item.tentativeTags.length > 0)
      marks.push(`tentative=${item.tentativeTags.join(',')}`)

    const markText = marks.length === 0 ? '' : ` [${marks.join(', ')}]`

    lines.push(`${item.classifier.name} (rev ${item.classifier.revision}): ${tagText} via ${stageText}${markText}`)

    if (item.correction !== undefined) {
      const state = item.correction.outdated ? ' outdated' : ''

      lines.push(
        `  correction${state}: ${item.correction.tags.join(', ')} (rev ${item.correction.revision}, classifier rev ${item.correction.classifierRevision}) by ${item.correction.by} at ${item.correction.at}`
      )
    }

    if (item.model !== undefined) {
      const head = item.model.headSha === undefined ? '' : ` head=${item.model.headSha}`
      const stale = item.model.stale ? ' stale' : ''

      const modelTags =
        item.model.tags !== undefined && item.model.tags.length > 0 ? item.model.tags.join(', ') : item.model.status

      const redacted = item.model.redacted ? ' (excerpt fields redacted)' : ''

      lines.push(
        `  model${stale}: ${modelTags} run=${item.model.runId}${head} classifier rev ${item.model.classifierRevision} at ${item.model.at}${redacted}`
      )
    }
  }

  return lines.join('\n')
}

function formatClassifierCorrection(result: ClassifierCorrectionResult): string {
  if (result.tags === null) {
    return `Cleared ${result.classifierName} correction on ${result.taskId} (rev ${result.revision}, classifier rev ${result.classifierRevision}) by ${result.by} at ${result.at}`
  }

  return `Corrected ${result.classifierName}=${result.tags.join(',')} on ${result.taskId} (rev ${result.revision}, classifier rev ${result.classifierRevision}) by ${result.by} at ${result.at}`
}

function parseClassifierCorrectionSpec(
  rawSpec: string,
  clear: boolean
): { readonly classifier: string; readonly tags: string[] | null } | { readonly error: string } {
  const equals = rawSpec.indexOf('=')

  if (clear) {
    const classifier = equals === -1 ? rawSpec.trim() : rawSpec.slice(0, equals).trim()

    if (classifier.length === 0) return { error: 'Expected <classifier> name with --clear.' }

    if (equals !== -1) return { error: 'Do not pass =<tags> together with --clear.' }

    return { classifier, tags: null }
  }

  if (equals === -1) {
    return {
      error: `Expected <classifier>=<tag>[,<tag>] or <classifier> --clear, got "${rawSpec}".`
    }
  }

  const classifier = rawSpec.slice(0, equals).trim()
  const rawTags = rawSpec.slice(equals + 1).trim()

  if (classifier.length === 0) return { error: `Missing classifier name in "${rawSpec}".` }

  const rawSegments = rawTags.split(',').map(tag => tag.trim())

  if (rawSegments.length === 1 && rawSegments[0] === '') {
    return { error: `No tags provided in "${rawSpec}". Use --clear to clear a correction.` }
  }

  if (rawSegments.some(tag => tag.length === 0)) {
    return { error: `Empty tag segment in "${rawSpec}".` }
  }

  return { classifier, tags: rawSegments }
}

function classifierCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const { apiUrl: apiUrlFlag, team, json, file, revision, clear } = command.flags

    if (apiUrlFlag !== undefined && !isHttpUrl(apiUrlFlag))
      return yield* new CliError({ message: `--api-url takes an http or https URL, not ${apiUrlFlag}` })

    const apiUrl = yield* resolveApiUrl(apiUrlFlag)
    const session = yield* requiredSessionForApi(apiUrl)
    const client = yield* clientFor(apiUrl, session)
    const workspaceId = yield* activeWorkspaceId(command.flags)

    if (command.action === 'tags') {
      const taskRef = command.args[0]

      if (taskRef === undefined || command.args.length > 1)
        return yield* new CliError({
          message: 'Usage: kitman classifier tags <task> [--json]'
        })

      const result = yield* client.taskClassifierTags(workspaceId, taskRef)

      if (json) return yield* printJson(result)

      return yield* Console.log(formatTaskClassifierTags(result))
    }

    if (command.action === 'correct') {
      const taskRef = command.args[0]
      const rawSpec = command.args[1]

      if (taskRef === undefined || rawSpec === undefined || command.args.length > 2)
        return yield* new CliError({
          message: 'Usage: kitman classifier correct <task> <classifier>=<tag>[,<tag>] | <classifier> --clear [--json]'
        })

      const parsed = parseClassifierCorrectionSpec(rawSpec, clear === true)

      if ('error' in parsed) return yield* new CliError({ message: parsed.error })

      const saved = yield* client.correctTaskClassifierTags(workspaceId, taskRef, {
        classifier: parsed.classifier,
        tags: parsed.tags
      })

      if (json) return yield* printJson(saved)

      return yield* Console.log(formatClassifierCorrection(saved))
    }

    const teamId = team === undefined ? undefined : (yield* teamNamed(client, workspaceId, team)).id
    const query = teamId === undefined ? {} : { teamId }

    if (command.action === 'list') {
      const list = yield* client.listClassifiers(workspaceId, query)

      if (json) return yield* printJson(list)

      const rows = classifierListRows(list)

      if (rows.length === 0) return yield* Console.log('No Classifiers configured.')

      return yield* printRows(rows, false)
    }

    const name = command.args[0]

    if (name === undefined)
      return yield* new CliError({
        message:
          'Usage: kitman classifier <list|show <name>|set <name> --file <json>|delete <name>|history <name>|restore <name> --revision <n>> [--team <team>] [--json]'
      })

    if (command.action === 'show') {
      const classifier = yield* client.showClassifier(workspaceId, name, query)

      if (json) return yield* printJson(classifier)

      return yield* Console.log(formatClassifier(classifier))
    }

    if (command.action === 'set') {
      if (file === undefined)
        return yield* new CliError({
          message: 'Usage: kitman classifier set <name> --file <json> [--team <team>] [--json]'
        })

      const definition = yield* readClassifierFile(file, name)

      const saved = yield* client
        .createClassifier(workspaceId, {
          ...query,
          name: definition.name,
          description: definition.description,
          cardinality: definition.cardinality,
          tags: definition.tags,
          stages: definition.stages
        })
        .pipe(
          Effect.catchIf(
            error => error instanceof KitmanClientError && error.code === 'classifier_name_taken',
            () =>
              client.updateClassifier(workspaceId, name, {
                ...query,
                description: definition.description,
                cardinality: definition.cardinality,
                tags: definition.tags,
                stages: definition.stages
              })
          )
        )

      if (json) return yield* printJson(saved)

      return yield* Console.log(formatClassifier(saved))
    }

    if (command.action === 'delete') {
      const deleted = yield* client.deleteClassifier(workspaceId, name, query)

      if (json) return yield* printJson(deleted)

      return yield* Console.log(formatClassifierDeleted(deleted))
    }

    if (command.action === 'history') {
      const history = yield* client.classifierHistory(workspaceId, name, query)

      if (json) return yield* printJson(history)

      const rows = classifierHistoryRows(history)

      if (rows.length === 0) return yield* Console.log(`No revisions for Classifier "${name}".`)

      return yield* printRows(rows, false)
    }

    if (command.action === 'restore') {
      if (revision === undefined)
        return yield* new CliError({
          message: 'Usage: kitman classifier restore <name> --revision <n> [--team <team>] [--json]'
        })

      const saved = yield* client.restoreClassifier(workspaceId, name, { ...query, revision })

      if (json) return yield* printJson(saved)

      return yield* Console.log(formatClassifier(saved))
    }

    return yield* new CliError({
      message: `Unknown classifier action "${command.action}". Expected list, show, set, delete, history, restore, tags, or correct.`
    })
  })
}

const ExperimentJsonObjectSchema = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))

function readExperimentJsonFile(filePath: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    const raw = yield* fs.readFileString(filePath).pipe(
      Effect.mapError(
        error =>
          new CliError({
            message: `Could not read Experiment file "${filePath}": ${error instanceof Error ? error.message : String(error)}`
          })
      )
    )

    return yield* Schema.decodeEffect(ExperimentJsonObjectSchema)(raw).pipe(
      Effect.mapError(
        error =>
          new CliError({
            message: `Experiment file "${filePath}" is not a valid JSON object: ${error.message}`
          })
      )
    )
  })
}

function experimentListRows(list: ExperimentList) {
  return list.items.map(item => ({
    id: item.id,
    name: item.name,
    status: item.status,
    design: item.design,
    unit: item.unit,
    errorRate: String(item.errorRate),
    revision: String(item.revision),
    owner: item.owner.teamId === undefined ? 'workspace' : `team:${item.owner.teamId}`
  }))
}

function experimentHistoryRows(history: ExperimentHistory) {
  return history.items.map(item => ({
    revision: String(item.revision),
    action: item.action,
    status: item.status,
    errorRate: String(item.errorRate),
    by: item.createdBy,
    at: item.createdAt
  }))
}

function formatExperiment(experiment: Experiment | ExperimentShow): string {
  const owner = experiment.owner.teamId === undefined ? 'workspace' : `team:${experiment.owner.teamId}`

  const perIntervalText =
    'perInterval' in experiment
      ? ` perInterval=${experiment.perInterval === null ? 'n/a' : String(experiment.perInterval)}`
      : ''

  const sharesText = experiment.shares === undefined ? '' : ` shares=${JSON.stringify(experiment.shares)}`

  const stepsText =
    experiment.steps === undefined
      ? ''
      : ` step=${(experiment.currentStepIndex ?? 0) + 1}/${experiment.steps.length} (${experiment.steps[experiment.currentStepIndex ?? 0]}%) steps=${JSON.stringify(experiment.steps)}`

  const vetoText =
    experiment.veto === undefined
      ? ''
      : ` veto=${experiment.veto.signal}(margin=${experiment.veto.margin}, interval=[${experiment.veto.interval.low.toFixed(4)}, ${experiment.veto.interval.high.toFixed(4)}])`

  const header = `${experiment.id} "${experiment.name}" (${experiment.status}, rev ${experiment.revision}, ${owner}): design=${experiment.design} unit=${experiment.unit} baseline=${experiment.baseline} arms=${experiment.arms.map(arm => arm.name).join(',')}${sharesText}${stepsText}${vetoText} errorRate=${experiment.errorRate}${perIntervalText} match=${JSON.stringify(experiment.match)}`

  if ('verdicts' in experiment && experiment.verdicts !== undefined) {
    const verdictLines = formatExperimentVerdictLines(experiment.verdicts)

    if (verdictLines.length > 0) return [header, ...verdictLines].join('\n')
  }

  return header
}

function formatExperimentDeleted(deleted: ExperimentDeleted): string {
  const owner = deleted.owner.teamId === undefined ? 'workspace' : `team:${deleted.owner.teamId}`

  return `Deleted Experiment ${deleted.id} (rev ${deleted.revision}, ${owner}) by ${deleted.createdBy} at ${deleted.createdAt}`
}

function experimentCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const { apiUrl: apiUrlFlag, team, json, file, errorRate, arm } = command.flags

    if (apiUrlFlag !== undefined && !isHttpUrl(apiUrlFlag))
      return yield* new CliError({ message: `--api-url takes an http or https URL, not ${apiUrlFlag}` })

    const apiUrl = yield* resolveApiUrl(apiUrlFlag)
    const session = yield* requiredSessionForApi(apiUrl)
    const client = yield* clientFor(apiUrl, session)
    const workspaceId = yield* activeWorkspaceId(command.flags)
    const teamId = team === undefined ? undefined : (yield* teamNamed(client, workspaceId, team)).id
    const query = teamId === undefined ? {} : { teamId }

    if (command.action === 'list') {
      const list = yield* client.listExperiments(workspaceId, query)

      if (json) return yield* printJson(list)

      const rows = experimentListRows(list)

      if (rows.length === 0) return yield* Console.log('No Experiments configured.')

      return yield* printRows(rows, false)
    }

    if (command.action === 'create') {
      if (file === undefined)
        return yield* new CliError({
          message: `Usage: kitman experiment create --file <json> [--error-rate <r>] [--team <team>] [--json]\n  --error-rate <r>: ${ExperimentErrorRateHelp}`
        })

      const raw = yield* readExperimentJsonFile(file)

      const merged = {
        ...raw,
        ...(errorRate === undefined ? undefined : { errorRate }),
        ...(teamId === undefined ? undefined : { teamId })
      }

      const input = yield* Schema.decodeUnknownEffect(ExperimentCreate)(merged).pipe(
        Effect.mapError(
          error =>
            new CliError({
              message: `Invalid Experiment definition in "${file}": ${error.message}`
            })
        )
      )

      const created = yield* client.createExperiment(workspaceId, input)

      if (json) return yield* printJson(created)

      return yield* Console.log(formatExperiment(created))
    }

    const id = command.args[0]

    if (id === undefined)
      return yield* new CliError({
        message: `Usage: kitman experiment <list|show <e>|create --file <json> [--error-rate <r>]|update <e> [--file <json>] [--error-rate <r>]|delete <e>|history <e>|start <e>|advance <e>|stop <e>|propose <e> --arm <arm>> [--team <team>] [--json]\n  --error-rate <r>: ${ExperimentErrorRateHelp}`
      })

    if (command.action === 'show') {
      const experiment = yield* client.showExperiment(workspaceId, id, query)

      if (json) return yield* printJson(experiment)

      return yield* Console.log(formatExperiment(experiment))
    }

    if (command.action === 'update') {
      if (file === undefined && errorRate === undefined)
        return yield* new CliError({
          message: `Usage: kitman experiment update <e> [--file <json>] [--error-rate <r>] [--team <team>] [--json]\n  --error-rate <r>: ${ExperimentErrorRateHelp}`
        })

      const raw = file === undefined ? {} : yield* readExperimentJsonFile(file)

      const merged = {
        ...raw,
        ...(errorRate === undefined ? undefined : { errorRate }),
        ...(teamId === undefined ? undefined : { teamId })
      }

      const input = yield* Schema.decodeEffect(ExperimentUpdate)(merged).pipe(
        Effect.mapError(
          error =>
            new CliError({
              message: `Invalid Experiment update: ${error.message}`
            })
        )
      )

      const updated = yield* client.updateExperiment(workspaceId, id, input)

      if (json) return yield* printJson(updated)

      return yield* Console.log(formatExperiment(updated))
    }

    if (command.action === 'delete') {
      const deleted = yield* client.deleteExperiment(workspaceId, id, query)

      if (json) return yield* printJson(deleted)

      return yield* Console.log(formatExperimentDeleted(deleted))
    }

    if (command.action === 'history') {
      const history = yield* client.experimentHistory(workspaceId, id, query)

      if (json) return yield* printJson(history)

      const rows = experimentHistoryRows(history)

      if (rows.length === 0) return yield* Console.log(`No revisions for Experiment "${id}".`)

      return yield* printRows(rows, false)
    }

    if (command.action === 'start') {
      const started = yield* client.startExperiment(workspaceId, id, query)

      if (json) return yield* printJson(started)

      return yield* Console.log(formatExperiment(started))
    }

    if (command.action === 'advance') {
      const advanced = yield* client.advanceExperiment(workspaceId, id, query)

      if (json) return yield* printJson(advanced)

      return yield* Console.log(formatExperiment(advanced))
    }

    if (command.action === 'stop') {
      const stopped = yield* client.stopExperiment(workspaceId, id, query)

      if (json) return yield* printJson(stopped)

      return yield* Console.log(formatExperiment(stopped))
    }

    if (command.action === 'propose') {
      if (arm === undefined)
        return yield* new CliError({
          message: 'Usage: kitman experiment propose <e> --arm <arm> [--team <team>] [--json]'
        })

      const proposal = yield* client.proposeExperiment(workspaceId, id, {
        arm,
        ...(teamId === undefined ? undefined : { teamId })
      })

      if (json) return yield* printJson(proposal)

      const targetRef =
        proposal.target.id === undefined ? proposal.target.type : `${proposal.target.type}:${proposal.target.id}`

      return yield* Console.log([`${proposal.id} (${targetRef}): ${proposal.title}`, proposal.summary].join('\n'))
    }

    return yield* new CliError({
      message: `Unknown experiment action "${command.action}". Expected list, show, create, update, delete, history, start, advance, stop, or propose.`
    })
  })
}

const embedderOptions = new Set(['--workspace', '--api-url', '--json'])

const embedderUsageOptions = new Set(['--workspace', '--api-url', '--json', '--since'])

function embedderCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const command = parseCommand(args)

    if (
      command.action !== 'show' &&
      command.action !== 'set' &&
      command.action !== 'status' &&
      command.action !== 'usage' &&
      command.action !== 'failed' &&
      command.action !== 'retry'
    )
      return yield* new CliError({
        message:
          'Usage: kitman embedder show | set <space-key>|none | status | usage [--since <YYYY-MM-DD>] | failed | retry [<kind>:<id>] [--workspace <id>] [--json]'
      })

    const allowedOptions = command.action === 'usage' ? embedderUsageOptions : embedderOptions
    const options = args.slice(2).filter(arg => arg.startsWith('-'))
    const unsupported = options.find(option => !allowedOptions.has(option))
    const repeated = options.find((option, index) => options.indexOf(option) !== index)

    if (unsupported !== undefined)
      return yield* new CliError({ message: `kitman embedder ${command.action} does not take ${unsupported}` })

    if (repeated !== undefined)
      return yield* new CliError({ message: `kitman embedder ${command.action} takes ${repeated} once` })

    const { workspace, apiUrl: apiUrlFlag, json, since } = command.flags

    if (workspace?.startsWith('-')) return yield* new CliError({ message: '--workspace requires a value' })

    if (apiUrlFlag?.startsWith('-')) return yield* new CliError({ message: '--api-url requires a value' })

    if (apiUrlFlag !== undefined && !isHttpUrl(apiUrlFlag))
      return yield* new CliError({ message: `--api-url takes an http or https URL, not ${apiUrlFlag}` })

    if (since !== undefined && (since.startsWith('-') || !isValidEmbedderUsageDay(since)))
      return yield* new CliError({ message: `--since expects a valid YYYY-MM-DD date, not ${since}` })

    if (command.action === 'show' && command.args.length > 0)
      return yield* new CliError({ message: 'Usage: kitman embedder show [--workspace <id>] [--json]' })

    if (command.action === 'status' && command.args.length > 0)
      return yield* new CliError({ message: 'Usage: kitman embedder status [--workspace <id>] [--json]' })

    if (command.action === 'usage' && command.args.length > 0)
      return yield* new CliError({
        message: 'Usage: kitman embedder usage [--since <YYYY-MM-DD>] [--workspace <id>] [--json]'
      })

    if (command.action === 'failed' && command.args.length > 0)
      return yield* new CliError({ message: 'Usage: kitman embedder failed [--workspace <id>] [--json]' })

    if (command.action === 'retry' && command.args.length > 1)
      return yield* new CliError({ message: 'Usage: kitman embedder retry [<kind>:<id>] [--workspace <id>] [--json]' })

    const retryTargetArg = command.action === 'retry' ? command.args[0] : undefined
    const retryTarget = retryTargetArg === undefined ? undefined : parseEmbedderSourceTarget(retryTargetArg)

    if (retryTargetArg !== undefined && retryTarget === undefined)
      return yield* new CliError({
        message: `Expected <kind>:<id>, not ${retryTargetArg}`
      })

    const target = command.action === 'set' ? command.args[0] : undefined

    if (command.action === 'set' && (command.args.length !== 1 || target === undefined))
      return yield* new CliError({ message: 'Usage: kitman embedder set <space-key>|none [--workspace <id>] [--json]' })

    if (target !== undefined && target !== 'none' && !embedderSpaceKeyPattern.test(target))
      return yield* new CliError({
        message: `Expected a 64-character hex Embedder space key or "none", not ${target}`
      })

    const apiUrl = yield* resolveApiUrl(apiUrlFlag)
    const session = yield* requiredSessionForApi(apiUrl)
    const client = yield* clientFor(apiUrl, session)
    const workspaceId = yield* activeWorkspaceId(command.flags)

    if (command.action === 'status') {
      const status = yield* client.getWorkspaceEmbedderStatus(workspaceId)

      if (json) return yield* printJson(status)

      return yield* Console.log(formatWorkspaceEmbedderStatus(status))
    }

    if (command.action === 'usage') {
      const usage = yield* client.getWorkspaceEmbedderUsage(workspaceId, since === undefined ? undefined : { since })

      if (json) return yield* printJson(usage)

      return yield* Console.log(formatWorkspaceEmbedderUsage(usage))
    }

    if (command.action === 'failed') {
      const failed = yield* client.getWorkspaceEmbedderFailed(workspaceId)

      if (json) return yield* printJson(failed)

      return yield* Console.log(formatWorkspaceEmbedderFailed(failed))
    }

    if (command.action === 'retry') {
      const retried = yield* client.retryWorkspaceEmbedder(
        workspaceId,
        retryTarget === undefined ? {} : { source: retryTarget }
      )

      if (json) return yield* printJson(retried)

      return yield* Console.log(formatWorkspaceEmbedderRetryResult(retried))
    }

    const result =
      command.action === 'show'
        ? yield* client.getWorkspaceEmbedder(workspaceId)
        : yield* client.setWorkspaceEmbedder(workspaceId, { spaceKey: target === 'none' ? null : (target ?? null) })

    if (json) return yield* printJson(result)

    return yield* Console.log(formatWorkspaceEmbedder(result))
  })
}

function workspaceCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
    const session = yield* requiredSessionForApi(apiUrl)

    const client = yield* clientFor(apiUrl, session)

    if (command.action === 'list') {
      const workspaces = yield* client.listWorkspaces()

      return yield* printRows(
        workspaces.items.map(workspace => ({
          id: workspace.id,
          name: workspace.name,
          slug: workspace.slug,
          plan: workspace.plan
        })),
        command.flags.json
      )
    }

    if (command.action === 'create') {
      const name = requiredArg(command, 'workspace name')
      const workspace = yield* client.createWorkspace({ name })
      yield* writeActiveWorkspace(apiUrl, workspace.id)

      return yield* printRows(
        [{ id: workspace.id, name: workspace.name, slug: workspace.slug, plan: workspace.plan }],
        command.flags.json
      )
    }

    if (command.action === 'channel') {
      const workspaceId = yield* activeWorkspaceId(command.flags)
      const chosen = command.args[0]

      if (chosen === undefined) {
        const workspace = (yield* client.listWorkspaces()).items.find(each => each.id === workspaceId)

        if (workspace === undefined) return yield* new CliError({ message: `No Workspace ${workspaceId}` })
        const releaseChannel = workspace.releaseChannel ?? DefaultReleaseChannel

        if (command.flags.json) return yield* printRows([{ id: workspace.id, releaseChannel }], true)

        return yield* Console.log(`${workspace.name} follows the ${releaseChannel} release channel`)
      }

      const releaseChannel = ReleaseChannels.find(channel => channel === chosen)

      if (releaseChannel === undefined)
        return yield* new CliError({
          message: `The release channel is ${ReleaseChannels.join(' or ')}, not ${chosen}`
        })

      const workspace = yield* client.updateWorkspace(workspaceId, { releaseChannel })

      if (command.flags.json)
        return yield* printRows(
          [{ id: workspace.id, releaseChannel: workspace.releaseChannel ?? releaseChannel }],
          true
        )

      return yield* Console.log(
        `${workspace.name} now follows the ${workspace.releaseChannel ?? releaseChannel} release channel`
      )
    }

    if (command.action === 'use') {
      const workspaceRef = requiredArg(command, 'workspace')
      const workspace = yield* resolveWorkspace(client, workspaceRef)
      yield* writeActiveWorkspace(apiUrl, workspace.id, command.flags.local)
      yield* client.useWorkspace(workspace.id).pipe(Effect.catch(() => Effect.undefined))

      if (command.flags.json)
        return yield* printRows(
          [{ id: workspace.id, name: workspace.name, slug: workspace.slug, plan: workspace.plan }],
          true
        )
      yield* Console.log(`Active workspace: ${workspace.name}`)

      return
    }

    return yield* new CliError({ message: `Unknown command: ${args.join(' ')}` })
  })
}

const taskMilestones = [
  'started',
  'completed',
  'failed',
  'blocked',
  'change_request_opened',
  'merged',
  'released'
] as const satisfies readonly (keyof MilestoneMapping)[]

const teamMilestonesCommand = (client: KitmanEffectClient, workspaceId: string, command: ParsedCommand) =>
  Effect.gen(function* () {
    const listed = yield* teamNamed(client, workspaceId, requiredArg(command, 'team'))
    const [, name, to] = command.args
    const milestone = taskMilestones.find(candidate => candidate === name)

    if (name !== undefined && milestone === undefined)
      return yield* new CliError({ message: `No milestone ${name}; give ${taskMilestones.join(', ')}` })

    const team = yield* client.getTeam(workspaceId, listed.id)

    const print = ({ milestoneMapping, states }: TeamDetail, shown: readonly (keyof MilestoneMapping)[]) =>
      printRows(
        shown.map(entry => {
          const mapped = states.find(state => state.id === milestoneMapping[entry])

          if (!command.flags.json) return { milestone: entry, state: mapped?.name ?? 'nothing' }

          return {
            milestone: entry,
            ...(mapped === undefined ? undefined : { state: mapped.name, stateId: mapped.id })
          }
        }),
        command.flags.json
      )

    if (milestone === undefined || to === undefined)
      return yield* print(team, milestone === undefined ? taskMilestones : [milestone])

    const matches =
      to === 'none'
        ? []
        : team.states.filter(
            ({ id, name: called, category }) =>
              category !== 'triage' && (id === to || called.toLowerCase() === to.toLowerCase())
          )

    const [state] = matches

    if (matches.length > 1)
      return yield* new CliError({
        message: `${team.key} has ${matches.length} states named ${to}; give the id of one: ${matches.map(({ id }) => id).join(', ')}`
      })

    if (state === undefined && to !== 'none')
      return yield* new CliError({ message: `${team.key} has no state ${to} a milestone can move a Task to` })

    const { [milestone]: _, ...others } = team.milestoneMapping

    const updated = yield* client.setMilestoneMapping(
      workspaceId,
      team.id,
      state === undefined ? others : { ...others, [milestone]: state.id }
    )

    if (command.flags.json) return yield* print(updated, [milestone])

    return yield* Console.log(
      state === undefined
        ? `${team.key}'s Tasks move nowhere on ${milestone}`
        : `${team.key}'s Tasks move to ${state.name} on ${milestone}`
    )
  })

function teamCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
    const client = yield* clientFor(apiUrl, yield* requiredSessionForApi(apiUrl))
    const workspaceId = yield* activeWorkspaceId(command.flags)

    if (command.action === 'list')
      return yield* printRows((yield* client.listTeams(workspaceId)).items.map(teamRow), command.flags.json)

    if (command.action === 'use') {
      const team = yield* teamNamed(client, workspaceId, requiredArg(command, 'team'))
      yield* writeActiveTeam(apiUrl, workspaceId, team.id, command.flags.local)

      if (command.flags.json) return yield* printRows([teamRow(team)], true)
      yield* Console.log(`Active team: ${team.name}`)

      return
    }

    if (command.action === 'private' || command.action === 'open') {
      const team = yield* teamNamed(client, workspaceId, requiredArg(command, 'team'))
      const visibility = command.action === 'private' ? 'private' : 'workspace'

      yield* client.updateTeam(workspaceId, team.id, { visibility })

      return yield* Console.log(
        visibility === 'private'
          ? `${team.key} is private: only its members see it`
          : `${team.key} is open to the Workspace`
      )
    }

    if (command.action === 'delivery') {
      const team = yield* teamNamed(client, workspaceId, requiredArg(command, 'team'))
      const delivery = command.args[1]

      if (delivery !== 'gated' && delivery !== 'auto')
        return yield* new CliError({ message: 'team delivery requires <team> gated|auto' })

      const { revision } = yield* client.getTeamDeliverySettings(team.id)

      yield* client.updateTeamDeliverySettings(team.id, { delivery, expectedRevision: revision })

      return yield* Console.log(
        delivery === 'auto'
          ? `${team.key} delivers in full auto: a passing Review of the head approves it, and its Loops merge and release with nobody asked`
          : `${team.key} is gated: a person approves each merge and release`
      )
    }

    if (command.action === 'milestones') return yield* teamMilestonesCommand(client, workspaceId, command)

    if (command.action === 'embedder') {
      const team = yield* teamNamed(client, workspaceId, requiredArg(command, 'team'))
      const setting = command.args[1]

      if (setting !== undefined && setting !== 'show' && setting !== 'on' && setting !== 'off')
        return yield* new CliError({ message: 'team embedder requires <team> [on|off]' })

      const result =
        setting === undefined || setting === 'show'
          ? yield* client.getTeamEmbedder(workspaceId, team.id)
          : yield* client.setTeamEmbedder(workspaceId, team.id, { optedOut: setting === 'off' })

      if (command.flags.json) return yield* printJson(result)

      return yield* Console.log(formatTeamEmbedder(team.key, result))
    }

    if (command.action === 'scope') {
      const team = yield* teamNamed(client, workspaceId, requiredArg(command, 'team'))
      const scope = command.args[1]

      if (scope !== 'required' && scope !== 'optional')
        return yield* new CliError({ message: 'team scope requires <team> required|optional' })

      const { revision } = yield* client.getTeamDeliverySettings(team.id)

      yield* client.updateTeamDeliverySettings(team.id, {
        agentsStateScope: scope === 'required',
        expectedRevision: revision
      })

      return yield* Console.log(
        scope === 'required'
          ? `${team.key}'s agents must state a Task's scope: one without a Promise is refused, with how to scope it`
          : `${team.key}'s agents may leave out a Task's scope`
      )
    }

    if (command.action === 'invite') {
      const team = yield* teamNamed(client, workspaceId, requiredArg(command, 'team'))
      const userId = command.args[1]

      if (userId === undefined) return yield* new CliError({ message: 'team invite requires <team> <person>' })

      yield* client.addTeamMember(workspaceId, team.id, { userId })

      return yield* Console.log(`Invited ${userId} to ${team.key}`)
    }

    return yield* new CliError({ message: `Unknown command: ${args.join(' ')}` })
  })
}

/** The Team with this id or key among the Workspace's Teams. */
const teamIn = <Team extends { readonly id: string; readonly key: string }>(teams: readonly Team[], ref: string) => {
  const team = teams.find(candidate => candidate.id === ref || candidate.key === ref.toUpperCase())

  return team === undefined
    ? Effect.fail(new CliError({ message: `No Team ${ref} in the Workspace` }))
    : Effect.succeed(team)
}

const releaseTriggerWords = {
  merge: 'on each merge',
  milestone: 'when each Milestone is done',
  mission: `when the ${missionNoun.noun} is done`,
  drain: 'once its line of merges drains',
  manual: 'only when a person, a Schedule or a Loop starts it'
} as const

const releaseLayerWords = {
  run: 'the Run',
  mission: `its ${missionNoun.noun}`,
  team: 'its Team',
  workspace: 'the Workspace'
} as const

const releaseTriggerLine = (subject: string, setting: ReleaseTriggerSetting) => {
  const own = setting.trigger === null ? 'inherits' : `releases ${releaseTriggerWords[setting.trigger]}`
  const resolved = setting.resolved
  const wait = setting.maxWaitMinutes === undefined ? '' : `; a merge waits ${setting.maxWaitMinutes} minutes at most`

  return setting.trigger === null && resolved !== undefined
    ? `${subject} ${own}: it releases ${releaseTriggerWords[resolved.trigger]}, from ${releaseLayerWords[resolved.layer]}${wait}`
    : setting.trigger === null
      ? `${subject} inherits its Team's release trigger`
      : `${subject} ${own}${wait}`
}

const releaseChoiceWords = {
  merge: 'merge',
  milestone: 'milestone',
  mission: missionNoun.command,
  drain: 'drain',
  manual: 'manual',
  inherit: 'inherit'
} as const

const releaseChoices = ['merge', 'milestone', 'mission', 'drain', 'manual', 'inherit'] as const

/** The line saying what a layer's work merges into. */
export const targetBranchLine = (
  subject: string,
  layer: 'mission' | 'milestone' | 'task',
  setting: TargetBranchSetting
) =>
  setting.targetBranch === null
    ? {
        mission: `${subject}'s work merges into each repository's default branch`,
        milestone: `${subject}'s work merges into its ${missionNoun.noun}'s target branch, else each repository's default branch`,
        task: `${subject}'s work merges into its Milestone's or ${missionNoun.noun}'s target branch, else each repository's default branch`
      }[layer]
    : {
        mission: `${subject}'s work merges into ${setting.targetBranch}, made from each repository's default branch when missing`,
        milestone: `${subject}'s work merges into ${setting.targetBranch}, made from and delivering into its ${missionNoun.noun}'s target branch, else the default branch`,
        task: `${subject}'s work merges into ${setting.targetBranch}, whatever its Milestone and ${missionNoun.noun} say`
      }[layer]

/** The branch given to `branch`: a name git accepts, `none` to clear, or nothing to read. */
export const givenBranch = (command: string, given: string | undefined) =>
  Effect.gen(function* () {
    const branch = given?.trim()

    if (branch !== undefined && branch !== 'none' && !isBranchName(branch))
      return yield* new CliError({
        message: `${command} branch takes a branch name git accepts, such as release/next, or none`
      })

    return branch === undefined ? undefined : { targetBranch: branch === 'none' ? null : branch }
  })

/** `kitman release milestone <mission> <milestone> branch [<name>|none]`: the branch a Milestone's work merges into. */
const milestoneTargetBranchCommand = (client: KitmanEffectClient, workspaceId: string, command: ParsedCommand) =>
  Effect.gen(function* () {
    const project = yield* missionNamed(client, workspaceId, requiredArg(command, missionNoun.command))
    const ref = (command.args[1] ?? '').trim()

    const milestone = project.milestones.find(
      candidate => candidate.id === ref || candidate.name.toLowerCase() === ref.toLowerCase()
    )

    if (milestone === undefined)
      return yield* new CliError({ message: `${project.name} has no Milestone named ${ref}` })

    if (command.args[2] !== 'branch')
      return yield* new CliError({
        message: `release milestone <${missionNoun.command}> <milestone> takes branch [<name>|none]`
      })

    const update = yield* givenBranch(`release milestone ${project.name} ${milestone.name}`, command.args[3])

    const setting =
      update === undefined
        ? yield* client.getMilestoneTargetBranch(workspaceId, project.id, milestone.id)
        : yield* client.setMilestoneTargetBranch(workspaceId, project.id, milestone.id, update)

    return yield* command.flags.json === true
      ? printJson(setting)
      : Console.log(targetBranchLine(milestone.name, 'milestone', setting))
  })

/** `kitman release task <task> branch [<name>|none]`: the branch a Task's own work merges into. */
const taskTargetBranchCommand = (client: KitmanEffectClient, workspaceId: string, command: ParsedCommand) =>
  Effect.gen(function* () {
    const task = yield* client.getTeamTask(workspaceId, requiredArg(command, 'task'))

    if (command.args[1] !== 'branch')
      return yield* new CliError({ message: 'release task <task> takes branch [<name>|none]' })

    const update = yield* givenBranch(`release task ${task.key}`, command.args[2])

    const setting =
      update === undefined
        ? yield* client.getTaskTargetBranch(task.id)
        : yield* client.setTaskTargetBranch(task.id, update)

    return yield* command.flags.json === true
      ? printJson(setting)
      : Console.log(targetBranchLine(task.key, 'task', setting))
  })

/** A repository of the Workspace by `owner/name`, or by its name alone where only one has it. */
export const repositoryNamed = (client: KitmanEffectClient, workspaceId: string, named: string) =>
  Effect.gen(function* () {
    const wanted = named.toLowerCase()

    const bindings = (yield* client.listRepoBindings(workspaceId)).items.filter(
      binding => `${binding.owner}/${binding.name}`.toLowerCase() === wanted || binding.name.toLowerCase() === wanted
    )

    const active = bindings.filter(binding => binding.status === 'active')
    const matches = active.length === 0 ? bindings : active

    const [binding, ...others] = matches

    if (binding === undefined) return yield* new CliError({ message: `No repository of the Workspace is ${named}` })

    if (others.length > 0)
      return yield* new CliError({ message: `${named} names ${matches.length} repositories; give it as owner/name` })

    return binding
  })

const releaseLine = (release: Release) =>
  [
    release.tag,
    release.prerelease ? 'prerelease' : 'release',
    release.repository,
    release.revision?.slice(0, 12) ?? 'revision unknown',
    release.branch === undefined ? undefined : `from ${release.branch}`,
    release.previousTag === undefined ? undefined : `since ${release.previousTag}`,
    release.runId === undefined ? 'published on the forge' : `by Run ${release.runId}`,
    release.state === 'read' ? undefined : `contents ${release.state}`
  ]
    .filter(part => part !== undefined)
    .join('  ')

const revertedPart = ({ reverted }: ReleaseChangeRequest) =>
  reverted === undefined
    ? ''
    : `  reverted${reverted.release === undefined ? ', in no Release yet' : ` in ${reverted.release.tag}`}`

const changeRequestLine = (changeRequest: ReleaseChangeRequest) =>
  `  ${changeRequestReference(changeRequest)}  ${changeRequest.title}  merged${changeRequest.mergeRevision === '' ? '' : ` as ${changeRequest.mergeRevision.slice(0, 12)}`} into ${changeRequest.targetBranch}${changeRequest.tasks.length === 0 ? '' : `  ${changeRequest.tasks.map(task => task.key).join(', ')}`}${revertedPart(changeRequest)}`

/** The ChangeRequests some change holds, then its Tasks, as the Releases page lists them. */
const contentsLines = (changeRequests: readonly ReleaseChangeRequest[]) => {
  const tasks = releaseTasks(changeRequests)

  return [
    ...changeRequests.map(changeRequestLine),
    ...(tasks.length === 0 ? [] : [`  Tasks: ${tasks.map(task => `${task.key} ${task.title}`).join('; ')}`])
  ]
}

const contentsState = (release: Release, changeRequests: readonly ReleaseChangeRequest[]) =>
  release.state === 'pending'
    ? 'Kitman has not read what it contains from the forge yet.'
    : release.state === 'unreadable'
      ? 'Kitman could not read what it contains from the forge.'
      : changeRequests.length === 0
        ? 'It contains no ChangeRequest you may see.'
        : 'ChangeRequests:'

/** Each Deploy Target a Release went to, and what it has of it now. */
const deployedToLines = (release: ReleaseListItem) =>
  release.deployTargets.map(deployed => `  ${deployed.target}  ${releaseDeployState(deployed, time => time)}`)

const releaseListLines = (release: ReleaseListItem) => [
  releaseLine(release),
  ...(release.url === undefined ? [] : [`  ${release.url}`]),
  ...(release.deployTargets.length === 0
    ? []
    : ['  Deploy Targets:', ...deployedToLines(release).map(line => `  ${line}`)]),
  ...(release.state === 'read' && release.changeRequests.length > 0
    ? contentsLines(release.changeRequests)
    : [`  ${contentsState(release, release.changeRequests)}`])
]

const unreleasedSince = (branch: UnreleasedBranch) =>
  branch.since !== undefined
    ? `since ${branch.since}, the last Release cut from it`
    : branch.sinceHidden
      ? 'since a Release you may not see'
      : 'no Release cut from it yet'

const unreleasedLines = (unreleased: UnreleasedBranches) => [
  'Merged, not in a Release:',
  ...unreleased.branches.flatMap(branch => [
    `${branch.branch}${branch.default ? ' (default)' : ''}  ${unreleasedSince(branch)}  ${branch.changeRequests.length}${branch.truncated ? '+' : ''} ChangeRequests`,
    ...(branch.mayBeReleased
      ? [
          '  Some may already be released: Kitman lacks what a Release published after they merged contains, or which commit they merged as.'
        ]
      : []),
    ...contentsLines(branch.changeRequests)
  ])
]

/** A Release by its id, by its tag where one repository of the Workspace has it, or by repository and tag. */
const releaseNamed = (client: KitmanEffectClient, workspaceId: string, first: string, tag: string | undefined) =>
  Effect.gen(function* () {
    if (tag === undefined && first.startsWith('release-')) {
      const byId = yield* client.getRelease(workspaceId, first).pipe(
        Effect.catchIf(
          error => error.status === 404,
          () => Effect.undefined
        )
      )

      if (byId !== undefined) return byId.id
    }

    const binding = tag === undefined ? undefined : yield* repositoryNamed(client, workspaceId, first)
    const wanted = tag ?? first

    const found = (yield* client.listReleases(workspaceId, {
      ...(binding === undefined ? undefined : { repoBindingId: binding.id }),
      tag: wanted,
      limit: binding === undefined ? 10 : 1
    })).items

    const [release, ...others] = found

    if (release === undefined)
      return yield* new CliError({
        message: binding === undefined ? `No Release is tagged ${wanted}` : `${first} has no Release ${wanted}`
      })

    if (others.length > 0)
      return yield* new CliError({
        message: `${found.map(item => item.repository).join(', ')} each have ${wanted}; give the repository first`
      })

    return release.id
  })

/**
 * `release list [<repository>]`, `release show <tag> | <release id> | <repository> <tag> [--since <tag>]`: the Release
 * records, what each contains, and what is merged but not in one, as the Releases page shows them.
 */
function releaseRecordsCommand(client: KitmanEffectClient, workspaceId: string, command: ParsedCommand) {
  return Effect.gen(function* () {
    const [first, tag] = command.args

    if (command.action === 'list') {
      const binding = first === undefined ? undefined : yield* repositoryNamed(client, workspaceId, first)

      const listed = yield* client.listReleases(workspaceId, {
        ...(binding === undefined ? undefined : { repoBindingId: binding.id }),
        ...(command.flags.withoutPrereleases === true ? { prereleases: false } : undefined),
        ...(command.flags.after === undefined ? undefined : { cursor: command.flags.after }),
        ...(command.flags.limit === undefined ? undefined : { limit: command.flags.limit })
      })

      const unreleased = binding === undefined ? undefined : yield* client.listUnreleased(workspaceId, binding.id)

      if (command.flags.json) return yield* printJson(unreleased === undefined ? listed : { ...listed, unreleased })

      return yield* Console.log(
        [
          ...(listed.items.length === 0 ? ['No Releases'] : listed.items.flatMap(releaseListLines)),
          ...(listed.nextCursor === undefined ? [] : [`Older Releases follow: add --after ${listed.nextCursor}`]),
          ...(unreleased === undefined ? [] : ['', ...unreleasedLines(unreleased)])
        ].join('\n')
      )
    }

    if (first === undefined)
      return yield* new CliError({ message: 'release show takes a tag, a Release id, or a repository and a tag' })

    const releaseId = yield* releaseNamed(client, workspaceId, first, tag)
    const release = yield* client.getRelease(workspaceId, releaseId)

    if (command.flags.since !== undefined) {
      const [since] = (yield* client.listReleases(workspaceId, {
        repoBindingId: release.repoBindingId,
        tag: command.flags.since,
        limit: 1
      })).items

      if (since === undefined)
        return yield* new CliError({ message: `${release.repository} has no Release ${command.flags.since}` })

      const comparison = yield* client.compareReleases(workspaceId, release.id, since.id)

      if (command.flags.json) return yield* printJson(comparison)

      return yield* Console.log(
        [
          `${comparison.to.tag} since ${comparison.from.tag}  ${comparison.to.repository}  ${comparison.changeRequests.length} ChangeRequests`,
          ...(comparison.incomplete
            ? [
                'Kitman has not read every Release between them, or cannot link one to the other, so some may be missing or extra.'
              ]
            : []),
          ...contentsLines(comparison.changeRequests)
        ].join('\n')
      )
    }

    if (command.flags.json) return yield* printJson(release)

    const lines = [
      releaseLine(release),
      ...(release.title === undefined ? [] : [release.title]),
      ...(release.url === undefined ? [] : [release.url]),
      ...(release.previousPrerelease === undefined
        ? []
        : [`Adds ${release.sincePrerelease?.length ?? 0} ChangeRequests to ${release.previousPrerelease}`]),
      ...(release.deployTargets.length === 0 ? [] : ['', 'Deploy Targets:', ...deployedToLines(release)]),
      '',
      contentsState(release, release.changeRequests),
      ...contentsLines(release.changeRequests),
      ...(release.notes === '' ? [] : ['', release.notes])
    ]

    return yield* Console.log(lines.join('\n'))
  })
}

/** Whose script deployed it, when not its own tag's. */
const scriptWords = ({ tag, scriptTag }: Deploy) =>
  scriptTag === undefined || scriptTag === tag ? undefined : `with the script of ${scriptTag}`

const deployLine = (deploy: Deploy) =>
  [
    deploy.deployedAt,
    deploy.target,
    deploy.tag,
    deploy.status,
    deploy.repository,
    deploy.revision?.slice(0, 12),
    scriptWords(deploy),
    deploy.runId === undefined ? undefined : `by Run ${deploy.runId}`,
    deploy.detail
  ]
    .filter(part => part !== undefined)
    .join('  ')

const deployTargetLines = (targets: DeployTargets) => [
  `${targets.repository}${targets.order.length === 0 ? '  (no ordered list)' : `  order: ${targets.order.join(', ')}`}`,
  ...(targets.targets.length === 0 ? ['No Deploy Targets yet'] : []),
  ...targets.targets.map(target =>
    [
      target.target,
      target.listed ? undefined : '(not listed)',
      target.running === undefined
        ? 'runs nothing Kitman knows'
        : `runs ${target.running.tag}${target.running.revision === undefined ? '' : ` at ${target.running.revision.slice(0, 12)}`} since ${target.running.since}`,
      target.latest === undefined || target.latest.status === 'deployed'
        ? undefined
        : `latest: ${target.latest.tag} ${target.latest.status}`
    ]
      .filter(part => part !== undefined)
      .join('  ')
  )
]

const deployStatusWords = (status: Deploy['status']) => status.replaceAll('_', ' ')

const runningLine = (target: DeployTargetView) =>
  [
    target.target,
    target.listed ? undefined : '(not listed)',
    target.running === undefined
      ? 'runs nothing Kitman knows'
      : `runs ${target.running.tag}${target.running.revision === undefined ? '' : ` at ${target.running.revision.slice(0, 12)}`} since ${target.running.since}`,
    target.running !== undefined && target.runningRelease === undefined ? '(no Release of it recorded)' : undefined
  ]
    .filter(part => part !== undefined)
    .join('  ')

/** One POSIX shell word that reads back as this text, whatever it holds. */
const shellWord = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`

const deployInput = (view: DeployTargetsView, target: DeployTargetView, release: WaitingRelease) =>
  encodeJsonStringSync({ tag: release.tag, target: target.target, promote: false, repoBindingId: view.repoBindingId })

const waitingLines = (view: DeployTargetsView, target: DeployTargetView) => {
  if (target.waiting.length === 0) return ['  Nothing waits to reach it.']

  return [
    '  Waiting to reach it, newest first:',
    ...target.waiting.flatMap(release => [
      [
        `  ${release.tag}`,
        release.prerelease ? 'prerelease' : 'release',
        `published ${release.publishedAt}`,
        release.latestDeploy === undefined
          ? undefined
          : `latest deploy ${deployStatusWords(release.latestDeploy.status)} ${release.latestDeploy.deployedAt}`
      ]
        .filter(part => part !== undefined)
        .join('  '),
      ...(release.state === 'read' && release.changeRequests.length > 0
        ? contentsLines(release.changeRequests)
        : [`  ${contentsState(release, release.changeRequests)}`]
      ).map(line => `  ${line}`),
      `    Deploy: kitman run start deploy ${view.teamId === undefined ? '--no-team' : `--team ${view.teamId}`} --input ${shellWord(deployInput(view, target, release))}`
    ]),
    ...(target.waitingTruncated ? ['  and older Releases'] : [])
  ]
}

const historyLines = (view: DeployTargetsView, target: DeployTargetView) => {
  if (target.history.length === 0) return ['  No Deploys yet.']

  return [
    '  Deploys, newest first:',
    ...target.history.map(deploy =>
      [
        `  ${deploy.deployedAt}`,
        deploy.tag,
        deployStatusWords(deploy.status),
        scriptWords(deploy),
        deploy.runId === undefined ? undefined : `by Run ${deploy.runId}`,
        deploy.detail
      ]
        .filter(part => part !== undefined)
        .join('  ')
    ),
    ...(target.historyTruncated
      ? [`  and older Deploys: kitman deploy-target history ${view.repository} ${target.target}`]
      : [])
  ]
}

const deployedByWords = (runners: readonly DeployTargetRunner[]) =>
  `deployed to only by ${runners.map(runner => runner.name).join(', ')}`

/** A repository's Deploy Targets as the Deploy Targets view shows them. */
const deployTargetsViewLines = (view: DeployTargetsView) => [
  view.repository,
  ...(view.targets.length === 0 ? ['No Deploy Targets yet'] : []),
  ...view.targets.flatMap(target => [
    '',
    runningLine(target),
    ...(target.runners === undefined ? [] : [`  ${deployedByWords(target.runners)}`]),
    ...waitingLines(view, target),
    ...historyLines(view, target)
  ])
]

const repositoryStatusLines = ({
  repository,
  latestRelease,
  latestReleaseHidden,
  missions,
  projectedStatus
}: RepositoryReleaseStatus) => [
  [
    repository,
    projectedStatus.word,
    projectedStatus.reason,
    latestRelease !== undefined
      ? `latest ${latestRelease.tag} published ${latestRelease.publishedAt}`
      : latestReleaseHidden
        ? 'latest is a Release you may not see'
        : undefined
  ]
    .filter(part => part !== undefined)
    .join('  '),
  ...(missions.length === 0 ? [] : [`  ${missionNoun.plural}: ${missions.map(mission => mission.name).join(', ')}`]),
  ...(projectedStatus.action?.kind === 'release-now'
    ? projectedStatus.action.missions.map(
        mission =>
          `  Release ${mission.name} now: kitman ${missionNoun.command} release ${mission.id} --repository ${shellWord(repository)}`
      )
    : [])
]

/** `release status`: each repository's latest Release, what merged since, and the Missions Release now can ship. */
function releaseStatusCommand(client: KitmanEffectClient, workspaceId: string, command: ParsedCommand) {
  return Effect.gen(function* () {
    const statuses = yield* client.listReleaseStatuses(workspaceId)

    if (command.flags.json) return yield* printJson(statuses)

    return yield* Console.log(
      statuses.items.length === 0 ? 'No repositories yet' : statuses.items.flatMap(repositoryStatusLines).join('\n')
    )
  })
}

/** The id of the Runner `ref` names by id or name; `ref` itself for one the caller may not list. */
const deployRunnerId = (listed: readonly Runner[], ref: string) => {
  const matches = listed.some(runner => runner.id === ref) ? [] : listed.filter(runner => runner.name === ref)

  return matches.length > 1
    ? Effect.fail(
        new CliError({
          message: `Several Runners are named "${ref}"; name one by id: ${matches.map(runner => runner.id).join(', ')}`
        })
      )
    : Effect.succeed(matches[0]?.id ?? ref)
}

/** `release targets <repository> <target> --runners <runner,...>|none`: names the only Runners that deploy to it. */
function setTargetRunners(
  client: KitmanEffectClient,
  workspaceId: string,
  command: ParsedCommand,
  refs: readonly string[]
) {
  return Effect.gen(function* () {
    const [repository, target] = command.args

    if (repository === undefined || target === undefined)
      return yield* new CliError({
        message:
          '--runners takes one Deploy Target: kitman release targets <repository> <target> --runners <runner,...>|none'
      })
    const binding = yield* repositoryNamed(client, workspaceId, repository)
    const listed = refs.length === 0 ? [] : (yield* client.listRunners(workspaceId)).items
    const runnerIds = yield* Effect.forEach(refs, ref => deployRunnerId(listed, ref))
    const set = yield* client.setDeployTargetRunners(workspaceId, binding.id, target, runnerIds)

    if (command.flags.json) return yield* printJson(set)
    const named = set.targets.find(state => state.target === target)?.runners

    return yield* Console.log(
      named === undefined
        ? `${target}  names no Runners: the personal Runner of whoever starts the Run deploys to it`
        : `${target}  ${deployedByWords(named)}`
    )
  })
}

/**
 * `release targets [<repository>]`: each Deploy Target, its Runners, what it runs, what has not reached it, and its
 * Deploys; with `--runners`, sets a target's Runners.
 */
function releaseTargetsCommand(client: KitmanEffectClient, workspaceId: string, command: ParsedCommand) {
  return Effect.gen(function* () {
    if (command.flags.runners !== undefined)
      return yield* setTargetRunners(client, workspaceId, command, command.flags.runners)

    const [named] = command.args

    if (named !== undefined) {
      const binding = yield* repositoryNamed(client, workspaceId, named)
      const view = yield* client.getDeployTargetsView(workspaceId, binding.id)

      if (command.flags.json) return yield* printJson(view)

      return yield* Console.log(deployTargetsViewLines(view).join('\n'))
    }

    const bindings = (yield* client.listRepoBindings(workspaceId)).items

    const views = (yield* Effect.forEach(bindings, binding =>
      client.getDeployTargetsView(workspaceId, binding.id)
    )).filter(view => command.flags.json || view.targets.length > 0)

    if (command.flags.json) return yield* printJson({ items: views })

    if (views.length === 0) return yield* Console.log('No Deploy Targets yet')

    return yield* Console.log(views.map(view => deployTargetsViewLines(view).join('\n')).join('\n\n'))
  })
}

/**
 * `kitman deploy-target list|set|history`: a repository's Deploy Targets, what each runs, its ordered list, and the
 * Deploys Kitman recorded.
 */
function deployTargetCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const command = parseCommand(args.length === 1 ? [...args, 'history'] : args)
    const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
    const client = yield* clientFor(apiUrl, yield* requiredSessionForApi(apiUrl))
    const workspaceId = yield* activeWorkspaceId(command.flags)
    const [named, ...rest] = command.args

    if (command.action === 'history') {
      const binding = named === undefined ? undefined : yield* repositoryNamed(client, workspaceId, named)
      const [target] = rest

      const listed = yield* client.listDeploys(workspaceId, {
        ...(binding === undefined ? undefined : { repoBindingId: binding.id }),
        ...(target === undefined ? undefined : { target }),
        ...(command.flags.limit === undefined ? undefined : { limit: command.flags.limit })
      })

      if (command.flags.json) return yield* printJson(listed)

      return yield* Console.log(listed.items.length === 0 ? 'No Deploys' : listed.items.map(deployLine).join('\n'))
    }

    if (command.action !== 'list' && command.action !== 'set')
      return yield* new CliError({ message: `Unknown deploy-target command: ${command.action}` })

    if (named === undefined)
      return yield* new CliError({ message: `deploy-target ${command.action} takes a repository, as owner/name` })

    if (command.action === 'set' && rest.length === 0)
      return yield* new CliError({
        message: 'deploy-target set takes the targets in order, or none to clear the list'
      })

    const binding = yield* repositoryNamed(client, workspaceId, named)
    const order = rest.length === 1 && rest[0] === 'none' ? [] : rest

    const targets =
      command.action === 'set'
        ? yield* client.setDeployTargets(workspaceId, binding.id, order)
        : yield* client.getDeployTargets(workspaceId, binding.id)

    if (command.flags.json) return yield* printJson(targets)

    return yield* Console.log(deployTargetLines(targets).join('\n'))
  })
}

/** `kitman release workspace|team|project`: reads or sets when Release runs on that layer. */
function releaseTriggerCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
    const client = yield* clientFor(apiUrl, yield* requiredSessionForApi(apiUrl))
    const workspaceId = yield* activeWorkspaceId(command.flags)

    if (command.action === 'list' || command.action === 'show')
      return yield* releaseRecordsCommand(client, workspaceId, command)

    if (command.action === 'status') return yield* releaseStatusCommand(client, workspaceId, command)

    if (command.action === 'targets') return yield* releaseTargetsCommand(client, workspaceId, command)

    if (command.action === 'milestone') return yield* milestoneTargetBranchCommand(client, workspaceId, command)

    if (command.action === 'task') return yield* taskTargetBranchCommand(client, workspaceId, command)

    const named = command.action === 'workspace' ? undefined : requiredArg(command, command.action)
    const given = command.action === 'workspace' ? command.args[0] : command.args[1]

    if (command.action === missionNoun.command && given === 'branch')
      return yield* missionTargetBranchCommand(client, workspaceId, named ?? '', command.args[2], command.flags.json)

    const choice = releaseChoices.find(candidate => releaseChoiceWords[candidate] === given)

    if (given !== undefined && choice === undefined)
      return yield* new CliError({
        message: `release ${command.action} takes ${command.action === missionNoun.command ? `merge, milestone, ${missionNoun.command}, drain, manual, inherit or branch` : `merge, milestone, ${missionNoun.command}, drain, manual or inherit`}`
      })

    if (choice === 'inherit' && command.action === 'workspace')
      return yield* new CliError({
        message: `The Workspace has nothing to inherit from; give merge, milestone, ${missionNoun.command}, drain or manual`
      })

    const { maxWait } = command.flags

    if (maxWait !== undefined && choice !== 'drain')
      return yield* new CliError({ message: '--max-wait is for the drain trigger' })

    const update =
      choice === undefined
        ? undefined
        : {
            trigger: choice === 'inherit' ? null : choice,
            ...(maxWait === undefined ? undefined : { maxWaitMinutes: maxWait })
          }

    const report = (subject: string, setting: ReleaseTriggerSetting) =>
      command.flags.json ? printJson(setting) : Console.log(releaseTriggerLine(subject, setting))

    if (command.action === 'workspace')
      return yield* report(
        'The Workspace',
        update === undefined
          ? yield* client.getWorkspaceReleaseTrigger(workspaceId)
          : yield* client.setWorkspaceReleaseTrigger(workspaceId, update)
      )

    if (command.action === 'team') {
      const team = yield* teamNamed(client, workspaceId, named ?? '')

      return yield* report(
        team.key,
        update === undefined
          ? yield* client.getTeamReleaseTrigger(team.id)
          : yield* client.setTeamReleaseTrigger(team.id, update)
      )
    }

    if (command.action === missionNoun.command) {
      const { subject, setting } = yield* missionReleaseTrigger(client, workspaceId, named ?? '', update)

      return yield* report(subject, setting)
    }

    return yield* new CliError({ message: `Unknown command: ${args.join(' ')}` })
  })
}

const deliveryTargetWords = {
  default_branch: `on its own, its Milestone's or its ${missionNoun.noun}'s target branch, else the default branch`,
  epic_branch: "on its epic's branch, and the epic on the default branch once every sub-task is done"
} as const

const deliveryTargetLine = (subject: string, setting: DeliveryTargetSetting) => {
  const resolved = setting.resolved

  return setting.target === null && resolved !== undefined
    ? `${subject} inherits: each Task lands ${deliveryTargetWords[resolved.target]}, from ${releaseLayerWords[resolved.layer]}`
    : setting.target === null
      ? `${subject} inherits its Team's delivery target`
      : `${subject} lands each Task ${deliveryTargetWords[setting.target]}`
}

const deliveryChoices = { default: 'default_branch', epic: 'epic_branch', inherit: null } as const

const isDeliveryChoice = (given: string): given is keyof typeof deliveryChoices => Object.hasOwn(deliveryChoices, given)

/** `kitman land workspace|team|project`: reads or sets where delivery lands on that layer. */
function deliveryTargetCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
    const client = yield* clientFor(apiUrl, yield* requiredSessionForApi(apiUrl))
    const workspaceId = yield* activeWorkspaceId(command.flags)

    const named = command.action === 'workspace' ? undefined : requiredArg(command, command.action)
    const given = command.action === 'workspace' ? command.args[0] : command.args[1]

    if (given !== undefined && !isDeliveryChoice(given))
      return yield* new CliError({ message: `land ${command.action} takes default, epic or inherit` })

    if (given === 'inherit' && command.action === 'workspace')
      return yield* new CliError({ message: 'The Workspace has nothing to inherit from; give default or epic' })

    const update = given === undefined ? undefined : { target: deliveryChoices[given] }

    const report = (subject: string, setting: DeliveryTargetSetting) =>
      command.flags.json ? printJson(setting) : Console.log(deliveryTargetLine(subject, setting))

    if (command.action === 'workspace')
      return yield* report(
        'The Workspace',
        update === undefined
          ? yield* client.getWorkspaceDeliveryTarget(workspaceId)
          : yield* client.setWorkspaceDeliveryTarget(workspaceId, update)
      )

    if (command.action === 'team') {
      const team = yield* teamNamed(client, workspaceId, named ?? '')

      return yield* report(
        team.key,
        update === undefined
          ? yield* client.getTeamDeliveryTarget(team.id)
          : yield* client.setTeamDeliveryTarget(team.id, update)
      )
    }

    if (command.action === missionNoun.command) {
      const { subject, setting } = yield* missionDeliveryTarget(client, workspaceId, named ?? '', update)

      return yield* report(subject, setting)
    }

    return yield* new CliError({ message: `Unknown command: ${args.join(' ')}` })
  })
}

export const teamNamed = (client: KitmanEffectClient, workspaceId: string, ref: string) =>
  Effect.flatMap(client.listTeams(workspaceId), teams => teamIn(teams.items, ref))

/** What `<group> move --to` names: a Team, or the Workspace; with the line that reports the move. */
const ownerTo = (client: KitmanEffectClient, workspaceId: string, command: ParsedCommand) =>
  Effect.gen(function* () {
    const to = command.flags.to

    if (to === undefined)
      return yield* new CliError({ message: `${command.group} move requires --to <team> or --to workspace` })

    if (to === 'workspace') return { change: { team: null }, label: 'the Workspace' }

    const team = yield* teamNamed(client, workspaceId, to)

    return { change: { team: team.id }, label: team.key }
  })

const printMoved = (command: ParsedCommand, moved: OwnerMoved, label: string) =>
  command.flags.json ? printJson(moved) : Console.log(`Moved ${moved.id} to ${label}`)

/** `repo token set|list|remove <repository>`: the tokens people enter where Kitman cannot make a GitLab token. */
const repoTokenCommand = (client: KitmanEffectClient, workspaceId: string, command: ParsedCommand) =>
  Effect.gen(function* () {
    const [action, named, ...extra] = command.args
    const { purpose, json } = command.flags

    if (action !== 'set' && action !== 'list' && action !== 'remove')
      return yield* new CliError({ message: 'repo token takes set, list or remove' })

    if (named === undefined) return yield* new CliError({ message: `repo token ${action} needs a repository` })

    if (extra.length > 0)
      return yield* new CliError({
        message:
          action === 'set'
            ? `repo token set reads the token from stdin, never from an argument: ${repoTokenSetCommand('<repository>', '<purpose>')}`
            : `repo token ${action} takes one repository`
      })

    if (action === 'list') {
      const binding = yield* repositoryNamed(client, workspaceId, named)

      const items = (yield* client.listRepoTokens(workspaceId, binding.id)).items.filter(
        token => purpose === undefined || token.purpose === purpose
      )

      if (json) return yield* printJson({ items })

      return yield* Effect.forEach(
        items.length === 0
          ? [`No tokens for ${binding.owner}/${binding.name}`]
          : items.map(
              token =>
                `${token.purpose}  entered by ${token.enteredByUserId} at ${token.enteredAt}  ${token.endsAt === undefined ? 'no end' : `ends ${token.endsAt}`}`
            ),
        line => Console.log(line),
        { discard: true }
      )
    }

    if (purpose === undefined)
      return yield* new CliError({ message: `repo token ${action} needs --purpose fetch, push or agent` })

    if (action === 'remove') {
      const binding = yield* repositoryNamed(client, workspaceId, named)
      const removed = yield* client.removeRepoToken(workspaceId, binding.id, purpose)

      return yield* json
        ? printJson(removed)
        : Console.log(`Removed the ${removed.removed} token of ${binding.owner}/${binding.name}`)
    }

    const token = yield* secretValueFromStdin

    if (token === '') return yield* new CliError({ message: 'repo token set read no token from stdin' })
    const binding = yield* repositoryNamed(client, workspaceId, named)
    const entered = yield* client.setRepoToken(workspaceId, binding.id, purpose, { token })

    return yield* json
      ? printJson(entered)
      : Console.log(
          `Entered the ${entered.purpose} token of ${binding.owner}/${binding.name}${entered.endsAt === undefined ? '' : `; it ends ${entered.endsAt}`}`
        )
  })

/**
 * `repo list` shows the Workspace's repositories and who owns each; `repo add` binds one, to `--team` if given; `repo
 * move` gives one to `--to`; `repo token` keeps a GitLab repository's entered tokens.
 */
function repoCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
    const client = yield* clientFor(apiUrl, yield* requiredSessionForApi(apiUrl))
    const workspaceId = yield* activeWorkspaceId(command.flags)

    if (command.action === 'token') return yield* repoTokenCommand(client, workspaceId, command)

    const teams = (yield* client.listTeams(workspaceId)).items
    const ownerOf = (teamId: string | undefined) => teams.find(team => team.id === teamId)?.key ?? 'Workspace'

    if (command.action === 'list') {
      const repoBindings = yield* client.listRepoBindings(workspaceId)

      if (command.flags.json) return yield* printJson(repoBindings)

      return yield* printRows(
        repoBindings.items.map(binding => ({ ...repoBindingRow(binding), team: ownerOf(binding.teamId) })),
        false
      )
    }

    if (command.action === 'add') {
      const team = command.flags.team === undefined ? undefined : yield* teamIn(teams, command.flags.team)

      const input =
        command.flags.fromCurrentRepo === true ? yield* repoBindingInputFromCurrentRepo : repoBindingInput(command)

      const repoBinding = yield* client.createRepoBinding(workspaceId, {
        ...input,
        ...(team === undefined ? undefined : { teamId: team.id })
      })

      return yield* printRows(
        [{ ...repoBindingRow(repoBinding), team: ownerOf(repoBinding.teamId) }],
        command.flags.json
      )
    }

    if (command.action === 'move') {
      const owner = yield* ownerTo(client, workspaceId, command)

      return yield* printMoved(
        command,
        yield* client.moveRepoBinding(workspaceId, requiredArg(command, 'a repository'), owner.change),
        owner.label
      )
    }

    return yield* new CliError({ message: `Unknown command: ${args.join(' ')}` })
  })
}

function runnerCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const command = parseCommand(args)

    if (command.action === 'bootstrap' || (command.action === 'install' && command.flags.local === true)) {
      if (command.flags.local !== true)
        return yield* new CliError({
          message: `runner ${command.action} requires --local; local bootstrap never creates canonical state.`
        })

      const output = {
        contractVersion: 'run.v1' as const,
        kind: 'runner_bootstrap',
        status: 'prepared',
        canonical: false,
        profile: command.flags.profile ?? 'local-fast',
        canCreateRun: false,
        canClaimWorkUnit: false,
        canApprove: false,
        canDeliver: false,
        note: 'Local bootstrap is bounded and disconnected-safe; connect to Kitman Cloud before execution.'
      }

      if (command.flags.json) yield* printJson(output)
      else yield* Console.log(`Runner bootstrap prepared for ${output.profile}; no canonical state was created.`)

      return
    }

    if (command.action === 'deploys')
      return yield* runnerDeploysCommand(command.args, {
        json: command.flags.json === true,
        allowed: command.flags.allowed ?? []
      })

    if (command.action === 'pod') {
      const { runnerPodCommand } = yield* Effect.promise(() => import('./runner-pod'))

      return yield* runnerPodCommand(yield* resolveApiUrl(command.flags.apiUrl))
    }

    if (command.action === 'start') {
      if (command.flags.backend !== undefined)
        return yield* new CliError({ message: 'runner start accepts only a Runner identity' })

      const teamId = command.flags.team === undefined ? undefined : { teamId: command.flags.team }

      const credentialFile =
        command.flags.credentialFile ??
        Option.getOrUndefined(yield* Config.option(Config.String('KITMAN_RUNNER_CREDENTIAL_FILE')))

      if (credentialFile !== undefined)
        return yield* startCanonicalHerdrRunnerCommand({
          ...(yield* readRunnerCredentialFile(credentialFile)),
          credentialFile: (yield* Path.Path).resolve(credentialFile),
          ...teamId,
          siblings: containerSiblings(
            Option.getOrUndefined(yield* Config.option(Config.String('KITMAN_RUNNER_READY_FILE')))
          )
        })

      const runner = {
        apiUrl: yield* resolveApiUrl(command.flags.apiUrl),
        runnerId: command.flags.runnerId ?? requiredArg(command, 'Runner'),
        ...teamId
      }

      if (yield* runsInContainer(false))
        return yield* startCanonicalHerdrRunnerCommand({ ...runner, siblings: noSiblings })

      const worker = yield* takeWorkerEnvironment

      if (worker !== undefined)
        return yield* Effect.scoped(
          Effect.flatMap(supervisedSiblings(worker), siblings =>
            startCanonicalHerdrRunnerCommand({ ...runner, siblings })
          )
        )

      const supervise = yield* RunnerSupervision

      return supervise === 'none'
        ? yield* startCanonicalHerdrRunnerCommand({ ...runner, siblings: noSiblings })
        : yield* runRunnerSupervisor(args)
    }

    const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)

    if (command.action === 'login')
      return yield* runnerLoginCommand({ args: command.args, apiUrl, flags: command.flags })

    if (command.action === 'remove') {
      const runnerId = command.flags.runnerId ?? command.args[0]

      return yield* removeMachineRunner(apiUrl, {
        force: command.flags.force === true,
        ...(runnerId === undefined ? undefined : { runnerId })
      })
    }

    if (command.action === 'engine')
      return yield* machineEngineCommand(command.args[0], apiUrl, command.flags.runnerId ?? command.args[1])

    if (
      command.action === 'status' ||
      command.action === 'logs' ||
      command.action === 'restart' ||
      command.action === 'install'
    ) {
      const runnerId = command.flags.runnerId ?? command.args[0]

      return yield* machineRunnerCommand(command.action, apiUrl, {
        follow: command.flags.follow === true,
        ...(runnerId === undefined ? undefined : { runnerId })
      })
    }

    const session = yield* requiredSessionForApi(apiUrl)

    const workspaceId = yield* activeWorkspaceId(command.flags)
    const client = yield* clientFor(apiUrl, session)

    if (command.action === 'replica') {
      const replicaAction = command.args[0]
      const runnerRef = command.flags.runnerId ?? command.args[1]

      if (!replicaAction) return yield* new CliError({ message: 'runner replica requires list or drain' })

      if (!runnerRef) return yield* new CliError({ message: 'runner replica requires --runner <runner-id>' })
      const runner = yield* resolveRunnerForCommand(client, workspaceId, runnerRef)

      if (replicaAction === 'list') {
        const response = yield* client.listRunnerReplicas(runner.id)

        return yield* printRows(response.items.map(replicaRow), command.flags.json)
      }

      if (replicaAction === 'drain') return yield* new CapabilityUnsupported({ capability: 'runner-replica.drain' })

      return yield* new CliError({ message: `Unknown command: ${args.join(' ')}` })
    }

    if (command.action === 'drain') {
      const runner = yield* resolveRunnerForCommand(
        client,
        workspaceId,
        command.flags.runnerId ?? requiredArg(command, 'Runner')
      )

      const before = yield* client.listRunnerReplicas(runner.id)

      const liveReplicaIds = before.items
        .filter(replica => replica.status === 'active' || replica.status === 'draining')
        .map(replica => replica.id)

      const drained = yield* client.drainRunner(runner.id)

      if (command.flags.noWait === true || (liveReplicaIds.length === 0 && runner.state.kind === 'offline')) {
        const status = liveReplicaIds.length === 0 && runner.state.kind === 'offline' ? 'offline' : 'draining'

        if (command.flags.json)
          return yield* printJson({ id: runner.id, name: runner.name, version: drained.version, status })

        return yield* Console.log(
          status === 'offline'
            ? `${runner.name} is already offline; delete its pod to replace it.`
            : `Draining ${runner.name} (to ${drained.version}). It takes no new work and stops once its work in flight ends.`
        )
      }

      if (!command.flags.json)
        yield* Console.log(
          `Draining ${runner.name} (to ${drained.version}). Waiting for its work in flight to finish...`
        )

      const liveSet = new Set(liveReplicaIds)

      while (true) {
        const [current, replicas] = yield* Effect.all([
          client.getRunner(runner.id),
          client.listRunnerReplicas(runner.id)
        ])

        const stillLive = replicas.items.some(
          replica => liveSet.has(replica.id) && (replica.status === 'active' || replica.status === 'draining')
        )

        if (!stillLive || current.state.kind === 'offline') break
        yield* Effect.sleep('2 seconds')
      }

      if (command.flags.json)
        return yield* printJson({ id: runner.id, name: runner.name, version: drained.version, status: 'drained' })

      return yield* Console.log(`${runner.name} has drained and stopped.`)
    }

    if (command.action === 'list') {
      const response = yield* client.listRunners(workspaceId)

      return yield* printRunners(response.items, command.flags.json)
    }

    if (command.action === 'show') {
      const runner = yield* resolveRunnerForCommand(
        client,
        workspaceId,
        command.flags.runnerId ?? requiredArg(command, 'Runner')
      )

      const { since } = command.flags
      const shown = yield* client.getRunner(runner.id)
      const room = roomRow(shown.appliedSettings)

      const environments = yield* client.getRunnerEnvironments(runner.id, since === undefined ? {} : { since }).pipe(
        Effect.catchIf(
          // Kitman from before it counted them.
          error => error.status === 404,
          () =>
            since === undefined
              ? Effect.undefined
              : new CliError({ message: `${apiUrl} does not count Environments; update Kitman there first.` })
        )
      )

      const holdsAndUsage = yield* client.listRunnerHarnessHolds(runner.id).pipe(
        Effect.catchIf(
          error => error.status === 403 || error.status === 404,
          () => Effect.undefined
        )
      )

      const extra = {
        ...room,
        ...(environments === undefined ? undefined : environmentsRow(environments)),
        ...(shown.unclaimedEnvironments === undefined
          ? undefined
          : unclaimedEnvironmentsRow(shown.unclaimedEnvironments))
      }

      if (command.flags.json)
        yield* printJson({
          items: [
            {
              ...runnerRow(shown),
              ...extra,
              projectedStatus: shown.projectedStatus,
              ...(holdsAndUsage === undefined
                ? undefined
                : {
                    harnessHolds: holdsAndUsage.items.map(harnessHoldRow),
                    harnessUsage: (holdsAndUsage.usage ?? []).map(harnessUsageRow)
                  })
            }
          ]
        })
      else {
        const holdsSummary =
          holdsAndUsage === undefined
            ? undefined
            : {
                harnessHolds: holdsAndUsage.items
                  .map(
                    hold =>
                      `${hold.harness}${hold.model === '' ? '' : `/${hold.model}`}(${hold.wayIn ?? 'both'}):${hold.reason}`
                  )
                  .join(', '),
                harnessUsage: (holdsAndUsage.usage ?? [])
                  .map(entry => {
                    const windows = entry.windows
                      .map(
                        window =>
                          `${window.windowMinutes}m:${window.usedPercent}%${window.resetsAt === undefined ? '' : `@${window.resetsAt}`}`
                      )
                      .join(',')

                    return `${entry.harness}${entry.model === '' ? '' : `/${entry.model}`}(${entry.wayIn})[${windows}]`
                  })
                  .join('; ')
              }

        yield* printRows([{ ...projectedRunnerRow(shown), ...extra, ...holdsSummary }], false)
      }

      return yield* room === undefined ? Effect.void : Console.error(roomStartsNothing)
    }

    if (command.action === 'settings') {
      const history = command.args[0] === 'history'
      const runnerRef = command.flags.runnerId ?? command.args[history ? 1 : 0]

      if (runnerRef === undefined)
        return yield* new CliError({ message: 'runner settings requires a Runner: kitman runner settings <runner>' })
      const runner = yield* resolveRunnerForCommand(client, workspaceId, runnerRef)

      if (history)
        return yield* printRows(
          settingChangeRows(yield* client.listRunnerSettingsHistory(runner.id)),
          command.flags.json
        )

      const keepsNone = new CliError({ message: `${apiUrl} keeps no Runner settings; update Kitman there first.` })
      const { harnessVersions, runnerSettings } = command.flags
      let update = runnerSettings

      if (harnessVersions !== undefined) {
        const { settings } = yield* client.getRunner(runner.id)

        if (settings === undefined) return yield* keepsNone

        if (!keepsSetting(settings, 'previousHarnesses'))
          return yield* new CliError({
            message: `${apiUrl} does not keep the versions of Harnesses; update Kitman there first.`
          })
        update = { ...update, previousHarnesses: previousHarnessesAfter(settings.previousHarnesses, harnessVersions) }
      }

      const changed =
        update === undefined
          ? yield* client.getRunner(runner.id)
          : yield* client.updateRunnerSettings(runner.id, update)

      if (changed.settings === undefined) return yield* keepsNone

      const rows = settingRows(changed.settings, changed.appliedSettings)

      yield* command.flags.json === true
        ? printJson({ items: rows, projectedStatus: changed.projectedStatus })
        : printRows(rows)

      return yield* changesRoom(runnerSettings) ? Console.error(roomStartsNothing) : Effect.void
    }

    if (command.action === 'sizes') {
      const runner = yield* resolveRunnerForCommand(
        client,
        workspaceId,
        command.flags.runnerId ?? requiredArg(command, 'Runner')
      )

      const sizes = yield* client.listRunnerSizes(runner.id)

      return yield* command.flags.json ? printJson(sizes) : printRows(sizeRows(sizes))
    }

    if (command.action === 'room') {
      const runner = yield* resolveRunnerForCommand(
        client,
        workspaceId,
        command.flags.runnerId ?? requiredArg(command, 'Runner')
      )

      const room = yield* client.getRunnerRoom(
        runner.id,
        command.flags.days === undefined ? {} : { days: command.flags.days }
      )

      return yield* command.flags.json ? printJson(room) : Console.log(formatRunnerRoom(room).join('\n'))
    }

    if (command.action === 'rescope') {
      const runnerRef = command.flags.runnerId ?? requiredArg(command, 'Runner')
      const runner = yield* resolveRunnerForCommand(client, workspaceId, runnerRef)
      const ownership = runnerOwnershipFromCommand(command, true)

      if (ownership === undefined) return yield* new CliError({ message: 'runner rescope requires an ownership scope' })
      const response = yield* client.rescopeRunner(runner.id, { ownership } satisfies RunnerRescope)

      return yield* printRunners([response], command.flags.json)
    }

    if (command.action === 'grant') {
      const grantAction = command.args[0]
      const runnerRef = command.flags.runnerId ?? command.args[1]

      if (!grantAction || !runnerRef)
        return yield* new CliError({ message: 'runner grant requires add, list, or remove and --runner <runner-id>' })
      const runner = yield* resolveRunnerForCommand(client, workspaceId, runnerRef)

      if (grantAction === 'list') {
        const response = yield* client.listRunnerTeamGrants(runner.id)

        return yield* printRows(
          response.items.map(grant => ({
            id: grant.id,
            runnerId: grant.runnerId,
            workspaceId: grant.workspaceId,
            teamId: grant.teamId,
            createdAt: grant.createdAt
          })),
          command.flags.json
        )
      }

      if (grantAction === 'add' || grantAction === 'remove') {
        const teamId = command.flags.team ?? command.flags.scopeId ?? command.args[2]

        if (!teamId) return yield* new CliError({ message: `runner grant ${grantAction} requires --team <team-id>` })

        if (grantAction === 'add') {
          const response = yield* client.addRunnerTeamGrant(runner.id, { teamId })

          if (command.flags.json) return yield* printJson(response)

          return yield* printRows(
            [
              {
                id: response.id,
                runnerId: response.runnerId,
                workspaceId: response.workspaceId,
                teamId: response.teamId,
                status: 'granted'
              }
            ],
            false
          )
        }

        const response = yield* client.removeRunnerTeamGrant(runner.id, teamId)

        if (command.flags.json) return yield* printJson(response)

        return yield* printRows(
          [{ runnerId: runner.id, teamId, status: response.removed ? 'removed' : 'not_found' }],
          false
        )
      }

      return yield* new CliError({ message: `Unknown runner grant action: ${grantAction}` })
    }

    if (command.action === 'embedders') {
      const runnerRef = command.flags.runnerId ?? command.args[0]

      if (!runnerRef)
        return yield* new CliError({
          message: 'runner embedders requires a Runner: kitman runner embedders <runner>'
        })
      const runner = yield* resolveRunnerForCommand(client, workspaceId, runnerRef)
      const response = yield* client.listRunnerEmbedders(runner.id)

      if (command.flags.json) return yield* printJson(response)

      const rows = response.replicas.flatMap(embedderReplicaRows)

      if (rows.length === 0)
        return yield* printRows(
          [
            {
              replica: response.replicas.length === 0 ? 'none' : response.replicas.map(r => r.replicaName).join(', '),
              online: response.replicas.some(r => r.online),
              status: 'none_reported',
              model: '',
              revision: '',
              dimensions: '',
              route: '',
              reason:
                response.replicas.length === 0
                  ? 'No replicas registered'
                  : response.replicas.some(r => r.online)
                    ? 'No embedders reported'
                    : 'No replicas online'
            }
          ],
          false
        )

      return yield* printRows(rows, false)
    }

    if (command.action === 'models') {
      const teamId =
        command.flags.team === undefined ? undefined : (yield* teamNamed(client, workspaceId, command.flags.team)).id

      const response = yield* client.listRunnerModels(workspaceId, teamId === undefined ? {} : { teamId })
      const harnessFilter = command.flags.harness

      const filtered: RunnerModelsList = {
        ...response,
        harnesses:
          harnessFilter === undefined
            ? response.harnesses
            : response.harnesses.filter(entry => entry.harness === harnessFilter)
      }

      if (command.flags.json) return yield* printJson(filtered)

      const rows = runnerModelRows(filtered)

      if (rows.length === 0)
        return yield* Console.log(
          harnessFilter === undefined
            ? 'No models reported by online Runners.'
            : `No models reported for Harness "${harnessFilter}" by online Runners.`
        )

      return yield* printRows(rows, false)
    }

    if (command.action === 'holds') {
      const clear = command.args[0] === 'clear'
      const runnerRef = command.flags.runnerId ?? command.args[clear ? 1 : 0]

      if (runnerRef === undefined)
        return yield* new CliError({ message: 'runner holds requires a Runner: kitman runner holds <runner>' })
      const runner = yield* resolveRunnerForCommand(client, workspaceId, runnerRef)

      if (clear) {
        const harness = command.flags.harness ?? command.args[2]

        if (harness === undefined)
          return yield* new CliError({ message: 'runner holds clear requires --harness <harness>' })
        const response = yield* client.clearRunnerHarnessHold(runner.id, harness)

        if (command.flags.json) return yield* printJson(response)

        return yield* printRows(
          [{ runnerId: runner.id, harness, status: response.cleared > 0 ? 'cleared' : 'not_held' }],
          false
        )
      }

      const response = yield* client.listRunnerHarnessHolds(runner.id)

      return yield* printRows(response.items.map(harnessHoldRow), command.flags.json)
    }

    if (command.action === 'attachments') {
      const runner = yield* resolveRunnerForCommand(
        client,
        workspaceId,
        command.flags.runnerId ?? requiredArg(command, 'Runner')
      )

      const response = yield* client.listRunnerWorkspaceAttachments(runner.id)

      return yield* printRows([...response.items], command.flags.json)
    }

    if (command.action === 'attach' || command.action === 'detach') {
      const attachedWorkspaceId = command.args[0]

      if (!attachedWorkspaceId || !command.flags.runnerId)
        return yield* new CliError({
          message: `runner ${command.action} requires a Workspace id and --runner <runner-id>`
        })
      const runner = yield* resolveRunnerForCommand(client, workspaceId, command.flags.runnerId)

      if (command.action === 'attach') {
        const response = yield* client.attachRunnerWorkspace(runner.id, { workspaceId: attachedWorkspaceId })

        return yield* printRows([{ ...response, status: 'attached' }], command.flags.json)
      }

      const response = yield* client.detachRunnerWorkspace(runner.id, attachedWorkspaceId)

      return yield* printRows(
        [
          { runnerId: runner.id, workspaceId: attachedWorkspaceId, status: response.removed ? 'detached' : 'not_found' }
        ],
        command.flags.json
      )
    }

    if (command.action === 'register') {
      const name = command.flags.name ?? (command.args.join(' ').trim() || 'Kitman runner')
      const backend = command.flags.backend

      if (backend !== undefined && backend !== 'herdr')
        return yield* new CliError({ message: `Unsupported runner backend: ${backend}` })
      const { role } = command.flags
      const herdr = backend === 'herdr'

      if (role !== undefined && !herdr)
        return yield* new CliError({ message: `--role ${role} needs --backend herdr, which runs the deploys` })
      const ownership = runnerOwnershipFromCommand(command, false)
      const runtime = herdr ? yield* agentRuntime : undefined

      const response = yield* client.registerRunner(workspaceId, {
        name,
        ...(ownership === undefined ? undefined : { ownership }),
        ...(command.flags.team === undefined ? undefined : { teamId: command.flags.team }),
        ...(role === undefined ? undefined : { role }),
        capabilities: runtime
          ? role === undefined
            ? runtime.herdrRunnerCapabilities({ harnesses: yield* runtime.detectHarnesses })
            : runtime.deployRunnerCapabilities()
          : loopRunnerCapabilities(),
        labels: herdr ? ['kitman-runner', 'kitman-loop', 'herdr'] : ['kitman-runner', 'kitman-loop']
      })

      if (role === 'deploy') {
        yield* keepToDeploys(response.runner.id)
        const warning = yield* dockerRootWarning

        if (warning !== undefined) yield* Console.error(warning)
      }

      const setup = response.setup

      if (command.flags.json)
        return yield* printJson({
          items: [runnerRow(response.runner)],
          ...(setup === undefined ? undefined : { setup })
        })

      return yield* printRows(
        [
          {
            ...runnerRow(response.runner),
            ...(setup === undefined
              ? undefined
              : {
                  personalAgent: setup.identityCreated ? 'created' : 'reused',
                  readiness: setup.readiness
                })
          }
        ],
        false
      )
    }

    if (command.action === 'heartbeat') {
      const runnerRef = command.flags.runnerId ?? requiredArg(command, 'Runner')
      const runner = yield* resolveRunnerForCommand(client, workspaceId, runnerRef)

      const response = yield* client.heartbeatRunner(runner.id, {
        capabilities: runner.capabilities,
        labels: runner.labels
      })

      return yield* printRows([runnerRow(response)], command.flags.json)
    }

    if (command.action === 'doctor') {
      const runners = yield* client.listRunners(workspaceId)

      const askedTeamId =
        command.flags.team === undefined ? undefined : (yield* teamNamed(client, workspaceId, command.flags.team)).id

      const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)

      const diagnose = (runner: Runner) =>
        Effect.gen(function* () {
          const row = yield* runnerDoctorRowOnThisMachine(runner)
          const delivery = yield* runnerDelivery(client, runner, askedTeamId)

          return { runner, row: { ...row, ...delivery }, vms: yield* runnerVms(apiUrl, runner) }
        })

      if (command.flags.runnerId === undefined && command.args.length === 0 && command.flags.backend === undefined)
        return yield* runners.items.length === 0
          ? printRows(
              [{ status: 'no_runners', workspaceId, message: 'No Runner registered for workspace.' }],
              command.flags.json
            )
          : printDiagnoses(yield* Effect.forEach(runners.items, diagnose), command.flags.json)

      const runner =
        command.flags.runnerId === undefined && command.args.length === 0
          ? (runners.items.find(item => item.status === 'active') ?? runners.items[0])
          : resolveRunnerRef(runners.items, command.flags.runnerId ?? command.args.join(' '))

      if (runner === undefined) {
        const rows = [{ status: 'no_runners', workspaceId, message: 'No Runner registered for workspace.' }]

        return yield* printRows(rows, command.flags.json)
      }

      if (command.flags.backend !== undefined) {
        if (command.flags.backend !== 'herdr')
          return yield* new CliError({ message: `Unsupported runner backend: ${command.flags.backend}` })
        const readiness = yield* checkHerdrRunnerReadiness(runner)

        const row = { ...readiness, ...(yield* runnerDelivery(client, runner, askedTeamId)) }

        return yield* printDiagnoses([{ runner, row, vms: yield* runnerVms(apiUrl, runner) }], command.flags.json)
      }

      return yield* printDiagnoses([yield* diagnose(runner)], command.flags.json)
    }

    return yield* new CliError({ message: `Unknown command: ${args.join(' ')}` })
  })
}

export { RunningKitmanVersion }

/** Asks this host what srt needs; tests substitute a host. */
export const SandboxHostProbe = Context.Reference<
  Effect.Effect<HostProbe, never, ChildProcessSpawner.ChildProcessSpawner>
>('kitman/cli/SandboxHostProbe', {
  defaultValue: () => Effect.flatMap(agentRuntime, runtime => runtime.commandHostProbe)
})

/** This machine's KVM device; tests substitute one. */
export const RunnerKvmDevice = Context.Reference<
  Effect.Effect<KvmDevice, never, FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner>
>('kitman/cli/RunnerKvmDevice', {
  defaultValue: () => Effect.flatMap(agentRuntime, runtime => runtime.kvmDevice)
})

/** Tries a Docker build in an Environment; tests substitute what it finds. */
export const RunnerDockerBuildProbe = Context.Reference<
  (options: Parameters<typeof probeDockerBuild>[0]) => Effect.Effect<DockerBuildSupport>
>('kitman/cli/RunnerDockerBuildProbe', {
  defaultValue: () => options => Effect.flatMap(agentRuntime, runtime => runtime.probeDockerBuild(options))
})

/** How this machine contains a Runner's Steps and gives its slice a Priority. */
export type RunnerMachineValue = {
  readonly scopes: StepScopes | undefined
  readonly dockerRoot: string | undefined
  readonly applyPriority: typeof applyRunnerPriority
  /** Where the Runner finds, and stops, the processes its Steps and checks left. */
  readonly processTable: ProcessTable
}

/** Asks this machine's systemd and Docker, which can each take seconds to answer; tests substitute a machine. */
export const RunnerMachine = Context.Reference<
  Effect.Effect<RunnerMachineValue, never, FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner>
>('kitman/cli/RunnerMachine', {
  defaultValue: () =>
    Effect.flatMap(agentRuntime, runtime =>
      Effect.all(
        {
          scopes: runtime.systemdScopes,
          dockerRoot: runtime.dockerRootDirectory,
          applyPriority: Effect.succeed(runtime.applyRunnerPriority),
          processTable: runtime.systemProcessTable
        },
        { concurrency: 'unbounded' }
      )
    )
})

/** Opens the Runner RPC for the caller's scope; tests substitute a connection. */
export const OpenRunnerRpc = Context.Reference<
  (options: {
    readonly apiUrl: string
    readonly runnerId: string
    readonly bearer: Effect.Effect<string, Error>
  }) => Effect.Effect<RunnerRpcClient, Error, Scope.Scope>
>('kitman/cli/OpenRunnerRpc', {
  defaultValue: () => options =>
    Effect.gen(function* () {
      const { makeRunnerRpcClient, runnerRpcUrl, runnerWebSocketProtocol } = yield* Effect.promise(
        () => import('@kitman/live/rpc/runner-client')
      )

      return yield* makeRunnerRpcClient({
        runnerId: options.runnerId,
        bearer: options.bearer,
        protocol: runnerWebSocketProtocol(runnerRpcUrl(options.apiUrl))
      })
    })
})

/**
 * What only this machine decides about its Runner: full access, the SSH agent, consent to run agents on the host, and
 * the deprecated variables that gave its settings before Kitman kept them.
 */
export const runnerHostSettings = Effect.gen(function* () {
  const names = [
    ...Object.values(settingVariables),
    AllowFullAccessVariable,
    'KITMAN_RUNNER_FULL_ACCESS',
    'SSH_AUTH_SOCK'
  ]

  const environment = Object.fromEntries(
    yield* Effect.forEach(names, name =>
      Config.String(name).pipe(
        Config.option,
        Effect.map(value => [name, Option.getOrUndefined(value)?.trim()] as const)
      )
    )
  )

  return {
    fullAccess: environment['KITMAN_RUNNER_FULL_ACCESS'] === '1',
    sshAuthSock: environment['SSH_AUTH_SOCK'],
    fullAccessAllowed: fullAccessAllowed(environment),
    environment: environmentSettings(environment)
  }
})

/** Consolidated Runner data directory (`~/.kitman/runner/data`, respecting `KITMAN_HOME`, `KITMAN_HERDR_ROOT_DIR`, and legacy `~/.kitman-herdr-runner` fallback). */
export const herdrRunnerRootDir = Effect.gen(function* () {
  const { resolveRunnerDataDir } = yield* agentRuntime
  const resolved = yield* resolveRunnerDataDir.pipe(Effect.mapError(error => new CliError({ message: error.message })))

  return resolved.dataDir
})

/** What a sandbox hides of this machine's Runner state, and the toolchains it keeps readable. */
const runnerStatePaths = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { homeDirectories, runnerDataLayout } = yield* agentRuntime
  const runnerDataDir = yield* herdrRunnerRootDir
  const layout = runnerDataLayout(runnerDataDir)
  const authStore = yield* userAuthPath
  const searchPath = yield* Config.String('PATH').pipe(Config.withDefault(''))
  const kitmanOnPath = Bun.which('kitman')

  // A Harness in srt starts `kitman mcp run`, whose install a link on PATH may point to.
  const kitmanInstall =
    kitmanOnPath === null
      ? []
      : [path.dirname(yield* fs.realPath(kitmanOnPath).pipe(Effect.orElseSucceed(() => kitmanOnPath)))]

  return {
    workRoot: layout.root,
    packageCache: layout.cache,
    bundleCache: yield* bundleCacheDir,
    kitmanConfigDir: path.dirname(authStore),
    authStore,
    toolchain: homeDirectories([...searchPath.split(':'), ...kitmanInstall], homedir())
  }
})

/** Measures the free space of the filesystems paths are on; tests substitute a disk, so the host's own cannot show. */
export const RunnerDiskSpaceMeter = Context.Reference<
  Effect.Effect<
    (paths: readonly string[]) => Effect.Effect<DiskSpace[]>,
    never,
    FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner
  >
>('kitman/cli/RunnerDiskSpaceMeter', {
  defaultValue: () => Effect.flatMap(agentRuntime, runtime => runtime.diskSpaceMeter)
})

/** Samples host CPU and memory pressure; tests substitute a healthy host, so the machine running tests cannot pause claims. */
export const RunnerHostPressureReader = Context.Reference<((runnerId: string) => HostPressureSample) | undefined>(
  'kitman/cli/RunnerHostPressureReader',
  {
    defaultValue: () => undefined
  }
)

/** Reads the size of the Runner's machine and what it is let have of it; tests substitute a machine of known size. */
export const RunnerMachineSizeReader = Context.Reference<(() => RunnerMachineSize) | undefined>(
  'kitman/cli/RunnerMachineSizeReader',
  {
    defaultValue: () => undefined
  }
)

/** The file that says which cgroup this process runs in, so whether in its service and slice; tests substitute one. */
export const RunnerProcCgroupFile = Context.Reference<string>('kitman/cli/RunnerProcCgroupFile', {
  defaultValue: () => '/proc/self/cgroup'
})

/**
 * systemd reads `Slice=` only when it starts a unit, so a service installed before Runners had slices is moved by a
 * restart; the Problem to report when it was not restarted.
 */
const moveRunnerServiceIntoSlice = (runnerId: string) =>
  Effect.gen(function* () {
    if ((yield* ServiceManager).platform !== 'linux') return runnerServiceOutsideSlice(runnerId)

    return yield* runnerServiceIntoSlice(runnerId, runnerSliceName(runnerId), {
      enable: false,
      managedOnly: true
    }).pipe(
      Effect.timeout('1 minute'),
      Effect.flatMap(outcome =>
        outcome === 'running' || outcome === 'overridden' || outcome === 'unmanaged'
          ? Effect.as(
              Effect.logWarning('runner_service_not_moved_into_slice', { outcome }),
              runnerServiceOutsideSlice(runnerId, outcome === 'overridden' ? 'overridden' : 'unit')
            )
          : Effect.as(Effect.logInfo('runner_service_moved_into_slice', { outcome }), undefined)
      ),
      Effect.catch(error =>
        Effect.as(
          Effect.logWarning('runner_service_not_moved_into_slice', { error: String(error) }),
          runnerServiceOutsideSlice(runnerId)
        )
      )
    )
  })

/**
 * Gives a Runner service installed before it had a stop timeout the one it needs, so systemd never kills it mid-stop.
 * `ownPid`: only when systemd runs this process as that service.
 */
const giveRunnerServiceStopTimeout = (runnerId: string, ownPid: number | undefined) =>
  Effect.gen(function* () {
    if ((yield* ServiceManager).platform !== 'linux') return

    yield* runnerServiceStopTimeout(runnerId, ownPid === undefined ? {} : { ownPid }).pipe(
      Effect.timeout('1 minute'),
      Effect.flatMap(outcome => Effect.logInfo('runner_service_stop_timeout', { outcome })),
      Effect.catch(error => Effect.logWarning('runner_service_stop_timeout_failed', { error: String(error) }))
    )
  })

/** What the Runner's Docker says of where its containers go: `probe` asks it; tests substitute an answer. */
export const RunnerDockerDaemon = Context.Reference<DockerProbe | 'probe'>('kitman/cli/RunnerDockerDaemon', {
  defaultValue: () => 'probe'
})

/** What the Runner's Steps and checks reach Docker through, which it asks for its leftovers as it starts; tests substitute one. */
export const RunnerStepContainers = Context.Reference<
  (
    placement: RunnerContainers,
    options?: DockerStepContainerOptions
  ) => Effect.Effect<StepContainers, never, FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner>
>('kitman/cli/RunnerStepContainers', {
  defaultValue: () => (placement, options) =>
    Effect.flatMap(agentRuntime, runtime => runtime.dockerStepContainers(placement, options))
})

/** Whether `kitman runner start` runs the Runner in a worker it supervises; a test may run it in its own process. */
export const RunnerSupervision = Context.Reference<'worker' | 'none'>('kitman/cli/RunnerSupervision', {
  defaultValue: () => 'worker'
})

/** The files whose presence marks a container; tests substitute their own. */
export const ContainerMarkers = Context.Reference<readonly string[]>('kitman/cli/ContainerMarkers', {
  defaultValue: () => ['/.dockerenv', '/run/.containerenv']
})

/** A Runner started from a credential file has no service manager to restart it onto a new kitman. */
const runsInContainer = (credentialGiven: boolean) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    if (credentialGiven) return true

    for (const marker of yield* ContainerMarkers)
      if (yield* fs.exists(marker).pipe(Effect.orElseSucceed(() => false))) return true

    return false
  })

/**
 * Under systemd the service restarts itself onto the new kitman: an automatic restart after the exit would count
 * towards RestartSteps, so every update would lengthen the delay before the next crash restart.
 */
const restartOntoUpdate = (runnerId: string, servicePid: number) =>
  Effect.gen(function* () {
    const invocation = yield* Config.option(Config.String('INVOCATION_ID'))

    if ((yield* ServiceManager).platform === 'linux' && Option.isSome(invocation))
      yield* Effect.ignore(restartOwnRunnerService(runnerId, servicePid))
  })

/** The channel the Runner's Workspace followed at its last heartbeat: one refused as it starts gets none of its own. */
const rememberedReleaseChannel = (runnerId: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs.readFileString(yield* runnerReleaseChannelPath(runnerId))

    return ReleaseChannels.find(channel => channel === text.trim())
  }).pipe(Effect.orElseSucceed(() => undefined))

const rememberReleaseChannel = (runnerId: string, channel: ReleaseChannel | undefined) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* runnerReleaseChannelPath(runnerId)

    yield* fs.makeDirectory((yield* Path.Path).dirname(path), { recursive: true })
    yield* fs.writeFileString(path, `${channel ?? DefaultReleaseChannel}\n`)
  }).pipe(Effect.ignore)

/**
 * Updates a Runner refused at start to the served release and exits onto it; in a container, stops. When that fails,
 * or Kitman serves no newer release, it waits RequiredRetryAfter so the caller can start again.
 */
const updateRefusedRunner = (input: {
  readonly apiUrl: string
  readonly runnerId: string
  readonly container: boolean
  readonly servicePid: number
}) =>
  Effect.gen(function* () {
    const version = yield* RunningKitmanVersion
    const releaseChannel = yield* rememberedReleaseChannel(input.runnerId)

    const updater = runnerUpdater({
      apiUrl: input.apiUrl,
      runnerId: input.runnerId,
      platform: process.platform,
      inFlight: Effect.succeed(0),
      ...(version === undefined ? undefined : { version }),
      releaseChannel: () => releaseChannel
    })

    if (input.container) yield* updater.stopWhenDrained(new RunnerStopped({ problem: updateRequired }))
    else {
      yield* Console.error("Kitman refuses this Runner's client protocol: updating kitman to the release it serves")
      yield* updater.updateRequired.pipe(Effect.tapError(() => restartOntoUpdate(input.runnerId, input.servicePid)))
    }

    yield* Effect.sleep(RequiredRetryAfter)
  })

const updateDrainReport = (updateDrain: RunnerUpdateDrainReport | undefined) =>
  updateDrain === undefined ? undefined : { updateDrain }

/** What a Kitman from before it refuses in a heartbeat. */
type NewerReports = { readonly servicesUpdate?: RunnerServicesUpdateReport; readonly programsInVm?: true }

/**
 * Sends a heartbeat with each report, and again without the newest one Kitman refuses: one from before a report, as an API
 * task mid-deploy can be, refuses any heartbeat that has it.
 */
const reportingNewer = <A, E, R>(
  reports: { readonly servicesUpdate: RunnerServicesUpdateReport | undefined; readonly programsInVm: boolean },
  heartbeat: (reported: NewerReports) => Effect.Effect<A, E, R>
) => {
  const { servicesUpdate, programsInVm } = reports
  const services = servicesUpdate === undefined ? undefined : { servicesUpdate }

  const newestFirst: readonly NewerReports[] = [
    ...(programsInVm ? [{ ...services, programsInVm: true as const }] : []),
    ...(services === undefined ? [] : [services])
  ]

  return newestFirst.reduceRight(
    (withoutIt, reported) =>
      heartbeat(reported).pipe(
        Effect.catchIf(
          error => error instanceof KitmanClientError && (error.status === 400 || error.status === 422),
          () => withoutIt
        )
      ),
    heartbeat({})
  )
}

/** What changes while a Runner runs: its settings, the sandbox they give, its VMs, and the Harnesses it started in srt. */
type LiveRunnerSettings<InSrt> = {
  settings: RunnerSettings
  sandbox: RunnerExecutionBackend
  sandboxProblem: RunnerProblemReport | undefined
  /** Why this machine starts no VMs, as the start or the last heartbeat found; none while no work uses them. */
  vmProblem: RunnerProblemReport | undefined
  inSrt: InSrt
}

function startCanonicalHerdrRunnerCommand(input: {
  readonly apiUrl: string
  readonly runnerId: string
  readonly teamId?: string
  readonly credential?: StoredAgentCredential
  /** Where `credential` was read from. */
  readonly credentialFile?: string
  readonly siblings: RunnerSiblings
}) {
  const { siblings } = input

  const startOnce = Effect.gen(function* () {
    const {
      AgentBackend,
      afterMergeRunner,
      agentContainerProcesses,
      agentStepExecutor,
      captureCache,
      captureCacheBytesFromEnv,
      captureExecutor,
      agentStepSandboxPolicy,
      agentStepExecutionLimit,
      agentStepOutOfTime,
      assertHerdrRunnerCapability,
      dockerContainerRunnerIn,
      HerdrCore,
      herdrCoreAgentBackendLayer,
      detectEmbeddersWithEntries,
      detectHarnesses,
      createHarnessModelsCache,
      probeHarnessModels,
      embeddingConcurrencyFromEnv,
      makeEmbeddingLaneState,
      sanitizeEmbeddingReason,
      superviseEmbeddingLane,
      dockerCheckDaemon,
      dockerCheckPostgres,
      liveReplicaIds,
      removeCheckDocker,
      removeAbandonedCheckPostgresEvery,
      removeCheckPostgres,
      removeLeftJobVolumesEvery,
      leftJobVolumesSweepInterval,
      checkPostgresSweepInterval,
      herdrRunnerCapabilities,
      herdrRunnerCapabilitiesForRepoBinding,
      readSshAgent,
      sshAgentProblem,
      harnessesInSrt,
      hostProjectPlatforms,
      runnerProjectPlatforms,
      deployProjectPlatforms,
      alwaysInSrt,
      agentSandbox,
      stepSandbox,
      agentThreadBudget,
      computeThreadBudget,
      effectiveCores,
      effectiveMemoryBytes,
      hostPressureProblems,
      hostThrottle,
      holdsClaim,
      makeHostPressureMonitor,
      makeOthersMeter,
      readHostPressureSample,
      runnerRoom,
      throttleEased,
      stepContainerBudget,
      cpuShares,
      verificationBudget,
      environmentBudget,
      stepEnvironmentBudget,
      mostEnvironmentMemoryMib,
      readBytes,
      runnerSlicePlacement,
      makeRunnerContainers,
      makeVmHost,
      checkEnvironmentsSweepInterval,
      makeCheckEnvironments,
      makeEnvironmentReports,
      makeEnvironmentRoom,
      makeEnvironmentSnapshots,
      environmentDiskHost,
      makeEnvironmentDisk,
      runnerAuthority,
      runnerAuthorityDirectory,
      pausableEngine,
      vmSupport,
      withVm,
      probeDocker,
      dockerBuildUnavailable,
      kitmanBundles,
      kitmanMcpPreflight,
      lacksLoginSecret,
      listenForSignals,
      failedWhenUnrun,
      onRunnerHost,
      makeReplicaSignals,
      makeNetworkHostWatch,
      makeChecksUnderWay,
      makeCheckHistory,
      checksRunningOf,
      probeSandboxHost,
      programProcessExecutor,
      removeAttemptTerminals,
      removeRunnerTerminals,
      makeStepProcesses,
      surfacesWorkUnitId,
      stepSurfaces,
      stepHerdrCores,
      workspaceRetention,
      ensureRunnerDataDir,
      openWorkspacePackageCache,
      packageCacheMaxBytesFromEnv,
      pruneLoopBundles,
      prunePackageCache,
      pruneUnusedDockerImages,
      assessDiskSpace,
      WorkAvailable,
      StepProcesses,
      stepProcessesUncontained,
      rpcApproveBaseline,
      rpcApprovedSurface,
      rpcCheckBaseline,
      rpcSurfacePrepareSecrets,
      rpcCommandRepositories,
      rpcRegistryPush,
      rpcForgeAccess,
      rpcHoldConstraints,
      rpcKnownEvidence,
      rpcNetworkHosts,
      rpcResolveChecks,
      rpcRunnerCredentials,
      replicaTelemetry,
      rpcAskAboutRefusedPush,
      rpcHoldRefusedPush,
      rpcStepCheckpoints,
      runCheckouts,
      runnerStepAttemptFromAgentStep,
      runningKindOf,
      isNamedDeploy,
      isDeployBesideSlots,
      deployRefusal,
      renewedLeaseSeconds,
      runClaimedVerification,
      runInClass,
      resourceClassOf,
      superviseReplica,
      claimWatch,
      loggedClaim,
      defaultLocalVerificationExecutor,
      startLocalVerificationQueueServer,
      verificationExecutor,
      computePermits,
      withVerificationEnvironment,
      hostMachine
    } = yield* agentRuntime

    const openRunnerRpc = yield* OpenRunnerRpc
    const hostSettings = yield* runnerHostSettings
    const { fullAccess, sshAuthSock } = hostSettings
    const fs = yield* FileSystem.FileSystem

    const container = yield* runsInContainer(input.credential !== undefined)
    const version = yield* RunningKitmanVersion

    const reported = {
      ...(version === undefined ? undefined : { version }),
      container
    }

    const credential =
      input.credential ??
      (yield* startupStep(
        'load the Runner credential',
        '10 seconds',
        storedHerdrRunnerCredential(input.apiUrl, input.runnerId)
      ))

    if (credential === undefined) return yield* new RunnerStopped({ problem: credentialMissing(input.runnerId) })

    const controlPlane = yield* createHerdrRunnerClient({ apiUrl: input.apiUrl, runnerId: input.runnerId, credential })

    const firstHeartbeat = yield* startupStep(
      'first heartbeat',
      '30 seconds',
      stopOnRefusal(controlPlane.client.heartbeatRunner(input.runnerId, reported))
    )

    // A control plane that keeps no settings refuses a heartbeat with them; Kitman adopts each one nobody has set.
    const keepsSettings = firstHeartbeat.settings !== undefined

    const runner =
      keepsSettings && Object.keys(hostSettings.environment.settings).length > 0
        ? yield* startupStep(
            'report the environment settings',
            '30 seconds',
            stopOnRefusal(
              controlPlane.client.heartbeatRunner(input.runnerId, {
                ...reported,
                environmentSettings: hostSettings.environment.settings
              })
            )
          )
        : firstHeartbeat

    yield* rememberReleaseChannel(input.runnerId, runner.releaseChannel)
    yield* recordRunner(input.runnerId, siblings.servicePid, {
      apiUrl: input.apiUrl,
      dataDir: yield* herdrRunnerRootDir,
      ...(input.credentialFile === undefined ? undefined : { credentialFile: input.credentialFile })
    }).pipe(Effect.catch(error => Effect.logWarning('runner_not_recorded', error.message)))

    const personal = runner.ownership.kind === 'personal'
    const keptToDeploys = yield* isKeptToDeploys(input.runnerId)
    // It runs deploys on its host, and no agents, checks or programs, also once Kitman no longer says so.
    const deploysOnly = keptToDeploys || runner.role === 'deploy'

    if (deploysOnly && !keptToDeploys)
      yield* keepToDeploys(input.runnerId).pipe(
        Effect.catch(error => Effect.logWarning('runner_deploy_role_not_kept', error.message))
      )

    const dockerWarning = deploysOnly ? yield* dockerRootWarning : undefined

    if (dockerWarning !== undefined) yield* Console.error(dockerWarning)

    const machineSize =
      (yield* RunnerMachineSizeReader) ??
      ((): RunnerMachineSize => ({
        cores: effectiveCores(),
        memoryBytes: effectiveMemoryBytes(),
        machineCores: cpus().length,
        machineMemoryBytes: totalmem()
      }))

    const hostResources = () => {
      const { cores, memoryBytes } = machineSize()

      return { cores, totalMemoryBytes: memoryBytes }
    }

    // A control plane that keeps no settings leaves them to the environment.
    const settings: RunnerSettings = {
      ...defaultRunnerSettings(personal),
      ...(runner.settings ?? hostSettings.environment.settings)
    }

    /** How many slots of each pool `configured` gives this machine as it is now. */
    const poolsOf = (configured: RunnerSettings) => {
      const { cores, totalMemoryBytes } = hostResources()

      return poolConcurrency(configured, cores, totalMemoryBytes)
    }

    /** What it tells Kitman it runs beside its deploy slot. */
    const reportedCapacity = (pools: ReturnType<typeof poolsOf>) => (deploysOnly ? {} : capacityOf(pools))

    if (runner.settings !== undefined)
      for (const warning of deprecationWarnings(hostSettings.environment.variables, runner.settings))
        yield* Console.error(`Runner start: ${warning}`)

    // Where its own process and Verifications run, whether or not it can put Steps in its slice.
    const placement = runnerSlicePlacement(readBytes(yield* RunnerProcCgroupFile), input.runnerId)

    // Without a cgroup v2 placement only systemd can say whether this process is the Runner's service.
    if (placement !== 'outside_service' && !siblings.beside)
      yield* giveRunnerServiceStopTimeout(input.runnerId, placement === undefined ? siblings.servicePid : undefined)

    // Moving the service restarts it, which would cut the work of a worker beside this one.
    const outsideSlice =
      placement !== 'service_outside_slice'
        ? undefined
        : siblings.beside
          ? runnerServiceOutsideSlice(input.runnerId)
          : yield* moveRunnerServiceIntoSlice(input.runnerId)

    const host = yield* startupStep(
      'check the sandbox',
      '30 seconds',
      probeSandboxHost(
        yield* yield* SandboxHostProbe,
        undefined,
        settings.dockerImage === null ? {} : { dockerImage: settings.dockerImage }
      )
    )

    // It measures from here on; what it finished waits for the connection to Kitman.
    const sizeReports = yield* Deferred.make<RunnerRpcClient>()

    const installedEngine = deploysOnly
      ? undefined
      : yield* openMeasuredEngine(input.runnerId, size =>
          Effect.flatMap(Deferred.await(sizeReports), rpc => rpc.reportSizes({ sizes: [size] }))
        )

    const pausable = installedEngine === undefined ? undefined : pausableEngine(installedEngine)
    const runnerEngine = pausable?.engine

    let programEnvironments: ProgramEnvironments | undefined
    let handingOff = false

    /** Whether no other worker runs or starts, so whatever of this Runner is on this machine is this one's. */
    const aloneHere = () => siblings.alone() && !handingOff

    const withheldSpare = Effect.suspend(() => programEnvironments?.withheld ?? Effect.void)

    const services =
      pausable === undefined
        ? undefined
        : servicesUpdater({
            runnerId: input.runnerId,
            engine: pausable,
            vmsRun: engineVmsRun(input.runnerId),
            maySwitch: aloneHere,
            withheldSpare,
            waitFile: yield* servicesWaitFile(input.runnerId)
          })

    const usesVm = (configured: RunnerSettings) => !deploysOnly && vmWorkOf(configured).length > 0
    const vmHost = makeVmHost(yield* yield* RunnerKvmDevice, yield* egressLook(input.runnerId), yield* podKvmFix)

    const engineFix = yield* runnerEngineFix(input.runnerId)

    const checkVms = (used: boolean) =>
      vmHost.check({
        usesVm: used,
        runnerId: input.runnerId,
        engine: runnerEngine,
        engineFix
      })

    const vmProblemAtStart = yield* checkVms(usesVm(settings))

    const environments = runnerEngine === undefined ? undefined : yield* runnerEnvironments(input.runnerId)

    // Restore any loopback ports opened before the Runner restarted, and prune ones whose Environment ended.
    if (runnerEngine !== undefined && environments !== undefined)
      yield* reconcileOpenPorts(runnerEngine, openPortsFile(environments.files.directory), input.runnerId)

    /** The VM each start tries: `owed` while Egress was down for it. */
    const vmTestAfter = (problem: RunnerProblemReport | undefined): 'passed' | 'owed' | 'none' => {
      if (problem === undefined) return 'passed'

      return problem.code === 'egress_down' ? 'owed' : 'none'
    }

    let vmTest = usesVm(settings) && runnerEngine !== undefined ? vmTestAfter(vmProblemAtStart) : 'none'

    const kvmReadiness = (vmProblem: RunnerProblemReport | undefined) => {
      // While Egress is down, work waits for it rather than run in another sandbox.
      if (vmProblem !== undefined && vmProblem.code !== 'egress_down') return 'broken'

      if (runnerEngine === undefined) return 'no_engine'

      return vmTest === 'none' ? 'untested' : 'ready'
    }

    const holdsClaudeKey = (yield* optionalEnv(claudeKeyVariable)) !== undefined
    const holdsCodexKey = (yield* optionalEnv(codexKeyVariable)) !== undefined

    const holdsPiOrOpenCodeKey =
      (yield* Effect.filter(piKeyVariables, name => Effect.map(optionalEnv(name), value => value !== undefined)))
        .length > 0

    const loginDataDir = yield* herdrRunnerRootDir
    const claudeLoginFile = runnerLoginFile({ dataDir: loginDataDir, runnerId: input.runnerId, harness: 'claude' })
    const codexLoginFile = runnerLoginFile({ dataDir: loginDataDir, runnerId: input.runnerId, harness: 'codex' })

    const holdsClaudeLogin =
      personal &&
      (yield* hasRunnerLogin({ dataDir: loginDataDir, runnerId: input.runnerId, harness: 'claude' }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.orElseSucceed(() => false)
      ))

    const holdsCodexLogin =
      personal &&
      (yield* hasRunnerLogin({ dataDir: loginDataDir, runnerId: input.runnerId, harness: 'codex' }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.orElseSucceed(() => false)
      ))

    const vmKeyNames = [...new Set([claudeKeyVariable, codexKeyVariable, ...piKeyVariables])].join(', ')

    /** What agents need of this Runner to run in VMs, beside what its checks need too. */
    const agentsLackForVm = [
      ...(holdsClaudeKey || holdsClaudeLogin || holdsCodexKey || holdsCodexLogin || holdsPiOrOpenCodeKey
        ? []
        : [
            personal
              ? `the Runner has no ${vmKeyNames} and no Claude or Codex login (\`kitman runner login add claude ${input.runnerId}\` or \`codex\`)`
              : `the Runner's environment has no ${vmKeyNames}`
          ]),
      ...(new URL(input.apiUrl).protocol === 'https:' ? [] : ['its Kitman is not served over HTTPS'])
    ]

    /** What this host runs `work` in, with `vm` as `configured` uses it. */
    const hostFor = (work: RunnerVmWork, configured: RunnerSettings, vmProblem: RunnerProblemReport | undefined) =>
      withVm(
        host,
        vmSupport({
          work: vmWorkOf(configured),
          imageMissing: environments?.imageMissing,
          kvm: kvmReadiness(vmProblem),
          lacks: { agents: agentsLackForVm }
        }),
        work
      )

    /** Why this machine can hold no agent's terminal, whatever the sandbox. */
    let noTerminals: RunnerProblemReport | undefined

    const agentsInVm = (configured: RunnerSettings, vmProblem: RunnerProblemReport | undefined) =>
      !deploysOnly && noTerminals === undefined && hostFor('agents', configured, vmProblem).backends.includes('vm')

    /**
     * What runs the agents that do not run in `vm`: as `configured`, or where that is `vm`, another this machine can
     * run. A shared Runner never runs agents on `host`; without a sandbox it can run it advertises no agent Steps.
     */
    const otherSandbox = (
      configured: RunnerSettings,
      vmProblem: RunnerProblemReport | undefined,
      current?: RunnerExecutionBackend
    ): AppliedSandbox => {
      const applied = appliedSandbox({
        wanted: configured.sandbox,
        personal,
        available: host.backends,
        unavailable: hostFor('agents', configured, vmProblem).unavailable,
        fullAccessAllowed: hostSettings.fullAccessAllowed,
        ...(current === undefined ? undefined : { current })
      })

      return agentsInVm(configured, vmProblem) ? { sandbox: applied.sandbox } : applied
    }

    const chosen = otherSandbox(settings, vmProblemAtStart)
    const sandbox = deploysOnly ? 'host' : chosen.sandbox

    const stopOn = (problem: RunnerProblemReport) =>
      !siblings.speaksForRunner
        ? // The worker beside it goes on, and reports why the update failed.
          Effect.fail(new RunnerStopped({ problem }))
        : startupStep(
            'report the Runner Problem',
            '30 seconds',
            stopOnRefusal(
              controlPlane.client.heartbeatRunner(input.runnerId, {
                ...reported,
                problems: [
                  problem,
                  ...(vmProblemAtStart === undefined ? [] : [vmProblemAtStart]),
                  ...(outsideSlice === undefined ? [] : [outsideSlice])
                ]
              })
            )
          ).pipe(Effect.andThen(Effect.fail(new RunnerStopped({ problem }))))

    /** What agents lack then does not stop it. */
    const checksStartInVm =
      !deploysOnly && hostFor('checks', settings, vmProblemAtStart).backends.some(backend => backend === 'vm')

    // Only a machine with no sandbox it can run, where a personal Runner can run nothing.
    if (
      personal &&
      !checksStartInVm &&
      chosen.problem !== undefined &&
      sandbox !== 'host' &&
      !host.backends.some(backend => backend === sandbox)
    )
      return yield* stopOn(chosen.problem)

    const session = herdrCoreSession(input.runnerId, personal)

    const core = yield* (yield* OpenHerdrCore)(session === undefined ? {} : { session })

    // An update restarts the core under the work of a worker beside this one, so it waits for a release that needs it.
    const updatesCore =
      !deploysOnly &&
      (!siblings.beside ||
        (yield* core.connect.pipe(
          Effect.scoped,
          Effect.as(false),
          Effect.timeout('30 seconds'),
          Effect.catchTag('HerdrCoreIncompatible', () => Effect.succeed(true)),
          // The connection below reports what else is wrong.
          Effect.orElseSucceed(() => false)
        )))

    // A missing herdr-core is reported by the connection below.
    const coreProblems: readonly RunnerProblemReport[] = !updatesCore
      ? []
      : yield* (yield* UpdateHerdrCore)({
          ...(session === undefined ? undefined : { session }),
          timeout: '60 seconds'
        }).pipe(
          Effect.as([]),
          Effect.catchTags({
            HerdrCoreMissing: () => Effect.succeed([]),
            HerdrCoreUpdateFailed: error => Effect.succeed([herdrCoreUpdateFailed(error, input.runnerId)])
          })
        )

    // herdr-core runs a session's core as a user service, which would outlive the Runner; connecting starts it.
    if (!personal && !deploysOnly)
      yield* Effect.addFinalizer(() =>
        Effect.flatMap(siblings.leavesNobody, leaves =>
          leaves ? core.stopServer.pipe(Effect.timeout('10 seconds'), Effect.ignore) : Effect.void
        )
      )

    const machine = yield* yield* RunnerMachine
    const { scopes } = machine
    const dockerProbe = yield* RunnerDockerDaemon

    const containers = yield* makeRunnerContainers(
      input.runnerId,
      dockerProbe === 'probe'
        ? Effect.provideContext(
            probeDocker,
            yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem>()
          )
        : Effect.succeed(dockerProbe),
      { scoped: scopes !== undefined, uid: process.getuid?.(), hostname: hostname() }
    )

    const inSlice = { cgroupParent: containers.cgroupParent }
    let currentPools = () => poolsOf(settings)

    const currentVerificationBudget = () => {
      const { cores, totalMemoryBytes } = hostResources()

      return verificationBudget({ cores, totalMemoryBytes, computeConcurrency: currentPools().compute })
    }

    const stepBudget = () => {
      const { cores, totalMemoryBytes } = hostResources()

      return stepContainerBudget({ cores, totalMemoryBytes, ioConcurrency: currentPools().io })
    }

    const stepContainers = yield* (yield* RunnerStepContainers)(containers, {
      stepLimits: stepBudget,
      checkLimits: () => {
        const budget = currentVerificationBudget()

        return {
          nanoCpus: budget.containerNanoCpus,
          cpuShares: cpuShares('compute'),
          memoryBytes: budget.containerMemoryBytes
        }
      }
    })

    const hostDocker = stepContainers.checkEnvironment

    const stepProcessesBase = makeStepProcesses(machine.processTable, {
      scopes,
      containers: stepContainers,
      herdrCores: yield* stepHerdrCores
    })

    const reapedAttempts = new Set<string>()

    const stepProcesses: typeof stepProcessesBase = {
      ...stepProcessesBase,
      reapAttempt: (runnerId, attemptId) =>
        stepProcessesBase
          .reapAttempt(runnerId, attemptId)
          .pipe(Effect.tap(() => Effect.sync(() => void reapedAttempts.add(attemptId))))
    }

    const workProcesses: WorkProcesses = {
      runnerId: input.runnerId,
      reap: id => Effect.asVoid(stepProcessesBase.reapAttempt(input.runnerId, id))
    }

    const slicePlacement = stepProcesses.scoped ? placement : undefined

    /** Stops what a crashed Runner left, unless a worker beside this one runs it. */
    const reapLeftWork = siblings.beside ? Effect.void : stepProcesses.reapRunner(input.runnerId)

    const unready = deploysOnly
      ? yield* startupStep('stop what a crashed Runner left', '30 seconds', Effect.as(reapLeftWork, undefined))
      : yield* startupStep(
          'connect to herdr-core',
          '30 seconds',
          core.connect.pipe(
            Effect.flatMap(connection =>
              siblings.beside ? Effect.void : removeRunnerTerminals(connection, input.runnerId)
            ),
            Effect.scoped,
            // What a crashed Runner's agents started outlives their terminals.
            Effect.andThen(reapLeftWork),
            Effect.as(undefined),
            Effect.catchTags({
              HerdrCoreMissing: error => Effect.succeed(herdrCoreMissing(error)),
              HerdrCoreIncompatible: error => Effect.succeed(herdrCoreMissing(error))
            })
          )
        )

    if (unready !== undefined) {
      if (!checksStartInVm) return yield* stopOn(unready)
      noTerminals = unready
      yield* startupStep('stop what a crashed Runner left', '30 seconds', reapLeftWork)
    }

    let environmentRoom: EnvironmentRoom | undefined

    const checkEnvironments =
      runnerEngine === undefined
        ? undefined
        : makeCheckEnvironments({
            engine: runnerEngine,
            runnerId: input.runnerId,
            noteKey: runnerNoteKey(credential),
            reserve: work => (environmentRoom === undefined ? Effect.void : environmentRoom.reserve(work))
          })

    if (!personal && runnerEngine !== undefined && checkEnvironments !== undefined && environments !== undefined)
      programEnvironments = yield* runnerProgramEnvironments({
        runnerId: input.runnerId,
        engine: runnerEngine,
        environments: checkEnvironments,
        files: environments.files
      })

    let policiesMayBeLeft = true

    /**
     * Removes the policies of Environments that were deleted while Egress did not answer. Another worker's policy may be
     * of an Environment it still makes, so beside one this waits.
     */
    const forgetLeftPolicies = Effect.suspend(() => {
      if (runnerEngine === undefined || !policiesMayBeLeft || !aloneHere()) return Effect.void
      policiesMayBeLeft = false

      return runnerEngine.forgetLeftPolicies.pipe(
        Effect.timeout('10 seconds'),
        Effect.catch(({ message }) => Effect.logWarning('egress_policies_left', message))
      )
    })

    yield* forgetLeftPolicies

    const teamId = input.teamId

    const repoBinding =
      teamId === undefined
        ? undefined
        : (yield* startupStep(
            'read the repo binding',
            '30 seconds',
            stopOnRefusal(controlPlane.client.listRepoBindings(runner.workspaceId))
          )).items.find(binding => binding.status === 'active' && binding.teamId === teamId)

    const path = yield* Path.Path
    const runnerDataDir = yield* herdrRunnerRootDir
    const { layout } = yield* ensureRunnerDataDir(runnerDataDir)

    const runnerCertificate = Effect.map(
      runnerAuthority(runnerAuthorityDirectory(runnerDataDir, input.runnerId)),
      ({ certificate }) => certificate
    )

    const cacheMaxBytes = yield* packageCacheMaxBytesFromEnv
    const captureCacheBytes = yield* captureCacheBytesFromEnv
    // srt hides only a path that exists when a Step starts.
    const bundleCache = yield* bundleCacheDir
    yield* fs.makeDirectory(bundleCache, { recursive: true })

    const runnerState = yield* runnerStatePaths

    const { dockerRoot } = machine
    const measureDiskSpace = yield* yield* RunnerDiskSpaceMeter

    // What checks and Steps fill: their checkouts, temp files, and Docker's images and volumes.
    const diskPaths = [runnerState.workRoot, tmpdir(), ...(dockerRoot === undefined ? [] : [dockerRoot])]
    const hostDisks = measureDiskSpace(diskPaths)
    let diskLow = false
    let environmentDisk: EnvironmentDisk | undefined

    const initialDiskProblems = Effect.map(hostDisks, disks => {
      const assessed = assessDiskSpace(disks, currentPools().compute)
      diskLow = assessed.tier === 'disk_low'

      return assessed.problem === undefined ? [] : [assessed.problem]
    })

    const detected = deploysOnly ? { harnesses: [], unavailable: [] } : yield* detectHarnesses

    const startInSrt = startupStep(
      'start each Harness in srt',
      '120 seconds',
      harnessesInSrt({ detection: detected, runner: runnerState })
    )

    const hostRunsMacos = hostProjectPlatforms(host.backends).includes('macos')

    // A macOS project's Steps run in srt whatever the setting, and a Mac that cannot start them there takes none.
    const inSrt =
      sandbox === 'srt'
        ? yield* startInSrt
        : hostRunsMacos && !deploysOnly
          ? yield* startInSrt.pipe(
              Effect.catch(error => Effect.as(Effect.logWarning('runner_macos_projects_off', error.message), undefined))
            )
          : undefined

    const live: LiveRunnerSettings<typeof inSrt> = {
      settings,
      sandbox,
      sandboxProblem: chosen.problem,
      vmProblem: vmProblemAtStart,
      inSrt
    }

    /** What keeps VMs from starting now, whether or not its settings use them; `live.vmProblem` only where they do. */
    let vmHeld = vmProblemAtStart

    const hostNow = (work: RunnerVmWork) => hostFor(work, live.settings, live.vmProblem)

    const agentsInVms = () => agentsInVm(live.settings, live.vmProblem)

    /** Egress is down, or was when the Runner was to try a VM. */
    const vmsWaitForEgress = () => vmHeld?.code === 'egress_down' || vmTest === 'owed'

    const checksInVms = () => hostNow('checks').backends.includes('vm')

    /** Whether its Loop programs run in VMs, as a shared Runner's do that is set to `vm` and can start them. */
    const programsInVms = () =>
      programEnvironments !== undefined &&
      live.settings.sandbox === 'vm' &&
      environments?.imageMissing === undefined &&
      kvmReadiness(live.vmProblem) === 'ready'

    /** Whether it starts Environments for a Run a person started in `vm`, whatever its settings say. */
    const startsVmRuns = () =>
      !deploysOnly &&
      runnerEngine !== undefined &&
      environments !== undefined &&
      environments.imageMissing === undefined &&
      vmTest === 'passed' &&
      vmHeld === undefined

    const agentsInVmRuns = () => startsVmRuns() && noTerminals === undefined && agentsLackForVm.length === 0

    /** The disk of its Environments is nearly full, and deleting what nothing uses was not enough. */
    const environmentDiskProblem = () =>
      checksInVms() || programsInVms() || agentsInVms() || startsVmRuns()
        ? environmentDisk?.report().problem
        : undefined

    /**
     * No VM is to start now: work waits for Egress or for room on the disk, or the Engine or Egress is to be updated
     * once none runs.
     */
    const vmsWait = () => vmsWaitForEgress() || environmentDiskProblem() !== undefined || services?.claiming() === false

    /** Its checks, measures and commands run in VMs, and none is to start now. */
    const checksWaitForVms = () => checksInVms() && vmsWait()

    const programsWaitForVms = () => programsInVms() && vmsWait()

    const agentsWaitForVms = () => agentsInVms() && vmsWait()

    const vmRunsWait = () => runnerEngine !== undefined && (!startsVmRuns() || vmsWait())

    /** `programsInVms` as Kitman last heard it. Until it hears of a change, a claim could bring a program refused here. */
    let heardProgramsInVms = false

    /**
     * The Work Units whose checks run on here, or whose agent works on or is parked here: their claim makes no
     * Environment. While work waits for VMs it claims these only for an update or the disk that waits for them to end.
     * Undefined while it cannot say, as Kitman takes an agent it is not told of to be lost.
     */
    const workToCarryOn = Effect.suspend(() => {
      const goOn =
        !(checksWaitForVms() || agentsWaitForVms() || vmRunsWait()) ||
        (services?.waitsForWork() === true && (services.replacesUnusable() || !vmsWaitForEgress())) ||
        (environmentDiskProblem() !== undefined && !vmsWaitForEgress() && services?.claiming() !== false)

      return checkEnvironments === undefined || !goOn
        ? Effect.undefined
        : checkEnvironments.left.pipe(
            Effect.timeout('5 seconds'),
            Effect.orElseSucceed(() => undefined)
          )
    })

    /** Where the checks it starts now run, and with `withoutVm` those that cannot run in it. */
    const checksNow = (withoutVm = false) => {
      const { backends, unavailable } = withoutVm ? host : hostNow('checks')

      return appliedCheckSandbox({
        settings: live.settings,
        agents: live.sandbox,
        personal,
        available: backends,
        unavailable,
        fullAccessAllowed: hostSettings.fullAccessAllowed
      })
    }

    /** Whether it starts Environments for any work, by its settings or for a Run a person started in `vm`. */
    const worksInEnvironments = () => agentsInVms() || checksNow().sandbox === 'vm' || programsInVms() || startsVmRuns()

    /** Where it can run the agents and checks of a Run whatever its settings say; on the host only where they say so. */
    const runSandboxesNow = () => {
      const { sandbox: checks } = checksNow(true)
      const checksOnHost = (live.settings.checkSandbox ?? live.settings.sandbox) === 'host'

      const runs = (backend: RunnerExecutionBackend, onHost: boolean) =>
        backend === 'host' ? onHost : host.backends.some(available => available === backend)

      const offered = (vm: boolean, current: boolean): readonly RunSandbox[] => [
        ...(vm ? ['vm' as const] : []),
        ...(current ? ['current' as const] : [])
      ]

      return {
        agents: offered(agentsInVmRuns(), runs(live.sandbox, live.settings.sandbox === 'host')),
        checks: offered(startsVmRuns(), runs(checks, checksOnHost))
      }
    }

    // The agent backend reads each Harness's srt binary as a Step starts, so a later switch to srt fills this in.
    const srtBinaries = { ...inSrt?.binaries }

    let reached: readonly RepositoryReached[] = []
    // Its Teams can change while it runs; each heartbeat answers with them.
    let teamReach: Pick<Runner, 'ownership' | 'teamGrantIds'> = runner
    const repositoryProbeInterval = '5 minutes'
    const repositoryRetryInterval = '30 seconds'
    const sshAgentInterval = '30 seconds'
    const ownerLoginInterval = '5 minutes'
    // An expired login is looked for in the auth store alone, so the problem closes soon after `kitman login`.
    const ownerLoginRetryInterval = '30 seconds'

    const harnessesInSrtNow = () => Object.keys(live.inSrt?.binaries ?? {})

    const projectPlatformsNow = () =>
      deploysOnly ? deployProjectPlatforms() : runnerProjectPlatforms(host.backends, harnessesInSrtNow())

    let accepted: readonly AcceptedDeploy[] = []

    /** Reads what its machine accepts now, none while the file cannot be trusted; gives the reason it cannot. */
    const readAcceptedDeploys = acceptedDeploys.pipe(
      Effect.match({
        onSuccess: (deploys): string | undefined => {
          accepted = deploys

          return undefined
        },
        onFailure: error => {
          accepted = []

          return error.message
        }
      }),
      Effect.tap(problem =>
        problem === undefined ? Effect.void : Effect.logWarning('runner_accepted_deploys_unread', problem)
      ),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path)
    )

    yield* readAcceptedDeploys

    let waysInVm: HarnessWaysIn = {}

    // The owner adds and removes a login while the Runner runs.
    const readWaysInVm = runnerWaysInVm({ dataDir: runnerDataDir, runnerId: input.runnerId, personal }).pipe(
      Effect.map(ways => void (waysInVm = ways)),
      Effect.provideService(FileSystem.FileSystem, fs)
    )

    yield* readWaysInVm

    let harnessKeys: HarnessProviders = {}

    // Its owner adds and removes keys, and moves its agents to another sandbox, while the Runner runs.
    const readHarnessKeys = Effect.suspend(() => harnessKeysIn(live.sandbox, homedir())).pipe(
      Effect.map(keys => void (harnessKeys = keys)),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path)
    )

    yield* readHarnessKeys

    const embeddingHttpClient = yield* Effect.provide(Effect.service(HttpClient.HttpClient), FetchHttpClient.layer)
    const embeddingConcurrency = yield* embeddingConcurrencyFromEnv
    const embeddingState = makeEmbeddingLaneState({ httpClient: embeddingHttpClient })
    let embedders: readonly RunnerEmbedderReport[] | undefined

    let harnessModels: readonly RunnerHarnessModelReport[] | undefined

    const readEmbedders = detectEmbeddersWithEntries().pipe(
      Effect.tap(({ errors }) =>
        Effect.forEach(errors, message => Effect.logWarning('runner_embedder_config_rejected', message), {
          discard: true
        })
      ),
      Effect.map(({ configured, entries }) => {
        embedders = configured ? embeddingState.updateFromDetection(entries) : undefined
      }),
      Effect.provideService(FileSystem.FileSystem, fs)
    )

    yield* readEmbedders

    let sshAgent: SshAgentState = 'not_set'

    const checkSshAgent = Effect.map(readSshAgent(sshAuthSock), state => void (sshAgent = state))

    yield* checkSshAgent

    let dockerBuild: DockerBuildSupport | undefined

    /** What has kept an image build from starting since its test build worked, as the last heartbeat found it. */
    let imageBuildHeld: VmHold | undefined

    const dockerBuildNow = () =>
      imageBuildHeld === undefined ? dockerBuild : dockerBuildUnavailable(imageBuildHeld.reason)

    const buildArchitectureNow = () => {
      const builds = dockerBuildNow()

      return builds !== undefined && 'architecture' in builds ? builds.architecture : undefined
    }

    /** `buildArchitectureNow` as Kitman last heard it: it offers the builds that wait for one only from then on. */
    let heardBuildArchitecture: BuildArchitecture | undefined

    /** What keeps every agent from starting on this machine. */
    const noAgents = () => {
      if (noTerminals !== undefined) return noTerminals.message

      return personal &&
        !agentsInVms() &&
        (live.sandbox === 'srt' || live.sandbox === 'docker') &&
        !host.backends.includes(live.sandbox)
        ? live.sandboxProblem?.message
        : undefined
    }

    const harnessesNow = () => {
      const found = live.sandbox === 'srt' && live.inSrt !== undefined ? live.inSrt.detection : detected
      const missing = noAgents()

      return missing === undefined
        ? found
        : {
            harnesses: [],
            unavailable: [...found.unavailable, ...found.harnesses.map(harness => ({ harness, missing: [missing] }))]
          }
    }

    const capabilitiesNow = () => {
      const harnesses = harnessesNow()

      const builds = dockerBuildNow()

      const profile = {
        harnesses,
        reached,
        ...(builds === undefined ? undefined : { dockerBuild: builds }),
        fullAccess,
        sshAgent,
        // A deploy runs on the machine itself, whatever sandboxes it has.
        ...(deploysOnly ? undefined : { sandbox: hostNow('agents') }),
        ...(deploysOnly || accepted.length > 0 ? { acceptedDeploys: accepted } : undefined),
        shared: !personal,
        agentSandbox: live.sandbox,
        agentsInVm: agentsInVms(),
        ...(deploysOnly ? undefined : { runSandboxes: runSandboxesNow() }),
        projectPlatforms: projectPlatformsNow(),
        ...(deploysOnly ? undefined : { waysInVm, harnessKeys }),
        harnessesInSrt: harnessesInSrtNow()
      }

      const advertised =
        repoBinding === undefined
          ? herdrRunnerCapabilities(profile)
          : herdrRunnerCapabilitiesForRepoBinding(repoBinding, profile)

      return {
        ...advertised,
        ...(!deploysOnly && worksInEnvironments()
          ? { environmentMemoryMib: mostEnvironmentMemoryMib(hostResources().totalMemoryBytes) }
          : undefined),
        ...(embedders === undefined ? undefined : { embedders: embeddingState.overlayReports(embedders) }),
        ...(harnessModels === undefined ? undefined : { harnessModels }),
        resourceLimits: { ...advertised.resourceLimits, ...reportedCapacity(poolsOf(live.settings)) }
      }
    }

    const ownerLogin = cliSessionChecker(input.apiUrl)

    // Only an agent on the host, so of a personal Runner, runs `kitman` with its owner's login.
    const checkOwnerLogin = Effect.suspend(() =>
      input.credential === undefined && live.sandbox === 'host' && !deploysOnly ? ownerLogin.check : Effect.void
    )

    yield* checkOwnerLogin

    const problemsNow = (): readonly RunnerProblemReport[] => {
      const agentProblem = sshAgentProblem(sshAgent)

      const machineProblems = [
        ...(outsideSlice === undefined ? [] : [outsideSlice]),
        ...(agentProblem === undefined ? [] : [agentProblem])
      ]

      if (deploysOnly) return machineProblems

      const uncontained = stepProcessesUncontained({ sandbox: live.sandbox, scoped: stepProcesses.scoped })

      return [
        ...coreProblems,
        ...(noTerminals === undefined ? [] : [noTerminals]),
        ...(uncontained === undefined ? [] : [uncontained]),
        ...machineProblems,
        ...joinedProblems(live.sandboxProblem, checksNow().problem),
        ...(live.vmProblem === undefined ? [] : [live.vmProblem]),
        ...(live.sandbox === 'host' && ownerLogin.expired() ? [cliSessionExpired] : [])
      ]
    }

    assertHerdrRunnerCapability(capabilitiesNow())

    const replica = yield* startupStep(
      'register the replica',
      '30 seconds',
      stopOnRefusal(
        controlPlane.client.registerRunnerReplica(input.runnerId, {
          name: `replica-${createId()}`,
          capacity: reportedCapacity(poolsOf(live.settings)),
          telemetry: { activeWorkUnits: 0 }
        })
      )
    )

    // Kitman refuses claims past the replica's capacity, so a raised concurrency applies once the replica has sent it.
    let replicaCapacity = poolsOf(live.settings)

    currentPools = () => {
      const wanted = poolsOf(live.settings)

      return {
        io: Math.min(wanted.io, replicaCapacity.io),
        compute: Math.min(wanted.compute, replicaCapacity.compute)
      }
    }

    const verificationSystemdScope = { scoped: stepProcesses.scoped, runnerId: input.runnerId }
    const readPressure = (yield* RunnerHostPressureReader) ?? (runnerId => readHostPressureSample({ runnerId }))

    const pressureMonitor = makeHostPressureMonitor({
      readSample: () => readPressure(input.runnerId)
    })

    const othersMeter = yield* makeOthersMeter({
      readSample: () => readPressure(input.runnerId),
      machineCores: () => machineSize().machineCores
    })

    let othersUse: OthersUse = { memoryBytes: undefined, cores: undefined }
    const measureOthers = Effect.map(othersMeter.measure, measured => void (othersUse = measured))

    // A control plane from before a setting refuses a heartbeat that reports it.
    const reportedTo = ({ settings: kept }: Runner) => ({
      room: kept !== undefined && keepsSetting(kept, 'memoryGib'),
      environmentDisk: kept !== undefined && keepsSetting(kept, 'environmentDiskGib')
    })

    let reports = reportedTo(runner)

    const uid = process.getuid?.()
    const gid = process.getgid?.()

    const docker =
      host.backends.includes('docker') && settings.dockerImage !== null
        ? {
            containers: yield* dockerContainerRunnerIn(inSlice),
            image: settings.dockerImage,
            ...(uid === undefined || gid === undefined ? undefined : { user: `${uid}:${gid}` })
          }
        : undefined

    let priority: AppliedPriority | undefined

    /** Gives its slice the Priority its settings say, again after a failure, so a fixed machine applies it. */
    const applyPriority = Effect.suspend(() => {
      const wanted = live.settings.priority

      if (priority?.priority === wanted && priority.notApplied === undefined) return Effect.void

      return machine
        .applyPriority(input.runnerId, wanted, {
          scoped: stepProcesses.scoped,
          ...(priority?.priority === undefined ? undefined : { inEffect: priority.priority })
        })
        .pipe(
          Effect.tap(applied =>
            applied.notApplied !== undefined && applied.notApplied !== priority?.notApplied
              ? Effect.logWarning('runner_priority_not_applied', { wanted, reason: applied.notApplied })
              : Effect.void
          ),
          Effect.flatMap(applied => Effect.sync(() => (priority = applied)))
        )
    })

    /** The disk its Environments may take; none without an Engine, which has no Environments. */
    const appliedEnvironmentDisk = () => {
      const environmentDiskGib = environmentDisk?.budgetGib(live.settings.environmentDiskGib)

      return reports.environmentDisk && environmentDiskGib !== undefined ? { environmentDiskGib } : undefined
    }

    /** The settings it applies now; images apply when it starts. */
    const appliedSettings = (): RunnerAppliedSettingsReport => ({
      ...reportedCapacity(currentPools()),
      ...(reports.room ? runnerRoom(live.settings, machineSize(), othersUse) : undefined),
      ...appliedEnvironmentDisk(),
      ...(priority === undefined
        ? undefined
        : {
            ...(priority.priority === undefined ? undefined : { priority: priority.priority }),
            ...(priority.notApplied === undefined ? undefined : { priorityNotApplied: priority.notApplied })
          }),
      ...(slicePlacement === 'outside_service' ? { outsideSlice: true } : undefined),
      containersOutsideSlice: [
        { replicaId: replica.id, replicaName: replica.name, outside: [...containers.outsideSlice()] }
      ],
      sandbox: agentsInVms() ? 'vm' : live.sandbox,
      ...(live.settings.checkSandbox === null ? undefined : { checkSandbox: checksNow().sandbox }),
      dockerImage: settings.dockerImage,
      checkHosts: live.settings.checkHosts,
      checkDockerImage: settings.checkDockerImage,
      checkRegistryImage: settings.checkRegistryImage,
      failedWorkspaceRetentionHours: live.settings.failedWorkspaceRetentionHours,
      fullAccessAllowed: hostSettings.fullAccessAllowed
    })

    const appliedSettingsReport = (programsInVm: NewerReports['programsInVm'] | undefined) =>
      keepsSettings
        ? { appliedSettings: { ...appliedSettings(), ...(programsInVm === undefined ? undefined : { programsInVm }) } }
        : undefined

    /** Heartbeats with the update its services wait to make and where its programs run, as far as Kitman takes them. */
    const heartbeatReporting = <A, E, R>(
      heartbeat: (reported: NewerReports) => Effect.Effect<A, E, R>,
      onOfferedMore: Effect.Effect<void>
    ) =>
      Effect.suspend(() => {
        const programsInVm = programsInVms()
        const buildArchitecture = buildArchitectureNow()
        const reports = { servicesUpdate: services?.report(), programsInVm: keepsSettings && programsInVm }

        return reportingNewer(reports, heartbeat).pipe(
          Effect.tap(() => {
            const offeredMore =
              heardProgramsInVms !== programsInVm ||
              (buildArchitecture !== undefined && heardBuildArchitecture !== buildArchitecture)

            heardProgramsInVms = programsInVm
            heardBuildArchitecture = buildArchitecture

            return offeredMore ? onOfferedMore : Effect.void
          })
        )
      })

    let verifyQueue: LocalVerificationQueueServer | undefined
    let environmentSnapshots: EnvironmentSnapshots | undefined

    const stepEnvironments: StepEnvironments | undefined =
      deploysOnly || runnerEngine === undefined || checkEnvironments === undefined || environments === undefined
        ? undefined
        : {
            engine: runnerEngine,
            files: environments.files,
            environments: checkEnvironments,
            certificate: runnerCertificate,
            harnesses: runnerHarnesses(
              runnerEngine,
              environments.files,
              Effect.sync(() => live.settings.previousHarnesses)
            ),
            budget: expectedMemoryMib =>
              Effect.sync(() =>
                stepEnvironmentBudget(stepBudget(), {
                  expectedMemoryMib,
                  machineMemoryBytes: hostResources().totalMemoryBytes
                })
              ),
            ...(environments.image === undefined ? undefined : { image: environments.image }),
            snapshots: owner =>
              environmentSnapshots === undefined ? undefined : stepOfferedSnapshots(environmentSnapshots, owner),
            ...(personal
              ? {
                  login: { directory: path.dirname(claudeLoginFile), file: path.basename(claudeLoginFile) },
                  codexLogin: { directory: path.dirname(codexLoginFile), file: path.basename(codexLoginFile) }
                }
              : undefined)
          }

    const root = herdrCoreAgentBackendLayer({
      sandboxBackends: stepEnvironments === undefined ? host.backends : [...host.backends, 'vm'],
      srtBinaries,
      ...(stepEnvironments === undefined ? undefined : { environments: stepEnvironments }),
      threadBudget: Effect.sync(() => agentThreadBudget(currentPools(), hostResources().cores)),
      verificationQueue: Effect.sync(() => verifyQueue),
      ...(docker === undefined ? undefined : { docker: { ...docker, runnerId: input.runnerId } })
    }).pipe(
      Layer.provide(Layer.succeed(HerdrCore, core)),
      Layer.provide(Layer.succeed(StepProcesses, stepProcesses)),
      Layer.provide(BunServices.layer)
    )

    /** By lease: a late answer may lease again a Work Unit that already runs under a newer one. */
    const activeWork = new Map<string, WorkUnit>()
    /** The memory each lease's work is expected to need, where its claim said so. */
    const expectedMemoryMib = new Map<string, number>()
    let claimsInFlight = 0
    let handOff: ((release: PreparedRelease) => Effect.Effect<void, HandoffFailed>) | undefined
    let releaseChannel = runner.releaseChannel
    let automaticUpdates = runner.automaticUpdates

    const updater = runnerUpdater({
      apiUrl: input.apiUrl,
      runnerId: input.runnerId,
      platform: process.platform,
      inFlight: Effect.sync(() => activeWork.size + claimsInFlight),
      steps: () => ({
        running: [...activeWork.values()].filter(work => work.kind !== 'orchestration').length,
        claims: claimsInFlight
      }),
      checksInFlight: Effect.sync(() => [...activeWork.values()].some(holdsUpdateDrain)),
      ...(version === undefined ? undefined : { version }),
      releaseChannel: () => releaseChannel,
      automaticUpdates: () => automaticUpdates,
      ...(siblings.handOff === undefined
        ? undefined
        : {
            handOff: release =>
              Effect.suspend(() => handOff?.(release) ?? Effect.fail(new HandoffFailed({ reason: 'it is starting' })))
          })
    })

    /** Keeps the update settings each heartbeat names, and remembers the channel for a start Kitman refuses. */
    const followUpdateSettings = (heartbeat: Runner) => {
      automaticUpdates = heartbeat.automaticUpdates

      if (heartbeat.releaseChannel === releaseChannel) return Effect.void
      releaseChannel = heartbeat.releaseChannel

      return rememberReleaseChannel(input.runnerId, releaseChannel).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path)
      )
    }

    return yield* Effect.gen(function* () {
      const agentBackend = yield* AgentBackend
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

      const harnessModelsCache = createHarnessModelsCache({
        harnesses: () => harnessesNow().harnesses,
        probe: harnesses =>
          probeHarnessModels(harnesses, {
            ...(live.sandbox === 'srt' && live.inSrt !== undefined ? { binaries: live.inSrt.binaries } : undefined)
          }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
        onUpdate: reports => void (harnessModels = reports)
      })

      const refreshHarnessModelsNow = deploysOnly
        ? Effect.void
        : harnessModelsCache.refreshNow.pipe(Effect.orElseSucceed(() => undefined))

      const readHarnessModels = deploysOnly
        ? Effect.void
        : harnessModelsCache.refreshIfStale.pipe(Effect.orElseSucceed(() => undefined))

      yield* applyPriority

      yield* refreshHarnessModelsNow

      yield* startupStep(
        'heartbeat',
        '30 seconds',
        stopOnRefusal(
          Effect.flatMap(
            Effect.tap(initialDiskProblems, () => measureOthers),
            disk =>
              heartbeatReporting(({ programsInVm }) => {
                const capabilities = capabilitiesNow()

                return controlPlane.client
                  .heartbeatRunner(input.runnerId, {
                    ...reported,
                    runnerReplicaId: replica.id,
                    problems: [...problemsNow(), ...disk],
                    capabilities,
                    labels: runner.labels,
                    ...appliedSettingsReport(programsInVm)
                  })
                  .pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        if (capabilities.embedders !== undefined) embeddingState.confirmReported(capabilities.embedders)
                      })
                    )
                  )
              }, Effect.void)
          ).pipe(
            Effect.tap(followUpdateSettings),
            Effect.andThen(
              controlPlane.client.heartbeatRunnerReplica(input.runnerId, replica.id, {
                healthStatus: 'healthy',
                drainState: diskLow ? 'draining' : 'accepting',
                capacity: reportedCapacity(poolsOf(live.settings)),
                telemetry: { activeWorkUnits: 0 }
              })
            ),
            Effect.tap(() => Effect.sync(() => (replicaCapacity = poolsOf(live.settings))))
          )
        )
      )

      return yield* Effect.scoped(
        Effect.gen(function* () {
          const rpc = yield* startupStep(
            'open the Runner RPC',
            '30 seconds',
            stopOnRefusal(
              openRunnerRpc({
                apiUrl: input.apiUrl,
                runnerId: input.runnerId,
                bearer: controlPlane.rpcBearer
              }).pipe(Effect.tap(opened => opened.settledRuns([])))
            )
          )

          yield* Deferred.succeed(sizeReports, rpc)

          /** What Kitman does not take now it is given again, at the latest a minute later. */
          const reportEnvironments =
            checkEnvironments === undefined
              ? Effect.void
              : checkEnvironments
                  .report(ends => rpc.reportEnvironments({ ends }))
                  .pipe(
                    Effect.timeout('2 seconds'),
                    Effect.catchCause(cause => Effect.logWarning('environment_ends_not_taken', cause))
                  )

          const environmentReports = yield* makeEnvironmentReports({
            directory: `${layout.environmentReports}/${input.runnerId}`,
            report: rpc.reportUnclaimedEnvironment,
            isAlone: aloneHere,
            wasNotRemoved: environment => checkEnvironments?.wasNotRemoved(environment) === true,
            running:
              runnerEngine === undefined
                ? Effect.succeed([])
                : Effect.map(runnerEngine.list({ runnerId: input.runnerId }), listed => listed.map(({ id }) => id))
          })

          const snapshots =
            environments === undefined
              ? undefined
              : yield* makeEnvironmentSnapshots({
                  directory: environments.files.snapshots,
                  isAlone: aloneHere,
                  hasRoom: () => environmentDisk?.report().hasRoom !== false,
                  ...(runnerEngine === undefined ? undefined : { engine: runnerEngine })
                })

          environmentSnapshots = snapshots
          yield* Effect.addFinalizer(() => Effect.sync(() => (environmentSnapshots = undefined)))

          // Only this process's own Environments are known to be in use here.
          if (checkEnvironments !== undefined)
            yield* Effect.suspend(() =>
              aloneHere()
                ? Effect.andThen(
                    checkEnvironments.sweep(rpc.workUnitHolds, rpc.settledRuns),
                    Effect.andThen(
                      programEnvironments?.removeLeftBundles ?? Effect.void,
                      runnerEngine === undefined || environments === undefined
                        ? Effect.void
                        : reconcileOpenPorts(runnerEngine, openPortsFile(environments.files.directory), input.runnerId)
                    )
                  )
                : Effect.void
            ).pipe(
              Effect.catchCause(cause => Effect.logWarning('check_environments_not_swept', cause)),
              Effect.andThen(forgetLeftPolicies),
              Effect.andThen(reportEnvironments),
              Effect.andThen(Effect.sleep(checkEnvironmentsSweepInterval)),
              Effect.forever,
              Effect.forkScoped
            )

          const signals = yield* makeReplicaSignals

          const room =
            runnerEngine === undefined
              ? undefined
              : yield* makeEnvironmentRoom({
                  engine: runnerEngine,
                  runnerId: input.runnerId,
                  readMemory: () => readPressure(input.runnerId).memory,
                  pressure: pressureMonitor.current,
                  expectedSize: rpc.expectedSize,
                  claimAgain: signals.push(WorkAvailable.make({})),
                  ...(checkEnvironments === undefined ? undefined : { pauseIdle: checkEnvironments.pauseNextIdle }),
                  ...(programEnvironments === undefined ? undefined : { withdrawSpare: programEnvironments.withdraw })
                })

          environmentRoom = room
          yield* Effect.addFinalizer(() => Effect.sync(() => (environmentRoom = undefined)))

          const networkHosts = makeNetworkHostWatch(rpcNetworkHosts(rpc))
          const heartbeat = networkHosts.heartbeating(rpc.heartbeat)

          const throttle = () => hostThrottle(pressureMonitor.current(), currentPools().compute)

          const permits = computePermits(
            Effect.sync(() => currentPools().compute),
            {
              paused: Effect.sync(() => throttle().holdsWork),
              throttle: Effect.sync(() => throttle().computeConcurrency),
              older: siblings.older
            }
          )

          const held = Effect.map(permits.held, (compute): WorkerHeld => {
            const ofClass = (accepts: (resourceClass: ResourceClass) => boolean) =>
              activeInSlots().filter(work => accepts(resourceClassOf(work))).length

            return {
              io: ofClass(resourceClass => resourcePool(resourceClass) === 'io'),
              compute,
              exclusive: ofClass(resourceClass => resourceClass === 'exclusive'),
              activeRunIds: [...new Set([...activeWork.values()].map(work => work.runId))].toSorted(),
              activeAttemptIds: [...activeWork.values()].map(work => work.id).toSorted()
            }
          })

          if (siblings.handOff !== undefined) {
            const startBeside = siblings.handOff

            handOff = release =>
              Effect.gen(function* () {
                handingOff = true

                while (services?.switching() === true) yield* Effect.sleep('1 second')
                yield* startBeside(release)

                // An open claim can still bring work, which the new worker must count before it claims.
                while (claimsInFlight > 0) yield* Effect.sleep('100 millis')
                yield* siblings.settled(permits, held)
              }).pipe(Effect.onError(() => Effect.sync(() => (handingOff = false))))
          }

          yield* Effect.suspend(() =>
            Effect.sleep(pressureMonitor.current().paused ? '1500 millis' : '5 seconds')
          ).pipe(
            Effect.andThen(pressureMonitor.refresh),
            Effect.flatMap(({ previous, current }) =>
              throttleEased(
                hostThrottle(previous, currentPools().compute),
                hostThrottle(current, currentPools().compute)
              )
                ? Effect.andThen(permits.notify, signals.push(WorkAvailable.make({})))
                : Effect.void
            ),
            Effect.forever,
            Effect.forkScoped
          )

          // Every bundle comes from Kitman by digest, so any Runner runs any Run's Loop.
          const bundles = yield* kitmanBundles({
            fetch: digest => rpc.bundle(digest).pipe(Effect.map(found => found.bundle)),
            cacheDir: bundleCache
          })

          const ownCheckouts = runCheckouts(layout.root, rpcRunnerCredentials(rpc))

          // One worker at a time removes what settled Runs left: the one that claims, which knows of its siblings' Runs.
          const checkouts: typeof ownCheckouts = {
            ...ownCheckouts,
            held: Effect.suspend(() => (siblings.claims() ? ownCheckouts.held : Effect.succeed([]))),
            drop: runId => Effect.suspend(() => (siblings.claims() ? ownCheckouts.drop(runId) : Effect.void))
          }

          if (!siblings.beside) {
            yield* checkouts.clearScratch
            yield* Effect.ignore(checkouts.warmBases.pruneStale())
            yield* Effect.ignore(pruneLoopBundles({ cacheDir: bundleCache }))
            yield* Effect.ignore(
              prunePackageCache({ cacheDir: layout.cache, maxBytes: cacheMaxBytes, isIdle: () => true })
            )
            yield* Effect.ignore(
              pruneUnusedDockerImages({
                keepImages: [settings.dockerImage, settings.checkDockerImage, settings.checkRegistryImage],
                isIdle: () => true
              })
            )
          }

          // Kitman refuses a Run in a repository no Runner it could go to reaches; heartbeats carry what this one does.
          yield* controlPlane.client.listRepoBindings(runner.workspaceId).pipe(
            Effect.flatMap(({ items }) =>
              Effect.forEach(
                items.filter(
                  binding =>
                    binding.status === 'active' &&
                    (teamId === undefined || binding.teamId === teamId) &&
                    // Kitman refuses, and audits, a probe of a repository the Runner does not serve.
                    servesRepository(teamReach, binding.teamId)
                ),
                repoBinding => Effect.map(checkouts.reaches(repoBinding), reachable => ({ repoBinding, reachable })),
                { concurrency: 4 }
              )
            ),
            Effect.tap(probed => Effect.sync(() => (reached = probed))),
            Effect.catch(error => Effect.logWarning('runner_repository_probe_failed', error.message)),
            // A repository it could not reach is probed again soon, so Start stops refusing it once it is fixed.
            Effect.flatMap(() =>
              Effect.sleep(reached.some(probe => !probe.reachable) ? repositoryRetryInterval : repositoryProbeInterval)
            ),
            Effect.forever,
            Effect.forkScoped
          )

          if (sshAgent !== 'not_set')
            yield* Effect.sleep(sshAgentInterval).pipe(Effect.andThen(checkSshAgent), Effect.forever, Effect.forkScoped)

          yield* Effect.suspend(() =>
            Effect.sleep(ownerLogin.expired() ? ownerLoginRetryInterval : ownerLoginInterval)
          ).pipe(Effect.andThen(checkOwnerLogin), Effect.forever, Effect.forkScoped)

          const platform = yield* Effect.context<
            FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
          >()

          const updated = yield* Deferred.make<never, RunnerUpdated | RunnerStopped | RunnerDrained>()
          const scope = yield* Effect.scope

          const runningWork = new Map<string, RunningWork>()

          yield* startLocalVerificationQueueServer({
            permits,
            scope,
            holdsComputeSlot: attemptId => {
              const running = runningWork.get(attemptId)

              return running !== undefined && resourcePool(running.resourceClass) === 'compute'
            },
            pausedReason: () => pressureMonitor.current().summary,
            execute: defaultLocalVerificationExecutor({
              platform: effect => effect.pipe(Effect.provideContext(platform)),
              postgres: dockerCheckPostgres(input.runnerId, replica.id, { ...inSlice, sweepAbandonedOnStart: false }),
              budget: currentVerificationBudget,
              systemdScope: verificationSystemdScope,
              hostDocker,
              processes: workProcesses,
              sandbox: projectPlatform => {
                const active = checkSandbox(projectPlatform)

                return active === undefined
                  ? undefined
                  : { ...active, apiUrl: input.apiUrl, hosts: live.settings.checkHosts }
              }
            })
          }).pipe(
            Effect.tap(started =>
              Effect.andThen(
                Effect.sync(() => (verifyQueue = started)),
                Effect.addFinalizer(() => Effect.sync(() => (verifyQueue = undefined)))
              )
            ),
            Effect.catch(error =>
              Effect.as(Effect.logWarning('runner_local_verify_queue_failed', error.message), undefined)
            )
          )

          // It must not wait for the update, which waits for the replica's work.
          const startUpdate = (
            update: Effect.Effect<
              void,
              RunnerUpdated,
              FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
            >
          ) =>
            update.pipe(
              Effect.catch(error =>
                Effect.andThen(restartOntoUpdate(input.runnerId, siblings.servicePid), Deferred.fail(updated, error))
              ),
              Effect.provideContext(platform),
              Effect.forkIn(scope),
              Effect.asVoid
            )

          // Kitman gives this Runner no more work until it runs the release Kitman serves.
          const refusedForProtocol = container
            ? updater.stopWhenDrained(new RunnerStopped({ problem: updateRequired })).pipe(
                Effect.catch(stopped => Deferred.fail(updated, stopped)),
                Effect.forkIn(scope),
                Effect.asVoid
              )
            : startUpdate(updater.updateRequired)

          const onProtocolRefusal = (error: Error) =>
            refusedForClientProtocol(error) ? refusedForProtocol : Effect.void

          const activeRunCounts = new Map<string, number>()
          const activeRunIds = () => new Set([...activeRunCounts.keys(), ...siblings.drainingRunIds()])
          const isRunnerIdle = () => runningWork.size === 0 && siblings.alone()

          const configuredDockerImages = () => [
            live.settings.dockerImage,
            live.settings.checkDockerImage,
            live.settings.checkRegistryImage
          ]

          const reclaimUnderDiskPressure = Effect.gen(function* () {
            const baseEvicted = (yield* checkouts.warmBases.evictOldest).evicted
            const bundlesPruned = (yield* pruneLoopBundles({ cacheDir: bundleCache })).removed > 0

            const cachePruned = (yield* prunePackageCache({
              cacheDir: layout.cache,
              maxBytes: Math.floor(cacheMaxBytes * 0.5),
              targetBytes: Math.floor(cacheMaxBytes * 0.25),
              isIdle: isRunnerIdle
            })).pruned

            const imagesPruned = (yield* pruneUnusedDockerImages({
              keepImages: configuredDockerImages(),
              isIdle: isRunnerIdle,
              forceWhenBusy: true
            })).pruned

            return baseEvicted || bundlesPruned || cachePruned || imagesPruned
          }).pipe(
            Effect.orElseSucceed(() => false),
            Effect.provideContext(platform)
          )

          const retention = workspaceRetention({
            drop: runId => checkouts.drop(runId).pipe(Effect.provideContext(platform))
          })

          const diskProblems = Effect.suspend(() =>
            retention
              .checkDiskSpace({
                measure: hostDisks,
                concurrency: currentPools().compute,
                activeRunIds: activeRunIds(),
                reclaim: reclaimUnderDiskPressure
              })
              .pipe(
                Effect.tap(assessed =>
                  Effect.suspend(() => {
                    const wasLow = diskLow
                    diskLow = assessed.tier === 'disk_low'

                    return wasLow && !diskLow ? signals.push(WorkAvailable.make({})) : Effect.void
                  })
                ),
                Effect.map(assessed => (assessed.problem === undefined ? [] : [assessed.problem]))
              )
          )

          // Periodic idle maintenance: prune stale warm bases, LRU-prune bundle cache, cap package caches, and prune unused Docker images.
          yield* Effect.gen(function* () {
            if (!isRunnerIdle()) return
            yield* Effect.ignore(checkouts.warmBases.pruneStale())
            yield* Effect.ignore(pruneLoopBundles({ cacheDir: bundleCache }))
            yield* Effect.ignore(
              prunePackageCache({ cacheDir: layout.cache, maxBytes: cacheMaxBytes, isIdle: isRunnerIdle })
            )
            yield* Effect.ignore(
              pruneUnusedDockerImages({ keepImages: configuredDockerImages(), isIdle: isRunnerIdle })
            )
          }).pipe(Effect.delay('30 minutes'), Effect.forever, Effect.forkScoped)

          if (pausable !== undefined && environments !== undefined) {
            const { files } = environments

            const versionInUse = engineVersionInUse(input.runnerId).pipe(
              Effect.orElseSucceed(() => undefined),
              Effect.provideContext(platform)
            )

            environmentDisk = yield* makeEnvironmentDisk({
              files,
              engine: pausable,
              host: yield* environmentDiskHost({
                files,
                version: versionInUse,
                // The disk its data is on, until the Engine's own directory is there.
                space: Effect.map(measureDiskSpace([files.directory, runnerDataDir]), disks => {
                  const disk = disks.find(({ paths }) => paths.includes(files.directory)) ?? disks[0]

                  return disk === undefined ? undefined : { ...disk, paths: [files.directory] }
                })
              }),
              settings: () => ({
                environmentDiskGib: live.settings.environmentDiskGib,
                concurrency: currentPools().compute
              }),
              mayDelete: () => aloneHere() && services?.switching() !== true,
              versionInUse,
              withheldSpare,
              ...(checkEnvironments === undefined
                ? undefined
                : {
                    paused: {
                      pausedAt: checkEnvironments.pausedAt,
                      remove: checkEnvironments.removePaused
                    }
                  })
            })
          }

          let environmentDiskFull = false

          /** Makes room on the disk of its Environments, and has it claim their work again once there is some. */
          const checkEnvironmentDisk = Effect.gen(function* () {
            if (environmentDisk === undefined) return
            yield* environmentDisk.check
            const wasFull = environmentDiskFull
            environmentDiskFull = environmentDiskProblem() !== undefined

            if (wasFull && !environmentDiskFull) yield* signals.push(WorkAvailable.make({}))
          })

          // Evaluate disk space before claiming starts so a low-disk Runner evicts retained workspaces or pauses immediately.
          yield* checkEnvironmentDisk
          yield* diskProblems

          // Pushed signals replace polling; each (re)connect starts with a recheck for missed work.
          yield* listenForSignals({
            rpc,
            runnerReplicaId: replica.id,
            signals,
            networkHosts,
            checkouts,
            retention,
            failedWorkspaceRetentionHours: () => live.settings.failedWorkspaceRetentionHours,
            activeRunIds,
            sweepEvery: '5 minutes',
            reconnectAfter: '2 seconds',
            update: (version, options) =>
              container
                ? options.requested
                  ? updater.drainAndStop(version, new RunnerDrained({ version })).pipe(
                      Effect.catch(drained => Deferred.fail(updated, drained)),
                      Effect.forkIn(scope),
                      Effect.asVoid
                    )
                  : updater.cannotUpdate(version)
                : startUpdate(updater.update(version, options))
          }).pipe(Effect.forkScoped)

          // Where a shared Runner runs what it does not run in vm: in docker or srt.
          const sharedSandbox = personal
            ? undefined
            : {
                runner: runnerState,
                ...(docker !== undefined
                  ? { backend: 'docker' as const, docker, runnerId: input.runnerId }
                  : { backend: host.backends.includes('srt') ? ('srt' as const) : undefined })
              }

          /** Where what cannot run in `vm` runs, as does everything without it. */
          const checkSandbox = (projectPlatform: ProjectPlatform | undefined) => {
            if (deploysOnly) return undefined

            if (alwaysInSrt(projectPlatform)) return { runner: runnerState, backend: 'srt' as const }

            const { sandbox: checks } = checksNow(true)

            // With no backend a check is refused, rather than run where its settings do not say.
            if (checks === 'vm') return { runner: runnerState, backend: undefined }

            if (!personal)
              return checks === 'srt' && host.backends.includes('srt')
                ? { runner: runnerState, backend: 'srt' as const }
                : sharedSandbox

            // Its owner chose a sandbox it cannot start, which is not leave to run checks on the host.
            if (checks === 'docker' && docker === undefined) return { runner: runnerState, backend: undefined }

            const personalChecks = personalCheckBackend(checks, docker !== undefined)

            if (personalChecks === 'docker' && docker !== undefined)
              return { runner: runnerState, backend: 'docker' as const, docker, runnerId: input.runnerId }

            return personalChecks === 'srt' ? { runner: runnerState, backend: 'srt' as const } : undefined
          }

          const checkReach = () => ({ apiUrl: input.apiUrl, hosts: live.settings.checkHosts })

          /** Where checks and commands run outside Environments. */
          const checksOutsideVm = (projectPlatform: ProjectPlatform | undefined) => {
            const sandbox = checkSandbox(projectPlatform)

            return sandbox === undefined ? undefined : { ...sandbox, ...checkReach() }
          }

          /** The Environments for checks and commands, whether or not its settings run them there; none without `vm`. */
          const checkVm = (projectPlatform: ProjectPlatform | undefined) =>
            deploysOnly ||
            alwaysInSrt(projectPlatform) ||
            runnerEngine === undefined ||
            checkEnvironments === undefined ||
            environments === undefined
              ? undefined
              : {
                  backend: 'vm' as const,
                  ...checkReach(),
                  engine: runnerEngine,
                  files: environments.files,
                  runnerId: input.runnerId,
                  environments: checkEnvironments,
                  certificate: runnerCertificate,
                  ...(snapshots === undefined ? undefined : { snapshots }),
                  ...(room === undefined ? undefined : { room }),
                  reports: environmentReports,
                  otherwise: checksOutsideVm(projectPlatform)
                }

          /** Where checks, commands, measures and `after-merge` run. */
          const checkSandboxOrVm = (projectPlatform: ProjectPlatform | undefined, runSandbox?: RunSandbox) => {
            const inVm = runSandbox === undefined ? checksNow().sandbox === 'vm' : runSandbox === 'vm'
            const vm = inVm ? checkVm(projectPlatform) : undefined

            // The checks of a Run started in `vm` are refused rather than run elsewhere.
            if (vm === undefined && runSandbox === 'vm' && !alwaysInSrt(projectPlatform))
              return { runner: runnerState, backend: undefined, ...checkReach() }

            return vm ?? checksOutsideVm(projectPlatform)
          }

          /** Looked at apart from `live.vmProblem`, which holds KVM and Egress only where the settings use `vm`. */
          const imageBuildHold = Effect.gen(function* () {
            // Egress may not answer until its switch ends.
            if (services?.claiming() === false)
              return { reason: "this Runner's Engine or Egress is being updated.", passes: true }
            const problem = yield* vmHost.heartbeat(true)

            if (problem !== undefined) return { reason: problem.message, passes: problem.code === 'egress_down' }
            const full = environmentDisk?.report().problem

            return full === undefined ? undefined : { reason: full.message, passes: true }
          })

          /** Where a `build` with `platforms` runs, whatever its settings say of checks. */
          const imageBuilds = (projectPlatform: ProjectPlatform | undefined) =>
            Effect.gen(function* () {
              const vm = environments?.imageMissing === undefined ? checkVm(projectPlatform) : undefined

              if (vm === undefined) return undefined
              const noVmNow = yield* noVmForImageBuild(imageBuildHold)

              return noVmNow === undefined ? vm : { noVmNow }
            })

          /** Tries a Docker build until one works; what keeps it from trying is why it reports none meanwhile. */
          const tryDockerBuild = Effect.gen(function* () {
            if (deploysOnly || runnerEngine === undefined || environments === undefined) return

            if (environments.image === undefined) {
              dockerBuild = dockerBuildUnavailable(environments.imageMissing)

              return
            }

            const probe = yield* RunnerDockerBuildProbe

            while (true) {
              const held = yield* imageBuildHold

              dockerBuild =
                held === undefined
                  ? yield* probe({
                      engine: runnerEngine,
                      runnerId: input.runnerId,
                      image: environments.image,
                      processor: process.arch
                    })
                  : dockerBuildUnavailable(held.reason)

              if ('architecture' in dockerBuild) return
              yield* Effect.logWarning('runner_docker_build_unavailable', dockerBuild.unavailable)
              yield* Effect.sleep(held?.passes === true ? '1 minute' : '15 minutes')
            }
          })

          /** Has Kitman offer the builds it could not start now to other Runners, until it can again. */
          const refreshImageBuildHeld = Effect.gen(function* () {
            if (dockerBuild === undefined || 'unavailable' in dockerBuild) return
            imageBuildHeld = yield* imageBuildHold
          })

          // Making an Environment outlasts the start of a Runner, which reports what it finds with its next heartbeat.
          yield* Effect.forkScoped(tryDockerBuild)

          let preparingSrt = false

          /**
           * Applies the settings a heartbeat read: concurrency and Priority at once, the sandbox for the Steps it starts
           * next.
           */
          const applySettings = (next: RunnerSettings | undefined): Effect.Effect<void> =>
            Effect.gen(function* () {
              if (next === undefined) return
              // An older control plane leaves out the settings it does not keep.
              live.settings = { ...defaultRunnerSettings(personal), ...next }
              yield* applyPriority.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))

              if (deploysOnly) return

              const wanted = otherSandbox(live.settings, live.vmProblem, live.sandbox)

              if (wanted.sandbox === live.sandbox) {
                live.sandboxProblem = wanted.problem

                return
              }

              const isRunnable =
                wanted.sandbox === 'vm' ? agentsInVms() : host.backends.some(backend => backend === wanted.sandbox)

              if (wanted.sandbox !== 'host' && !isRunnable) {
                live.sandboxProblem = wanted.problem

                return
              }

              // Starting each Harness in srt outlasts a heartbeat, so the heartbeat after it switches.
              if (wanted.sandbox === 'srt' && live.inSrt === undefined) {
                if (preparingSrt) return
                preparingSrt = true

                return yield* harnessesInSrt({ detection: detected, runner: runnerState }).pipe(
                  Effect.flatMap(prepared =>
                    Effect.sync(() => {
                      Object.assign(srtBinaries, prepared.binaries)
                      live.inSrt = prepared
                    })
                  ),
                  Effect.catchCause(cause => Effect.logWarning('runner_srt_switch_failed', Cause.pretty(cause))),
                  Effect.ensuring(Effect.sync(() => (preparingSrt = false))),
                  Effect.provideContext(platform),
                  Effect.forkIn(scope),
                  Effect.asVoid
                )
              }

              live.sandbox = wanted.sandbox
              live.sandboxProblem = wanted.problem
              yield* Console.error(`Runner: its settings run new Steps in ${wanted.sandbox} now`)
            })

          const settingsWaitForVms = () => checksWaitForVms() || programsWaitForVms() || agentsWaitForVms()

          const foundVmProblem = (found: RunnerProblemReport | undefined, tested = vmTest) =>
            Effect.gen(function* () {
              const settingsWaited = settingsWaitForVms()
              const vmRunsWaited = vmRunsWait()
              const inSettings = usesVm(live.settings) ? found : undefined
              const changed = inSettings?.message !== live.vmProblem?.message || tested !== vmTest
              const egressReturned = vmHeld?.code === 'egress_down' && found?.code !== 'egress_down'
              vmHeld = found
              live.vmProblem = inSettings
              vmTest = tested

              if (changed) yield* applySettings(live.settings)

              if (egressReturned) {
                policiesMayBeLeft = true
                yield* Effect.forkIn(forgetLeftPolicies, scope)
              }

              if ((settingsWaited && !settingsWaitForVms()) || (vmRunsWaited && !vmRunsWait()))
                yield* Effect.andThen(
                  signals.push(WorkAvailable.make({})),
                  programEnvironments?.lookAgain ?? Effect.void
                )
            })

          let tryingVm = false

          // Starting a VM outlasts a heartbeat.
          const tryVm = Effect.suspend(() => {
            if (tryingVm || deploysOnly || runnerEngine === undefined) return Effect.void
            tryingVm = true

            return checkVms(true).pipe(
              Effect.flatMap(problem => foundVmProblem(problem, vmTestAfter(problem))),
              Effect.ensuring(Effect.sync(() => (tryingVm = false))),
              Effect.forkIn(scope),
              Effect.asVoid
            )
          })

          /** Looks at KVM and Egress again, and at where work runs when what it finds changed. */
          const refreshVmProblem = Effect.gen(function* () {
            // Egress may not answer until its switch ends, after which this looks again.
            if (services?.switching() === true) return
            const found = yield* vmHost.heartbeat(usesVm(live.settings) || runnerEngine !== undefined)
            yield* foundVmProblem(found)

            if (found === undefined && vmTest !== 'passed') yield* tryVm
          })

          // With `vm` in its settings, it tried one as it started.
          if (vmTest === 'none' && !usesVm(settings)) yield* tryVm

          /** Tries a VM on the services it runs now, before it claims checks again. */
          const servicesSwitched = Effect.gen(function* () {
            vmTest = 'owed'
            yield* tryVm

            yield* signals.push(WorkAvailable.make({}))
          })

          if (services !== undefined)
            yield* serviceUpdates(input.runnerId).pipe(
              Effect.flatMap(updates => services.update(updates, servicesSwitched)),
              Effect.catchCause(cause => Effect.logWarning('runner_services_not_updated', cause)),
              Effect.provideContext(platform),
              Effect.forkScoped
            )

          const agentSandboxes = (runSandbox: RunSandbox | undefined) => {
            switch (runSandbox) {
              case 'vm':
                return { inVm: agentsInVmRuns(), otherwise: 'vm' as const, vmHarnesses: waysInVm }
              case 'current':
                return { inVm: false, otherwise: live.sandbox, vmHarnesses: waysInVm }
              case undefined:
                return { inVm: agentsInVms(), otherwise: live.sandbox, vmHarnesses: waysInVm }
            }
          }

          /** What a Step that starts now runs in; undefined where this machine has nothing for it. */
          const sandboxNow = (work: AgentStepWorkUnit) =>
            stepSandbox(work, agentSandbox(work, agentSandboxes(work.runSandbox)))

          /** What becomes of a Step this machine has no sandbox for; undefined for one it can run, or that starts no agent. */
          const withoutSandbox = (work: AgentStepWorkUnit) => {
            if (sandboxNow(work) !== undefined || work.ranIn === 'vm' || work.finishedWork === true) return undefined
            const refusal = reservedSecretRefusal(Object.keys(work.secrets ?? {}))

            return refusal === undefined
              ? {
                  status: 'deferred' as const,
                  unstarted: true as const,
                  crashed: { reason: `This Runner has no sandbox for ${work.brief.harness} now.` }
                }
              : { status: 'failed' as const, failureSummary: refusal, harnessStarted: false as const }
          }

          const programSandbox = (work: KitWorkUnit): ProgramSandbox | undefined =>
            programEnvironments !== undefined && programsInVms()
              ? {
                  runner: runnerState,
                  backend: 'vm',
                  environments: programEnvironments,
                  memoryMib: Math.min(
                    expectedMemoryMib.get(work.lease.leaseId) ?? 0,
                    mostEnvironmentMemoryMib(hostResources().totalMemoryBytes)
                  )
                }
              : sharedSandbox

          const runKitProgram = (work: KitWorkUnit) => {
            const sandbox = programSandbox(work)

            const execution = programProcessExecutor({
              bundles,
              apiUrl: input.apiUrl,
              isSettled: unit =>
                Effect.map(heartbeat({ workUnitId: unit.id, lease: leaseOf(unit) }), ({ settled }) => settled),
              ...(sandbox === undefined ? undefined : { sandbox })
            })(work)

            return (
              sandbox?.backend === 'vm' || room === undefined
                ? execution
                : Effect.andThen(room.startsNone(work.id), execution)
            ).pipe(
              Effect.tap(outcome =>
                // When Egress or KVM is why, no claim takes a program again before it is back.
                sandbox?.backend === 'vm' && 'crashed' in outcome && outcome.crashed.hostCause === 'sandbox'
                  ? refreshVmProblem
                  : Effect.void
              )
            )
          }

          const agentLaunch = (brief: StepBrief, stepCredential: string) => ({
            brief,
            stepCredential,
            apiUrl: input.apiUrl,
            kitmanMcp: { command: 'kitman', args: ['mcp', 'run'] },
            preflight: (mcp: KitmanMcpLaunch) =>
              kitmanMcpPreflight(mcp).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
            // Setup archives come through the bundle RPC and cache, checked against their digests like bundles.
            setupArchive: (digest: string) => bundles.file(digest).pipe(Effect.flatMap(file => fs.readFileString(file)))
          })

          const heartbeatOf = (work: AgentStepWorkUnit) => {
            const secrets = Object.keys(work.secrets ?? {}).flatMap(name => {
              const version = work.secretDestinations?.[name]?.version

              return version === undefined ? [] : [{ name, version }]
            })

            return heartbeat({
              workUnitId: work.id,
              lease: leaseOf(work),
              ...(secrets.length === 0 ? undefined : { secrets })
            })
          }

          const storage = yield* Effect.provide(Effect.service(HttpClient.HttpClient), FetchHttpClient.layer)

          const spending = new Map<string, HarnessSpend>()

          const surfaces = {
            rootDir: layout.root,
            approvedSurface: rpcApprovedSurface(rpc),
            prepareSecrets: rpcSurfacePrepareSecrets(rpc),
            postgres: dockerCheckPostgres(input.runnerId, replica.id, inSlice),
            processes: workProcesses
          }

          const runCapture = captureExecutor({
            surfaces,
            sandbox: () => live.sandbox,
            forgeAccess: rpcForgeAccess(rpc),
            checkBaseline: rpcCheckBaseline(rpc),
            approveBaseline: rpcApproveBaseline(rpc),
            cache: captureCache({ directory: layout.captures, maxBytes: captureCacheBytes }),
            runFiles: rpc,
            storage
          })

          const runAgentStep = agentStepExecutor({
            rootDir: layout.root,
            spending,
            sandbox: work => sandboxNow(work) ?? 'vm',
            ...(stepEnvironments === undefined
              ? undefined
              : {
                  parkedStep: attemptId => parkedStep(stepEnvironments, attemptId),
                  leftAtWork: stepEnvironments.environments.isLeftAtWork
                }),
            heartbeat: heartbeatOf,
            harnessStarted: (work, ranIn) =>
              Effect.asVoid(
                heartbeat({
                  workUnitId: work.id,
                  lease: leaseOf(work),
                  harnessStarted: true,
                  ranIn,
                  ...(ranIn === 'vm'
                    ? { wayIn: work.wayIn === 'subscription' ? ('subscription' as const) : ('api_key' as const) }
                    : undefined)
                })
              ),
            reportUsage: (work, usageReading) =>
              Effect.asVoid(
                heartbeat({
                  workUnitId: work.id,
                  lease: leaseOf(work),
                  usageReading
                })
              ),
            forgeAccess: rpcForgeAccess(rpc),
            repositoryAccess: rpcRunnerCredentials(rpc),
            checkpoints: rpcStepCheckpoints(rpc, signals, storage),
            askAboutRefusedPush: rpcAskAboutRefusedPush(rpc),
            transcripts: (work, entries) => rpc.appendTranscript({ workUnitId: work.id, entries }),
            runnerScope: scope,
            logins: runnerLoginTexts({ dataDir: runnerDataDir, runnerId: input.runnerId }),
            holdConstraints: rpcHoldConstraints(rpc),
            bringUpSurfaces: stepSurfaces(surfaces),
            get projectPlatforms() {
              return projectPlatformsNow()
            },
            harnessRunning: work => stepProcessesBase.attemptRunning(input.runnerId, work.id),
            watchCommands: (work, harnessDaemons, sandbox) =>
              stepProcessesBase.watchCommands(input.runnerId, work.id, {
                harnessDaemons,
                ...(docker !== undefined && sandbox === 'docker'
                  ? { inContainer: agentContainerProcesses(docker.containers, work.id) }
                  : undefined)
              }),
            runAfterMerge: (work, repositoryNetwork, worktree, command, args, setup) =>
              afterMergeRunner(
                checkSandboxOrVm(work.projectPlatform, work.runSandbox),
                computeThreadBudget(currentPools().compute, hostResources().cores),
                hostDocker,
                currentVerificationBudget(),
                verificationSystemdScope,
                workProcesses,
                networkHosts.follow,
                {
                  expectedMemoryMib: repoBindingId =>
                    room?.expectedMemoryMib({ kind: 'after_merge' }, repoBindingId) ?? Effect.undefined,
                  machineMemoryBytes: hostResources().totalMemoryBytes
                }
              )(work, repositoryNetwork, worktree, command, args, setup),
            runAgent: (work, worktree, session, steered, refused, launched, outOfMemory) =>
              Effect.flatMap(
                Effect.andThen(
                  openWorkspacePackageCache(layout.cache, work.workspaceId).pipe(
                    Effect.provideService(FileSystem.FileSystem, fs)
                  ),
                  Clock.currentTimeMillis
                ),
                now =>
                  agentBackend
                    .execute({
                      runnerId: input.runnerId,
                      sharedRunner: !personal,
                      resourceClass: work.resourceClass,
                      attempt: runnerStepAttemptFromAgentStep(work),
                      workspace: {
                        path: worktree,
                        ...(work.repoBinding?.pathPrefix === undefined
                          ? undefined
                          : { pathPrefix: work.repoBinding.pathPrefix }),
                        ...(work.repoBinding === undefined ? undefined : { repoBindingId: work.repoBinding.id }),
                        ...(work.expectsPostgres === true ? { expectsPostgres: true } : undefined)
                      },
                      launch: {
                        ...agentLaunch(work.brief, work.stepCredential),
                        session,
                        ...(work.secrets === undefined ? undefined : { secrets: work.secrets }),
                        ...(work.secretDestinations === undefined
                          ? undefined
                          : { secretDestinations: work.secretDestinations }),
                        ...(work.policies === undefined ? undefined : { policies: work.policies }),
                        ...(work.wayIn === undefined ? undefined : { wayIn: work.wayIn })
                      },
                      recordRefusal: refused,
                      recordOutOfMemory: outOfMemory,
                      expectedMemoryMib: expectedMemoryMib.get(work.lease.leaseId),
                      launched,
                      revokedSecrets: heartbeatOf(work).pipe(Effect.map(state => state.revokedSecrets ?? [])),
                      ...(work.projectPlatform === undefined ? undefined : { projectPlatform: work.projectPlatform }),
                      checkHosts: [
                        ...(work.repoBinding === undefined ? [] : [work.repoBinding.host]),
                        ...(work.hosts ?? [])
                      ],
                      // An Agent that requires docker was offered only because this Runner advertises it, or runs in srt.
                      sandbox: {
                        backend: session.sandbox,
                        policy: agentStepSandboxPolicy(work, input.apiUrl, runnerState, session.sandbox)
                      },
                      // A write Step's Output waits for its push; the agent is done either way.
                      settled: heartbeatOf(work).pipe(
                        Effect.map(state => state.settled || state.outputSubmitted === true)
                      ),
                      ...agentStepExecutionLimit(work, now),
                      outOfTime: heartbeatOf(work).pipe(Effect.map(agentStepOutOfTime)),
                      steering: {
                        ...signals.steers(work.id),
                        report: (note, delivered) =>
                          Effect.andThen(
                            delivered ? steered(note) : Effect.void,
                            rpc
                              .reportSteer({ workUnitId: work.id, messageId: note.messageId, delivered })
                              .pipe(
                                Effect.catch(error => Effect.logWarning('runner_steer_report_failed', error.message))
                              )
                          )
                      }
                    })
                    .pipe(
                      Effect.flatMap(outcome =>
                        agentStepRan(outcome, {
                          sandbox: session.sandbox,
                          lacksLoginSecret: lacksLoginSecret(work.brief.harness, work.secrets)
                        })
                      ),
                      // A refusal holds no Harness: it says nothing about whether the Harness can run.
                      Effect.catchTag('AgentBackendRefusal', refusal =>
                        Effect.succeed({
                          status: 'failed' as const,
                          summary: refusal.summary,
                          ...hostCauseOfReason(refusal.reason)
                        })
                      )
                    )
              )
          })

          const removeOrphanedCheckPostgres = Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis
            const { items } = yield* controlPlane.client.listRunnerReplicas(input.runnerId)

            const live = liveReplicaIds(items, replica.id, now)

            yield* removeCheckPostgres(input.runnerId, live)
            yield* removeCheckDocker(input.runnerId, live)
          }).pipe(
            // A Replica that cannot tell which others are live removes none of their databases.
            Effect.ignore
          )

          yield* Effect.forkScoped(removeLeftJobVolumesEvery(leftJobVolumesSweepInterval))
          yield* Effect.forkScoped(removeAbandonedCheckPostgresEvery(checkPostgresSweepInterval))
          yield* removeOrphanedCheckPostgres
          // A Replica that crashed and restarted at once still looks live at start, so sweep again once it is stale.
          yield* removeOrphanedCheckPostgres.pipe(
            Effect.delay(checkPostgresSweepInterval),
            Effect.forever,
            Effect.forkScoped
          )
          yield* containers.refresh.pipe(Effect.delay('1 minute'), Effect.forever, Effect.forkScoped)

          const checkDocker =
            settings.checkDockerImage === null || settings.checkRegistryImage === null
              ? undefined
              : dockerCheckDaemon({
                  runnerId: input.runnerId,
                  replicaId: replica.id,
                  image: settings.checkDockerImage,
                  registryImage: settings.checkRegistryImage,
                  ...inSlice
                })

          const machine = hostMachine()

          const checksUnderWay = makeChecksUnderWay()
          const checkHistory = makeCheckHistory()

          const checksRunning = checksRunningOf(checksUnderWay, workUnitId =>
            stepProcessesBase.attemptRunning(input.runnerId, workUnitId)
          )

          const runVerification = (work: VerificationWorkUnit) => {
            const execution = verificationExecutor({
              disks: hostDisks,
              rootDir: layout.root,
              packageCacheDir: layout.cache,
              known: rpcKnownEvidence(rpc),
              resolveChecks: rpcResolveChecks(rpc),
              holdConstraints: rpcHoldConstraints(rpc),
              forgeAccess: rpcForgeAccess(rpc),
              holdRefusedPush: rpcHoldRefusedPush(rpc),
              commandRepositories: rpcCommandRepositories(rpc),
              imageBuilds,
              registryPush: rpcRegistryPush(rpc),
              runFiles: { client: rpc, storage },
              postgres: dockerCheckPostgres(input.runnerId, replica.id, { ...inSlice, sweepAbandonedOnStart: false }),
              ...(checkDocker === undefined ? undefined : { docker: checkDocker }),
              runsDeployScripts: personal || isNamedDeploy(work),
              threadBudget: computeThreadBudget(currentPools().compute, hostResources().cores),
              budget: currentVerificationBudget(),
              environmentBudget: environmentBudget(currentVerificationBudget(), {
                expectedMemoryMib: expectedMemoryMib.get(work.lease.leaseId),
                machineMemoryBytes: hostResources().totalMemoryBytes
              }),
              systemdScope: verificationSystemdScope,
              hostDocker,
              checksUnderWay,
              processes: workProcesses,
              checkHistory,
              revokedSecrets: (unit, secrets) =>
                heartbeat({
                  workUnitId: unit.id,
                  lease: leaseOf(unit),
                  ...leaseDuration(renewedLeaseSeconds(unit)),
                  secrets: [...secrets]
                }).pipe(Effect.map(state => state.revokedSecrets ?? [])),
              followHosts: networkHosts.follow,
              sandbox: projectPlatform => checkSandboxOrVm(projectPlatform, work.runSandbox),
              startsIn: (unit, ranIn) =>
                heartbeat({
                  workUnitId: unit.id,
                  lease: leaseOf(unit),
                  ...leaseDuration(renewedLeaseSeconds(unit)),
                  ranIn
                }).pipe(
                  Effect.catch(error => Effect.logWarning('runner_checks_sandbox_not_reported', error.message)),
                  Effect.asVoid
                ),
              projectPlatforms: projectPlatformsNow()
            })(work)

            const verified = withVerificationEnvironment(work, { machine, running: Effect.succeed(runningWork) })(
              execution
            )

            return runClaimedVerification(permits, work)(verified)
          }

          const claims = claimWatch(signals.generation)

          const isBeingRemoved = yield* watchRemoval(input.runnerId, () => activeWork.size)

          const claimHeld = (options?: Parameters<RunnerReplicaControl['claim']>[1]) =>
            holdsClaim(
              {
                claiming: updater.claiming() && !siblings.draining() && !isBeingRemoved(),
                diskLow,
                memorySaturated: pressureMonitor.current().memorySaturated
              },
              options
            )

          /** Only work for the slots starts in an Environment as it is claimed. */
          const mayStartEnvironment = ({ resolveOnly, deployOnly, unnamedDeployOnly }: ClaimOptions) =>
            resolveOnly !== true && deployOnly !== true && unnamedDeployOnly !== true

          if (programEnvironments !== undefined && room !== undefined)
            yield* Effect.forkScoped(
              programEnvironments.keepSpare({
                isWanted: () =>
                  programsInVms() &&
                  !vmsWait() &&
                  environmentDisk?.report().hasRoom !== false &&
                  aloneHere() &&
                  !claimHeld(),
                fits: room.fitsSpare
              })
            )

          const activeInSlots = () =>
            [...activeWork.values()].filter(work => runningKindOf(work) !== 'resolve' && !isDeployBesideSlots(work))

          const telemetryNow = () =>
            replicaTelemetry(activeWork.values(), verifyQueue?.queue.stepsHoldingPermits() ?? [])

          const drainingHeartbeat = Effect.suspend(() =>
            controlPlane.client.heartbeatRunnerReplica(input.runnerId, replica.id, {
              healthStatus: 'healthy',
              drainState: 'draining',
              capacity: {},
              telemetry: telemetryNow()
            })
          ).pipe(Effect.asVoid)

          const control = (capacitySlot: string): RunnerReplicaControl => {
            return {
              claim: (idempotencyKey, options) => {
                const claim = Effect.fnUntraced(function* (limit: { readonly freeMemoryMib?: number }) {
                  if (claimHeld(options)) return { answer: {}, sought: false }

                  claimsInFlight += 1

                  return yield* Effect.gen(function* () {
                    const carriesOn = yield* workToCarryOn
                    const withoutChecks = checksWaitForVms()
                    const withoutAgents = agentsWaitForVms()
                    const withoutVmRuns = vmRunsWait()
                    const withoutPrograms = programsWaitForVms() || programsInVms() !== heardProgramsInVms

                    const answer = yield* claims.watch(
                      options,
                      loggedClaim(
                        capacitySlot,
                        rpc.claim({
                          ...options,
                          ...limit,
                          ...(withoutChecks ? { withoutChecks: true } : undefined),
                          ...(withoutAgents ? { withoutAgents: true } : undefined),
                          ...(withoutPrograms ? { withoutPrograms: true } : undefined),
                          ...(withoutVmRuns ? { withoutVmRuns: true } : undefined),
                          ...(carriesOn === undefined
                            ? undefined
                            : { carriesOn: carriesOn.slice(0, MaxCarriedOnWorkUnits) }),
                          ...(input.teamId === undefined ? undefined : { teamId: input.teamId }),
                          runnerReplicaId: replica.id,
                          capacitySlot,
                          idempotencyKey: `${replica.id}:${idempotencyKey}`
                        })
                      )
                    )

                    if (answer.workUnit !== undefined) {
                      const { leaseId } = answer.workUnit.lease
                      activeWork.set(leaseId, answer.workUnit)

                      if (answer.expected !== undefined) expectedMemoryMib.set(leaseId, answer.expected.memoryMib)
                    }

                    // Kitman offers a Runner under host pressure no compute work.
                    return {
                      answer,
                      sought:
                        !withoutChecks &&
                        !withoutAgents &&
                        !withoutPrograms &&
                        !withoutVmRuns &&
                        !pressureMonitor.current().paused
                    }
                  }).pipe(Effect.ensuring(Effect.sync(() => (claimsInFlight -= 1))))
                })

                return (
                  room !== undefined && worksInEnvironments() && mayStartEnvironment(options)
                    ? room.claiming({ idempotencyKey, pool: options.pool, heldOnly: options.heldOnly }, claim)
                    : Effect.map(claim({}), ({ answer }) => answer)
                ).pipe(
                  Effect.tap(({ workUnit }) => (workUnit === undefined ? Effect.void : siblings.reportNow(held))),
                  Effect.tapError(onProtocolRefusal)
                )
              },
              finished: (_workUnitId, leaseId) =>
                Effect.andThen(
                  Effect.sync(() => {
                    activeWork.delete(leaseId)
                    expectedMemoryMib.delete(leaseId)
                  }),
                  room?.finished(leaseId) ?? Effect.void
                ),
              heartbeatReplica: () =>
                // The Runner is on its next release now, so only the worker of that one speaks for it.
                siblings.draining()
                  ? drainingHeartbeat
                  : Effect.flatMap(
                      Effect.all([
                        stepProcesses.problems,
                        // First, for what it deletes to count as free.
                        Effect.andThen(checkEnvironmentDisk, diskProblems),
                        claims.problems,
                        refreshVmProblem,
                        measureOthers,
                        readAcceptedDeploys,
                        room?.problems ?? Effect.succeed([]),
                        refreshImageBuildHeld,
                        readWaysInVm,
                        readHarnessKeys,
                        readEmbedders,
                        readHarnessModels
                      ]),
                      ([unreaped, disk, stalled, , , , short]) =>
                        heartbeatReporting(
                          ({ programsInVm, ...servicesUpdate }) => {
                            const capabilities = capabilitiesNow()

                            return controlPlane.client
                              .heartbeatRunner(input.runnerId, {
                                ...reported,
                                runnerReplicaId: replica.id,
                                problems: joinedUpdateFailures([
                                  ...problemsNow(),
                                  ...updater.problems(),
                                  ...(services?.problems() ?? []),
                                  ...unreaped,
                                  ...joinedProblems(environmentDiskProblem(), disk[0]),
                                  ...stalled.map(problem => ({ ...problem, runnerReplicaId: replica.id })),
                                  ...hostPressureProblems(pressureMonitor.current(), currentPools().compute),
                                  ...short.map(problem => ({ ...problem, runnerReplicaId: replica.id }))
                                ]),
                                capabilities,
                                labels: runner.labels,
                                ...appliedSettingsReport(programsInVm),
                                ...updateDrainReport(updater.updateDrain()),
                                ...servicesUpdate
                              })
                              .pipe(
                                Effect.tap(() =>
                                  Effect.sync(() => {
                                    if (capabilities.embedders !== undefined)
                                      embeddingState.confirmReported(capabilities.embedders)
                                  })
                                )
                              )
                          },
                          signals.push(WorkAvailable.make({}))
                        )
                    ).pipe(
                      Effect.tap(followUpdateSettings),
                      Effect.tap(heartbeat => Effect.sync(() => (teamReach = heartbeat))),
                      Effect.tap(heartbeat => Effect.sync(() => (reports = reportedTo(heartbeat)))),
                      Effect.flatMap(heartbeat => applySettings(heartbeat.settings)),
                      Effect.flatMap(() => {
                        const capacity = poolsOf(live.settings)
                        // Kitman offers a degraded replica no compute work, so an overloaded CPU alone leaves it healthy.
                        const degraded = pressureMonitor.current().memorySaturated

                        return controlPlane.client
                          .heartbeatRunnerReplica(input.runnerId, replica.id, {
                            healthStatus: degraded ? 'degraded' : 'healthy',
                            drainState: claimHeld() ? 'draining' : 'accepting',
                            capacity: reportedCapacity(capacity),
                            telemetry: telemetryNow()
                          })
                          .pipe(
                            Effect.andThen(
                              Effect.suspend(() => {
                                const raised = capacity.compute > replicaCapacity.compute
                                replicaCapacity = capacity

                                return raised ? permits.notify : Effect.void
                              })
                            )
                          )
                      }),
                      // Kitman refuses this only for a protocol that may not finish held work, and sends no update signal then.
                      Effect.tapError(onProtocolRefusal)
                    ),
              heartbeatWork: (workUnitId, lease, leaseDurationSeconds) =>
                heartbeat({ workUnitId, lease, ...leaseDuration(leaseDurationSeconds) }),
              // First, so that Kitman knows of a loss before it offers the work again.
              complete: completion => Effect.andThen(reportEnvironments, rpc.complete(completion)),
              release: (workUnitId, lease, crashed, tokens, ranModel) =>
                Effect.andThen(
                  reportEnvironments,
                  rpc.release({
                    workUnitId,
                    lease,
                    ...(crashed === undefined ? undefined : { crashed }),
                    ...(tokens === undefined ? undefined : { tokens }),
                    ...(ranModel === undefined ? undefined : { ranModel })
                  })
                ),
              leave: (workUnitId, lease) => rpc.release({ workUnitId, lease, left: true }),
              releaseUnstarted: (workUnitId, lease, crashed) =>
                rpc.release({
                  workUnitId,
                  lease,
                  unstarted: true,
                  ...(crashed === undefined ? undefined : { crashed })
                })
            }
          }

          // A failure on a full disk is the host's, whatever the work printed, so the Runner looks once it fails.
          const onHost = onRunnerHost(hostDisks)

          /** Asks this machine's own consent as the work is about to start, so a revoked one no longer counts. */
          const executeAccepted = (work: WorkUnit): ReturnType<WorkExecutor['execute']> =>
            Effect.gen(function* () {
              const unread = yield* readAcceptedDeploys
              const refused = deployRefusal(work, { deploysOnly, accepted })

              if (refused === undefined) return yield* executeWork(work)
              const refusal = unread === undefined ? refused : `${refused} It reads none: ${unread}`
              yield* Effect.logWarning('runner_work_refused', { workUnitId: work.id, refusal })

              return {
                status: 'failed' as const,
                failureSummary: refusal,
                ...(work.kind === 'agent_step' ? { harnessStarted: false as const } : undefined)
              }
            })

          const givenBackWithoutEnvironment = (lost: CheckEnvironmentLost) =>
            Effect.logError('runner_check_environment_lost', lost.message).pipe(
              // When Egress is why, no claim takes such work again before it is back.
              Effect.andThen(refreshVmProblem),
              Effect.as(deferredWithoutEnvironment(lost))
            )

          const executeWork = (work: WorkUnit): ReturnType<WorkExecutor['execute']> => {
            switch (work.kind) {
              case 'orchestration':
                return updater.handsOver(runKitProgram(work)).pipe(Effect.provideContext(platform), onHost)
              case 'agent_step':
                return updater
                  .handsOver(
                    runInClass(
                      permits,
                      work.resourceClass
                    )(
                      Effect.suspend((): ReturnType<typeof runAgentStep> => {
                        const refused = withoutSandbox(work)

                        if (refused !== undefined)
                          return Effect.as(
                            Effect.logWarning('runner_step_without_sandbox', { workUnitId: work.id }),
                            refused
                          )

                        return work.ranIn === 'vm' || sandboxNow(work) === 'vm' || room === undefined
                          ? runAgentStep(work)
                          : Effect.andThen(room.startsNone(work.id), runAgentStep(work))
                      })
                    )
                  )
                  .pipe(
                    Effect.provide(Compression.layer),
                    Effect.provideContext(platform),
                    Effect.catchTag('CheckEnvironmentLost', givenBackWithoutEnvironment),
                    failedWhenUnrun('agent Step'),
                    onHost
                  )
              case 'capture':
                return updater
                  .handsOver(runInClass(permits, 'io')(runCapture(work)))
                  .pipe(Effect.provide(Compression.layer), Effect.provideContext(platform), failedWhenUnrun('capture'))
              case 'verification':
                return runVerification(work).pipe(
                  Effect.provideContext(platform),
                  // Each is the Runner's failure: given back, the verification is offered again.
                  Effect.catchTags({
                    CheckStalled: stalled =>
                      Effect.andThen(
                        Effect.logError('runner_check_stalled', stalled.message),
                        Effect.succeed(deferredStalledVerification(stalled))
                      ),
                    CheckEnvironmentLost: givenBackWithoutEnvironment
                  }),
                  Effect.catchIf(Predicate.isTagged('ForgeUnreachable'), unreachable =>
                    Effect.as(
                      Effect.logError('runner_verification_unfetched', unreachable.message),
                      deferredUnfetchedVerification(unreachable)
                    )
                  ),
                  failedWhenUnrun('verification'),
                  onHost
                )
            }
          }

          yield* Effect.forkScoped(siblings.report(held))

          yield* siblings.activate({
            permits,
            reap: attemptId =>
              Effect.gen(function* () {
                // Claimed again meanwhile, its processes are this worker's.
                if (runningWork.has(attemptId)) return

                if (!deploysOnly && noTerminals === undefined)
                  yield* core.connect.pipe(
                    Effect.flatMap(connection => removeAttemptTerminals(connection, attemptId)),
                    Effect.scoped,
                    Effect.timeout('30 seconds'),
                    Effect.catch(error => Effect.logWarning('runner_attempt_terminals_left', error.message))
                  )
                yield* stepProcesses.reapAttempt(input.runnerId, attemptId)
              })
          })

          // The embedding lane runs beside the Run lanes with its own concurrency and never acquires a Run capacity slot.
          if (embedders !== undefined)
            yield* superviseEmbeddingLane({
              runnerReplicaId: replica.id,
              control: {
                claimEmbedding: rpc.claimEmbedding,
                completeEmbedding: rpc.completeEmbedding
              },
              state: embeddingState,
              concurrency: embeddingConcurrency,
              signals,
              claiming: () => updater.claiming() && !siblings.draining() && !isBeingRemoved()
            }).pipe(
              Effect.catch(error =>
                Effect.logError('runner_embedding_lane_stopped', sanitizeEmbeddingReason(error.message))
              ),
              Effect.forkScoped
            )

          const supervised = superviseReplica({
            concurrency: deploysOnly
              ? Effect.succeed({ io: 0, compute: 0 })
              : Effect.sync(() => siblings.remaining(currentPools())),
            permits,
            resolvesBesideSlots: !deploysOnly,
            deploysBesideSlots: true,
            ...(deploysOnly
              ? undefined
              : {
                  // Not less what older workers hold: a deploy never waits behind their checks.
                  unnamedDeploysBesideSlots: Effect.sync(() => currentPools().compute)
                }),
            control,
            executor: {
              execute: work =>
                Effect.acquireUseRelease(
                  Effect.sync(() => {
                    reapedAttempts.delete(work.id)
                    runningWork.set(work.id, { kind: runningKindOf(work), resourceClass: resourceClassOf(work) })
                    activeRunCounts.set(work.runId, (activeRunCounts.get(work.runId) ?? 0) + 1)
                  }),
                  () => executeAccepted(work),
                  () =>
                    Effect.suspend(() => {
                      runningWork.delete(work.id)
                      const remaining = (activeRunCounts.get(work.runId) ?? 1) - 1

                      if (remaining > 0) {
                        activeRunCounts.set(work.runId, remaining)

                        return Effect.void
                      }

                      activeRunCounts.delete(work.runId)

                      return retention
                        .finishActive(work.runId, {
                          retentionHours: live.settings.failedWorkspaceRetentionHours
                        })
                        .pipe(Effect.asVoid)
                    })
                ),
              spent: workUnitId =>
                Effect.sync(() => {
                  const spend = spending.get(workUnitId)
                  spending.delete(workUnitId)

                  return spend
                }),
              leave: workUnitId => checkEnvironments?.leave(workUnitId) ?? Effect.void,
              leftAtWork: workUnitId => checkEnvironments?.isLeftAtWork(workUnitId) === true,
              reap: work =>
                work.kind === 'orchestration'
                  ? Effect.void
                  : Effect.suspend(() =>
                      reapedAttempts.delete(work.id) ? Effect.void : workProcesses.reap(work.id)
                    ).pipe(
                      Effect.andThen(
                        work.kind === 'capture' || (work.kind === 'agent_step' && work.surfaces !== undefined)
                          ? workProcesses.reap(surfacesWorkUnitId(work.id))
                          : Effect.void
                      )
                    ),
              checksRunning: work => checksRunning(work.id)
            },
            signals
          })

          return yield* Effect.raceAllFirst([
            stopWhenRefused(supervised),
            Deferred.await(updated),
            updater.finished,
            siblings.lost
          ])
        })
      )
    }).pipe(
      Effect.ensuring(
        Effect.ignore(
          controlPlane.client.stopRunnerReplica(input.runnerId, replica.id).pipe(Effect.timeout('10 seconds'))
        )
      ),
      Effect.provide(root)
    )
  }).pipe(Effect.scoped)

  // A refusal can come from an older API task mid-deploy, so after an update that fails the Runner starts again.
  return Effect.gen(function* () {
    while (true) {
      const started = yield* startOnce.pipe(
        Effect.asSome,
        Effect.catchTag('ClientProtocolOutdated', () =>
          Effect.gen(function* () {
            // Switching restarts the service, which would cut the work beside it; its supervisor or sibling tries again.
            if (siblings.beside) return yield* new ClientProtocolOutdated()
            const container = yield* runsInContainer(input.credential !== undefined)
            yield* updateRefusedRunner({
              apiUrl: input.apiUrl,
              runnerId: input.runnerId,
              container,
              servicePid: siblings.servicePid
            })

            return Option.none()
          })
        )
      )

      if (Option.isSome(started)) return started.value
    }
  }).pipe(
    Effect.catchTag('RunnerStopped', ({ problem }) =>
      Effect.andThen(
        siblings.stopped(`${problem.code}: ${problem.message}`),
        Console.error(`Runner stopped (${problem.code}): ${problem.message}\nFix: ${problem.fix}`)
      )
    )
  )
}

function checkHerdrRunnerReadiness(runner: Runner) {
  const notReady = (code: string) => ({ backend: 'herdr', status: 'not_ready', code, runnerId: runner.id })
  // The fix is left out: printed rows redact URLs, and the install command holds one.
  const unready = (problem: RunnerProblemReport) => ({ ...notReady(problem.code), message: problem.message })

  return Effect.gen(function* () {
    const { assertHerdrRunnerCapability } = yield* agentRuntime
    const ready = { backend: 'herdr', status: 'ready', code: 'ready', runnerId: runner.id }

    if (runner.role === 'deploy') return ready

    const capabilityMismatch = yield* Effect.try(() => assertHerdrRunnerCapability(runner.capabilities)).pipe(
      Effect.as(false),
      Effect.orElseSucceed(() => true)
    )

    if (capabilityMismatch) return notReady('capability_mismatch')

    const session = herdrCoreSession(runner.id, runner.ownership.kind === 'personal')
    const core = yield* (yield* OpenHerdrCore)(session === undefined ? {} : { session })

    return yield* core.connect.pipe(
      Effect.scoped,
      Effect.as(ready),
      Effect.catchTags({
        HerdrCoreMissing: error => Effect.succeed(unready(herdrCoreMissing(error))),
        HerdrCoreIncompatible: error => Effect.succeed(unready(herdrCoreMissing(error)))
      }),
      Effect.orElseSucceed(() => notReady('not_ready'))
    )
  })
}

function mcpCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const command = parseMcpCommand(args)

    if (command.action === 'run') {
      if (command.args.length > 0) return yield* new CliError({ message: `Unknown command: ${args.join(' ')}` })

      // Loaded on demand: the MCP server is most of the CLI's startup cost.
      const { runMcpServerCommand } = yield* Effect.promise(() => import('./mcp'))

      return yield* runMcpServerCommand({ flags: command.flags })
    }

    if (command.action !== 'setup') return yield* new CliError({ message: `Unknown command: ${args.join(' ')}` })
    const toolName = command.flags.name

    if (!toolName) return yield* new CliError({ message: 'mcp setup requires --name' })

    const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
    const session = yield* requiredSessionForApi(apiUrl)

    const credential = yield* setupMcpAgentCredential({
      apiUrl,
      session,
      toolName
    })

    const configPath = command.flags.local ? yield* localConfigPath : undefined
    const existingConfig = yield* readUserConfig(configPath)
    yield* writeUserConfig(
      {
        ...existingConfig,
        apiUrl,
        mcpCredentialName: toolName
      },
      configPath
    )

    yield* Console.log(`MCP setup complete for ${toolName}.`)
    yield* Console.log(`Delegated tool credential: ${credential.agentId}`)
    yield* Console.log('Start your MCP client with: kitman mcp')
  })
}

function parseMcpCommand(args: readonly string[]) {
  if (args.length === 1 || args[1]?.startsWith('--')) return parseCommand(['mcp', 'run', ...args.slice(1)])

  return parseCommand(args)
}

function kitCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const command = parseCommand(args.length === 1 ? [...args, 'list'] : args)

    if (command.action === 'build') return yield* buildKitInto(command)

    if (kitActions.has(command.action)) return yield* ownerKitCommand(command)

    return yield* new CliError({ message: `Unknown command: ${args.join(' ')}` })
  })
}

const kitActions = new Set(['list', 'show', 'remove', 'add', 'pin', 'unpin'])

/** The Kits deployed to, or installed from npm on, the Workspace, a Team with `--team`, or the caller with `--me`. */
function ownerKitCommand(command: ParsedCommand) {
  return Effect.gen(function* () {
    const { client, workspaceId, scope, where } = yield* kitScope(command)
    const me = command.flags.me === true
    const owner = me ? { me: true } : scope
    const on = me ? 'for you' : `on ${where}`

    const print = <A>(value: A, lines: (value: A) => readonly string[]) =>
      command.flags.json ? printJson(value) : Effect.forEach(lines(value), line => Console.log(line), { discard: true })

    const named = (install: KitInstall) =>
      install.version === undefined ? install.name : `${install.name}@${install.version}`

    const deployedLine = (kit: KitSummary) =>
      `${kit.name}  ${kit.layer}  ${kit.current === undefined ? 'no version' : `version ${kit.current.number}`}  deployed from ${kit.current?.provenance.repository ?? 'a working tree'}`

    const installedLine = (install: KitInstall) =>
      [
        install.name,
        install.owner,
        install.version ?? 'no version',
        'installed from npm',
        install.pinnedVersion === undefined ? 'follows latest' : 'pinned',
        ...(install.problem === undefined ? [] : [install.problem])
      ].join('  ')

    const owned = Effect.all([
      me ? Effect.succeed<KitList>({ items: [] }) : client.listKits(workspaceId, scope),
      client.listKitInstalls(workspaceId, owner)
    ])

    /** A name is deployed or installed on an Owner, never both. */
    const find = (name: string) =>
      Effect.gen(function* () {
        const [deployed, installed] = yield* owned

        const kit = {
          deployed: deployed.items.find(candidate => candidate.name === name),
          installed: installed.items.find(candidate => candidate.name === name)
        }

        if (kit.deployed === undefined && kit.installed === undefined)
          return yield* new CliError({
            message: me
              ? `You have no Kit ${name}`
              : `${where.charAt(0).toUpperCase()}${where.slice(1)} has no Kit ${name}`
          })

        return kit
      })

    switch (command.action) {
      case 'add': {
        const install = yield* client.addKitInstall(workspaceId, {
          name: requiredArg(command, 'an npm Kit name'),
          ...owner
        })

        return yield* print(install, () => [`Added ${named(install)} ${me ? 'for you' : `to ${where}`}`])
      }

      case 'pin': {
        const version = command.args[1]

        if (version === undefined) return yield* new CliError({ message: 'kit pin requires a version' })

        const install = yield* client.pinKitInstall(
          workspaceId,
          requiredArg(command, 'an installed Kit name'),
          { version },
          owner
        )

        return yield* print(install, () => [`Pinned ${install.name} at ${install.version} ${on}`])
      }

      case 'unpin': {
        const install = yield* client.unpinKitInstall(workspaceId, requiredArg(command, 'an installed Kit name'), owner)

        return yield* print(install, () => [`${named(install)} follows latest ${on}`])
      }

      case 'show': {
        const kit = yield* find(requiredArg(command, 'a Kit name'))

        if (kit.installed !== undefined) return yield* print(kit.installed, install => [installedLine(install)])

        return yield* print(yield* client.getKit(workspaceId, kit.deployed?.name ?? '', scope), shown => [
          deployedLine(shown),
          ...shown.loops.map(id => `  loop ${id}`),
          ...shown.agents.map(id => `  agent ${id}`),
          ...shown.schedules.map(record => `  schedule ${record.key}  ${record.name ?? record.id}`),
          ...kitDriftLines(shown.drift),
          ...shown.versions.map(
            version =>
              `  version ${version.number}  ${version.status}  ${version.provenance.commit ?? 'no commit'}${version.provenance.clean ? '' : ' (dirty)'}  by ${version.deployedByActorId}${version.deployBindingId === undefined ? '' : ` through Deploy Binding ${version.deployBindingId}`} at ${version.deployedAt}`
          )
        ])
      }

      case 'remove': {
        const name = requiredArg(command, 'a Kit name')
        const kit = yield* find(name)

        if (kit.installed !== undefined)
          return yield* print(yield* client.removeKitInstall(workspaceId, name, owner), () => [
            `Removed ${name} from ${where}`
          ])

        const shown = yield* client.getKit(workspaceId, name, scope)

        const plan: KitPlanResult = {
          name: shown.name,
          layer: shown.layer,
          currentVersion: shown.current?.number ?? null,
          loops: { created: [], changed: [], removed: [...shown.loops] },
          agents: { created: [], changed: [], removed: [...shown.agents] },
          schedules: { created: [], changed: [], removed: shown.schedules.map(record => record.key), adopted: [] },
          drift: [],
          conflicts: [],
          warnings: [],
          secretsWithoutValue: []
        }

        if (command.flags.yes !== true)
          return yield* print({ plan, removed: false }, () => [
            ...planLines(plan, where),
            `Run again with --yes to remove ${shown.name}`
          ])

        yield* client.removeKit(workspaceId, shown.name, scope)

        return yield* print({ plan, removed: true }, () => [
          ...planLines(plan, where),
          `Removed ${shown.name} from ${where}`
        ])
      }

      default: {
        const [deployed, installed] = yield* owned

        return yield* print({ deployed: deployed.items, installed: installed.items }, listed =>
          listed.deployed.length + listed.installed.length === 0
            ? [`No Kits ${on}`]
            : [...listed.deployed.map(deployedLine), ...listed.installed.map(installedLine)]
        )
      }
    }
  })
}

/** `task assign <task> --to <person>` sets its assignee; `--loop <loop>` hands it to a Loop of its Team. */
function assignTask(client: KitmanEffectClient, command: ParsedCommand) {
  return Effect.gen(function* () {
    const { to, loop, json } = command.flags

    if ((to === undefined) === (loop === undefined))
      return yield* new CliError({ message: 'task assign takes one of --to <person> or --loop <loop>' })

    if (command.flags.fresh === true)
      return yield* new CliError({
        message: 'task assign takes no --fresh; start a second Build with kitman run start build <task> --fresh'
      })

    const workspaceId = yield* activeWorkspaceId(command.flags)
    const task = yield* client.getTeamTask(workspaceId, requiredArg(command, 'task'))

    if (loop !== undefined) {
      const loops = yield* client.listProgramLoops(workspaceId, { teamId: task.team.id })

      if (!loops.items.some(candidate => candidate.id === loop))
        return yield* new CliError({
          message: `${task.key}'s Team has no Loop ${loop}. Its Loops: ${loops.items.map(candidate => candidate.id).join(', ') || 'none'}`
        })

      const started = yield* client.assignTaskLoop(workspaceId, task.id, {
        loop,
        ...(yield* blockerOverride(command.flags))
      })

      return yield* json
        ? printJson(started)
        : Console.log(
            started.reused === true
              ? `${task.key} already has Run ${started.run.id} of ${loop} going; no second Run started`
              : `Started Run ${started.run.id} of ${loop} for ${task.key}`
          )
    }

    const team = yield* client.getTeam(workspaceId, task.team.id)
    const named = (to ?? '').toLowerCase()

    const person = [...team.members, ...team.nonMembers].find(
      candidate =>
        candidate.id === to || candidate.email.toLowerCase() === named || candidate.name.toLowerCase() === named
    )

    if (person === undefined) return yield* new CliError({ message: `${to} is not a member of this Workspace` })

    const assigned = yield* client.assignTeamTask(workspaceId, task.id, { assigneeId: person.id })

    return yield* json ? printJson(assigned) : Console.log(`Assigned ${task.key} to ${person.name}`)
  })
}

/** `task mission <task> <mission>|none` puts the Task in a Mission, by name or id, or takes it out of its own. */
function setTaskMission(client: KitmanEffectClient, command: ParsedCommand) {
  return Effect.gen(function* () {
    const named = command.args[1]

    if (named === undefined)
      return yield* new CliError({
        message: `task ${missionNoun.command} <task> takes <${missionNoun.command}> or none`
      })

    const workspaceId = yield* activeWorkspaceId(command.flags)
    const task = yield* client.getTeamTask(workspaceId, requiredArg(command, 'task'))
    const mission = named === 'none' ? undefined : yield* missionNamed(client, workspaceId, named)

    const { items } = yield* client.batchTeamTasks(workspaceId, {
      taskIds: [task.id],
      command: mission === undefined ? { kind: 'setMission' } : { kind: 'setMission', missionId: mission.id }
    })

    if (command.flags.json) return yield* printJson(items[0])

    return yield* Console.log(
      mission === undefined
        ? `Took ${task.key} out of its ${missionNoun.noun}`
        : `Moved ${task.key} into ${missionNoun.noun} ${mission.name}`
    )
  })
}

function taskCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
    const session = yield* requiredSessionForApi(apiUrl)

    const client = yield* clientFor(apiUrl, session)

    if (command.action === 'list') {
      const teamId = yield* activeTeamId(command.flags)
      const tasks: Task[] = []
      let page = yield* client.listTasks(teamId)

      tasks.push(...page.items)

      // A state filter reads every page, as the list has no state filter of its own; unfiltered stays one page.
      while (command.flags.status !== undefined && page.nextCursor !== undefined) {
        page = yield* client.listTasks(teamId, { cursor: page.nextCursor, limit: 100 })
        tasks.push(...page.items)
      }

      return yield* printTasks(
        tasks.filter(task => inState(task, command.flags.status)),
        command.flags.json
      )
    }

    if (command.action === 'assign') return yield* assignTask(client, command)

    if (command.action === missionNoun.command) return yield* setTaskMission(client, command)

    if (command.action === 'show') {
      const taskRef = requiredArg(command, 'task')
      const teamTask = yield* teamTaskIn(client, command.flags, taskRef)
      const task = yield* client.getTask(teamTask?.id ?? taskRef)
      const { waitingOn } = teamTask ?? (yield* client.getTeamTask(task.workspaceId, task.id))

      const row = {
        ...taskRow(task),
        ...(waitingOn === undefined ? undefined : { waitingOn: waitingOnWords(waitingOn) })
      }

      if (command.flags.json)
        return yield* printJson({
          items: [
            {
              ...row,
              projectedStatus: task.projectedStatus,
              ...(task.plannedPaths === undefined || task.plannedPaths.length === 0
                ? undefined
                : { plannedPaths: task.plannedPaths })
            }
          ]
        })

      yield* printRows([row], false)

      if (task.plannedPaths !== undefined && task.plannedPaths.length > 0) {
        yield* Console.log('')
        yield* Console.log('Planned paths:')

        for (const path of task.plannedPaths) yield* Console.log(`  - ${terminalText(path)}`)
      }

      return
    }

    if (command.action === 'thread') {
      const taskRef = yield* taskIdIn(client, command.flags, requiredArg(command, 'task'))

      const response = yield* client.listTaskThreadEntries(
        taskRef,
        command.flags.limit === undefined ? {} : { limit: command.flags.limit }
      )

      if (command.flags.json) return yield* printJson(response)

      return yield* printRows(response.items.map(taskThreadEntryRow), false)
    }

    if (command.action === 'note' || command.action === 'decision') {
      const taskRef = yield* taskIdIn(client, command.flags, requiredArg(command, 'task'))
      const content = yield* taskThreadContent(command)

      const entry = yield* client.createTaskThreadEntry(taskRef, {
        kind: command.action,
        content,
        ...(command.flags.sessionId === undefined ? undefined : { sessionId: command.flags.sessionId })
      })

      if (command.flags.json) return yield* printJson(entry)

      return yield* printRows([taskThreadEntryRow(entry)], false)
    }

    if (command.action === 'sessions') {
      const taskRef = yield* taskIdIn(client, command.flags, requiredArg(command, 'task'))
      const response = yield* client.listSessions(taskRef)

      if (command.flags.json) return yield* printJson(response)

      return yield* printRows(response.items.map(sessionRow), false)
    }

    if (command.action === 'session-updates') {
      const sessionId = requiredArg(command, 'session')
      const response = yield* client.listSessionUpdates(sessionId)

      if (command.flags.json) return yield* printJson(response)

      return yield* printRows(response.items.map(sessionUpdateRow), false)
    }

    if (command.action === 'dependencies') {
      const taskRef = yield* taskIdIn(client, command.flags, requiredArg(command, 'task'))
      const response = yield* client.listTaskDependencies(taskRef)

      if (command.flags.json) return yield* printJson(response)

      return yield* printRows(response.items.map(taskDependencyRow), false)
    }

    if (command.action === 'suggestions') {
      const workspaceId = yield* activeWorkspaceId(command.flags)
      const taskRef = requiredArg(command, 'task')

      const response = yield* client.listTaskRelationSuggestions(
        workspaceId,
        taskRef,
        command.flags.limit === undefined ? {} : { limit: command.flags.limit }
      )

      if (command.flags.json) return yield* printJson(response)

      if (response.items.length === 0) return yield* Console.log('No suggested duplicates or related Tasks.')

      return yield* printRows(
        response.items.map(item => ({
          key: item.candidate.key,
          title: item.candidate.title,
          team: item.candidate.team.key,
          state: item.candidate.stateName,
          source: item.source,
          verdict: item.verdict ?? '',
          reason: item.reason ?? ''
        })),
        false
      )
    }

    if (command.action === 'suggestion') {
      const subAction = command.args[0]

      if (subAction !== 'accept' && subAction !== 'dismiss')
        return yield* new CliError({
          message: 'Usage: kitman task suggestion accept|dismiss <task> <candidate> [--kind duplicate|related] [--json]'
        })

      const taskRef = command.args[1]
      const candidateRef = command.args[2]

      if (!taskRef || !candidateRef)
        return yield* new CliError({
          message: `Usage: kitman task suggestion ${subAction} <task> <candidate>${subAction === 'accept' ? ' --kind duplicate|related' : ''} [--json]`
        })

      const workspaceId = yield* activeWorkspaceId(command.flags)

      if (subAction === 'accept') {
        const kind = command.flags.kindValue

        if (kind !== 'duplicate' && kind !== 'related')
          return yield* new CliError({
            message: 'task suggestion accept requires --kind duplicate or --kind related'
          })

        const result = yield* client.acceptTaskRelationSuggestion(workspaceId, taskRef, candidateRef, { kind })

        if (command.flags.json) return yield* printJson(result)

        return yield* Console.log(
          `Accepted suggestion: marked ${taskRef} ${kind === 'duplicate' ? 'duplicate of' : 'related to'} ${candidateRef}`
        )
      }

      const result = yield* client.dismissTaskRelationSuggestion(workspaceId, taskRef, candidateRef)

      if (command.flags.json) return yield* printJson(result)

      return yield* Console.log(`Dismissed suggestion ${candidateRef} for ${taskRef}`)
    }

    if (command.action === 'assets') {
      const taskRef = yield* taskIdIn(client, command.flags, requiredArg(command, 'task'))

      const response = yield* client.listTaskAssets(
        taskRef,
        command.flags.limit === undefined ? {} : { limit: command.flags.limit }
      )

      if (command.flags.json) return yield* printJson(response)

      return yield* printRows(response.items.map(taskAssetRow), false)
    }

    if (command.action === 'upload-asset') {
      const taskRef = yield* taskIdIn(client, command.flags, requiredArg(command, 'task'))
      const sourcePath = command.args[1]

      if (!sourcePath) return yield* new CliError({ message: `${command.group} upload-asset requires file path` })
      const bytes = yield* FileSystem.FileSystem.pipe(Effect.flatMap(fs => fs.readFile(sourcePath)))

      const input: TaskAssetCreate = {
        filename: command.flags.filename ?? (yield* Path.Path).basename(sourcePath),
        contentType: command.flags.contentType ?? 'application/octet-stream',
        byteSize: bytes.byteLength,
        checksumSha256: digestSha256(bytes, 'hex'),
        ...(command.flags.sessionId === undefined ? undefined : { sessionId: command.flags.sessionId }),
        ...(command.flags.description === undefined ? undefined : { description: command.flags.description })
      }

      const upload = yield* client.createTaskAssetUpload(taskRef, input)

      if (upload.upload.method !== 'PUT') return yield* new CliError({ message: 'Asset upload URL must use PUT' })
      yield* putPresignedAsset(
        {
          method: 'PUT',
          url: upload.upload.url,
          ...(upload.upload.headers === undefined ? undefined : { headers: upload.upload.headers })
        },
        bytes
      )
      const completed = yield* client.completeTaskAssetUpload(upload.asset.id)

      if (command.flags.json) return yield* printJson({ asset: completed.asset })
      yield* Console.log(`Asset uploaded: ${completed.asset.id}`)

      return
    }

    if (command.action === 'download-asset') {
      const assetId = requiredArg(command, 'asset')
      const outputPath = command.args[1]

      if (!outputPath) return yield* new CliError({ message: `${command.group} download-asset requires output path` })
      const response = yield* client.getTaskAssetDownloadUrl(assetId)

      if (response.download.method !== 'GET') return yield* new CliError({ message: 'Asset download URL must use GET' })
      yield* downloadPresignedAsset({ method: 'GET', url: response.download.url }, outputPath)

      if (command.flags.json) return yield* printJson({ assetId, path: outputPath })
      yield* Console.log(`Asset downloaded: ${assetId} -> ${outputPath}`)

      return
    }

    if (command.action === 'delete-asset') {
      const assetId = requiredArg(command, 'asset')
      const response = yield* client.deleteTaskAsset(assetId)

      if (command.flags.json) return yield* printJson(response)
      yield* Console.log(`Asset deleted: ${assetId}`)

      return
    }

    return yield* new CliError({ message: `Unknown command: ${args.join(' ')}` })
  })
}

function memoryCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
    const session = yield* requiredSessionForApi(apiUrl)

    const client = yield* clientFor(apiUrl, session)

    if (command.action === 'list') {
      const workspaceId = yield* activeWorkspaceId(command.flags)
      const subject = yield* memorySubject(client, workspaceId, command, false)

      const options: MemoryListQuery = {
        ...subject,
        ...(command.flags.status ? { status: validateMemoryStatus(command.flags.status) } : undefined),
        ...(command.flags.scopeType ? { scopeType: validateMemoryScope(command.flags.scopeType) } : undefined),
        ...(command.flags.scopeId ? { scopeId: command.flags.scopeId } : undefined),
        ...(command.flags.limit === undefined ? undefined : { limit: command.flags.limit }),
        ...(command.flags.after === undefined ? undefined : { cursor: command.flags.after })
      }

      const response = yield* client.listMemories(workspaceId, options)

      if (command.flags.json) return yield* printJson(response)

      yield* printRows(response.items.map(memoryRow), false)

      if (response.nextCursor !== undefined) yield* Console.log(`Older Memory: --after ${response.nextCursor}`)

      return
    }

    if (command.action === 'add') {
      if (command.flags.scopeType !== undefined || command.flags.scopeId !== undefined) {
        return yield* new CliError({
          message: `memory add takes --vision or ${missionNoun.flag}; use memory propose for --scope-type and --scope-id`
        })
      }

      const workspaceId = yield* activeWorkspaceId(command.flags)
      const subject = yield* memorySubject(client, workspaceId, command, true)
      const content = yield* memoryContent(command)
      const memory = yield* client.createMemory(workspaceId, { ...subject, content })

      if (command.flags.json) return yield* printJson(memory)

      if (memory.status === 'already_proposed') return yield* Console.log(memoryAlreadyProposed)

      return yield* printRows([memoryRow(memory)], false)
    }

    if (command.action === 'withdraw') {
      const response = yield* client.withdrawMemory(requiredArg(command, 'memory'))

      if (command.flags.json) return yield* printJson(response)
      yield* Console.log(`Memory withdrawn: ${response.id}`)

      return
    }

    if (command.action === 'propose') {
      if (command.flags.vision !== undefined || command.flags.mission !== undefined) {
        return yield* new CliError({
          message: `memory propose takes --scope-type and --scope-id; use memory add for --vision or ${missionNoun.flag}`
        })
      }

      const workspaceId = yield* activeWorkspaceId(command.flags)

      if (!command.flags.scopeType) return yield* new CliError({ message: 'memory propose requires --scope-type' })

      if (!command.flags.scopeId) return yield* new CliError({ message: 'memory propose requires --scope-id' })
      const content = yield* memoryContent(command)

      const input: MemoryPropose = {
        scopeType: validateMemoryScope(command.flags.scopeType),
        scopeId: command.flags.scopeId,
        content
      }

      const memory = yield* client.proposeMemory(workspaceId, input)

      if (command.flags.json) return yield* printJson(memory)

      if (memory.status === 'already_proposed') return yield* Console.log(memoryAlreadyProposed)

      return yield* printRows([memoryRow(memory)], false)
    }

    if (command.action === 'approve' || command.action === 'reject' || command.action === 'deprecate') {
      const memoryId = requiredArg(command, 'memory')
      let responseEffect = client.deprecateMemory(memoryId)

      if (command.action === 'approve') responseEffect = client.approveMemory(memoryId)

      if (command.action === 'reject') responseEffect = client.rejectMemory(memoryId)
      const response = yield* responseEffect

      if (command.flags.json) return yield* printJson(response)
      yield* Console.log(`Memory ${memoryTransitionPastTense(command.action)}: ${response.memory.id}`)

      return
    }

    if (command.action === 'move') {
      const workspaceId = yield* activeWorkspaceId(command.flags)
      const owner = yield* ownerTo(client, workspaceId, command)

      return yield* printMoved(
        command,
        yield* client.moveMemory(workspaceId, requiredArg(command, 'memory'), owner.change),
        owner.label
      )
    }

    return yield* new CliError({ message: `Unknown command: ${args.join(' ')}` })
  })
}

function proposalCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
    const session = yield* requiredSessionForApi(apiUrl)

    const client = yield* clientFor(apiUrl, session)

    if (command.action === 'list') {
      const teamId = command.flags.team ?? (yield* activeTeamId(command.flags))

      const response = yield* client.listProposals(teamId, {
        ...(command.flags.status === undefined ? undefined : { status: validateProposalStatus(command.flags.status) }),
        ...(command.flags.targetType === undefined ? undefined : { targetType: command.flags.targetType }),
        ...(command.flags.limit === undefined ? undefined : { limit: command.flags.limit })
      })

      return yield* printRows(response.items.map(proposalRow), command.flags.json)
    }

    if (command.action === 'show') {
      const proposalId = requiredArg(command, 'proposal')
      const detail = yield* client.getProposal(proposalId)

      if (command.flags.json) return yield* printJson(detail)

      return yield* printRows(proposalDetailRows(detail), false)
    }

    if (command.action === 'approve') {
      const proposalId = requiredArg(command, 'proposal')
      const revisionId = command.args[1]
      const { proposal: named } = yield* client.getProposal(proposalId)

      if (named.target.type === 'mission') {
        const accepted = yield* acceptMission({ client, apiUrl, proposal: named, revisionId })

        if (command.flags.json) return yield* printJson({ items: [accepted] })

        const done = named.status === 'applied' ? 'Mission already created' : 'Mission created'

        return yield* Console.log(`${done}: ${accepted.missionName}\n${accepted.missionLink}`)
      }

      const proposal = yield* client.approveProposal(proposalId, revisionId === undefined ? {} : { revisionId })

      return yield* printRows([proposalRow(proposal)], command.flags.json)
    }

    if (command.action === 'reject') {
      const proposalId = requiredArg(command, 'proposal')
      const input = proposalApplicationInput(command)
      const application = yield* client.rejectProposal(proposalId, input)

      if (command.flags.json) return yield* printJson(application)
      yield* Console.log(`Proposal rejected: ${application.proposalId}`)

      return
    }

    return yield* new CliError({ message: `Unknown command: ${args.join(' ')}` })
  })
}

/** Accepts a mission Proposal as the web does, and answers with its row and the Mission it created. */
const acceptMission = ({
  client,
  apiUrl,
  proposal,
  revisionId
}: {
  readonly client: KitmanEffectClient
  readonly apiUrl: string
  readonly proposal: Proposal
  readonly revisionId: string | undefined
}) =>
  Effect.gen(function* () {
    if (revisionId === undefined)
      return yield* new CliError({
        message: `Name the revision of the mission Proposal you reviewed: kitman proposal approve ${proposal.id} <revision>`
      })

    const { missionId, appliedAt } = yield* client.acceptMissionProposal(proposal, revisionId).pipe(
      Effect.mapError(error =>
        error.operation === 'applyProposal' && proposal.status !== 'applied'
          ? new CliError({
              message: `Proposal ${proposal.id} is approved but has no Mission yet: ${error.responseMessage ?? error.message}. Run the command again to create it.`,
              ...(error.status === undefined ? undefined : { status: error.status }),
              cause: error
            })
          : error
      )
    )

    if (missionId === undefined)
      return yield* new CliError({ message: `Kitman applied Proposal ${proposal.id} but named no Mission` })

    // The Mission exists by now, so failing to read its name must not fail the command.
    const missionName = yield* client.getMission(proposal.workspaceId, missionId).pipe(
      Effect.map(mission => mission.name),
      Effect.orElseSucceed(() => proposal.title)
    )

    return {
      ...proposalRow({ ...proposal, status: 'applied', updatedAt: appliedAt }),
      missionId,
      missionName,
      missionLink: webAddress((yield* webUrlFor(apiUrl)) ?? '', `/missions/${missionId}`)
    }
  })

function decisionCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
    const session = yield* requiredSessionForApi(apiUrl)

    const client = yield* clientFor(apiUrl, session)

    if (command.action === 'list') {
      const teamId = command.flags.team ?? (yield* activeTeamId(command.flags))

      const response = yield* client.listDecisions('team', teamId, {
        status: command.flags.status === undefined ? 'active' : validateDecisionStatus(command.flags.status),
        ...(command.flags.limit === undefined ? undefined : { limit: command.flags.limit })
      })

      return yield* printRows(response.items.map(decisionRow), command.flags.json)
    }

    if (command.action === 'show') {
      const decisionId = requiredArg(command, 'decision')
      const decision = yield* client.getDecision(decisionId)

      return yield* printRows([decisionRow(decision)], command.flags.json)
    }

    if (command.action === 'move') {
      const workspaceId = yield* activeWorkspaceId(command.flags)
      const owner = yield* ownerTo(client, workspaceId, command)

      return yield* printMoved(
        command,
        yield* client.moveDecision(workspaceId, requiredArg(command, 'decision'), owner.change),
        owner.label
      )
    }

    return yield* new CliError({ message: `Unknown command: ${args.join(' ')}` })
  })
}

function memoryTransitionPastTense(action: 'approve' | 'reject' | 'deprecate') {
  if (action === 'approve') return 'approved'

  if (action === 'reject') return 'rejected'

  return 'deprecated'
}

function contextCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
    const session = yield* requiredSessionForApi(apiUrl)

    const taskId = command.action

    if (!taskId) return yield* new CliError({ message: 'context requires task' })

    if (command.args.length > 0) return yield* new CliError({ message: `Unknown command: ${args.join(' ')}` })

    const client = yield* clientFor(apiUrl, session)

    const response = yield* client.createContextPack(taskId, {
      mode: command.flags.mode === undefined ? DefaultContextPackMode : validateContextPackMode(command.flags.mode)
    })

    if (command.flags.json) return yield* printJson(response)
    yield* Console.log(response.contentMarkdown)
  })
}

const programLoopLines = (loop: ProgramLoop) => [
  `${loop.id}${loop.version === undefined ? '' : ` ${loop.version}`}  ${loop.layer}  kit ${loop.kit}  ${loop.digest}`
]

const inputFieldLines = (loop: NonNullable<LoopDetail['resolved']>) =>
  loop.input.map(field => {
    const facts = [
      field.type,
      field.required ? 'required' : 'optional',
      ...(field.default === undefined ? [] : [`default ${JSON.stringify(field.default)}`])
    ]

    return `  input ${field.name} (${facts.join(', ')})${field.description === undefined ? '' : `: ${field.description}`}`
  })

const whenClauseLines = (loop: NonNullable<LoopDetail['resolved']>) =>
  loop.when.map(clause => {
    const filter = Object.entries(clause.filter ?? {})
      .map(([path, value]) => `${path} ${Array.isArray(value) ? value.join('|') : String(value)}`)
      .join(', ')

    return `  when ${whenClauseName(clause)}: ${clause.event}${filter === '' ? '' : ` (${filter})`}${clause.optIn === true ? ', opt-in' : ''}${clause.on === undefined ? '' : `: ${clause.on ? 'on' : 'off'}`}${clause.offBy === undefined ? '' : `, but off for ${clause.offBy === 'team' ? 'its Team' : 'the Workspace'} under Input Defaults (kitman loop input)`}${clause.description === undefined ? '' : `\n    ${clause.description}`}`
  })

function programLoopCommand(command: ParsedCommand): CliEffect {
  return Effect.gen(function* () {
    const client = yield* loopClientFor(yield* resolveApiUrl(command.flags.apiUrl))

    const print = <A>(value: A, lines: (value: A) => readonly string[]) =>
      command.flags.json ? printJson(value) : Effect.forEach(lines(value), line => Console.log(line), { discard: true })

    if (command.action === 'list') {
      const teamId = yield* optionalActiveTeamId(command.flags)

      const listed = yield* client.listProgramLoops(
        yield* activeWorkspaceId(command.flags),
        teamId === undefined ? {} : { teamId }
      )

      return yield* print(listed, value => value.items.flatMap(programLoopLines))
    }

    if (command.action === 'starts') {
      const started = yield* client.listAutomaticStarts(
        yield* activeTeamId(command.flags),
        command.flags.limit === undefined ? {} : { limit: command.flags.limit }
      )

      return yield* print(started, value =>
        value.items.length === 0
          ? ['No Event has started a Loop here yet']
          : value.items.map(
              start =>
                `${start.at}  ${start.eventType} -> ${start.loop}: ${start.runId === undefined ? `not started: ${start.rejection ?? 'unknown'}` : `Run ${start.runId}`}`
            )
      )
    }

    if (command.action === 'show') {
      const loop = requiredArg(command, 'a Loop')
      const teamId = yield* optionalActiveTeamId(command.flags)

      const shown = yield* client.showProgramLoop(
        yield* activeWorkspaceId(command.flags),
        loop,
        teamId === undefined ? {} : { teamId }
      )

      return yield* print(shown, value =>
        value.resolved === undefined
          ? [`${loop} resolves to nothing here`]
          : [
              ...programLoopLines(value.resolved),
              ...inputFieldLines(value.resolved),
              ...whenClauseLines(value.resolved)
            ]
      )
    }

    if (command.action === 'when') {
      const [loop, event, state] = command.args

      if (loop === undefined || event === undefined || (state !== 'on' && state !== 'off'))
        return yield* new CliError({ message: 'Use kitman loop when <loop> <event> on or off' })

      const switched = yield* client.setLoopWhenClause(yield* activeTeamId(command.flags), loop, {
        event,
        on: state === 'on'
      })

      return yield* print(switched, value =>
        value.resolved === undefined
          ? [`${loop} resolves to nothing here`]
          : [...programLoopLines(value.resolved), ...whenClauseLines(value.resolved)]
      )
    }

    return yield* new CliError({ message: `Unknown loop command: ${command.action}` })
  })
}

const docsModule = Effect.promise(() => import('@kitman/mcp/docs'))

/** Searches and reads the docs index this build ships, so it needs no login or network. */
function docsCommand(args: readonly string[]): CliEffect {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const [words] = command.args
    const { readDoc, searchDocs } = yield* docsModule

    if ((command.action !== 'search' && command.action !== 'read') || words === undefined || command.args.length > 1)
      return yield* new CliError({
        message: 'Usage: kitman docs search "<query>" [--limit <n>] | kitman docs read <path>'
      })

    if (command.action === 'search') {
      const found = searchDocs({ query: words, limit: command.flags.limit })

      if (command.flags.json) return yield* printJson(found)

      if (found.items.length === 0) return yield* Console.log(`No docs section matches "${words}".`)

      return yield* Console.log(
        [
          ...found.items.flatMap(hit => [hit.title, `  ${hit.path}   ${hit.link}`, `  ${hit.excerpt}`, '']),
          'Read one with: kitman docs read <path>'
        ].join('\n')
      )
    }

    const section = readDoc({ path: words })

    if ('error' in section)
      return yield* new CliError({
        message: [section.error.message, ...section.error.suggestions.map(path => `  kitman docs read ${path}`)].join(
          '\n'
        )
      })

    if (command.flags.json) return yield* printJson(section)

    yield* Console.log([section.title, section.link, '', section.text].join('\n'))
  })
}

const agentListOptions = new Set(['--team', '--loop', '--json', '--api-url', '--workspace'])

const agentRulesOptions = new Set(['--team', '--json', '--api-url', '--workspace'])

const agentSetOptions = new Set([
  '--all-agents',
  '--when',
  '--profile',
  '--effort',
  '--add-skill',
  '--remove-skill',
  '--instructions-section',
  '--instructions-file',
  '--append',
  '--replace',
  '--loop',
  '--role',
  '--clear',
  '--team',
  '--json',
  '--api-url',
  '--workspace'
])

const agentResolveOptions = new Set([
  '--team',
  '--loop',
  '--role',
  '--task',
  '--fact',
  '--json',
  '--api-url',
  '--workspace'
])

const agentUnsetOptions = new Set([
  '--all-agents',
  '--when',
  '--loop',
  '--role',
  '--team',
  '--json',
  '--api-url',
  '--workspace'
])

const parseAgentResolveFacts = (
  entries: readonly string[]
): Effect.Effect<Record<string, JsonValue> | undefined, CliError> =>
  Effect.gen(function* () {
    if (entries.length === 0) return undefined

    const catalogue = createFactCatalogue(WorkFactCatalogue)
    const parsed: Record<string, JsonValue> = {}

    for (const entry of entries) {
      const separator = entry.indexOf('=')

      if (separator <= 0)
        return yield* new CliError({
          message: `Invalid --fact "${entry}"; expected <name>=<value>.`
        })

      const name = entry.slice(0, separator).trim()
      const rawValue = entry.slice(separator + 1)

      if (name === '')
        return yield* new CliError({
          message: `Invalid --fact "${entry}"; expected <name>=<value>.`
        })

      if (rawValue.startsWith('[')) {
        const decoded = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)))(rawValue).pipe(
          Effect.mapError(
            () =>
              new CliError({
                message: `Invalid value for Fact "${name}": expected a JSON array of strings, got ${rawValue}`
              })
          )
        )

        parsed[name] = [...decoded]
        continue
      }

      const definition = Object.hasOwn(catalogue, name) ? catalogue[name] : undefined

      if (definition !== undefined) {
        switch (definition.type) {
          case 'int': {
            const num = Number(rawValue)

            if (rawValue.trim() === '' || !Number.isInteger(num) || !Number.isSafeInteger(num))
              return yield* new CliError({
                message: `Invalid value for Fact "${name}": expected an integer, got "${rawValue}".`
              })

            parsed[name] = num
            break
          }

          case 'number': {
            const num = Number(rawValue)

            if (rawValue.trim() === '' || !Number.isFinite(num))
              return yield* new CliError({
                message: `Invalid value for Fact "${name}": expected a finite number, got "${rawValue}".`
              })

            parsed[name] = num
            break
          }

          case 'boolean': {
            if (rawValue === 'true') parsed[name] = true
            else if (rawValue === 'false') parsed[name] = false
            else
              return yield* new CliError({
                message: `Invalid value for Fact "${name}": expected true or false, got "${rawValue}".`
              })

            break
          }

          case 'string_set':
          case 'path_set': {
            const items = rawValue === '' ? [] : rawValue.split(',')
            const existing = parsed[name]

            parsed[name] = Array.isArray(existing) ? [...existing, ...items] : items
            break
          }

          case 'string':
          case 'id':
          case 'enum':
          case 'path':
            parsed[name] = rawValue
            break
        }

        continue
      }

      if (name.startsWith('tag.')) {
        const existing = parsed[name]

        if (rawValue.includes(',')) {
          const items = rawValue === '' ? [] : rawValue.split(',')

          parsed[name] = Array.isArray(existing)
            ? [...existing, ...items]
            : RuntimeType.isString(existing)
              ? [existing, ...items]
              : items
        } else if (Array.isArray(existing)) {
          parsed[name] = [...existing, rawValue]
        } else if (RuntimeType.isString(existing)) {
          parsed[name] = [existing, rawValue]
        } else {
          parsed[name] = rawValue
        }

        continue
      }

      parsed[name] = rawValue
    }

    return parsed
  })

const formatAgentResolveOutput = (result: AgentResolveResponse): string => {
  const owner = result.owner.teamId === undefined ? 'workspace' : `team:${result.owner.teamId}`

  const headerParts = [
    `owner ${owner}`,
    ...(result.agent.loop === undefined ? [] : [`loop ${result.agent.loop}`]),
    ...(result.agent.role === undefined ? [] : [`role ${result.agent.role}`]),
    ...(result.task === undefined ? [] : [`task ${result.task.key}`])
  ]

  const lines: string[] = [
    `Resolved Agent ${result.agent.id} (${headerParts.join(', ')})`,
    `  layer: ${result.agent.layer}  kit: ${result.agent.kit}`,
    `  harness: ${result.agent.harness ?? '(unset)'}  model: ${result.agent.model ?? '(unset)'}  effort: ${result.agent.effort ?? '(unset)'}`
  ]

  if (result.agent.skills !== undefined && result.agent.skills.length > 0)
    lines.push(`  skills: ${result.agent.skills.join(', ')}`)

  lines.push('Candidates:')

  if (result.candidates.length === 0) {
    lines.push('  (none)')
  } else {
    for (const [index, candidate] of result.candidates.entries()) {
      const summary = [
        candidate.harness ?? 'default Harness',
        candidate.model ?? 'default model',
        ...(candidate.effort === undefined ? [] : [`${candidate.effort} effort`])
      ].join(' · ')

      lines.push(`  ${index + 1}. ${summary}  (${choiceSourceWords(candidate.source)})`)
    }
  }

  lines.push('Rules:')

  if (result.rules.length === 0) {
    lines.push('  (none)')
  } else {
    for (const rule of result.rules) {
      const ruleOwner = rule.owner.teamId === undefined ? 'workspace' : `team:${rule.owner.teamId}`
      const status = rule.matched ? 'matched' : 'no match'
      const kind = rule.conditional ? 'conditional' : 'unconditional'
      const fields = rule.fields.length === 0 ? '' : ` set [${rule.fields.join(', ')}]`

      const skipped =
        rule.skippedSkills === undefined || rule.skippedSkills.length === 0
          ? ''
          : ` (skipped skills: ${rule.skippedSkills.join(', ')})`

      lines.push(
        `  [${status}] ${rule.ruleId} (rev ${rule.revision}, ${ruleOwner}, ${kind}): ${formatAgentRuleMatch(rule.match)}${fields}${skipped}`
      )
    }
  }

  lines.push('Classifiers:')

  if (result.classifiers.length === 0) {
    lines.push('  (none)')
  } else {
    for (const classifier of result.classifiers) {
      const tagText =
        classifier.tags === 'unknown' ? 'unknown' : classifier.tags.length === 0 ? '(none)' : classifier.tags.join(', ')

      const stageText = classifier.stage === undefined ? '' : ` via ${classifier.stage}`

      lines.push(`  ${classifier.name} (rev ${classifier.revision}, ${classifier.cardinality}): ${tagText}${stageText}`)
    }
  }

  lines.push('Facts:')

  if (result.facts.length === 0) {
    lines.push('  (none)')
  } else {
    for (const fact of result.facts) {
      const valueText =
        fact.value.status === 'unknown'
          ? 'unknown'
          : fact.value.status === 'redacted'
            ? `${fact.value.count} (paths hidden)`
            : Array.isArray(fact.value.value)
              ? fact.value.value.length === 0
                ? '(none)'
                : fact.value.value.join(', ')
              : String(fact.value.value)

      lines.push(`  ${fact.name} = ${valueText}  [${fact.origin}]`)
    }
  }

  return lines.join('\n')
}

const decodeAgentRuleWhen = Schema.decodeUnknownEffect(Schema.fromJsonString(AgentRuleFactPredicate))

const readAgentRuleWhenFlag = (raw: string | undefined) =>
  Effect.gen(function* () {
    if (raw === undefined) return undefined

    const jsonText = raw.startsWith('@')
      ? yield* (yield* FileSystem.FileSystem).readFileString(raw.slice(1)).pipe(
          Effect.mapError(
            error =>
              new CliError({
                message: `Cannot read --when file "${raw.slice(1)}": ${error.message}`
              })
          )
        )
      : raw

    return yield* decodeAgentRuleWhen(jsonText).pipe(
      Effect.mapError(
        error =>
          new CliError({
            message: `Invalid --when predicate: ${error.message}`
          })
      )
    )
  })

const agentReportOptions = new Set([
  '--exact',
  '--loop',
  '--team',
  '--since',
  '--until',
  '--by',
  '--json',
  '--api-url',
  '--workspace'
])

const formatAgentRuleSet = (set: AgentRule['set']): string => {
  const parts: string[] = []

  if (set.candidates !== undefined) {
    const candidates = set.candidates.map(candidate =>
      RuntimeType.isString(candidate)
        ? candidate
        : [candidate.harness, candidate.model, candidate.effort].filter(part => part !== undefined).join('/')
    )

    parts.push(`candidates=${candidates.join(',')}`)
  }

  if (set.effort !== undefined) parts.push(`effort=${set.effort}`)

  if (set.skills !== undefined) {
    const skillParts = [
      ...(set.skills.add ?? []).map(name => `+${name}`),
      ...(set.skills.remove ?? []).map(name => `-${name}`)
    ]

    if (skillParts.length > 0) parts.push(`skills=${skillParts.join(',')}`)
  }

  if (set.instructions !== undefined && set.instructions.length > 0)
    parts.push(`instructions=${set.instructions.map(patch => `${patch.section} (${patch.mode})`).join(', ')}`)

  return parts.length === 0 ? '(none)' : parts.join(' ')
}

const formatAgentRule = (rule: AgentRule): string => {
  const owner = rule.owner.teamId === undefined ? 'workspace' : `team:${rule.owner.teamId}`
  const flagSuffix = rule.flags.length === 0 ? '' : ` [FLAGGED: ${formatAgentRuleFlags(rule.flags)}]`

  return `#${rule.position} ${rule.id} (rev ${rule.revision}, ${owner}): match [${formatAgentRuleMatch(rule.match)}] set [${formatAgentRuleSet(rule.set)}]${flagSuffix}`
}

const agentRuleListRows = (list: AgentRuleList) =>
  list.items.map(item => ({
    position: String(item.position),
    id: item.id,
    match: formatAgentRuleMatch(item.match),
    set: formatAgentRuleSet(item.set),
    flags: item.flags.length === 0 ? '' : `FLAGGED: ${formatAgentRuleFlags(item.flags)}`,
    revision: String(item.revision),
    createdBy: item.createdBy,
    createdAt: item.createdAt
  }))

const agentReportDimensionSet = new Set<string>(['agent', 'harness', 'model', 'effort'])

const formatAgentReportCounts = (counts: Readonly<Record<string, number>>) =>
  Object.entries(counts)
    .map(([key, value]) => `${key}=${value}`)
    .join(',')

const formatAgentReportKey = (by: readonly string[], key: Readonly<Record<string, string | undefined>>) =>
  by.length === 0 ? 'all' : by.map(dimension => `${dimension}=${key[dimension] ?? 'unknown'}`).join(' ')

const agentReportLines = (report: AgentReport): readonly string[] => {
  const header = `Agent report since ${report.since}${report.until === undefined ? '' : ` until ${report.until}`} (by ${report.by.join(', ') || 'all'})`

  if (report.groups.length === 0 && report.steps.length === 0)
    return [header, 'No attempts with Choice Records matched']

  const groupLines = report.groups.map(group => {
    const failedSuffix =
      Object.keys(group.failedByReason).length === 0 ? '' : ` (${formatAgentReportCounts(group.failedByReason)})`

    const tokensText =
      group.tokens.reported === 0
        ? 'tokens unknown'
        : `tokens in=${group.tokens.input} out=${group.tokens.output} cached=${group.tokens.cached}${group.tokens.unknown > 0 ? ` (${group.tokens.unknown} unknown)` : ''}`

    const latencyText =
      group.latency.reported === 0
        ? 'latency unknown'
        : `latency p50=${group.latency.medianMs}ms p90=${group.latency.p90Ms}ms${group.latency.unknown > 0 ? ` (${group.latency.unknown} unknown)` : ''}`

    return [
      formatAgentReportKey(report.by, group.key),
      `attempts ${group.attempts}`,
      `served ${group.served}`,
      `failed ${group.failed}${failedSuffix}`,
      tokensText,
      latencyText,
      ...(group.reportedModels.length === 0 ? [] : [`reported ${group.reportedModels.join(',')}`]),
      ...(Object.keys(group.findingFates).length === 0
        ? []
        : [`findings ${formatAgentReportCounts(group.findingFates)}`])
    ].join('  ')
  })

  const stepLines =
    report.steps.length === 0
      ? []
      : [
          'Steps:',
          ...report.steps.map(step => {
            const knownFallback = step.servedSteps - step.fallbackUnknownSteps

            const fallbackText =
              step.fallbackRate === undefined
                ? 'fallback unknown'
                : `fallback ${Math.round(step.fallbackRate * 100)}% (${step.fallenBackSteps}/${knownFallback})`

            const atsText =
              step.attemptsToServe.reported === 0
                ? 'attemptsToServe unknown'
                : `attemptsToServe p50=${step.attemptsToServe.median} p90=${step.attemptsToServe.p90}`

            return [
              formatAgentReportKey(report.by, step.key),
              `steps ${step.steps}`,
              `served ${step.servedSteps}`,
              fallbackText,
              atsText,
              ...(Object.keys(step.skipsByReason).length === 0
                ? []
                : [`skips ${formatAgentReportCounts(step.skipsByReason)}`])
            ].join('  ')
          })
        ]

  return [header, ...groupLines, ...stepLines]
}

function agentCommand(args: readonly string[]): CliEffect {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const client = yield* loopClientFor(yield* resolveApiUrl(command.flags.apiUrl))

    const resolvedField = (agent: ProgramAgent, field: 'harness' | 'model' | 'effort') => {
      const value = agent[field]
      const layer = agent.fieldLayers?.[field]

      return value === undefined ? '' : layer === undefined ? value : `${value} (${layer})`
    }

    const fallbacksField = (agent: ProgramAgent) => {
      const fallbacks = (agent.fallbacks ?? []).map(({ harness, model, effort }) =>
        [harness, model, effort].filter(field => field !== undefined).join(' · ')
      )

      const layer = agent.fieldLayers?.fallbacks

      if (fallbacks.length === 0) return ''

      return `fallbacks ${fallbacks.join(', ')}${layer === undefined ? '' : ` (${layer})`}`
    }

    const listField = (agent: ProgramAgent, field: 'tools' | 'skills') => {
      const values = agent[field]
      const layer = agent.fieldLayers?.[field]

      if (values === undefined || values.length === 0) return ''

      return `${field} ${values.join(', ')}${layer === undefined ? '' : ` (${layer})`}`
    }

    const agentLine = (agent: ProgramAgent) =>
      [
        ...(agent.role === undefined ? [] : [agent.role]),
        agent.id,
        agent.layer,
        `kit ${agent.kit}`,
        ...(agent.extends === undefined ? [] : [`extends ${agent.extends}`]),
        resolvedField(agent, 'harness'),
        resolvedField(agent, 'model'),
        resolvedField(agent, 'effort'),
        fallbacksField(agent),
        listField(agent, 'tools'),
        listField(agent, 'skills'),
        agent.webSearch === undefined ? '' : `web search ${agent.webSearch}`,
        agent.rules === undefined || agent.rules.length === 0
          ? ''
          : `rules ${agent.rules.map(rule => `${rule.ruleId}@r${rule.revision}`).join(', ')}`,
        agent.profiles === undefined || agent.profiles.length === 0
          ? ''
          : `profiles ${agent.profiles.map(profile => `${profile.name}@r${profile.revision}`).join(', ')}`
      ]
        .filter(field => field !== '')
        .join('  ')

    const scopedRuleLines = (agent: ProgramAgent): readonly string[] =>
      (agent.scopedRules ?? []).map((rule: ProgramAgentScopedRule) => {
        const scope = `${rule.loop ?? '*'}/${rule.role ?? '*'}`

        return `  also in ${scope} (rule ${rule.ruleId} rev ${rule.revision}, set ${rule.fields.join(', ')})`
      })

    if (command.action === 'list') {
      const takes = 'it takes --team <team>, --loop <loop> and --json'
      const refusedOption = args.slice(2).find(arg => arg.startsWith('-') && !agentListOptions.has(arg))

      if (refusedOption !== undefined)
        return yield* new CliError({ message: `kitman agent list does not take ${refusedOption}; ${takes}` })

      if (command.args.length > 0)
        return yield* new CliError({ message: `kitman agent list takes no arguments; ${takes}` })

      const workspaceId = yield* activeWorkspaceId(command.flags)
      const teamRef = command.flags.team ?? (yield* optionalActiveTeamId(command.flags))
      const loopRef = command.flags.loop

      const listed = yield* client
        .listProgramAgents(workspaceId, {
          ...(teamRef === undefined ? undefined : { teamId: teamRef }),
          ...(loopRef === undefined ? undefined : { loop: loopRef })
        })
        .pipe(
          Effect.catchIf(
            error => (teamRef !== undefined || loopRef !== undefined) && error.status === 404,
            error =>
              Effect.fail(
                new CliError({
                  message:
                    loopRef !== undefined && /loop/i.test(error.message)
                      ? `No Loop ${loopRef} in the Workspace`
                      : teamRef !== undefined
                        ? `No Team ${teamRef} in the Workspace`
                        : error.message
                })
              )
          )
        )

      if (command.flags.json) return yield* printJson(listed)

      const team = teamRef === undefined ? undefined : yield* teamNamed(client, workspaceId, teamRef)

      const heading =
        loopRef !== undefined
          ? team === undefined
            ? `Agents in Loop ${loopRef} as the Workspace resolves them, with matching Agent Rules:`
            : `Agents in Loop ${loopRef} as ${command.flags.team === undefined ? 'the active ' : ''}Team ${team.key}'s Runs resolve them, with matching Agent Rules:`
          : team === undefined
            ? "Agents as the Workspace resolves them, the workspace layer only; --team <team> adds a Team's layer:"
            : `Agents as ${command.flags.team === undefined ? 'the active ' : ''}Team ${team.key}'s Runs resolve them, each field with the layer it came from:`

      const lines = listed.items.flatMap(agent => [agentLine(agent), ...scopedRuleLines(agent)])

      return yield* Effect.forEach([heading, ...lines], line => Console.log(line), {
        discard: true
      })
    }

    if (command.action === 'report') {
      const takes =
        'it takes [<agent>] [--exact] [--loop <loop>] [--team <team>] --since <time> [--until <time>] [--by agent,harness,model,effort] [--json]'

      const refusedOption = args.slice(2).find(arg => arg.startsWith('-') && !agentReportOptions.has(arg))

      if (refusedOption !== undefined)
        return yield* new CliError({ message: `kitman agent report does not take ${refusedOption}; ${takes}` })

      if (command.args.length > 1)
        return yield* new CliError({ message: `kitman agent report takes at most one Agent id; ${takes}` })

      if (command.flags.since === undefined)
        return yield* new CliError({ message: `kitman agent report requires --since <time>; ${takes}` })

      const by = command.flags.by

      if (by !== undefined) {
        const unknown = by.find(dimension => !agentReportDimensionSet.has(dimension))

        if (unknown !== undefined)
          return yield* new CliError({
            message: `Unknown --by dimension "${unknown}". Use agent, harness, model, effort.`
          })
      }

      const workspaceId = yield* activeWorkspaceId(command.flags)
      const teamRef = command.flags.team
      const agent = command.args[0]

      const report = yield* client
        .reportAgents(workspaceId, {
          ...(teamRef === undefined ? undefined : { teamId: teamRef }),
          ...(agent === undefined ? undefined : { agent }),
          ...(command.flags.exact === undefined ? undefined : { exact: command.flags.exact }),
          ...(command.flags.loop === undefined ? undefined : { loop: command.flags.loop }),
          since: command.flags.since,
          ...(command.flags.timeUntil === undefined ? undefined : { until: command.flags.timeUntil }),
          // SAFETY: every element was validated against `agentReportDimensionSet` above.
          ...(by === undefined ? undefined : { by: by as readonly AgentReportDimension[] })
        })
        .pipe(
          Effect.catchIf(
            error => teamRef !== undefined && error.status === 404,
            () => Effect.fail(new CliError({ message: `No Team ${teamRef} in the Workspace` }))
          )
        )

      if (command.flags.json) return yield* printJson(report)

      return yield* Effect.forEach(agentReportLines(report), line => Console.log(line), { discard: true })
    }

    if (command.action === 'rules') {
      const takes = 'it takes [--team <team>] [--json]'
      const refusedOption = args.slice(2).find(arg => arg.startsWith('-') && !agentRulesOptions.has(arg))

      if (refusedOption !== undefined)
        return yield* new CliError({ message: `kitman agent rules does not take ${refusedOption}; ${takes}` })

      if (command.args.length > 0)
        return yield* new CliError({ message: `kitman agent rules takes no arguments; ${takes}` })

      const workspaceId = yield* activeWorkspaceId(command.flags)
      const teamRef = command.flags.team
      const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
      const session = yield* requiredSessionForApi(apiUrl)
      const authed = yield* clientFor(apiUrl, session)
      const teamId = teamRef === undefined ? undefined : (yield* teamNamed(authed, workspaceId, teamRef)).id
      const query = teamId === undefined ? {} : { teamId }
      const list = yield* authed.listAgentRules(workspaceId, query)

      if (command.flags.json) return yield* printJson(list)

      const rows = agentRuleListRows(list)

      if (rows.length === 0) return yield* Console.log('No Agent Rules configured.')

      return yield* printRows(rows, false)
    }

    if (command.action === 'set') {
      const takes =
        'it takes <agent[,<agent>...]|--all-agents> [--when <predicate JSON or @file>] [--profile <p>[,<p>...]] [--effort <e>] [--add-skill <s>] [--remove-skill <s>] [--instructions-section "<heading>" --instructions-file <path> [--append|--replace]] [--loop <loop>] [--role <role>] [--clear candidates|effort|skills|instructions] [--team <team>] [--json]'

      const refusedOption = args.slice(2).find(arg => arg.startsWith('-') && !agentSetOptions.has(arg))

      if (refusedOption !== undefined)
        return yield* new CliError({ message: `kitman agent set does not take ${refusedOption}; ${takes}` })

      const allAgents = command.flags.allAgents === true
      const agentArg = command.args[0]

      if (allAgents && command.args.length > 0)
        return yield* new CliError({ message: 'Cannot pass both an Agent id and --all-agents.' })

      if ((!allAgents && agentArg === undefined) || command.args.length > 1)
        return yield* new CliError({ message: `Usage: kitman agent set ${takes.slice('it takes '.length)}` })

      const agentIds = allAgents
        ? []
        : (agentArg ?? '')
            .split(',')
            .map(part => part.trim())
            .filter(part => part !== '')

      const firstAgent = agentIds[0]

      if (!allAgents && firstAgent === undefined)
        return yield* new CliError({
          message: `kitman agent set requires at least one Agent id or --all-agents; ${takes}`
        })

      const whenPredicate = yield* readAgentRuleWhenFlag(command.flags.when)

      const profiles =
        command.flags.profile === undefined
          ? undefined
          : command.flags.profile
              .split(',')
              .map(part => part.trim())
              .filter(part => part !== '')

      if (profiles !== undefined && profiles.length === 0)
        return yield* new CliError({ message: '--profile requires at least one Model Profile name.' })

      const typedEffort = command.flags.effort === undefined ? undefined : parseAgentEffort(command.flags.effort)

      if (command.flags.effort !== undefined && typedEffort === undefined)
        return yield* new CliError({
          message: `Invalid --effort "${command.flags.effort}". Expected low, medium, high, or xhigh.`
        })

      const addSkills = command.flags.addSkills
      const removeSkills = command.flags.removeSkills
      const hasSkillPatch = addSkills !== undefined || removeSkills !== undefined
      const instructionsSection = command.flags.instructionsSection?.trim()
      const instructionsFile = command.flags.instructionsFile
      const instructionsMode = command.flags.instructionsMode

      if ((instructionsSection === undefined) !== (instructionsFile === undefined))
        return yield* new CliError({
          message: '--instructions-section and --instructions-file must be passed together.'
        })

      if (instructionsMode !== undefined && instructionsSection === undefined)
        return yield* new CliError({
          message: '--append and --replace require --instructions-section and --instructions-file.'
        })

      if (instructionsSection !== undefined && !/^## \S[^\r\n]*$/u.test(instructionsSection))
        return yield* new CliError({
          message: `Invalid --instructions-section "${instructionsSection}". Expected a "## Heading".`
        })

      const clearSet = new Set<string>()

      for (const field of command.flags.clearFields ?? []) {
        if (field !== 'candidates' && field !== 'effort' && field !== 'skills' && field !== 'instructions')
          return yield* new CliError({
            message: `Invalid --clear field "${field}". Expected candidates, effort, skills, or instructions.`
          })
        clearSet.add(field)
      }

      if (profiles !== undefined && clearSet.has('candidates'))
        return yield* new CliError({ message: 'Cannot pass both --profile and --clear candidates.' })

      if (typedEffort !== undefined && clearSet.has('effort'))
        return yield* new CliError({ message: 'Cannot pass both --effort and --clear effort.' })

      if (hasSkillPatch && clearSet.has('skills'))
        return yield* new CliError({ message: 'Cannot pass --add-skill/--remove-skill with --clear skills.' })

      if (instructionsSection !== undefined && clearSet.has('instructions'))
        return yield* new CliError({
          message: 'Cannot pass --instructions-section/--instructions-file with --clear instructions.'
        })

      const instructionText =
        instructionsFile === undefined
          ? undefined
          : yield* (yield* FileSystem.FileSystem).readFileString(instructionsFile).pipe(
              Effect.mapError(
                error =>
                  new CliError({
                    message: `Cannot read --instructions-file "${instructionsFile}": ${error.message}`
                  })
              )
            )

      const targetMatch: AgentRuleMatch = {
        ...(allAgents || firstAgent === undefined
          ? undefined
          : { agent: agentIds.length === 1 ? firstAgent : agentIds }),
        ...(command.flags.agentRole === undefined ? undefined : { role: command.flags.agentRole }),
        ...(command.flags.loop === undefined ? undefined : { loop: command.flags.loop }),
        ...(whenPredicate === undefined ? undefined : { facts: whenPredicate })
      }

      const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
      const session = yield* requiredSessionForApi(apiUrl)
      const authed = yield* clientFor(apiUrl, session)
      const workspaceId = yield* activeWorkspaceId(command.flags)
      const teamRef = command.flags.team
      const teamId = teamRef === undefined ? undefined : (yield* teamNamed(authed, workspaceId, teamRef)).id
      const query = teamId === undefined ? {} : { teamId }
      const list = yield* authed.listAgentRules(workspaceId, query)
      const canonical = canonicalAgentRuleMatch(targetMatch)
      const existing = list.items.findLast(rule => canonicalAgentRuleMatch(rule.match) === canonical)

      const nextSkills = !hasSkillPatch
        ? undefined
        : (() => {
            const add = [...(existing?.set.skills?.add ?? [])]
            const remove = [...(existing?.set.skills?.remove ?? [])]

            const removeFrom = (target: string[], name: string) => {
              const at = target.indexOf(name)

              if (at !== -1) target.splice(at, 1)
            }

            for (const name of addSkills ?? []) {
              removeFrom(remove, name)

              if (!add.includes(name)) add.push(name)
            }

            for (const name of removeSkills ?? []) {
              removeFrom(add, name)

              if (!remove.includes(name)) remove.push(name)
            }

            return {
              ...(add.length === 0 ? undefined : { add }),
              ...(remove.length === 0 ? undefined : { remove })
            }
          })()

      const nextInstructions =
        instructionsSection === undefined || instructionText === undefined
          ? undefined
          : (() => {
              const incoming = {
                section: instructionsSection,
                mode: instructionsMode ?? ('append' as const),
                text: instructionText
              }

              const current = existing?.set.instructions ?? []
              const at = current.findIndex(entry => entry.section.trim() === instructionsSection)

              if (at === -1) return [...current, incoming]

              return current.flatMap((entry, index) => {
                if (index === at) return [incoming]

                return entry.section.trim() === instructionsSection ? [] : [entry]
              })
            })()

      const saved =
        existing === undefined
          ? yield* authed.createAgentRule(workspaceId, {
              ...query,
              match: targetMatch,
              set: {
                ...(profiles === undefined ? undefined : { candidates: profiles }),
                ...(typedEffort === undefined ? undefined : { effort: typedEffort }),
                ...(nextSkills === undefined ? undefined : { skills: nextSkills }),
                ...(nextInstructions === undefined ? undefined : { instructions: nextInstructions })
              }
            })
          : yield* authed.updateAgentRule(workspaceId, existing.id, {
              ...query,
              set: {
                ...(clearSet.has('candidates')
                  ? { candidates: null }
                  : profiles === undefined
                    ? undefined
                    : { candidates: profiles }),
                ...(clearSet.has('effort')
                  ? { effort: null }
                  : typedEffort === undefined
                    ? undefined
                    : { effort: typedEffort }),
                ...(clearSet.has('skills')
                  ? { skills: null }
                  : nextSkills === undefined
                    ? undefined
                    : { skills: nextSkills }),
                ...(clearSet.has('instructions')
                  ? { instructions: null }
                  : nextInstructions === undefined
                    ? undefined
                    : { instructions: nextInstructions })
              }
            })

      if (command.flags.json) return yield* printJson(saved)

      return yield* Console.log(formatAgentRule(saved))
    }

    if (command.action === 'unset') {
      const takes =
        'it takes <agent[,<agent>...]|--all-agents> [--when <predicate JSON or @file>] [--loop <loop>] [--role <role>] [--team <team>] [--json]'

      const refusedOption = args.slice(2).find(arg => arg.startsWith('-') && !agentUnsetOptions.has(arg))

      if (refusedOption !== undefined)
        return yield* new CliError({ message: `kitman agent unset does not take ${refusedOption}; ${takes}` })

      const allAgents = command.flags.allAgents === true
      const agentArg = command.args[0]

      if (allAgents && command.args.length > 0)
        return yield* new CliError({ message: 'Cannot pass both an Agent id and --all-agents.' })

      if ((!allAgents && agentArg === undefined) || command.args.length > 1)
        return yield* new CliError({ message: `Usage: kitman agent unset ${takes.slice('it takes '.length)}` })

      const agentIds = allAgents
        ? []
        : (agentArg ?? '')
            .split(',')
            .map(part => part.trim())
            .filter(part => part !== '')

      const firstAgent = agentIds[0]

      if (!allAgents && firstAgent === undefined)
        return yield* new CliError({
          message: `kitman agent unset requires at least one Agent id or --all-agents; ${takes}`
        })

      const whenPredicate = yield* readAgentRuleWhenFlag(command.flags.when)

      const targetMatch: AgentRuleMatch = {
        ...(allAgents || firstAgent === undefined
          ? undefined
          : { agent: agentIds.length === 1 ? firstAgent : agentIds }),
        ...(command.flags.agentRole === undefined ? undefined : { role: command.flags.agentRole }),
        ...(command.flags.loop === undefined ? undefined : { loop: command.flags.loop }),
        ...(whenPredicate === undefined ? undefined : { facts: whenPredicate })
      }

      const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
      const session = yield* requiredSessionForApi(apiUrl)
      const authed = yield* clientFor(apiUrl, session)
      const workspaceId = yield* activeWorkspaceId(command.flags)
      const teamRef = command.flags.team
      const teamId = teamRef === undefined ? undefined : (yield* teamNamed(authed, workspaceId, teamRef)).id
      const query = teamId === undefined ? {} : { teamId }
      const list = yield* authed.listAgentRules(workspaceId, query)
      const canonical = canonicalAgentRuleMatch(targetMatch)
      const existing = list.items.findLast(rule => canonicalAgentRuleMatch(rule.match) === canonical)

      if (existing === undefined)
        return yield* new CliError({
          message: `No Agent Rule matches ${formatAgentRuleMatch(targetMatch)}.`
        })

      const deleted = yield* authed.deleteAgentRule(workspaceId, existing.id, query)

      if (command.flags.json) return yield* printJson(deleted)

      const owner = deleted.owner.teamId === undefined ? 'workspace' : `team:${deleted.owner.teamId}`

      return yield* Console.log(
        `Deleted Agent Rule ${deleted.id} (${formatAgentRuleMatch(targetMatch)}, rev ${deleted.revision}, ${owner})`
      )
    }

    if (command.action === 'resolve') {
      const takes =
        'it takes <agent> [--team <team>] [--loop <loop>] [--role <role>] [--task <task>] [--fact <name>=<value>]... [--json]'

      const refusedOption = args.slice(2).find(arg => arg.startsWith('-') && !agentResolveOptions.has(arg))

      if (refusedOption !== undefined)
        return yield* new CliError({ message: `kitman agent resolve does not take ${refusedOption}; ${takes}` })

      const agentArg = command.args[0]

      if (agentArg === undefined || command.args.length > 1)
        return yield* new CliError({ message: `Usage: kitman agent resolve ${takes.slice('it takes '.length)}` })

      const facts = yield* parseAgentResolveFacts(command.flags.facts ?? [])
      const workspaceId = yield* activeWorkspaceId(command.flags)
      const teamRef = command.flags.team ?? (yield* optionalActiveTeamId(command.flags))
      const teamId = teamRef === undefined ? undefined : (yield* teamNamed(client, workspaceId, teamRef)).id

      const resolved = yield* client.resolveAgent(workspaceId, {
        ...(teamId === undefined ? undefined : { teamId }),
        agent: agentArg,
        ...(command.flags.loop === undefined ? undefined : { loop: command.flags.loop }),
        ...(command.flags.agentRole === undefined ? undefined : { role: command.flags.agentRole }),
        ...(command.flags.taskId === undefined ? undefined : { taskId: command.flags.taskId }),
        ...(facts === undefined ? undefined : { facts })
      })

      if (command.flags.json) return yield* printJson(resolved)

      return yield* Console.log(formatAgentResolveOutput(resolved))
    }

    return yield* new CliError({
      message: `Unknown agent command: ${command.action}. Use kitman agent list, report, resolve, rules, set, or unset.`
    })
  })
}

/** `run start`'s Input: one `--input` JSON object, or `--input <field>=<value>` for each field. */
const runStartInput = (given: readonly string[]) =>
  Effect.gen(function* () {
    const [first] = given

    if (first === undefined) return undefined

    if (given.length === 1 && first.trimStart().startsWith('{'))
      return yield* parseJsonInput(first, 'run start --input')

    const fields: { [field: string]: JsonValue } = {}

    for (const assignment of given) {
      const parsed = inputAssignment(assignment)

      if (parsed === undefined || 'unset' in parsed)
        return yield* new CliError({
          message: `run start --input ${assignment} is neither a JSON object nor <field>=<value>, such as branch=release/1.x`
        })

      fields[parsed.field] = parsed.value
    }

    return fields
  })

/** A `field=value` assignment: the value as JSON when it parses, else the text; an empty value unsets the field. */
export const inputAssignment = (assignment: string) => {
  const at = assignment.indexOf('=')

  if (at <= 0) return undefined
  const field = assignment.slice(0, at)
  const text = assignment.slice(at + 1)

  if (text === '') return { field, unset: true as const }

  return { field, value: Option.getOrElse(decodeJsonStringOption(text), (): JsonValue => text) }
}

function loopCommand(args: readonly string[]): CliEffect {
  const command = parseCommand(args)

  if (['list', 'starts', 'show', 'when'].includes(command.action)) return programLoopCommand(command)

  if (command.action === 'input') return loopInputCommand(command)

  if (['catalog', 'validate', 'test'].includes(command.action)) return loopCatalogCommand(args)

  if (command.action === 'outline') return loopOutline(command)

  if (command.action === 'fork') return scaffoldKit(command.args[1] ?? '.', { fork: requiredArg(command, 'a Loop id') })

  return Effect.fail(
    new CliError({
      message: `Unknown loop command: ${command.action || '(missing)'}. Start a Run with kitman run start <loop> "<words>".`
    })
  )
}

function loopCatalogCommand(args: readonly string[]): CliEffect {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
    const client = yield* loopClientFor(apiUrl)
    const teamId = yield* activeTeamId(command.flags)

    if (command.action === 'list' || command.action === 'catalog') {
      const response = yield* client.requestJson('listLoops', `/loops${loopListQuery(teamId, command.flags.limit)}`)

      return yield* printOperationalResult(command, response)
    }

    const loopRef = requiredArg(command, 'Loop')

    if (command.action === 'show') {
      const response = yield* client.requestJson(
        'getLoop',
        `/loops/${encodeURIComponent(loopRef)}?teamId=${encodeURIComponent(teamId)}`
      )

      return yield* printOperationalResult(command, response)
    }

    if (command.action === 'validate' || command.action === 'test') {
      const input = yield* operationalInput(command, `loop ${command.action}`)

      const response = yield* client.requestJson(
        `loop${capitalize(command.action)}`,
        `/loops/${encodeURIComponent(loopRef)}/${command.action}`,
        {
          method: 'POST',
          body: { teamId, loopRef, ...input }
        }
      )

      return yield* printOperationalResult(command, response)
    }

    return yield* new CliError({ message: `Unknown command: ${args.join(' ')}` })
  })
}

/** The id of the Workspace's Task Type with this name, in any case, or this id. */
const taskTypeNamed = (client: KitmanEffectClient, workspaceId: string, named: string) =>
  Effect.flatMap(client.listTaskTypes(workspaceId), types => {
    const found = types.items.find(type => type.id === named || type.name.toLowerCase() === named.toLowerCase())

    return found === undefined
      ? Effect.fail(
          new CliError({
            message: `No Task Type "${named}"; the Workspace has ${types.items.map(type => type.name).join(', ')}`
          })
        )
      : Effect.succeed(found.id)
  })

/** Where the developer launched from; anything git cannot tell is left out. */
const launchContext = (flags: CommandFlags) =>
  Effect.gen(function* () {
    const git = yield* Git
    const read = (args: readonly string[]) => git(args).pipe(Effect.orElseSucceed(() => ''))
    // The checkout's remote names its repository's Team, which `--no-team` must not take.
    const remoteUrl = flags.noTeam === true ? '' : yield* read(['remote', 'get-url', 'origin'])
    const branch = yield* read(['branch', '--show-current'])
    const teamId = flags.noTeam === true ? undefined : yield* optionalActiveTeamId(flags)

    return {
      ...(teamId === undefined ? undefined : { teamId }),
      ...(remoteUrl === '' ? undefined : { remoteUrl }),
      ...(branch === '' ? undefined : { branch })
    }
  })

const questionLines = (questions: readonly Question[]) => questions.flatMap(questionPromptLines)

/** Kitman's refusals of a reply the person can correct by answering again. */
const refusedReplies: ReadonlySet<string> = new Set(['answer_not_accepted', 'answer_not_offered'])

/** Asks each Question on the terminal, one after another, and answers it; a reply it cannot take is asked again. */
const answerInTerminal = (
  client: Effect.Success<ReturnType<typeof loopClientFor>>,
  runId: string,
  questions: readonly Question[]
) =>
  Effect.forEach(
    questions,
    (question, index) =>
      Effect.gen(function* () {
        const progress = questions.length > 1 ? [`(${index + 1} of ${questions.length})`] : []

        yield* Effect.forEach([...progress, ...questionPromptLines(question)], line => Console.log(line), {
          discard: true
        })

        for (;;) {
          let reply = readReply(question, yield* promptLine(answerPrompt(question)))

          while ('retry' in reply) {
            yield* Console.log(`  ${reply.retry}`)
            reply = readReply(question, yield* promptLine(answerPrompt(question)))
          }

          const key = yield* idempotencyKey(undefined, 'run-answer')
          const { answer } = reply

          const refused = yield* client
            .answerRun(runId, { value: answer, question: question.id, idempotencyKey: key })
            .pipe(
              Effect.andThen(Console.log(`Answered ${question.stepKey}: ${answer}`)),
              Effect.as(undefined),
              Effect.catchIf(
                error => error instanceof KitmanClientError && error.code === 'question_not_open',
                error =>
                  Console.log(
                    `Not answered: ${question.stepKey} was settled while it waited here. ${error.responseMessage ?? error.message}`
                  ).pipe(Effect.as(undefined))
              ),
              Effect.catchIf(
                error => error instanceof KitmanClientError && refusedReplies.has(error.code ?? ''),
                error =>
                  Effect.succeed(error instanceof KitmanClientError ? (error.responseMessage ?? error.message) : '')
              )
            )

          if (refused === undefined) return

          yield* Console.log(`  ${refused}`)
        }
      }),
    { discard: true }
  )

const claimLines = (step: RunShow['steps'][number]) =>
  step.output === undefined
    ? []
    : RuntimeType.isJsonObject(RuntimeType.toJsonValue(step.output))
      ? Object.entries(RuntimeType.toJsonObject(step.output)).map(
          ([field, value]) => `  Claim ${field}: ${RuntimeType.isString(value) ? value : encodeJsonStringSync(value)}`
        )
      : [`  Claim: ${encodeJsonStringSync(RuntimeType.toJsonValue(step.output))}`]

const evidenceLines = (evidence: RunShow['evidence']) =>
  evidence.flatMap(entry => {
    const neverRan = [
      ...(entry.newNotRun ?? []).map(test => `  Never ran: ${test} (new)`),
      ...(entry.skippedSinceBaseline ?? []).map(test => `  Never ran: ${test} (ran on the base branch)`)
    ]

    return [
      `Evidence ${entry.step} ${entry.name}: ${entry.status}${entry.preExisting ? ' (pre-existing)' : ''}${neverRan.length === 0 ? '' : `, ${neverRan.length} test${neverRan.length === 1 ? '' : 's'} never ran`} at tree ${entry.tree} (${entry.revision}, ${entry.durationMs}ms)`,
      ...(entry.failedTests ?? []).map(test => `  Failed: ${test}`),
      ...neverRan
    ]
  })

/** Waits up to ten seconds for a steer sent to a live Session to be delivered or to fail. */
const steerOutcome = (
  client: Effect.Success<ReturnType<typeof loopClientFor>>,
  runId: string,
  sent: RunShow['steers'][number]
) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 20; tries++) {
      const steer = (yield* client.showRun(runId)).steers.find(entry => entry.id === sent.id)

      if (steer !== undefined && steer.delivery !== 'queued') return steer
      yield* Effect.sleep('500 millis')
    }

    return sent
  })

const closureLine = (closure: RunClosure) =>
  `Closed as ${closure.kind} by ${closure.closedByUserId} at ${closure.closedAt}${closure.reason === undefined ? '' : `: ${closure.reason}`}`

const intentLines = (intent: RunIntent) => {
  const { current } = intent

  if (current === undefined) return ['No Intent: the Run started before Runs had one']

  return [
    `Intent v${current.version} (corrections ${current.corrections ? 'on' : 'off'})`,
    `  Goal: ${current.goal}`,
    ...(current.doneWhen.length === 0
      ? []
      : ['  Done when:', ...current.doneWhen.map(condition => `    - ${condition}`)]),
    ...(current.constraints.length === 0
      ? []
      : [
          '  Constraints:',
          ...current.constraints.map(
            constraint => `    ${constraint.id} [${constraint.severity}, ${constraint.source}] ${constraint.text}`
          )
        ]),
    '  Versions:',
    ...intent.versions.map(
      version => `    v${version.version} ${version.change} by ${version.author.actorId} at ${version.createdAt}`
    )
  ]
}

const driftReportLines = (drift: RunDrift) =>
  drift.reports.flatMap(report => [
    `  ${report.constraintId} [${report.severity}, v${report.intentVersion}] ${report.constraintText}: ${report.status}${report.truncated ? ' (evidence truncated)' : ''}`,
    ...(report.citedPaths.length === 0 ? [] : [`    Cites ${report.citedPaths.join(', ')}`]),
    ...report.history.map(
      entry =>
        `    ${entry.status} at ${entry.at}${entry.actor === undefined ? '' : ` by ${entry.actor.actorId}`}${entry.reason === undefined ? '' : `: ${entry.reason}`}`
    )
  ])

const judgementLines = (drift: RunDrift) =>
  drift.judgements.map(
    (judgement, index) =>
      `Judgement ${index + 1}${judgement.final ? ' (final)' : ''}: ${judgement.status}${judgement.skipReason === undefined ? '' : `: ${judgement.skipReason}`}`
  )

/** `run show`'s part: nothing when no check found anything. */
const shownDriftLines = (drift: RunDrift) => [
  ...(drift.reports.length === 0
    ? []
    : [
        `Drift Reports (${drift.reports.filter(report => report.status !== 'verified' && report.status !== 'dismissed').length} open):`,
        ...driftReportLines(drift)
      ]),
  ...judgementLines(drift)
]

const alignmentLabel = { aligned: 'aligned', not_aligned: 'not aligned', unverified: 'unverified' } as const

const alignmentLines = (alignment: RunAlignment | undefined) =>
  alignment === undefined
    ? []
    : [
        `Alignment: ${alignmentLabel[alignment.verdict]} (Intent v${alignment.intentVersion})`,
        ...alignment.reasons.map(reason => `  ${reason}`)
      ]

const driftLines = (drift: RunDrift) => [
  ...(drift.reports.length === 0 ? ['No Drift Reports', ...judgementLines(drift)] : shownDriftLines(drift)),
  ...drift.boundaries.flatMap(boundary =>
    boundary.uncheckedReason === undefined ? [] : [`Unchecked at ${boundary.stepKey}: ${boundary.uncheckedReason}`]
  )
]

const graphNodeText = (node: RunGraphNode) =>
  `${node.name} ${node.kind} ${runDisplayLabels[node.status]}${node.outcome === undefined ? '' : `, ${node.outcome}`}${node.attempts.length > 1 ? `, ${node.attempts.length} attempts` : ''}`

const ticketText = (ticket: RunGraphTicket) =>
  `${ticket.key} ${ticket.outcome === undefined ? runDisplayLabels[ticket.status] : ticketOutcomeLabels[ticket.outcome]}`

const graphColumnText = (column: RunGraphColumn) =>
  column.kind === 'wave'
    ? `Wave ${column.wave}: ${column.tickets.map(ticketText).join(' · ')}`
    : column.nodes.map(graphNodeText).join(' · ')

const displayGlyphs: Record<RunDisplayState, string> = {
  queued: '○',
  running: '◐',
  paused: '‖',
  needs_you: '?',
  blocked: '▲',
  failed: '✗',
  stopped: '■',
  succeeded: '✓',
  partial: '◑'
}

/** A Run's word and reason, then the retries its reason does not already name. */
const runStatusWords = ({ word, reason, facts: { retries } }: RunProjectedStatus) => {
  const retried = retries === 0 ? undefined : `${retries} ${retries === 1 ? 'retry' : 'retries'}`

  return [word, reason, reason === retried ? undefined : retried]
    .flatMap(part => (part === undefined ? [] : [terminalText(part)]))
    .join(' · ')
}

const runListLine = (item: RunListItem | GraphlessRunListItem) =>
  [
    runStatusWords(item.projectedStatus),
    'miniGraph' in item ? item.miniGraph.map(state => displayGlyphs[state]).join('') : '',
    item.task === undefined ? item.loop.title : `${item.task.key} ${item.task.title}`,
    'stepTitle' in item && item.stepTitle !== undefined ? terminalText(item.stepTitle) : '',
    item.run.id
  ]
    .filter(part => part !== '')
    .join('  ')

const tokenWords = (tokens: TokenUsage | TokenTotal) =>
  `${tokenCountWords(tokens.input)} input, ${tokenCountWords(tokens.output)} output, ${tokenCountWords(tokens.cached)} cached`

const stepTokenLines = (step: RunShow['steps'][number]) =>
  step.tokens !== undefined
    ? [`  Tokens: ${tokenWords(step.tokens)}`]
    : step.attempts.some(attempt => attempt.tokens === 'none')
      ? ['  Tokens: none reported']
      : []

const reportedTokenWords = (tokens: TokenUsage | TokenTotal | undefined) =>
  tokens === undefined ? 'none reported' : tokenWords(tokens)

const runTokenLines = ({ tokens, tokensWithChildRuns }: RunShow) => [
  `Tokens with Child Runs: ${reportedTokenWords(tokensWithChildRuns)}`,
  `Tokens, the Run’s own: ${reportedTokenWords(tokens)}`
]

/** What each Step the Run reached ran in, one line for each sandbox. */
const ranInLines = (graph: RunShow['graph']) => {
  const nodes = graph.columns.flat()

  return RunnerExecutionBackendKinds.flatMap(backend => {
    const ranIn = nodes.filter(node => sandboxOfNode(node) === backend)

    return ranIn.length === 0 ? [] : [`Ran in ${backend}: ${ranIn.map(node => node.name).join(', ')}`]
  })
}

const runShowLines = (shown: RunShow) => [
  `Run ${shown.run.id}: ${runStatusWords(shown.projectedStatus)}`,
  ...(shown.display.summary === undefined || shown.display.summary === shown.projectedStatus.reason
    ? []
    : [`Now: ${shown.display.summary}`]),
  ...(shown.graph.outline === undefined
    ? runGraphLayout(shown.graph).map((column, index) => `${index + 1}. ${graphColumnText(column)}`)
    : [
        'Outline:',
        ...runOutlineText(shown.graph.outline)
          .split('\n')
          .map(line => `  ${line}`)
      ]),
  ...(shown.run.sandbox === undefined ? [] : [`Started in: ${runSandboxLabels[shown.run.sandbox]}`]),
  ...ranInLines(shown.graph),
  ...shown.closures.map((closure, index) => (index === 0 ? closureLine(closure) : `Earlier: ${closureLine(closure)}`)),
  ...alignmentLines(shown.run.alignment),
  ...(shown.run.loopDigest === undefined
    ? []
    : [
        `Loop${shown.run.loopVersion === undefined ? '' : ` ${shown.run.loopVersion}`}${shown.run.loopLayer === undefined ? '' : ` from the ${shown.run.loopLayer} layer`}, digest ${shown.run.loopDigest}`
      ]),
  ...(shown.header.baseBranch === undefined
    ? []
    : [`Base branch: ${shown.header.baseBranch.branch}, from ${baseBranchLayerWords[shown.header.baseBranch.layer]}`]),
  ...(shown.header.isolationNotice === undefined ? [] : [shown.header.isolationNotice]),
  ...(shown.header.inputSources === undefined
    ? []
    : [
        `Input: ${shown.header.inputSources.map(source => `${source.field} from ${inputSourceWords(source)}`).join('; ')}`
      ]),
  ...(shown.run.failureSummary === undefined ? [] : [`Failure: ${shown.run.failureSummary}`]),
  ...(shown.run.retriedBy === undefined
    ? []
    : [`Retried by Run ${shown.run.retriedBy.runId}: ${terminalText(shown.run.retriedBy.reason)}`]),
  ...runTokenLines(shown),
  ...shown.steps.flatMap(step => [
    `Step ${step.name}: ${step.status} (attempt ${step.attempts.length})`,
    ...(step.fallback === undefined ? [] : [`  ${terminalText(stepFallbackWords(step.fallback))}`]),
    ...stepTokenLines(step),
    ...claimLines(step)
  ]),
  ...evidenceLines(shown.evidence),
  ...(shown.stalledChecks ?? []).map(stall => terminalText(checkStallWords(stall))),
  ...(shown.failedDeploys ?? []).flatMap(deploy => {
    const tail = deploy.outputTail.replace(/\n+$/u, '')

    return [
      `Deploy ${terminalText(deploy.step)}: ${deploy.status}${deploy.exitCode === undefined ? '' : ` (exit code ${deploy.exitCode})`}`,
      ...(tail === '' ? [] : tail.split('\n').map(line => `  ${terminalText(line)}`))
    ]
  }),
  ...shown.steers.map(
    steer => `Steer ${steer.delivery}${steer.step === undefined ? '' : ` in ${steer.step}`}: ${steer.text}`
  ),
  ...questionLines(shown.questions.filter(question => question.status === 'open')),
  ...shown.artifacts.flatMap(artifact => [`Artifact ${artifact.kind}: ${artifact.title}`, artifact.text]),
  ...shown.children.map(child => `Child ${child.name}: ${child.runId} ${child.status}`),
  ...shown.waiting.map(waiting =>
    waiting.kind === 'queue'
      ? waiting.quotaUntil !== undefined
        ? `${waiting.name}: ${queueWords(waiting)}`
        : `${waiting.unrunnable !== undefined ? 'Waiting for a Runner that can run' : waiting.updating !== undefined ? 'Waiting for a Runner to update for' : waiting.givenBack !== undefined ? 'Waiting for a Runner that finishes' : 'Waiting for a Runner slot for'} ${waiting.name}: ${queueWords(waiting)}`
      : `Waiting on ${waiting.kind} ${waiting.name}`
  )
]

const myTeamsSections = [
  ['needsYou', 'Needs you'],
  ['waitingOnYou', 'Waiting on you'],
  ['working', 'Working'],
  ['finished', 'Finished']
] as const

const myTeamsCardLine = (card: MyTeams['needsYou'][number]) => {
  const latest = card.runs[0]

  return [
    `  ${card.task?.key ?? card.id} ${card.task?.title ?? latest?.loopId ?? ''}`,
    ...(latest === undefined ? [] : [`run ${latest.id} ${latest.status}`]),
    ...(latest?.alignment === undefined
      ? []
      : [
          `${alignmentLabel[latest.alignment.verdict]}${latest.alignment.reasons.length === 0 ? '' : `: ${latest.alignment.reasons.join('; ')}`}`
        ]),
    ...card.questions.map(question => `asks: ${question.prompt}`),
    ...card.changeRequests.map(changeRequest => `review ${changeRequest.url}`),
    ...card.proposals.map(proposal => `decide: ${proposal.title}`),
    ...(latest === undefined ? [] : [latest.projectedStatus.word])
  ].join(' · ')
}

const inboxActionLabel = {
  answer: 'Answer',
  review: 'Review',
  decide: 'Decide',
  retry: 'Retry',
  runner_offline: 'Runner offline',
  start: 'Start'
} as const

const inboxItemLine = (item: InboxItem) => {
  const [latest] = item.notifications

  return [
    `${item.unread > 0 ? '* ' : '  '}${latest?.title ?? ''}: ${latest?.body ?? ''}`,
    ...(latest?.actorName === undefined ? [] : [`by ${latest.actorName}`]),
    ...(item.action === undefined ? [] : [`[${inboxActionLabel[item.action]}]`]),
    `(${latest?.link ?? ''})`,
    `${item.subject.kind}:${item.subject.id}`
  ].join(' ')
}

const inboxSubjectKinds = [
  'task',
  'run',
  'proposal',
  'memory',
  'mission_update',
  'runner',
  'mission',
  'forge_connection',
  'agent_rule'
] as const

const inboxSubjectOf = (ref: string) => {
  const separator = ref.indexOf(':')
  const kind = inboxSubjectKinds.find(known => known === ref.slice(0, separator))
  const id = ref.slice(separator + 1)

  return kind !== undefined && id !== ''
    ? Effect.succeed({ kind, id })
    : Effect.fail(
        new CliError({
          message: `${ref} is not an Inbox item; name it as task:<id>, run:<id>, proposal:<id> or mission_update:<id>`
        })
      )
}

const inboxActions = new Set([
  'list',
  'my-teams',
  'read',
  'unread',
  'done',
  'undone',
  'snooze',
  'unsnooze',
  'unsubscribe'
])

const inboxFilterOf = (flags: CommandFlags): InboxFilter | undefined =>
  flags.done === true ? 'done' : flags.snoozed === true ? 'snoozed' : flags.unread === true ? 'unread' : undefined

function inboxCommand(args: readonly string[]): CliEffect {
  return Effect.gen(function* () {
    const command = parseCommand(inboxActions.has(args[1] ?? '') ? args : ['inbox', 'list', ...args.slice(1)])
    const client = yield* loopClientFor(yield* resolveApiUrl(command.flags.apiUrl))
    const workspaceId = yield* activeWorkspaceId(command.flags)

    if (command.action === 'my-teams') {
      const view = yield* client.showMyTeams(
        workspaceId,
        command.flags.team === undefined ? {} : { teamId: command.flags.team }
      )

      if (command.flags.json) return yield* printJson(view)

      return yield* Effect.forEach(
        myTeamsSections.flatMap(([section, title]) => [
          `${title} (${view[section].length})`,
          ...view[section].map(myTeamsCardLine)
        ]),
        line => Console.log(line),
        { discard: true }
      )
    }

    if (command.action === 'list') {
      const filter = inboxFilterOf(command.flags)
      const listed = yield* client.listInbox(workspaceId, filter === undefined ? {} : { filter })

      if (command.flags.json) return yield* printJson(listed)

      return yield* Effect.forEach(
        listed.items.length === 0 ? ['You’re all caught up.'] : listed.items.map(inboxItemLine),
        line => Console.log(line),
        { discard: true }
      )
    }

    if (command.args.length === 0)
      return yield* new CliError({ message: `inbox ${command.action} requires at least one item` })

    const counts = yield* Effect.gen(function* () {
      if (command.action === 'unsubscribe')
        return yield* client.unsubscribeFromTasks(workspaceId, { taskIds: command.args })
      const subjects = yield* Effect.forEach(command.args, inboxSubjectOf)

      switch (command.action) {
        case 'read':
          return yield* client.markInboxRead(workspaceId, { subjects })
        case 'unread':
          return yield* client.markInboxUnread(workspaceId, { subjects })
        case 'done':
          return yield* client.markInboxDone(workspaceId, { subjects })
        case 'undone':
          return yield* client.markInboxUndone(workspaceId, { subjects })
        case 'unsnooze':
          return yield* client.unsnoozeInbox(workspaceId, { subjects })
        default: {
          const until = command.flags.snoozeUntil

          if (until === undefined) return yield* new CliError({ message: 'inbox snooze requires --until <time>' })

          return yield* client.snoozeInbox(workspaceId, { subjects, until })
        }
      }
    })

    return yield* command.flags.json
      ? printJson(counts)
      : Console.log(`${counts.items} in your Inbox, ${counts.unread} unread`)
  })
}

const transcriptEventLine = (event: AgentEvent) => {
  switch (event.kind) {
    case 'message':
      return `${event.role}: ${event.text}`
    case 'tool_call':
      return `tool ${event.name} ${encodeJsonStringSync(event.arguments)}`
    case 'tool_result':
      return `${event.isError === true ? 'tool error' : 'tool result'}: ${event.output}`
    case 'file':
      return `${event.change} ${event.path}`
    case 'question':
    case 'answer':
    case 'steer':
      return `${event.kind}: ${event.text}`
    case 'secret_refused':
      return `refused ${event.reference ?? 'a tunnel'} for ${event.host}: ${event.reason}`
    case 'command_out_of_memory':
      return commandOutOfMemoryLine(event)
    case 'network_host_refused':
      return refusedNetworkHostText(event)
    case 'no_web_search':
      return noWebSearchLine(event)
    case 'private_hosts_ignored':
      return privateHostsIgnoredLine(event)
    case 'open_network_ignored':
      return openNetworkIgnoredLine(event)
    case 'login_removed':
      return loginRemovedLine
    case 'login_only_providers_ignored':
      return loginOnlyProvidersIgnoredLine(event)
    case 'terminal_opened':
      return terminalOpenedLine(event)
    case 'harness_error':
      return `harness error: ${event.text}`
    case 'lifecycle':
      return `session ${event.state}`
  }
}

const transcriptLine = (entry: TranscriptEntry) => `${entry.sequence} ${transcriptEventLine(entry.event)}`

/** A StepAttempt's Transcript entries after `after`, every page of them. */
const transcriptAfter = (client: KitmanEffectClient, runId: string, stepAttemptId: string, after: number) =>
  Effect.gen(function* () {
    const entries: TranscriptEntry[] = []

    for (let cursor: number | undefined = after; cursor !== undefined;) {
      const page: TranscriptPage = yield* client.readTranscript(
        runId,
        stepAttemptId,
        cursor === 0 ? {} : { after: cursor }
      )

      entries.push(...page.items)
      cursor = page.next
    }

    return entries
  })

/** The asked Step's attempt, its latest by default; every Step's latest without `step`. */
const askedAttempts = (attempts: readonly StepAttempt[], step: string | undefined, attempt: number | undefined) => {
  const latest = new Map<string, StepAttempt>()

  for (const candidate of attempts)
    if (
      (step === undefined || candidate.stepKey === step) &&
      (attempt === undefined || candidate.attempt === attempt) &&
      candidate.attempt >= (latest.get(candidate.stepKey)?.attempt ?? 0)
    )
      latest.set(candidate.stepKey, candidate)

  return [...latest.values()].sort((left, right) => left.sequence - right.sequence)
}

function transcriptCommand(args: readonly string[]): CliEffect {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const runId = requiredArg(command, 'a Run')
    const client = yield* loopClientFor(yield* resolveApiUrl(command.flags.apiUrl))
    const { stepKey, attempt } = command.flags
    const asked = askedAttempts((yield* client.listStepAttempts(runId)).items, stepKey, attempt)

    if (asked.length === 0)
      return yield* new CliError({
        message: `Run ${runId} has no ${stepKey === undefined ? 'Step attempts' : `attempt of ${stepKey}`}${attempt === undefined ? '' : ` numbered ${attempt}`}`
      })

    const items = yield* Effect.forEach(asked, found =>
      Effect.map(transcriptAfter(client, runId, found.id, 0), entries => ({
        stepKey: found.stepKey,
        attempt: found.attempt,
        stepAttemptId: found.id,
        entries
      }))
    )

    // The Transcript is shown whole to whoever may read it; its Secrets were redacted when it was stored.
    if (command.flags.json) return yield* Console.log(encodeJsonStringSync({ items }))

    for (const item of items) {
      yield* Console.log(`Step ${item.stepKey}, attempt ${item.attempt}`)
      yield* Effect.forEach(item.entries, entry => Console.log(transcriptLine(entry)), { discard: true })
    }
  })
}

const settledRunStatuses: ReadonlySet<string> = new Set(['completed', 'failed', 'canceled', 'expired'])

/**
 * Prints the Run's progress and its agents' new Transcript entries until it settles. A Transcript the person may not
 * read is reported once, with its reason, and the Run's progress goes on.
 */
const followTranscripts = (
  client: KitmanEffectClient,
  runId: string,
  options: { readonly json: boolean; readonly pollIntervalMs: number }
) =>
  Effect.gen(function* () {
    const read = new Map<string, number>()
    const refused = new Set<string>()
    let status: string | undefined

    const show = (value: JsonValue, line: string) => Console.log(options.json ? encodeJsonStringSync(value) : line)

    // ponytail: polls every interval; follow the Run's live channel when entries must show at once.
    for (;;) {
      const run = yield* client.getRun(runId)

      if (run.status !== status) {
        status = run.status
        yield* show({ run: { id: run.id, status: run.status } }, `Run ${run.id}: ${run.status}`)
      }

      for (const attempt of (yield* client.listStepAttempts(runId)).items) {
        if (refused.has(attempt.id)) continue
        const step = { stepKey: attempt.stepKey, attempt: attempt.attempt }

        const entries = yield* transcriptAfter(client, runId, attempt.id, read.get(attempt.id) ?? 0).pipe(
          Effect.catchIf(
            error => error instanceof KitmanClientError && error.status === 403,
            error =>
              Effect.as(
                Effect.andThen(
                  Effect.sync(() => refused.add(attempt.id)),
                  show(
                    { ...step, stepAttemptId: attempt.id, refused: error.responseMessage ?? error.message },
                    `${attempt.stepKey} #${attempt.attempt}: ${error.responseMessage ?? error.message}`
                  )
                ),
                []
              )
          )
        )

        for (const entry of entries) {
          read.set(attempt.id, entry.sequence)
          yield* show({ ...step, ...entry }, `${attempt.stepKey} #${attempt.attempt} ${transcriptLine(entry)}`)
        }
      }

      if (settledRunStatuses.has(run.status)) return
      yield* Effect.sleep(options.pollIntervalMs)
    }
  })

/** What a just-started Run first waits on, read for a few seconds; `pending` when it has yet to reach a wait. */
export const firstWait = (client: KitmanEffectClient, runId: string) =>
  Effect.gen(function* () {
    for (let poll = 0; poll < 10; poll += 1) {
      const { run } = yield* client.showRun(runId)
      const waiting = run.waiting ?? []

      if (waiting.some(wait => wait.kind === 'conversation')) return 'conversation' as const

      if (run.status !== 'running' || waiting.length > 0) return 'other' as const
      yield* Effect.sleep(500)
    }

    return 'pending' as const
  })

/** Renders server-provided explanation sections generically without inspecting `section.kind`. */
export const choiceExplanationLines = (
  attempts: readonly { readonly attempt: number; readonly response: ChoiceExplainResponse }[]
): readonly string[] => {
  const lines: string[] = []

  for (const { attempt, response } of attempts) {
    if (lines.length > 0) lines.push('')
    lines.push(`Step ${response.stepKey} attempt ${attempt} (${response.attemptId})`)

    for (const section of response.explanation.sections) {
      lines.push(`  ${section.title}`)

      for (const item of section.items)
        lines.push(item.detail === undefined ? `    - ${item.label}` : `    - ${item.label} — ${item.detail}`)
    }
  }

  return lines
}

function runCommand(args: readonly string[]): CliEffect {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
    const client = yield* loopClientFor(apiUrl)

    const print = <A>(value: A, lines: (value: A) => readonly string[]) =>
      command.flags.json ? printJson(value) : Effect.forEach(lines(value), line => Console.log(line), { discard: true })

    const printWithQuestions = <A extends { readonly questions: readonly Question[] }>(
      value: A,
      lines: (value: A) => readonly string[]
    ) =>
      command.flags.json ? printJson(value) : Effect.forEach(lines(value), line => Console.log(line), { discard: true })

    if (command.action === 'start') {
      const [loop, ...words] = command.args

      if (loop === undefined) return yield* new CliError({ message: 'run start requires a Loop' })

      if (command.flags.noTeam === true && command.flags.team !== undefined)
        return yield* new CliError({ message: 'run start takes --team or --no-team, not both' })

      const input = yield* runStartInput(command.flags.inputs ?? [])

      const workspaceId = yield* activeWorkspaceId(command.flags)

      const taskTypeId =
        command.flags.taskType === undefined
          ? undefined
          : yield* taskTypeNamed(client, workspaceId, command.flags.taskType)

      const started = yield* client.startRun({
        workspaceId,
        loop,
        ...(words.length === 0 ? undefined : { words: words.join(' ') }),
        ...(taskTypeId === undefined ? undefined : { taskTypeId }),
        ...(input === undefined ? undefined : { input }),
        context: yield* launchContext(command.flags),
        ...(command.flags.constraints === undefined ? undefined : { constraints: command.flags.constraints }),
        ...(command.flags.fresh === true ? { fresh: true } : undefined),
        ...(command.flags.runSandbox === undefined ? undefined : { sandbox: command.flags.runSandbox }),
        ...(yield* blockerOverride(command.flags))
      })

      yield* print(started, value => [
        value.reused === true
          ? `Reused Run ${value.run.id} of ${loop}, already going on its Task; pass --fresh to start another`
          : `Started Run ${value.run.id} of ${loop}`,
        ...(value.task === undefined ? [] : [`Task ${value.task.taskKey}`]),
        ...(value.run.continuesRunId === undefined
          ? []
          : [`Continues the ChangeRequest Run ${value.run.continuesRunId} opened; pass --fresh to start over`]),
        ...(value.inferred.branch === undefined ? [] : [`Branch ${value.inferred.branch}`]),
        ...(value.inferred.outcome === undefined ? [] : [`Outcome ${value.inferred.outcome}`])
      ])

      if (command.flags.json === true || !(yield* isInteractiveTty)) return

      const wait = yield* firstWait(client, started.run.id)

      if (wait === 'conversation')
        return yield* attachConversation({ client, apiUrl, workspaceId, runId: started.run.id, takeOver: false })

      if (wait === 'pending')
        yield* Console.log(
          `Run ${started.run.id} has yet to reach its first wait; if it waits on a conversation, attach with kitman run attach ${started.run.id}`
        )

      return
    }

    if (command.action === 'terminal') {
      const runId = requiredArg(command, 'a Run')

      yield* openRunTerminalCommand({
        client,
        runId,
        mode: 'shell',
        ...(command.flags.runnerId === undefined ? undefined : { runnerId: command.flags.runnerId })
      })

      return
    }

    if (command.action === 'ports') {
      const [runId, subcommand, portArg] = command.args

      if (runId === undefined || runId.length === 0)
        return yield* new CliError({
          message: 'Usage: kitman run ports <run> [open <port>|close <port>] [--runner <runner>] [--json]'
        })

      const runnerFlag = command.flags.runnerId === undefined ? undefined : { runnerId: command.flags.runnerId }

      if (subcommand === undefined) {
        const listed = yield* listRunPortsCommand({ client, runId, ...runnerFlag })

        return yield* print(listed, value =>
          value.ports.length === 0
            ? [`No listening TCP ports in Environment ${value.environmentId}`]
            : value.ports.map(entry => {
                const open = entry.url === undefined ? '' : ` -> ${entry.url}`

                const note =
                  entry.address === 'unknown'
                    ? ' (not listening)'
                    : entry.loopbackOnly
                      ? ` (${entry.address}, loopback only)`
                      : ` (${entry.address})`

                return `${entry.port}${note}${open}`
              })
        )
      }

      if (subcommand === 'open') {
        const opened = yield* openRunPortCommand({ client, runId, portArg, ...runnerFlag })

        return yield* print(opened, value => [
          value.url,
          ...(value.alreadyOpen ? [`Port ${value.guest} was already open on ${value.url}`] : []),
          ...(value.loopbackOnly
            ? [
                `Warning: port ${value.guest} listens only on loopback inside the Environment; bind the server to 0.0.0.0 or :: to reach it.`
              ]
            : !value.listening
              ? [`Note: nothing is listening on port ${value.guest} yet; connections will be refused until it listens.`]
              : [])
        ])
      }

      if (subcommand === 'close') {
        const closed = yield* closeRunPortCommand({ client, runId, portArg, ...runnerFlag })

        return yield* print(closed, value => [
          value.closed ? `Closed port ${value.guest}` : `Port ${value.guest} was not open`
        ])
      }

      return yield* new CliError({
        message: 'Usage: kitman run ports <run> [open <port>|close <port>] [--runner <runner>] [--json]'
      })
    }

    if (command.action === 'attach') {
      const runId = requiredArg(command, 'a Run')

      if (command.flags.end === true) {
        if (command.flags.takeOver === true)
          return yield* new CliError({ message: 'run attach takes --end or --take-over, not both' })

        return yield* endConversation({ client, runId })
      }

      return yield* attachConversation({
        client,
        apiUrl,
        workspaceId: yield* activeWorkspaceId(command.flags),
        runId,
        takeOver: command.flags.takeOver === true
      }).pipe(
        Effect.catchIf(
          error => command.flags.takeOver !== true && 'code' in error && error.code === 'no_open_conversation',
          () =>
            Effect.asVoid(
              openRunTerminalCommand({
                client,
                runId,
                mode: 'attach',
                ...(command.flags.runnerId === undefined ? undefined : { runnerId: command.flags.runnerId })
              })
            )
        )
      )
    }

    if (command.action === 'list') {
      const { team, loop, states, limit, noGraph } = command.flags

      const listed = yield* client.listRuns(yield* activeWorkspaceId(command.flags), {
        ...(team === undefined ? undefined : { teamId: team }),
        ...(loop === undefined ? undefined : { loop }),
        ...(states === undefined ? undefined : { states }),
        ...(limit === undefined ? undefined : { limit }),
        ...(noGraph === true ? { graph: false } : undefined)
      })

      return yield* print(listed, value => (value.items.length === 0 ? ['No Runs'] : value.items.map(runListLine)))
    }

    if (command.action === 'file') {
      const [verb, first, second] = command.args

      if (verb === 'search') {
        if (first === undefined || first.length === 0)
          return yield* new CliError({
            message:
              'Usage: kitman run file search <query> [--regex] [--case-sensitive] [--task <key|id>] [--run <id>] [--loop <loop>] [--check <name>] [--status <status>] [--since <iso>] [--until <iso>] [--name <text>] [--limit <n>] [--cursor <token>]'
          })

        const result = yield* client.searchRunFiles(yield* activeWorkspaceId(command.flags), {
          q: first,
          ...(command.flags.regex === true ? { mode: 'regex' as const } : undefined),
          ...(command.flags.caseSensitive === true ? { caseSensitive: true } : undefined),
          ...(command.flags.taskId === undefined ? undefined : { task: command.flags.taskId }),
          ...(command.flags.runId === undefined ? undefined : { runId: command.flags.runId }),
          ...(command.flags.loop === undefined ? undefined : { loop: command.flags.loop }),
          ...(command.flags.check === undefined ? undefined : { check: command.flags.check }),
          ...(command.flags.status === undefined ? undefined : { status: command.flags.status }),
          ...(command.flags.since === undefined ? undefined : { since: command.flags.since }),
          ...(command.flags.timeUntil === undefined ? undefined : { until: command.flags.timeUntil }),
          ...(command.flags.name === undefined ? undefined : { name: command.flags.name }),
          ...(command.flags.limit === undefined ? undefined : { limit: command.flags.limit }),
          ...(command.flags.cursor === undefined ? undefined : { cursor: command.flags.cursor })
        })

        return yield* print(result, value => [
          ...(value.matches.length === 0
            ? [`No matches across ${value.filesScanned} file${value.filesScanned === 1 ? '' : 's'}`]
            : value.matches.map(hit =>
                [`${hit.file.name}:${hit.lineNumber}`, ...runFileTryWords(hit.file), hit.link, hit.line].join('  ')
              )),
          ...(value.stoppedBy === undefined
            ? []
            : ['Stopped: this search read as much as one request may, and goes on with the cursor below.']),
          ...(value.hasMore && value.nextCursor !== undefined ? [`Next cursor: ${value.nextCursor}`] : [])
        ])
      }

      if (verb === 'read') {
        if (first === undefined || second === undefined)
          return yield* new CliError({
            message: 'Usage: kitman run file read <run> <id> [--offset <bytes>] [--length <bytes>] [--align]'
          })

        const read = yield* client.readRunFile(first, second, {
          ...(command.flags.offset === undefined ? undefined : { offset: command.flags.offset }),
          ...(command.flags.length === undefined ? undefined : { length: command.flags.length })
        })

        // Prefixes collapsed early in the log are only learned from its start, so a read from inside it reads that too.
        const head =
          command.flags.align === true && read.offset > 0
            ? yield* client.readRunFile(first, second, {
                offset: 0,
                length: Math.min(read.offset, maxRunFileTextBytes)
              })
            : undefined

        const body =
          command.flags.align === true
            ? alignCheckLogColumns(read.text, head === undefined ? {} : { before: head.text })
            : read.text

        return yield* print(command.flags.align === true ? { ...read, text: body } : read, value =>
          value.text.length === 0 ? [] : value.text.replace(/\n$/u, '').split('\n')
        )
      }

      if (verb !== 'get' || first === undefined || second === undefined)
        return yield* new CliError({
          message:
            'Usage: kitman run file get <run> <id> [--out path] [--align] | read <run> <id> [--offset n] [--length n] | search <query> [...]'
        })

      const fileRunId = first
      const fileId = second
      const listed = yield* client.listRunFiles(fileRunId)
      const file = 'files' in listed ? listed.files.find(candidate => candidate.id === fileId) : undefined

      if (file === undefined)
        return yield* new CliError({ message: `Run ${fileRunId} has no file ${fileId} you can read` })

      const { urls } = yield* client.runFileUrls(fileRunId, { ids: [fileId], use: 'download' })
      const url = urls.find(candidate => candidate.id === fileId)?.url

      if (url === undefined) return yield* new CliError({ message: `Kitman gave no link to file ${fileId}` })

      const out = command.flags.out ?? localFileName(file.name, file.id)

      if (file.encoding === 'zstd') {
        const stored = `${out}.zst`
        const fs = yield* FileSystem.FileSystem
        const compression = yield* Effect.provide(Effect.service(Compression), Compression.layer)

        yield* downloadVerified(url, stored, file.sha256)
        yield* fs.stream(stored).pipe(
          compression.zstd.decompressStream,
          Stream.run(fs.sink(out)),
          Effect.ensuring(Effect.ignore(fs.remove(stored))),
          Effect.mapError(error => new CliError({ message: `Could not decompress ${file.name}: ${error.message}` }))
        )
      } else yield* downloadVerified(url, out, file.sha256)

      if (command.flags.align === true) {
        const fs = yield* FileSystem.FileSystem

        const text = yield* fs
          .readFileString(out)
          .pipe(Effect.mapError(error => new CliError({ message: `Could not read ${out}: ${error.message}` })))

        yield* fs
          .writeFileString(out, alignCheckLogColumns(text))
          .pipe(Effect.mapError(error => new CliError({ message: `Could not write ${out}: ${error.message}` })))
      }

      return yield* print({ id: file.id, path: out }, value => [`Wrote ${value.id} to ${value.path}`])
    }

    if (command.action === 'test-failures') {
      const result = yield* client.listCheckTestFailures(yield* activeWorkspaceId(command.flags), {
        ...(command.flags.taskId === undefined ? undefined : { task: command.flags.taskId }),
        ...(command.flags.runId === undefined ? undefined : { runId: command.flags.runId }),
        ...(command.flags.loop === undefined ? undefined : { loop: command.flags.loop }),
        ...(command.flags.check === undefined ? undefined : { check: command.flags.check }),
        ...(command.flags.test === undefined ? undefined : { test: command.flags.test }),
        ...(command.flags.since === undefined ? undefined : { since: command.flags.since }),
        ...(command.flags.timeUntil === undefined ? undefined : { until: command.flags.timeUntil }),
        ...(command.flags.limit === undefined ? undefined : { limit: command.flags.limit })
      })

      return yield* print(result, value =>
        value.failures.length === 0
          ? ['No failing tests matched']
          : value.failures.map(
              item =>
                `${item.checkName}  ${item.testName}  ${item.failureCount} failure${item.failureCount === 1 ? '' : 's'} (${item.runCount} run${item.runCount === 1 ? '' : 's'}) since ${item.firstFailedAt}  ${item.latestLink}`
            )
      )
    }

    const runId = requiredArg(command, 'a Run')

    switch (command.action) {
      case 'files':
        return yield* print(
          yield* client.listRunFiles(runId, command.flags.stepKey === undefined ? {} : { step: command.flags.stepKey }),
          runFileLines
        )

      case 'explain': {
        const step = command.flags.stepKey

        const matching = (yield* client.listStepAttempts(runId)).items
          .filter(candidate => step === undefined || candidate.stepKey === step)
          .sort((left, right) => left.sequence - right.sequence || left.attempt - right.attempt)

        if (matching.length === 0)
          return yield* new CliError({
            message: `Run ${runId} has no ${step === undefined ? 'Step attempts' : `attempt of ${step}`}`
          })

        const explained = yield* Effect.forEach(matching, attempt =>
          Effect.map(client.explainChoice(attempt.id), response => ({ attempt: attempt.attempt, response }))
        )

        if (command.flags.json) return yield* printJson(explained.map(item => item.response))

        return yield* Effect.forEach(choiceExplanationLines(explained), line => Console.log(line), { discard: true })
      }

      case 'show': {
        const shown = {
          ...(yield* client.showRun(runId)),
          intent: yield* client.runIntent(runId),
          drift: yield* client.runDrift(runId)
        }

        return yield* printWithQuestions(shown, value => [
          ...runShowLines(value),
          ...intentLines(value.intent),
          ...shownDriftLines(value.drift)
        ])
      }

      case 'drift': {
        const { dismiss, reason } = command.flags

        if (dismiss === undefined) return yield* print(yield* client.runDrift(runId), driftLines)

        if (reason === undefined)
          return yield* new CliError({ message: 'Give your reason for dismissing it with --reason <text>' })

        return yield* print(yield* client.dismissRunDrift(runId, dismiss, { reason }), driftLines)
      }

      case 'intent': {
        const { flags } = command

        const amendments: readonly RunIntentAmend[] = [
          ...(flags.setGoal === undefined ? [] : [{ kind: 'set_goal' as const, goal: flags.setGoal }]),
          ...(flags.addConstraints ?? []).map(constraint => ({ kind: 'add_constraint' as const, constraint })),
          ...(flags.removeConstraints ?? []).map(id => ({ kind: 'remove_constraint' as const, id })),
          ...(flags.corrections === undefined ? [] : [{ kind: 'set_corrections' as const, on: flags.corrections }])
        ]

        let intent = yield* client.runIntent(runId)

        for (const amendment of amendments) intent = yield* client.amendRunIntent(runId, amendment)

        return yield* print(intent, intentLines)
      }

      case 'wait': {
        const until = command.flags.until ?? 'attention'
        let waited = yield* client.waitRun(runId, { until })

        while (waited.reason === 'timeout') waited = yield* client.waitRun(runId, { until })

        if (!command.flags.json && waited.questions.length > 0 && (yield* isInteractiveTty)) {
          yield* Console.log(`Run ${waited.run.id}: ${waited.reason}`)

          return yield* answerInTerminal(client, runId, waited.questions)
        }

        return yield* printWithQuestions(waited, value => [
          `Run ${value.run.id}: ${value.reason}`,
          ...questionLines(value.questions)
        ])
      }

      case 'answer': {
        const value = command.args.slice(1).join(' ')

        if (value === '' && !command.flags.json && (yield* isInteractiveTty)) {
          const open = (yield* client.showRun(runId)).questions.filter(
            question =>
              question.status === 'open' &&
              (command.flags.question === undefined ||
                question.id === command.flags.question ||
                question.stepKey === command.flags.question)
          )

          if (open.length === 0) return yield* new CliError({ message: `Run ${runId} has no open Question` })

          return yield* answerInTerminal(client, runId, open)
        }

        if (value === '') return yield* new CliError({ message: 'run answer requires an answer' })

        const answered = yield* client.answerRun(runId, {
          value,
          ...(command.flags.question === undefined ? undefined : { question: command.flags.question }),
          idempotencyKey: yield* idempotencyKey(command.flags.idempotencyKey, 'run-answer')
        })

        return yield* print(answered, question => [`Answered ${question.stepKey}: ${value}`])
      }

      case 'follow':
        return yield* followTranscripts(client, runId, {
          json: command.flags.json === true,
          pollIntervalMs: command.flags.pollIntervalMs ?? 1000
        })

      case 'steer': {
        const text = command.args.slice(1).join(' ')

        if (text === '') return yield* new CliError({ message: 'run steer requires a note' })

        const sent = yield* client.steerRun(runId, {
          text,
          idempotencyKey: yield* idempotencyKey(command.flags.idempotencyKey, 'run-steer')
        })

        const steer = sent.target === 'session' ? yield* steerOutcome(client, runId, sent.steer) : sent.steer
        const step = steer.step ?? 'the active agent Step'

        if (steer.delivery === 'failed')
          return yield* new CliError({
            message: `The agent Session in ${step} ended before the note reached it; nothing was delivered`
          })

        return yield* print({ ...sent, steer }, () => [
          sent.target === 'next_step'
            ? 'No agent Session is live: the note is queued for the Run’s next agent Step'
            : steer.delivery === 'delivered'
              ? `Delivered to the live agent in ${step}`
              : `Sent to the live agent in ${step}; delivery is not confirmed yet (see kitman run show ${runId})`
        ])
      }

      case 'stop':
        return yield* print(
          yield* client.stopRun(runId, yield* idempotencyKey(command.flags.idempotencyKey, 'run-stop')),
          stopped => [`Stop ${stopped.status}`]
        )
      case 'resume': {
        const steer =
          command.flags.steer === undefined
            ? undefined
            : {
                text: command.flags.steer,
                idempotencyKey: yield* idempotencyKey(command.flags.idempotencyKey, 'run-resume-steer')
              }

        return yield* print(yield* client.resumeRun(runId, steer === undefined ? {} : { steer }), run => [
          `Run ${run.id}: ${run.status}`
        ])
      }

      case 'close': {
        if (command.flags.closure === undefined)
          return yield* new CliError({ message: 'run close requires --complete or --abandoned' })

        return yield* print(
          yield* client.closeRun(runId, {
            kind: command.flags.closure,
            ...(command.flags.reason === undefined ? undefined : { reason: command.flags.reason })
          }),
          run => [`Run ${run.id}: ${run.status}`, ...(run.closure === undefined ? [] : [closureLine(run.closure)])]
        )
      }

      case 'actions':
        return yield* print(yield* client.listRunActions(runId), value =>
          value.items.length === 0 ? ['No actions'] : value.items.map(action => `${action.id}: ${action.title}`)
        )
      case 'children':
        return yield* print(yield* client.listRunChildren(runId), value =>
          value.items.length === 0
            ? ['No Child Runs']
            : value.items.map(
                child =>
                  `${child.runId}: ${child.loop} ${child.status}${child.paused ? ' (paused)' : ''}${child.step === undefined ? '' : ` from ${child.step}`}`
              )
        )
      case 'action': {
        const actionId = command.args[1]

        if (actionId === undefined) return yield* new CliError({ message: 'run action requires an action' })

        return yield* print(
          yield* client.takeRunAction(runId, actionId, {
            ...(yield* blockerOverride(command.flags)),
            ...(command.flags.fresh === true ? { fresh: true } : undefined)
          }),
          taken => [
            taken.reused === true
              ? `${taken.action}: Reused Build ${taken.run.id}, already going on its Task; pass --fresh to start another`
              : `${taken.action}: Run ${taken.run.id} ${taken.run.status}`
          ]
        )
      }

      default:
        return yield* new CliError({ message: `Unknown run command: ${command.action}` })
    }
  })
}

const byteSize = (bytes: number) => {
  const units = ['B', 'KiB', 'MiB', 'GiB']
  const exponent = Math.min(units.length - 1, Math.floor(Math.log(Math.max(bytes, 1)) / Math.log(1024)))

  return exponent === 0 ? `${bytes} B` : `${(bytes / 1024 ** exponent).toFixed(1)} ${units[exponent]}`
}

const runFileLines = (listed: RunFileList) => {
  if (!('files' in listed))
    return [`${listed.count} files; reading them needs access to the content of the Run's repositories`]

  if (listed.files.length === 0) return ['No files']

  return listed.files.map(file =>
    [
      file.id,
      file.name,
      ...runFileTryWords(file),
      file.madeBy,
      file.kind,
      byteSize(file.byteSize),
      file.reason === undefined
        ? file.status
        : `${file.status}: ${file.status === 'refused' && isRunFileRefusalReason(file.reason) ? runFileRefusalWords({ ...file, reason: file.reason }) : file.reason}`
    ].join('  ')
  )
}

/** The current checkout's repository in the Workspace, matched by its origin remote. */
const currentRepoBinding = (client: Effect.Success<ReturnType<typeof loopClientFor>>, workspaceId: string) =>
  Effect.gen(function* () {
    const remote = yield* (yield* Git)(['remote', 'get-url', 'origin']).pipe(Effect.orElseSucceed(() => ''))

    if (remote === '') return yield* new CliError({ message: 'Run this inside a git checkout with an origin' })

    const binding = (yield* client.listRepoBindings(workspaceId)).items.find(
      candidate =>
        candidate.status === 'active' &&
        repositoryKey(candidate.repositoryUrl ?? `https://${candidate.host}/${candidate.owner}/${candidate.name}`) ===
          repositoryKey(remote)
    )

    if (binding === undefined)
      return yield* new CliError({ message: `No repository of the Workspace matches ${remote.trim()}` })

    return binding
  })

const loadVerify = Effect.promise(() => import('./verify'))

const loadSurface = Effect.promise(() => import('./surface'))

function verifyCommand(args: readonly string[]): CliEffect {
  return Effect.gen(function* () {
    if (args[1] === 'run')
      return yield* (yield* loadVerify).verifyRunCommand(args.slice(2), {
        apiUrl: resolveApiUrl,
        runner: runnerStatePaths
      })

    if (args[1] === undefined || args[1] === 'list') return yield* (yield* loadVerify).verifyListCommand(args.slice(2))

    if (args[1] === 'status') return yield* (yield* loadVerify).verifyStatusCommand(args.slice(2))

    if (args[1] === 'wait') return yield* (yield* loadVerify).verifyWaitCommand(args.slice(2))

    if (args[1] === 'cancel') return yield* (yield* loadVerify).verifyCancelCommand(args.slice(2))

    return yield* new CliError({
      message: `Unknown verify command: ${args[1]}. A repository's checks come from its kitman.config.ts or conventional tasks.`
    })
  })
}

/** The value on stdin, without the newline `echo` or a heredoc ends it with. */
const secretValueFromStdin = Stdio.Stdio.pipe(
  Effect.flatMap(stdio => Stream.mkString(Stream.decodeText(stdio.stdin))),
  Effect.map(text => text.replace(/\r?\n$/, ''))
)

/** The Deploy Target `--deploy-target` names, in the `--repository` given or else the current checkout's. */
const namedDeployTarget = (client: KitmanEffectClient, workspaceId: string, flags: ParsedCommand['flags']) =>
  Effect.gen(function* () {
    const { deployTarget: target, repository, hosts } = flags

    if (target === undefined)
      return repository === undefined
        ? undefined
        : yield* new CliError({ message: '--repository goes with --deploy-target <target>' })

    if (hosts !== undefined)
      return yield* new CliError({
        message: 'A Secret for a Deploy Target takes no --host: its deploy gets the value itself'
      })

    const binding = yield* repository === undefined
      ? currentRepoBinding(client, workspaceId)
      : repositoryNamed(client, workspaceId, repository)

    return { deployTarget: { repoBindingId: binding.id, target }, label: deploysTo(binding, target) }
  })

const deploysTo = (repository: { readonly owner: string; readonly name: string } | undefined, target: string) =>
  `deploys of ${repository === undefined ? 'a removed repository' : `${repository.owner}/${repository.name}`} to ${target}`

/** Where each Secret may go: the deploys of its target, or the hosts a Step may send it to. */
const secretDestinations = (client: KitmanEffectClient, workspaceId: string, secrets: readonly SecretSummary[]) =>
  Effect.gen(function* () {
    const bindings = secrets.some(secret => secret.deployTarget !== undefined)
      ? (yield* client.listRepoBindings(workspaceId)).items
      : []

    return secrets.map(({ deployTarget, hosts }) =>
      deployTarget === undefined
        ? hosts.length === 0
          ? 'no hosts'
          : `hosts ${hosts.join(',')}`
        : deploysTo(
            bindings.find(binding => binding.id === deployTarget.repoBindingId),
            deployTarget.target
          )
    )
  })

function secretCommand(args: readonly string[]): CliEffect {
  return Effect.gen(function* () {
    const command = parseCommand(args.length === 1 ? [...args, 'list'] : args)
    const client = yield* loopClientFor(yield* resolveApiUrl(command.flags.apiUrl))
    const workspaceId = yield* activeWorkspaceId(command.flags)

    const teamId =
      command.flags.team === undefined ? undefined : (yield* teamNamed(client, workspaceId, command.flags.team)).id

    const marked = yield* namedDeployTarget(client, workspaceId, command.flags)

    const scope = {
      ...(teamId === undefined ? undefined : { teamId }),
      ...(marked === undefined ? undefined : { deployTarget: marked.deployTarget })
    }

    const where = [
      ...(teamId === undefined && marked !== undefined
        ? []
        : [teamId === undefined ? 'the Workspace' : `Team ${command.flags.team}`]),
      ...(marked === undefined ? [] : [marked.label])
    ].join(', ')

    const print = <A>(value: A, lines: (value: A) => readonly string[]) =>
      command.flags.json ? printJson(value) : Effect.forEach(lines(value), line => Console.log(line), { discard: true })

    switch (command.action) {
      case 'list': {
        if (marked !== undefined)
          return yield* new CliError({
            message: 'secret list takes no --deploy-target: it shows each Secret with its own'
          })

        const listed = yield* client.listSecrets(workspaceId, scope)

        if (command.flags.json) return yield* printJson(listed)

        if (listed.items.length === 0) return yield* Console.log(`No Secrets in ${where}`)

        const destinations = yield* secretDestinations(client, workspaceId, listed.items)

        return yield* Effect.forEach(
          listed.items,
          (secret, index) =>
            Console.log(
              `${secret.name}  ${secret.scope === 'workspace' ? 'workspace' : `team ${secret.teamId}`}  ${destinations[index]}  set by ${secret.setByActorId} at ${secret.setAt}`
            ),
          { discard: true }
        )
      }

      case 'set': {
        const name = requiredArg(command, 'a Secret name')

        if (command.args.length > 1)
          return yield* new CliError({
            message:
              'secret set reads the value from stdin, never from an argument: <command> | kitman secret set <name>'
          })

        const value = yield* secretValueFromStdin

        if (value === '') return yield* new CliError({ message: 'secret set read no value from stdin' })

        const hosts = command.flags.hosts ?? []

        return yield* print(
          yield* client.setSecret(workspaceId, name, {
            value,
            ...scope,
            ...(hosts.length === 0 ? undefined : { hosts })
          }),
          secret => [
            `Set ${secret.name} for ${where}`,
            marked !== undefined
              ? '  Only that deploy gets its value, once a person has approved the deploy files'
              : secret.hosts.length === 0
                ? `  warning: ${secret.name} names no host, so no Step may take it; set it again with --host <host>`
                : `  A Step may send it only to ${secret.hosts.join(', ')}`
          ]
        )
      }

      case 'delete':
        return yield* print(
          yield* client.deleteSecret(workspaceId, requiredArg(command, 'a Secret name'), scope),
          removed => [`Deleted ${removed.removed} from ${where}`]
        )
      case 'move': {
        const owner = yield* ownerTo(client, workspaceId, command)

        return yield* printMoved(
          command,
          yield* client.moveSecret(workspaceId, requiredArg(command, 'a Secret name'), owner.change, scope),
          owner.label
        )
      }

      default:
        return yield* new CliError({ message: `Unknown secret command: ${command.action}` })
    }
  })
}

function registryCommand(args: readonly string[]): CliEffect {
  return Effect.gen(function* () {
    const command = parseCommand(args.length === 1 ? [...args, 'list'] : args)
    const client = yield* loopClientFor(yield* resolveApiUrl(command.flags.apiUrl))
    const workspaceId = yield* activeWorkspaceId(command.flags)

    const teamId =
      command.flags.team === undefined ? undefined : (yield* teamNamed(client, workspaceId, command.flags.team)).id

    const scope = teamId === undefined ? {} : { teamId }
    const where = teamId === undefined ? 'the Workspace' : `Team ${command.flags.team}`

    const print = <A>(value: A, lines: (value: A) => readonly string[]) =>
      command.flags.json ? printJson(value) : Effect.forEach(lines(value), line => Console.log(line), { discard: true })

    const registryPath = (connection: { readonly host: string; readonly pathPrefix?: string }) =>
      connection.pathPrefix === undefined ? connection.host : `${connection.host}/${connection.pathPrefix}`

    switch (command.action) {
      case 'list':
        return yield* print(yield* client.listRegistryConnections(workspaceId, scope), listed =>
          listed.items.length === 0
            ? [`No Registry Connections in ${where}`]
            : listed.items.map(
                connection =>
                  `${connection.name}  ${connection.scope === 'workspace' ? 'workspace' : `team ${connection.teamId}`}  ${registryPath(connection)} as ${connection.username}  set by ${connection.setByActorId} at ${connection.setAt}`
              )
        )
      case 'add': {
        const name = requiredArg(command, 'a Registry Connection name')

        if (command.args.length > 1)
          return yield* new CliError({
            message:
              'registry add reads the credential from stdin, never from an argument: <command> | kitman registry add <name> --host <host> --username <user>'
          })

        const { host, username, pathPrefix, repository } = command.flags

        if (host === undefined || username === undefined)
          return yield* new CliError({ message: 'registry add needs --host <host> and --username <user>' })

        if (pathPrefix === undefined && repository === undefined)
          return yield* new CliError({
            message:
              'registry add needs --path-prefix <path>, or --repository <path> to check that the credential can push'
          })

        const credential = yield* secretValueFromStdin

        if (credential === '') return yield* new CliError({ message: 'registry add read no credential from stdin' })

        return yield* print(
          yield* client.addRegistryConnection(workspaceId, name, {
            host,
            username,
            credential,
            ...(pathPrefix === undefined ? undefined : { pathPrefix }),
            ...(repository === undefined ? undefined : { repository }),
            ...scope
          }),
          connection => [
            `Added ${connection.name} for ${where}: it pushes to ${registryPath(connection)} as ${connection.username}`
          ]
        )
      }

      case 'remove':
        return yield* print(
          yield* client.removeRegistryConnection(
            workspaceId,
            requiredArg(command, 'a Registry Connection name'),
            scope
          ),
          removed => [`Removed ${removed.removed} from ${where}`]
        )
      default:
        return yield* new CliError({ message: `Unknown registry command: ${command.action}` })
    }
  })
}

const defaultNetworkHostLines = [
  'Every Environment, which is work in the vm sandbox, reaches these unless its Workspace or Team blocks them:',
  ...EnvironmentDefaultHosts.flatMap(({ group, hosts }) => [
    '',
    group,
    ...hosts.map(({ host, takesUploads }) =>
      takesUploads === undefined ? `  ${host}` : `  ${host}  (takes uploads; ${takesUploads})`
    )
  ]),
  '',
  "It also reaches Kitman's API and storage, its repository's git host and, for an agent, its model's hosts."
]

function networkHostCommand(args: readonly string[]): CliEffect {
  return Effect.gen(function* () {
    const command = parseCommand(args.length === 1 ? [...args, 'list'] : args)

    if (command.flags.defaults === true) {
      const { team, workspaceLevel, runId } = command.flags

      if (command.action !== 'list' || command.args.length > 0 || (team ?? workspaceLevel ?? runId) !== undefined)
        return yield* new CliError({
          message: '--defaults goes with network-host list alone: the defaults are the same for every Workspace'
        })

      return yield* command.flags.json
        ? printJson(EnvironmentDefaultHosts)
        : Effect.forEach(defaultNetworkHostLines, line => Console.log(line), { discard: true })
    }

    const client = yield* loopClientFor(yield* resolveApiUrl(command.flags.apiUrl))
    const workspaceId = yield* activeWorkspaceId(command.flags)

    const { team: teamFlag, workspaceLevel, runId } = command.flags
    const blocks = command.action === 'block' || command.action === 'unblock'

    if ([teamFlag !== undefined, workspaceLevel === true, runId !== undefined].filter(Boolean).length > 1)
      return yield* new CliError({ message: 'Name one of --workspace, --team or --run' })

    if (blocks && runId !== undefined)
      return yield* new CliError({
        message: 'A Run cannot block a network host; block it with --workspace or --team <team>'
      })

    if (command.args.length > (command.action === 'list' ? 0 : 1))
      return yield* new CliError({
        message: `network-host ${command.action} does not take ${command.args.at(-1)}; --workspace takes no value`
      })

    const team = teamFlag === undefined ? undefined : yield* teamNamed(client, workspaceId, teamFlag)
    const where = team !== undefined ? `Team ${teamFlag}` : runId !== undefined ? `Run ${runId}` : 'the Workspace'

    const blockScope =
      team !== undefined ? { teamId: team.id } : workspaceLevel === true ? { level: 'workspace' as const } : undefined

    const scope = runId === undefined ? blockScope : { runId }

    const needsLevel = new CliError({
      message: `network-host ${command.action} needs ${blocks ? '--workspace or --team <team>' : '--workspace, --team <team> or --run <run>'}; a repository names its hosts in its kitman.config.ts and cannot block one`
    })

    const scoped = Effect.fromNullishOr(scope).pipe(Effect.mapError(() => needsLevel))

    const blockScoped = Effect.fromNullishOr(blockScope).pipe(
      Effect.mapBoth({ onFailure: () => needsLevel, onSuccess: level => ({ ...level, effect: 'block' as const }) })
    )

    const print = <A>(value: A, lines: (value: A) => readonly string[]) =>
      command.flags.json ? printJson(value) : Effect.forEach(lines(value), line => Console.log(line), { discard: true })

    switch (command.action) {
      case 'list':
        return yield* print(yield* client.listNetworkHosts(workspaceId, scope ?? {}), listed =>
          listed.items.length === 0
            ? [`No network hosts in ${where}`]
            : listed.items.map(
                item =>
                  `${item.host}  ${item.teamId !== undefined ? `team ${item.teamId}` : item.runId !== undefined ? `run ${item.runId}` : 'workspace'}  ${item.effect === 'block' ? 'blocked' : 'added'} by ${item.addedByActorId} at ${item.addedAt}`
              )
        )
      case 'add':
        return yield* print(
          yield* client.addNetworkHost(workspaceId, requiredArg(command, 'a host'), yield* scoped),
          added => [
            `${where === 'the Workspace' ? 'The Workspace' : where}'s agent Steps and checks may now reach ${added.host}${runId === undefined ? '' : ', and those of its Child Runs, until it settles'}, unless it is blocked`
          ]
        )
      case 'remove':
        return yield* print(
          yield* client.removeNetworkHost(workspaceId, requiredArg(command, 'a host'), yield* scoped),
          removed => [`Removed ${removed.removed} from ${where}`]
        )
      case 'block':
        return yield* print(
          yield* client.addNetworkHost(workspaceId, requiredArg(command, 'a host'), yield* blockScoped),
          blocked => [`Blocked ${blocked.host} for ${where}, whatever allows it`]
        )
      case 'unblock':
        return yield* print(
          yield* client.removeNetworkHost(workspaceId, requiredArg(command, 'a host'), yield* blockScoped),
          unblocked => [`Unblocked ${unblocked.removed} for ${where}; it is reached only where it is allowed`]
        )
      default:
        return yield* new CliError({ message: `Unknown network-host command: ${command.action}` })
    }
  })
}

const blockingLevel = ({ level, teamId, runId }: PolicyBlockSummary) =>
  [policyLevelNames[level], runId ?? teamId].filter(part => part !== undefined).join(' ')

const policyBlockLine = (block: PolicyBlockSummary) => {
  const { policy, blockedByActorId, blockedAt } = block
  const setBy = blockedByActorId === undefined ? '' : `  set by ${blockedByActorId} at ${blockedAt}`

  return `${policy}  blocked by ${blockingLevel(block)}${setBy}`
}

const policyActions: ReadonlySet<string> = new Set(['show', 'block', 'unblock'])

function policyCommand(args: readonly string[]): CliEffect {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const { team: teamFlag, workspaceLevel, runId } = command.flags
    const [given] = command.args

    if (!policyActions.has(command.action))
      return yield* new CliError({ message: `Unknown policy command: ${command.action}` })

    if (command.args.length > (command.action === 'show' ? 0 : 1))
      return yield* new CliError({
        message: `policy ${command.action} does not take ${command.args.at(-1)}; --workspace takes no value`
      })

    if ([teamFlag, runId, workspaceLevel].filter(level => level !== undefined).length !== 1)
      return yield* new CliError({
        message:
          'Name one of --workspace, --team <team> or --run <run>; a repository blocks its own in its kitman.config.ts'
      })

    const named = PolicyName.literals.join(', ')
    const policy = PolicyName.literals.find(name => name === given)

    if (command.action !== 'show' && policy === undefined)
      return yield* new CliError({
        message:
          given === undefined
            ? `policy ${command.action} needs a policy: ${named}`
            : `Unknown policy ${given}; Kitman has ${named}`
      })

    const client = yield* loopClientFor(yield* resolveApiUrl(command.flags.apiUrl))
    const workspaceId = yield* activeWorkspaceId(command.flags)

    const { scope, where }: { readonly scope: PolicyScope; readonly where: string } =
      runId !== undefined
        ? { scope: { runId }, where: `Run ${runId}` }
        : teamFlag !== undefined
          ? {
              scope: { teamId: (yield* teamNamed(client, workspaceId, teamFlag)).id },
              where: `Team ${teamFlag}`
            }
          : { scope: { level: 'workspace' }, where: 'the Workspace' }

    const print = <A>(value: A, lines: (value: A) => readonly string[]) =>
      command.flags.json ? printJson(value) : Effect.forEach(lines(value), line => Console.log(line), { discard: true })

    if (policy === undefined)
      return yield* print(yield* client.listPolicies(workspaceId, scope), ({ items }) =>
        PolicyName.literals.flatMap(name => {
          const blocks = items.filter(item => item.policy === name)

          return blocks.length === 0
            ? [`${name}  allowed for ${where}; a repository may block it in its kitman.config.ts`]
            : blocks.map(policyBlockLine)
        })
      )

    if (command.action === 'block')
      return yield* print(yield* client.blockPolicy(workspaceId, policy, scope), () => [
        `Blocked ${policy} for ${where}, from each Run's next Step on`
      ])

    return yield* print(yield* client.unblockPolicy(workspaceId, policy, scope), () => [
      `Lifted ${where}'s own block of ${policy}; another level may still block it`
    ])
  })
}

const claimLine = (claim: ResourceClaimList['items'][number]) =>
  [
    claim.resource,
    ...(claim.heldBy === undefined
      ? []
      : [
          `held by ${claim.heldBy.name ?? claim.heldBy.actorId} since ${claim.heldBy.heldAt}: ${claim.heldBy.reason}${claim.heldBy.letThrough.length === 0 ? '' : `, letting through ${claim.heldBy.letThrough.join(', ')}`}`
        ]),
    ...(claim.runId === undefined
      ? []
      : [
          `Run ${claim.runId} (${claim.loopId}, ${claim.runStatus})${claim.keptAt === undefined ? '' : `  kept since ${claim.keptAt}${claim.keptReason === undefined ? '' : `: ${claim.keptReason}`}`}`
        ]),
    ...(claim.waiting.length === 0 ? [] : [`${claim.waiting.length} waiting`])
  ].join('  ')

function findingCommand(args: readonly string[]): CliEffect {
  return Effect.gen(function* () {
    const command = parseCommand(args.length === 1 ? [...args, 'list'] : args)

    if (command.action !== 'list') return yield* new CliError({ message: `Unknown finding command: ${command.action}` })

    const { runId, changeRequestId, cursor, limit, json } = command.flags
    const hasRun = runId !== undefined
    const hasCr = changeRequestId !== undefined

    if (hasRun === hasCr)
      return yield* new CliError({ message: 'Usage: kitman finding list --run <run> | --change-request <cr> [--json]' })

    const client = yield* loopClientFor(yield* resolveApiUrl(command.flags.apiUrl))

    const listed = yield* client.listFindings({
      ...(runId === undefined ? undefined : { runId }),
      ...(changeRequestId === undefined ? undefined : { changeRequestId }),
      ...(cursor === undefined ? undefined : { cursor }),
      ...(limit === undefined ? undefined : { limit })
    })

    if (json) return yield* printJson(listed)

    if (listed.items.length === 0) return yield* Console.log('No findings')

    yield* Effect.forEach(
      listed.items,
      finding =>
        Console.log(
          `${finding.findingId}  ${finding.fate}  ${finding.severity}  raised-by: ${finding.raisedBy.length === 0 ? 'none' : finding.raisedBy.join(',')}  seats: ${finding.seats.length === 0 ? 'none' : finding.seats.join(',')}`
        ),
      { discard: true }
    )
  })
}

function claimCommand(args: readonly string[]): CliEffect {
  return Effect.gen(function* () {
    const command = parseCommand(args.length === 1 ? [...args, 'list'] : args)
    const client = yield* loopClientFor(yield* resolveApiUrl(command.flags.apiUrl))
    const workspaceId = yield* activeWorkspaceId(command.flags)

    const print = <A>(value: A, lines: (value: A) => readonly string[]) =>
      command.flags.json ? printJson(value) : Effect.forEach(lines(value), line => Console.log(line), { discard: true })

    switch (command.action) {
      case 'list':
        return yield* print(yield* client.listClaims(workspaceId), listed =>
          listed.items.length === 0 ? ['No resources are held'] : listed.items.map(claimLine)
        )
      case 'release': {
        const resource = requiredArg(command, 'a resource')
        const { reason } = command.flags

        if (reason === undefined)
          return yield* new CliError({ message: 'Give your reason for letting it go with --reason <text>' })

        return yield* print(yield* client.releaseClaim(workspaceId, resource, { reason }), released => [
          `Released ${released.released}`
        ])
      }

      case 'hold': {
        const resource = requiredArg(command, 'a resource')
        const { reason } = command.flags

        if (reason === undefined)
          return yield* new CliError({ message: 'Give your reason for holding it with --reason <text>' })

        return yield* print(yield* client.holdClaim(workspaceId, resource, { reason }), held => [
          `Holding ${held.held}: no Run gets it until you let it go with kitman claim release ${held.held} --reason <text>`
        ])
      }

      default:
        return yield* new CliError({ message: `Unknown claim command: ${command.action}` })
    }
  })
}

const urlLookupLimit = 100

/** The ChangeRequest an id names, or the one in `statuses` its forge URL names. */
const changeRequestNamed = (
  client: KitmanEffectClient,
  workspaceId: string,
  ref: string,
  statuses: readonly ('open' | 'draft' | 'merged' | 'closed')[] = ['open', 'draft']
) =>
  Effect.gen(function* () {
    if (!/^https?:\/\//i.test(ref)) return yield* client.getChangeRequest(ref)

    const wanted = ref.replace(/\/+$/, '')

    for (const team of (yield* client.listTeams(workspaceId)).items)
      for (const status of statuses) {
        const found = (yield* client.listChangeRequests(team.id, { status, limit: urlLookupLimit })).items.find(
          candidate => candidate.url.replace(/\/+$/, '') === wanted
        )

        if (found !== undefined) return found
      }

    return yield* new CliError({
      message: `No ${new Intl.ListFormat('en', { type: 'disjunction' }).format(statuses)} ChangeRequest among each Team's ${urlLookupLimit} most recently updated has the URL ${ref}; name it by its id instead`
    })
  })

/** A ChangeRequest as `kitman cr show` prints it. */
const changeRequestText = (changeRequest: Effect.Success<ReturnType<typeof changeRequestNamed>>) =>
  [
    `${changeRequest.title} (${changeRequest.status})`,
    `URL:       ${changeRequest.url}`,
    `Branches:  ${changeRequest.sourceBranch} -> ${changeRequest.targetBranch}`,
    ...(changeRequest.providerMetadata?.headCommitSha === undefined
      ? []
      : [`Head:      ${changeRequest.providerMetadata.headCommitSha}`]),
    ...(changeRequest.mergeRevision === undefined ? [] : [`Merged as: ${changeRequest.mergeRevision}`]),
    ...(changeRequest.taskIds.length === 0 ? [] : [`Tasks:     ${changeRequest.taskIds.join(', ')}`])
  ].join('\n')

/** A person's review of a ChangeRequest's head: an approval is what readiness and a waiting Conductor need. */
function changeRequestCommand(args: readonly string[]): CliEffect {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const client = yield* loopClientFor(yield* resolveApiUrl(command.flags.apiUrl))
    const workspaceId = yield* activeWorkspaceId(command.flags)

    if (command.action === 'show') {
      const shown = yield* changeRequestNamed(client, workspaceId, requiredArg(command, 'a ChangeRequest id or URL'), [
        'open',
        'draft',
        'merged',
        'closed'
      ])

      if (command.flags.json) return yield* printJson(shown)

      return yield* Console.log(changeRequestText(shown))
    }

    if (command.action === 'merge-through') {
      const named = yield* changeRequestNamed(client, workspaceId, requiredArg(command, 'a ChangeRequest id or URL'))
      const through = yield* client.mergeThroughChangeRequest(named.id)

      if (command.flags.json) return yield* printJson(through)

      return yield* Console.log(
        `Letting ${named.title} through ${through.resource}: its Conductor takes the turn, which stays held for every other Run`
      )
    }

    if (command.action !== 'approve' && command.action !== 'request-changes')
      return yield* new CliError({ message: `Unknown cr command: ${command.action}` })

    const { summary } = command.flags

    if (command.action === 'request-changes' && summary === undefined)
      return yield* new CliError({ message: 'Say what should change with --summary <text>' })

    const named = yield* changeRequestNamed(client, workspaceId, requiredArg(command, 'a ChangeRequest id or URL'))

    // A Run waits on approval of the forge's head, which Kitman's copy can lag.
    const changeRequest = yield* client
      .refreshChangeRequest(named.id)
      .pipe(
        Effect.catch(error =>
          Effect.as(
            Console.error(
              `warning: could not read ${named.title} from the forge (${error.message}), so this names the head Kitman last saw`
            ),
            named
          )
        )
      )

    const head = changeRequest.providerMetadata?.headCommitSha

    if (command.action === 'approve' && head === undefined)
      return yield* new CliError({
        message: `Kitman has not seen the head of ${changeRequest.title}; refresh it on ${changeRequest.url} and try again`
      })

    const short = head?.slice(0, 12) ?? 'the head'

    const review = yield* client.recordChangeRequestReview(changeRequest.id, {
      outcome: command.action === 'approve' ? 'approved' : 'changes_requested',
      summary: summary ?? `Approved ${short} with the Kitman CLI.`,
      ...(head === undefined ? undefined : { headCommitSha: head })
    })

    if (command.flags.json) return yield* printJson(review)

    yield* Console.log(
      command.action === 'approve'
        ? `Approved ${short} of ${changeRequest.title}. A Run waiting on approval of ${short} resumes; one waiting on another head does not.`
        : `Requested changes to ${short} of ${changeRequest.title}`
    )
  })
}

/** Reads each Loop's outline from a Kit directory's source. */
const readOutlines = (
  directory: string
): Effect.Effect<ReadonlyMap<string, LoopOutline>, CliError, FileSystem.FileSystem | Path.Path> =>
  Effect.flatMap(
    Effect.promise(() => import('@kitman-sh/sdk/build')),
    build => build.readOutlines(directory)
  ).pipe(Effect.mapError(error => new CliError({ message: error.message })))

/** Prints a Loop's outline, read from the Kit in the directory given, as an indented list or a Mermaid diagram. */
const loopOutline = (command: ReturnType<typeof parseCommand>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const loop = requiredArg(command, 'a Loop id')
    const directory = path.resolve(command.args[1] ?? '.')
    const outlines = yield* readOutlines(directory)
    const outline = outlines.get(loop)

    if (outline === undefined)
      return yield* new CliError({
        message: `The Kit in ${directory} has no Loop ${loop}; it has ${[...outlines.keys()].join(', ') || 'none'}`
      })

    const text = command.flags.mermaid === true ? outlineMermaid(loop, outline) : outlineText(outline)

    if (command.flags.out === undefined) return yield* Console.log(text)
    const fs = yield* FileSystem.FileSystem
    const out = path.resolve(command.flags.out)

    yield* fs.writeFileString(out, `${text}\n`).pipe(Effect.mapError(error => new CliError({ message: error.message })))
    yield* Console.log(`Wrote the outline of ${loop} to ${out}`)
  })

/** Writes a built Kit for `npm publish`. */
const KitWriter = Effect.map(
  Effect.promise(() => import('@kitman-sh/sdk/build')),
  build => build.writeKit
)

/** Builds a Kit directory; tests substitute a canned build. */
export const KitBuilder = Context.Reference<typeof buildKit>('kitman/cli/KitBuilder', {
  defaultValue: () => directory =>
    Effect.flatMap(
      Effect.promise(() => import('@kitman-sh/sdk/build')),
      build => build.buildKit(directory)
    )
})

const uploadKit = (
  client: Effect.Success<ReturnType<typeof clientFor>>,
  workspaceId: string,
  built: Effect.Success<ReturnType<typeof buildKit>>
) =>
  Effect.gen(function* () {
    yield* client.uploadKitBundle(workspaceId, built.digest, { bundle: Base64.encode(built.bundle) })

    for (const { digest, archive } of built.setupArchives)
      yield* client.uploadKitBundle(workspaceId, digest, { bundle: Base64.encode(archive) })
  })

/** What the build replaced by priority, one line per entry. */
const reportOverrides = (built: Effect.Success<ReturnType<typeof buildKit>>) =>
  Effect.forEach(
    built.overrides,
    override => Console.log(`${override.winner} overrides ${override.what} ${override.name} of ${override.replaced}`),
    { discard: true }
  )

const reportUndescribedInputs = (built: Effect.Success<ReturnType<typeof buildKit>>) =>
  Effect.forEach(
    built.declarations.loops.flatMap(loop =>
      loopInputFields(loop.input)
        .filter(field => field.description === undefined)
        .map(field => `Loop ${loop.id}: Input field ${field.name} has no description; annotate it with { description }`)
    ),
    warning => Console.error(`Warning: ${warning}`),
    { discard: true }
  )

/** Writes a built Kit into `--out` and names its files in package.json's `kitman` field, for `npm publish`. */
const buildKitInto = (command: ReturnType<typeof parseCommand>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const directory = path.resolve(command.args[0] ?? '.')
    const out = path.resolve(command.flags.out ?? path.join(directory, 'dist/kit'))
    const built = yield* (yield* KitBuilder)(directory)

    yield* reportOverrides(built)
    yield* reportUndescribedInputs(built)
    yield* (yield* KitWriter)(directory, built, out).pipe(
      Effect.mapError(() => new CliError({ message: `${path.join(directory, 'package.json')} is not a JSON object` }))
    )
    yield* Console.log(`Built ${built.name} ${built.version} into ${out}`)
  })

const optionalEnv = (name: string) => Config.String(name).pipe(Config.option, Effect.map(Option.getOrUndefined))

/** A CI job's OIDC ID token for Kitman: GitLab CI's `KITMAN_ID_TOKEN`, or one GitHub Actions issues for the API URL. */
const ciIdToken = (apiUrl: string) =>
  Effect.gen(function* () {
    const gitlab = yield* optionalEnv('KITMAN_ID_TOKEN')

    if (gitlab !== undefined) return gitlab

    const requestUrl = yield* optionalEnv('ACTIONS_ID_TOKEN_REQUEST_URL')
    const requestToken = yield* optionalEnv('ACTIONS_ID_TOKEN_REQUEST_TOKEN')

    if (requestUrl === undefined || requestToken === undefined) return undefined

    const url = new URL(requestUrl)
    const refused = (reason: string) => new CliError({ message: `GitHub Actions issued no ID token: ${reason}` })

    url.searchParams.set('audience', apiUrl.replace(/\/+$/, ''))

    const response = yield* send(
      HttpClientRequest.get(url, { headers: { authorization: `Bearer ${requestToken}` } }),
      cause => refused(String(cause))
    )

    if (response.status < 200 || response.status >= 300)
      return yield* refused(`${response.status}; does the job have id-token: write?`)

    const body = yield* response.text.pipe(Effect.mapError(error => refused(error.message)))
    const issued = yield* decodeJsonString(body).pipe(Effect.mapError(() => refused('the answer is not JSON')))
    const token = RuntimeType.isJsonObject(issued) ? issued.value : undefined

    return RuntimeType.isString(token) ? token : yield* refused('the answer has no value')
  })

/**
 * The client and layer a Kit command works in. In CI it authenticates with the job's ID token, which is good only
 * for uploading, planning and deploying, so `--team` names the Team by id.
 */
const kitScope = (command: ParsedCommand, options: { readonly ci?: boolean } = {}) =>
  Effect.gen(function* () {
    const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
    const token = options.ci === true ? yield* ciIdToken(apiUrl) : undefined

    const client =
      token === undefined
        ? yield* loopClientFor(apiUrl)
        : yield* createSdkClient({ apiUrl, session: { accessToken: token }, clientId: ClientId })

    const workspaceId = yield* activeWorkspaceId(command.flags)

    const teamId =
      command.flags.team === undefined || token !== undefined
        ? command.flags.team
        : (yield* teamNamed(client, workspaceId, command.flags.team)).id

    return {
      client,
      workspaceId,
      scope: teamId === undefined ? {} : { teamId },
      where:
        teamId !== undefined
          ? `Team ${command.flags.team}`
          : token === undefined
            ? 'the Workspace'
            : "the Deploy Binding's layer"
    }
  })

const changeLines = (resource: string, changes: KitPlanResult['loops']) => [
  ...changes.created.map(id => `  + ${resource} ${id}`),
  ...changes.changed.map(id => `  ~ ${resource} ${id}`),
  ...changes.removed.map(id => `  - ${resource} ${id}`)
]

const scheduleProblems = {
  missing: 'names no Team, which a Workspace Kit must',
  not_allowed: "names a Team, though a Team Kit's Schedules run in its own",
  unknown: 'names a Team this Workspace does not have'
}

const conflictLine = (conflict: KitPlanResult['conflicts'][number]) => {
  switch (conflict.kind) {
    case 'id_taken':
      return `  conflict: ${conflict.resource} ${conflict.id} is declared by Kit ${conflict.kit} in this layer`
    case 'not_for_team':
      return `  conflict: a Team Kit cannot declare ${conflict.declaration}`
    case 'schedule_team':
      return `  conflict: schedule ${conflict.key} ${scheduleProblems[conflict.problem]}`
    case 'loop_unresolved':
      return `  conflict: schedule ${conflict.key} starts Loop ${conflict.loop}, which will not resolve after this deploy`
  }
}

type Drift = KitPlanResult['drift'][number]

const driftValue = (drift: Drift, side: 'declared' | 'live') =>
  encodeJsonStringSync(RuntimeType.toJsonValue(drift[side]))

/** One line per field of a Kit-owned record edited outside the Kit. */
const kitDriftLines = (drift: KitPlanResult['drift']) =>
  drift.map(
    entry =>
      `  drift: ${entry.kind} ${entry.key} ${entry.field} is ${driftValue(entry, 'live')}, deployed as ${driftValue(entry, 'declared')}${entry.changedBy === undefined ? '' : `, changed by ${entry.changedBy.actorId} at ${entry.changedAt ?? 'an unknown time'}`}`
  )

const planLines = (plan: KitPlanResult, where: string) => {
  const changes = [
    ...changeLines('loop', plan.loops),
    ...changeLines('agent', plan.agents),
    ...changeLines('schedule', plan.schedules),
    ...plan.schedules.adopted.map(adoption => `  = schedule ${adoption.key} adopts Schedule ${adoption.id}`)
  ]

  return [
    `${plan.name} in ${where}, ${plan.currentVersion === null ? 'first version' : `from version ${plan.currentVersion}`}:`,
    ...(changes.length === 0 ? ['  no changes'] : changes),
    ...kitDriftLines(plan.drift),
    ...plan.conflicts.map(conflictLine),
    ...plan.warnings.map(
      warning => `  warning: ${warning.record} still names ${warning.resource} ${warning.id}, which this deploy removes`
    ),
    ...plan.secretsWithoutValue.map(
      secret =>
        `  warning: Secret ${secret} has no value here, so Runs that read it are refused; kitman secret set ${secret}`
    )
  ]
}

/** Refuses a deploy whose HEAD does not descend from the commit the current version was built from. */
const requireDescendsFrom = (commit: string, version: number) =>
  Effect.gen(function* () {
    const git = yield* Git

    yield* git(['cat-file', '-e', `${commit}^{commit}`]).pipe(
      Effect.mapError(
        () =>
          new CliError({
            message: `Version ${version} was built from ${commit}, which this clone does not have; fetch history (git fetch --unshallow) and deploy again`
          })
      )
    )
    yield* git(['merge-base', '--is-ancestor', commit, 'HEAD']).pipe(
      Effect.mapError(
        () =>
          new CliError({
            message: `HEAD does not descend from ${commit}, which version ${version} was built from; rebase onto it or deploy from a descendant`
          })
      )
    )
  })

function deployCommand(args: readonly string[]): CliEffect {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const { client, workspaceId, scope, where } = yield* kitScope(command, { ci: true })
    const built = yield* (yield* KitBuilder)('.')

    if (command.flags.plan !== true && !built.provenance.clean)
      return yield* new CliError({ message: 'The working tree has uncommitted changes; commit them before deploying' })

    yield* reportOverrides(built)
    yield* uploadKit(client, workspaceId, built)

    const request = {
      name: built.name,
      ...scope,
      digest: built.digest,
      declarations: built.declarations,
      protocolVersion: built.protocolVersion,
      provenance: built.provenance
    }

    const plan = yield* client.planKit(workspaceId, request)

    if (command.flags.plan === true)
      return yield* command.flags.json
        ? printJson(plan)
        : Effect.forEach(planLines(plan, where), line => Console.log(line), { discard: true })

    if (plan.conflicts.length > 0) {
      yield* Effect.forEach(planLines(plan, where), line => Console.error(line), { discard: true })

      return yield* new CliError({ message: `${built.name} has conflicts and was not deployed` })
    }

    if (plan.currentVersion !== null && plan.currentCommit !== undefined)
      yield* requireDescendsFrom(plan.currentCommit, plan.currentVersion)

    const deployed = yield* client.deployKit(workspaceId, { ...request, expectedVersion: plan.currentVersion })

    return yield* command.flags.json
      ? printJson({ plan, deployed })
      : Effect.forEach(
          [...planLines(plan, where), `Deployed ${built.name} version ${deployed.number} to ${where}`],
          line => Console.log(line),
          { discard: true }
        )
  })
}

/** Waits on the Run as `kitman run wait` does, printing each new Question, until it settles. */
const followRun = (client: Effect.Success<ReturnType<typeof loopClientFor>>, runId: string, json: boolean) =>
  Effect.gen(function* () {
    const asked = new Set<string>()
    let until: 'attention' | 'finished' = 'attention'
    let waited = yield* client.waitRun(runId, { until })

    while (waited.reason === 'timeout' || waited.reason === 'question') {
      const fresh = waited.questions.filter(question => !asked.has(question.id))

      for (const question of fresh) asked.add(question.id)

      if (!json && fresh.length > 0)
        yield* Effect.forEach(
          [...questionLines(fresh), `  Answer it with kitman run answer ${runId} <answer>`],
          line => Console.log(line),
          { discard: true }
        )

      until = waited.reason === 'question' ? 'finished' : 'attention'
      waited = yield* client.waitRun(runId, { until })
    }

    return waited
  })

function devCommand(args: readonly string[]): CliEffect {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const [loop, ...words] = command.args

    if (loop === undefined) return yield* new CliError({ message: 'dev requires a Loop' })

    const client = yield* loopClientFor(yield* resolveApiUrl(command.flags.apiUrl))
    const workspaceId = yield* activeWorkspaceId(command.flags)

    const input =
      command.flags.input === undefined ? undefined : yield* parseJsonInput(command.flags.input, 'dev --input')

    const log = (line: string) => (command.flags.json ? Effect.void : Console.log(line))
    const built = yield* (yield* KitBuilder)('.')

    if (command.flags.json !== true) yield* reportOverrides(built)
    yield* uploadKit(client, workspaceId, built)

    const devVersion = yield* client.createDevKit(workspaceId, {
      digest: built.digest,
      declarations: built.declarations,
      protocolVersion: built.protocolVersion,
      provenance: built.provenance
    })

    yield* log(
      `Built ${built.name} from the working tree${built.provenance.clean ? '' : ' (uncommitted changes included)'} as dev version ${devVersion.id}`
    )

    const started = yield* client.startRun({
      workspaceId,
      loop,
      ...(words.length === 0 ? undefined : { words: words.join(' ') }),
      ...(input === undefined ? undefined : { input }),
      context: yield* launchContext(command.flags),
      devVersionId: devVersion.id
    })

    yield* log(`Started Run ${started.run.id} of ${loop} on your personal Runner`)

    const settled = yield* followRun(client, started.run.id, command.flags.json === true)

    if (command.flags.json) yield* printJson({ devVersion, started, settled })
    else yield* Console.log(`Run ${settled.run.id}: ${settled.reason}`)

    if (settled.reason !== 'completed')
      return yield* new CliError({ message: `Run ${settled.run.id} ${settled.reason}` })
  })
}

function deployBindingCommand(args: readonly string[]): CliEffect {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const { client, workspaceId, scope, where } = yield* kitScope(command)

    const print = <A>(value: A, lines: (value: A) => readonly string[]) =>
      command.flags.json ? printJson(value) : Effect.forEach(lines(value), line => Console.log(line), { discard: true })

    switch (command.action) {
      case 'bindings':
        return yield* print(yield* client.listDeployBindings(workspaceId), listed =>
          listed.items.length === 0
            ? ['No Deploy Bindings in the Workspace']
            : listed.items.map(
                binding =>
                  `${binding.id}  ${binding.kitName}  ${binding.layer === 'workspace' ? 'workspace' : `team ${binding.teamId}`}  ${binding.repository} ${binding.branch}  by ${binding.createdByUserId}`
              )
        )
      case 'bind': {
        const branch = command.flags.branch

        if (branch === undefined) return yield* new CliError({ message: 'deploy bind requires --branch <branch>' })

        const repoBinding = yield* currentRepoBinding(client, workspaceId)
        const built = yield* (yield* KitBuilder)('.')

        return yield* print(
          yield* client.createDeployBinding(workspaceId, {
            repoBindingId: repoBinding.id,
            branch,
            kitName: built.name,
            ...scope
          }),
          binding => [
            `Bound ${binding.repository} branch ${binding.branch} to deploy ${binding.kitName} to ${where} (${binding.id})`
          ]
        )
      }

      case 'unbind': {
        const id = requiredArg(command, 'a Deploy Binding id from kitman deploy bindings')

        return yield* print(yield* client.deleteDeployBinding(workspaceId, id), () => [`Removed Deploy Binding ${id}`])
      }

      default:
        return yield* new CliError({ message: `Unknown deploy command: ${command.action}` })
    }
  })
}

const validateRunDisplayStates = (value: string) => {
  const states = value.split(',').flatMap(named => RunDisplayStates.filter(known => known === named))

  if (states.length !== value.split(',').length)
    throw new Error(`--state must be one or more of: ${RunDisplayStates.join(', ')}`)

  return states
}

function triggerCommand(args: readonly string[]): CliEffect {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
    const client = yield* loopClientFor(apiUrl)
    const operational = createOperationalCliClient(client)
    const input = yield* operationalInput(command, 'trigger')
    const event = input.event ?? command.flags.event
    const body = event === undefined ? input : { ...input, event }

    const response = yield* operational.trigger(body, yield* idempotencyKey(command.flags.idempotencyKey, 'trigger'))

    return yield* printOperationalResult(command, response)
  })
}

function scheduleCommand(args: readonly string[]): CliEffect {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const scheduleId = requiredArg(command, 'schedule')
    const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
    const client = yield* loopClientFor(apiUrl)
    const operational = createOperationalCliClient(client)
    const teamId = yield* optionalActiveTeamId(command.flags)

    const response = yield* operational.publishSchedule(
      scheduleId,
      {
        workspaceId: yield* activeWorkspaceId(command.flags),
        ...(teamId === undefined ? undefined : { teamId }),
        ...(yield* operationalInput(command, 'schedule'))
      },
      yield* idempotencyKey(command.flags.idempotencyKey, 'schedule-publish')
    )

    return yield* printOperationalResult(command, response)
  })
}

function workUnitCommand(args: readonly string[]): CliEffect {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
    const client = yield* loopClientFor(apiUrl)
    const operational = createOperationalCliClient(client)

    if (command.action === 'list') {
      const response = yield* operational.listWorkUnits({
        ...(command.flags.kindValue === undefined ? undefined : { kind: command.flags.kindValue }),
        ...(command.flags.status === undefined ? undefined : { status: command.flags.status }),
        ...(command.flags.runnerId === undefined ? undefined : { runnerId: command.flags.runnerId }),
        ...(command.flags.replicaId === undefined ? undefined : { replicaId: command.flags.replicaId }),
        ...(command.flags.runId === undefined ? undefined : { runId: command.flags.runId }),
        ...(command.flags.limit === undefined ? undefined : { limit: command.flags.limit })
      })

      return yield* printOperationalResult(command, response)
    }

    const workUnitId = requiredArg(command, 'WorkUnit')

    if (command.action === 'show' || command.action === 'get')
      return yield* printOperationalResult(command, yield* operational.getWorkUnit(workUnitId))

    if (RuntimeType.isOneOf(['claim', 'start', 'heartbeat', 'complete', 'fail', 'cancel'], command.action)) {
      const action = command.action

      const response = yield* operational.mutateWorkUnit(
        workUnitId,
        action,
        yield* operationalInput(command, `work-unit ${command.action}`),
        yield* idempotencyKey(command.flags.idempotencyKey, `work-unit-${command.action}`)
      )

      return yield* printOperationalResult(command, response)
    }

    return yield* new CliError({ message: `Unknown command: ${args.join(' ')}` })
  })
}

function deliveryCommand(args: readonly string[]): CliEffect {
  return Effect.gen(function* () {
    const command = parseCommand(args)

    if (command.flags.local === true) return yield* new CapabilityUnsupported({ capability: 'delivery.reconciliation' })

    const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
    const client = yield* loopClientFor(apiUrl)
    const operational = createOperationalCliClient(client)
    const action = command.group === 'reconcile' ? 'reconcile' : command.action

    if (action !== 'reconcile' && action !== 'deliver')
      return yield* new CliError({ message: `Unknown command: ${args.join(' ')}` })
    const reference = command.group === 'reconcile' ? command.action : command.args[0]
    const given = yield* operationalInput(command, `delivery ${action}`)
    const deliveryId = given.deliveryId ?? reference
    const input = deliveryId === undefined ? given : { ...given, deliveryId }

    const response = yield* action === 'reconcile'
      ? operational.reconcileDelivery(input, yield* idempotencyKey(command.flags.idempotencyKey, 'delivery-reconcile'))
      : operational.deliver(input, yield* idempotencyKey(command.flags.idempotencyKey, 'delivery'))

    return yield* printOperationalResult(command, response)
  })
}

function lifecycleCommand(args: readonly string[]): CliEffect {
  return Effect.gen(function* () {
    const command = parseCommand(args)

    if (command.action !== 'capabilities' && command.action !== 'show')
      return yield* new CliError({ message: `Unknown command: ${args.join(' ')}` })
    const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
    const client = yield* loopClientFor(apiUrl)
    const response = yield* client.getLifecycleCapabilities()

    return yield* printOperationalResult(command, response)
  })
}

type OperationalInput = { [key: string]: JsonValue }

type OperationalSummaryRow = { readonly [key: string]: string | number | boolean | undefined }

function operationalInput(command: ParsedCommand, label: string) {
  const raw = command.flags.input ?? command.args.find(value => value.startsWith('{') || value.startsWith('['))

  return raw === undefined ? Effect.succeed<OperationalInput>({}) : parseJsonInput(raw, label)
}

function printOperationalResult<ValueType>(command: ParsedCommand, value: ValueType) {
  return Effect.gen(function* () {
    if (command.flags.json) {
      yield* printJson(value)

      return
    }

    const rows = operationalSummaryRows(value)
    yield* printRows(rows, false)
  })
}

function operationalSummaryRows<ValueType>(value: ValueType): OperationalSummaryRow[] {
  if (Array.isArray(value)) return value.length === 0 ? [{ status: 'ok', items: 0 }] : value.map(operationalItemRow)

  if (!RuntimeType.isObject(value) || value === null) return [{ status: 'ok' }]
  const items = 'items' in value ? value.items : undefined

  if (Array.isArray(items)) {
    return items.length === 0 ? [{ status: 'ok', items: 0 }] : items.map(operationalItemRow)
  }

  return [
    {
      id: readString(value, ['id', 'runId', 'commandId', 'workUnitId']),
      status: readString(value, ['status', 'state', 'outcome']),
      capability: readString(value, ['capability']),
      cursor: readString(value, ['nextCursor', 'eventCursor', 'cursor'])
    }
  ]
}

function operationalItemRow<ValueType>(value: ValueType) {
  return {
    id: readString(value, ['id', 'runId', 'commandId', 'workUnitId', 'versionId']),
    name: readString(value, ['name', 'title', 'stepKey']),
    kind: readString(value, ['kind', 'type']),
    status: readString(value, ['status', 'state', 'outcome']),
    version: readNumber(value, ['version', 'workflowVersion', 'attempt']),
    updatedAt: readString(value, ['updatedAt', 'createdAt']),
    capability: readString(value, ['capability'])
  }
}

function fieldValues<ValueType>(value: ValueType, keys: readonly string[]) {
  if (!RuntimeType.isObject(value) || value === null || Array.isArray(value)) return []

  return keys.map(key => Object.getOwnPropertyDescriptor(value, key)?.value)
}

function readString<ValueType>(value: ValueType, keys: readonly string[]) {
  return fieldValues(value, keys).find(RuntimeType.isString)
}

function readNumber<ValueType>(value: ValueType, keys: readonly string[]) {
  return fieldValues(value, keys).find(RuntimeType.isNumber)
}

function loopListQuery(teamId: string, limit: number | undefined) {
  const query = new URLSearchParams({ teamId })

  if (limit !== undefined) query.set('limit', String(limit))

  return `?${query.toString()}`
}

function capitalize(value: string) {
  return value.length === 0 ? value : value.charAt(0).toUpperCase() + value.slice(1)
}

export function resolveRunnerForCommand(client: KitmanEffectClient, workspaceId: string, runnerRef: string) {
  return Effect.gen(function* () {
    const runners = yield* client.listRunners(workspaceId)
    const runner = resolveRunnerRef(runners.items, runnerRef)

    if (runner === undefined) return yield* new CliError({ message: `Runner not found: ${runnerRef}` })

    return runner
  })
}

function resolveRunnerRef(runners: readonly Runner[], runnerRef: string) {
  return runners.find(runner => runner.id === runnerRef || runner.name === runnerRef)
}

function runnerOwnershipFromCommand(command: ParsedCommand, required: boolean): RunnerOwnership | undefined {
  const scopeType = command.flags.scopeType

  if (scopeType === undefined) {
    if (required) throw new Error('runner rescope requires --scope-type')

    if (command.flags.scopeId !== undefined || command.flags.teamAccess !== undefined)
      throw new Error('--scope-id and --team-access require --scope-type')

    return undefined
  }

  if (scopeType === 'workspace') {
    if (command.flags.scopeId !== undefined)
      throw new Error('workspace runner scope does not accept --scope-id; use --team-access selected and grants')

    return { kind: 'workspace', teamAccess: command.flags.teamAccess ?? 'all' }
  }

  if (scopeType === 'team') {
    const teamId = command.flags.scopeId ?? command.flags.team

    if (!teamId) throw new Error('team runner scope requires --scope-id <team-id>')

    if (command.flags.teamAccess !== undefined) throw new Error('team runner scope does not accept --team-access')

    return { kind: 'team', teamId }
  }

  if (scopeType === 'personal') {
    const ownerUserId = command.flags.scopeId

    if (!ownerUserId) throw new Error('personal runner scope requires --scope-id <owner-user-id>')

    return { kind: 'personal', ownerUserId, teamAccess: command.flags.teamAccess ?? 'all' }
  }

  throw new Error('--scope-type must be workspace, team, or personal')
}

/** How many slots a replica reports for each pool. */
const capacityOf = (pools: Readonly<Record<ResourcePool, number>>) => ({
  ioConcurrency: pools.io,
  computeConcurrency: pools.compute
})

export function loopRunnerCapabilities(): RunnerCapabilities {
  const capabilities = defaultRunnerCapabilities()
  const bunVersion = process.versions.bun

  return {
    ...capabilities,
    bun: { available: true, ...(bunVersion === undefined ? undefined : { version: bunVersion }) },
    resourceLimits: { ioConcurrency: 1, computeConcurrency: 1 }
  }
}

export function sessionForApiWithRefresh(apiUrl: string) {
  return Effect.gen(function* () {
    const auth = yield* readAuthStore()
    const session = sessionForApi(auth, apiUrl)

    if (!session || !session.refreshToken || !shouldRefresh(yield* currentDate, session.expiresAt)) return session

    return yield* refreshSession({ apiUrl, session, clientId: ClientId })
  })
}

export function requiredSessionForApi(apiUrl: string) {
  return Effect.gen(function* () {
    const session = yield* sessionForApiWithRefresh(apiUrl)

    if (!session) return yield* new CliError({ message: `Not logged in to ${apiUrl}. Run kitman login.` })

    return session
  })
}

export function clientFor(apiUrl: string, session: StoredSession) {
  return createSdkClient({ apiUrl, session, clientId: ClientId })
}

export function loopClientFor(apiUrl: string) {
  return Effect.gen(function* () {
    const session = yield* requiredSessionForApi(apiUrl)

    return yield* clientFor(apiUrl, session)
  }).pipe(
    Effect.catch(humanError =>
      Effect.gen(function* () {
        const localConfig = yield* readUserConfig(yield* localConfigPath)
        const userConfig = yield* readUserConfig()

        const credentialName =
          (yield* mcpCredentialNameFromEnv) ?? localConfig?.mcpCredentialName ?? userConfig?.mcpCredentialName

        if (!credentialName) return yield* Effect.fail(humanError)

        const auth = yield* readAuthStore()
        const credential = agentCredentialForApi(auth, apiUrl, credentialName)

        if (!credential) return yield* Effect.fail(humanError)

        const signedFetch = createAgentAuthSignedFetch({ apiUrl, credential })

        return yield* createSdkClient({
          apiUrl,
          fetch: signedFetch,
          clientId: ClientId,
          session: { accessToken: 'agent-auth' }
        })
      })
    )
  )
}

type ConfigSource = 'flag' | 'env' | 'localConfig' | 'userConfig' | 'default' | 'none'

function resolveCommandConfig(flags: CommandFlags = {}) {
  return Effect.gen(function* () {
    const localConfigPathValue = yield* localConfigPath
    const userConfig = yield* readUserConfig()
    const localConfig = yield* readUserConfig(localConfigPathValue)

    const configFlags = {
      ...(flags.apiUrl ? { apiUrl: flags.apiUrl } : undefined),
      ...(flags.team ? { team: flags.team } : undefined),
      ...(flags.workspace ? { workspace: flags.workspace } : undefined)
    }

    const envApiUrl = yield* apiUrlFromEnv

    const config = resolveConfig({
      flags: configFlags,
      apiUrlFromEnv: envApiUrl,
      ...(localConfig ? { localConfig } : undefined),
      ...(userConfig ? { userConfig } : undefined)
    })

    return {
      config,
      sources: {
        apiUrl: firstConfigSource(
          [
            ['flag', flags.apiUrl],
            ['env', envApiUrl],
            ['localConfig', localConfig?.apiUrl],
            ['userConfig', userConfig?.apiUrl]
          ],
          'default'
        ),
        activeWorkspace: firstConfigSource(
          [
            ['localConfig', localConfig?.activeWorkspaceId],
            ['userConfig', userConfig?.activeWorkspaceId]
          ],
          'none'
        ),
        activeTeam: firstConfigSource(
          [
            ['flag', flags.team],
            ['localConfig', localConfig?.activeTeamId],
            ['userConfig', userConfig?.activeTeamId]
          ],
          'none'
        )
      },
      userConfigPath: yield* userConfigPath,
      ...(localConfig ? { localConfigPath: localConfigPathValue } : undefined)
    }
  })
}

function firstConfigSource(
  candidates: readonly (readonly [ConfigSource, string | undefined])[],
  fallback: ConfigSource
) {
  return candidates.find(([, value]) => value !== undefined)?.[0] ?? fallback
}

const isTaskKey = Schema.is(TaskKey)

/** The Task a key names in the configured Workspace, since /tasks resolves keys only in the session's own. */
function teamTaskIn(client: KitmanEffectClient, flags: CommandFlags, taskRef: string) {
  return Effect.gen(function* () {
    const key = taskRef.trim().toUpperCase()

    if (!isTaskKey(key)) return undefined

    const { config } = yield* resolveCommandConfig(flags)

    if (!config.activeWorkspaceId) return undefined

    return yield* client.getTeamTask(config.activeWorkspaceId, key)
  })
}

/** A Task's id; a key is looked up in the configured Workspace. */
function taskIdIn(client: KitmanEffectClient, flags: CommandFlags, taskRef: string) {
  return Effect.map(teamTaskIn(client, flags, taskRef), task => task?.id ?? taskRef)
}

export function activeWorkspaceId(flags: CommandFlags) {
  return Effect.gen(function* () {
    const { config } = yield* resolveCommandConfig(flags)

    if (!config.activeWorkspaceId)
      return yield* new CliError({ message: 'No active workspace. Run kitman workspace use <workspace>.' })

    return config.activeWorkspaceId
  })
}

function activeTeamId(flags: CommandFlags) {
  return Effect.gen(function* () {
    const { config } = yield* resolveCommandConfig(flags)

    if (!config.activeTeamId) {
      return yield* new CliError({
        message: 'No active Team. Run kitman team use <team> or pass --team <team>.'
      })
    }

    return config.activeTeamId
  })
}

function optionalActiveTeamId(flags: CommandFlags) {
  return Effect.gen(function* () {
    const { config } = yield* resolveCommandConfig(flags)

    return config.activeTeamId
  })
}

function writeActiveWorkspace(apiUrl: string, workspaceId: string, local?: boolean) {
  return Effect.gen(function* () {
    const path = local ? yield* localConfigPath : undefined
    const existing = yield* readUserConfig(path)
    const { activeTeamId: _activeTeamId, ...rest } = existing ?? {}
    yield* writeUserConfig({ ...rest, apiUrl, activeWorkspaceId: workspaceId }, path)
  })
}

function writeActiveTeam(apiUrl: string, workspaceId: string, teamId: string, local?: boolean) {
  return Effect.gen(function* () {
    const path = local ? yield* localConfigPath : undefined
    const existing = yield* readUserConfig(path)
    yield* writeUserConfig({ ...existing, apiUrl, activeWorkspaceId: workspaceId, activeTeamId: teamId }, path)
  })
}

function resolveWorkspace(client: KitmanEffectClient, workspaceRef: string) {
  return Effect.gen(function* () {
    const workspaces = yield* client.listWorkspaces()

    const workspace = workspaces.items.find(
      item => item.id === workspaceRef || item.slug === workspaceRef || item.name === workspaceRef
    )

    if (!workspace) return yield* new CliError({ message: `Workspace not found: ${workspaceRef}` })

    return workspace
  })
}

function requiredArg(command: ParsedCommand, name: string) {
  const value = command.args[0]

  if (!value) throw new Error(`${command.group} ${command.action} requires ${name}`)

  return value
}

function teamRow(team: {
  readonly id: string
  readonly key: string
  readonly name: string
  readonly memberCount: number
}) {
  return { id: team.id, key: team.key, name: team.name, members: team.memberCount }
}

function repoBindingRow(repoBinding: {
  readonly id: string
  readonly provider: string
  readonly host: string
  readonly owner: string
  readonly name: string
  readonly defaultTargetBranch: string
  readonly expectedBranch?: string
  readonly expectedCommitSha?: string
  readonly credentialRefs: readonly RepoBindingCredentialRef[]
  readonly status: string
}) {
  return {
    id: repoBinding.id,
    provider: repoBinding.provider,
    host: repoBinding.host,
    owner: repoBinding.owner,
    name: repoBinding.name,
    branch: repoBinding.defaultTargetBranch,
    expectedBranch: repoBinding.expectedBranch ?? '',
    expectedCommitSha: repoBinding.expectedCommitSha ?? '',
    credentials: repoBinding.credentialRefs.map(repoBindingCredentialRefLabel).join(','),
    status: repoBinding.status
  }
}

function repoBindingCredentialRefLabel(ref: RepoBindingCredentialRef) {
  if (ref.kind === 'none') return 'none'

  if (ref.kind === 'ssh_agent') return 'ssh-agent'

  if (ref.kind === 'local_env') return `local-env:${ref.envName}`

  return `runner-secret:${ref.runnerSecretName}:${ref.providerType}`
}

/** Runners as a read returned them: `--json` carries each projected status whole, for a program to read. */
const printRunners = (runners: readonly ProjectedRunner[], json?: boolean) =>
  json
    ? printJson({ items: runners.map(runner => ({ ...runnerRow(runner), projectedStatus: runner.projectedStatus })) })
    : printRows(runners.map(projectedRunnerRow))

const projectedRunnerRow = (runner: ProjectedRunner) => {
  const { word, reason, facts } = runner.projectedStatus

  // A table takes its columns from its first row, so every row has a reason.
  return runnerRow(runner, { state: word, reason: reason ?? '', openProblems: facts.openProblems })
}

function runnerRow(
  runner: Runner,
  state: { readonly state: string; readonly reason?: string; readonly openProblems?: number } = {
    state: runner.state.kind
  }
) {
  const ownership = runner.ownership
  let effectiveTeamAccess: string

  if (ownership.kind === 'team') effectiveTeamAccess = `team:${ownership.teamId}`
  else if (ownership.teamAccess === 'selected') effectiveTeamAccess = runner.teamGrantIds.join(',') || 'selected_none'
  else effectiveTeamAccess = ownership.kind === 'workspace' ? 'workspace_all' : `personal:${ownership.ownerUserId}`

  return {
    id: runner.id,
    name: runner.name,
    role: runner.role,
    status: runner.status,
    ...state,
    credentialStatus: runner.credentialStatus,
    agentIdentityId: runner.agentIdentityId,
    harnesses: runner.capabilities.harnesses.join(','),
    defaultHarness: runner.capabilities.defaultHarness ?? '',
    unavailableHarnesses: (runner.capabilities.harnessUnavailable ?? [])
      .map(entry => `${entry.harness}: ${entry.missing.join(', ')}`)
      .join('; '),
    executionBackends: runner.capabilities.executionBackends?.join(',') ?? '',
    sandboxes: runner.capabilities.sandboxBackends.join(','),
    acceptedDeploys: runner.capabilities.acceptedDeploys?.map(acceptedDeployText).join('; '),
    labels: runner.labels.join(','),
    ownership: ownership.kind,
    teamAccess: ownership.kind === 'team' ? undefined : ownership.teamAccess,
    ownerUserId: ownership.kind === 'personal' ? ownership.ownerUserId : undefined,
    scopedTeamId: ownership.kind === 'team' ? ownership.teamId : undefined,
    effectiveTeamAccess,
    managementBoundary: 'workspace_operator_only',
    schedulingBoundary: 'scope_and_identity_gated',
    version: runner.version,
    latestVersion: runner.latestVersion,
    releaseChannel: runner.releaseChannel,
    lastHeartbeatAt: runner.lastHeartbeatAt,
    ...updateDrainRow(runner.updateDrain),
    ...servicesUpdateRow(runner.servicesUpdate),
    ...hostThrottleRow(runner.state)
  }
}

/** What the Runner holds back under host pressure, in its own words, which name the throttle it applies. */
function hostThrottleRow(state: Runner['state']) {
  if (state.kind !== 'needs_attention') return undefined

  const throttle = state.problems.filter(
    ({ code }) => code === 'host_overloaded' || code === 'memory_pressure' || code === 'memory_short'
  )

  return throttle.length === 0 ? undefined : { hostThrottle: throttle.map(problem => problem.message).join(' ') }
}

const waitedRunsText = ({
  waitingFor,
  othersWaitingFor = 0
}: Pick<NonNullable<Runner['updateDrain']>, 'waitingFor' | 'othersWaitingFor'>) =>
  [...waitingFor.map(drainWaitRunLabel), ...(othersWaitingFor === 0 ? [] : [otherRunsWords(othersWaitingFor)])].join(
    ', '
  )

function updateDrainRow(drain: Runner['updateDrain']) {
  return drain === undefined
    ? undefined
    : {
        drainingTo: drain.version,
        drainingSince: drain.since,
        drainingUntil: drain.until,
        drainWaitingOn: waitedRunsText(drain)
      }
}

function servicesUpdateRow(update: Runner['servicesUpdate']) {
  return update === undefined
    ? undefined
    : {
        ...(update.engine === undefined ? undefined : { updatingEngineTo: update.engine }),
        ...(update.egress === undefined ? undefined : { updatingEgressTo: update.egress }),
        servicesUpdateSince: update.since,
        claimsChecksUntil: update.claimsUntil,
        servicesUpdateWaitingOn: waitedRunsText(update)
      }
}

function runnerModelRows(list: RunnerModelsList) {
  return list.harnesses.flatMap(entry => [
    ...entry.models.map(model => ({
      harness: entry.harness,
      model: model.id,
      label: model.label ?? '',
      contextWindow: model.contextWindow === undefined ? '' : String(model.contextWindow),
      status: 'available',
      runners: model.runners.map(runner => runner.name).join(', '),
      why: ''
    })),
    ...entry.unknownOn.map(unknown => ({
      harness: entry.harness,
      model: 'unknown',
      label: '',
      contextWindow: '',
      status: 'unknown',
      runners: unknown.name,
      why: unknown.why ?? ''
    }))
  ])
}

function embedderReplicaRows(replica: RunnerReplicaEmbedders) {
  return replica.embedders.map(embedder => ({
    replica: replica.replicaName,
    online: replica.online,
    model: embedder.model,
    revision: embedder.revision,
    dimensions: embedder.dimensions,
    maxInputs: embedder.maxInputs,
    route: `${embedder.route.kind}:${embedder.route.host}`,
    status: embedder.status,
    reason: embedder.reason ?? '',
    spaceKey: embedder.spaceKey,
    reportedAt: embedder.reportedAt
  }))
}

function harnessHoldRow(hold: RunnerHarnessHoldEntry) {
  return {
    harness: hold.harness,
    model: hold.model === '' ? 'default' : hold.model,
    wayIn: hold.wayIn ?? 'both',
    reason: hold.reason,
    until: hold.until,
    resets: hold.quotaResetsAt === undefined ? 'backoff' : 'as its provider said',
    since: hold.since
  }
}

function harnessUsageRow(entry: RunnerHarnessUsageEntry) {
  return {
    harness: entry.harness,
    model: entry.model === '' ? 'default' : entry.model,
    wayIn: entry.wayIn,
    windows: entry.windows.map(window => ({
      usedPercent: window.usedPercent,
      windowMinutes: window.windowMinutes,
      ...(window.resetsAt === undefined ? undefined : { resetsAt: window.resetsAt })
    })),
    readAt: entry.readAt
  }
}

function replicaRow(replica: RunnerReplica) {
  return {
    id: replica.id,
    name: replica.name,
    status: replica.status,
    health: replica.healthStatus,
    drain: replica.drainState,
    activeWorkUnits: replica.telemetry.activeWorkUnits,
    slotsOfStepChecks: replica.telemetry.stepChecks?.length ?? 0,
    ioSlots: replica.capacity.ioConcurrency,
    computeSlots: replica.capacity.computeConcurrency,
    updatedAt: replica.updatedAt
  }
}

function runnerDoctorRow(runner: Runner) {
  return {
    id: runner.id,
    name: runner.name,
    status: runner.status,
    state: runner.state.kind,
    credentialStatus: runner.credentialStatus,
    runs: runner.capabilities.runs?.supported === true,
    harnesses: runner.capabilities.harnesses.join(','),
    defaultHarness: runner.capabilities.defaultHarness ?? '',
    unavailableHarnesses: (runner.capabilities.harnessUnavailable ?? [])
      .map(entry => `${entry.harness}: ${entry.missing.join(', ')}`)
      .join('; '),
    executionBackends: runner.capabilities.executionBackends?.join(',') ?? '',
    sandboxes: runner.capabilities.sandboxBackends.join(','),
    agentSteps: runner.capabilities.runs?.stepKinds.includes('agent') === true,
    dockerBuild: runner.capabilities.dockerBuild?.architecture ?? '',
    unavailableSandboxes: (runner.capabilities.sandboxUnavailable ?? [])
      .map(entry => `${entry.backend}: ${entry.missing.join(', ')}`)
      .join('; '),
    ioSlots: runner.capabilities.resourceLimits?.ioConcurrency,
    computeSlots: runner.capabilities.resourceLimits?.computeConcurrency
  }
}

/**
 * The Team delivery a Runner works under, and the provider actions that leaves it. A Runner that serves more than one
 * Team works `per_team` until `--team` names one; the actions that delivery decides then show as that undecided state.
 */
const runnerDelivery = (client: KitmanEffectClient, runner: Runner, askedTeamId: string | undefined) => {
  const teamId = runner.ownership.kind === 'team' ? runner.ownership.teamId : askedTeamId
  const reported = runner.capabilities.runs?.providerActions

  const row = (delivery: DeliveryMode | 'per_team' | 'unknown', deliveryUnknownBecause?: string) => {
    const postures =
      reported === undefined
        ? undefined
        : delivery === 'gated' || delivery === 'auto'
          ? deliveryProviderActions(reported, delivery)
          : Object.fromEntries(
              Object.entries(deliveryProviderActions(reported, 'gated')).map(([action, posture]) => [
                action,
                posture === 'gated' ? delivery : posture
              ])
            )

    return {
      delivery,
      ...(deliveryUnknownBecause === undefined ? undefined : { deliveryUnknownBecause }),
      providerActions:
        postures === undefined
          ? ''
          : Object.entries(postures)
              .map(([action, posture]) => `${action}=${posture}`)
              .join(',')
    }
  }

  return teamId === undefined
    ? Effect.succeed(row('per_team'))
    : client.getTeamDeliverySettings(teamId).pipe(
        Effect.map(settings => row(settings.delivery)),
        Effect.catchTag('KitmanClientError', error => Effect.succeed(row('unknown', error.message)))
      )
}

/** A doctor row with the state of the Runner's user service on this machine, where it has a service manager. */
const runnerDoctorRowOnThisMachine = (runner: Runner) =>
  Effect.gen(function* () {
    const service =
      (yield* foreignRunnerServiceFile(runner.id).pipe(Effect.orElseSucceed(() => undefined))) === undefined
        ? yield* runnerServiceState(runnerServiceName(runner.id))
        : 'not a Kitman Runner service'

    return { ...runnerDoctorRow(runner), ...(service === undefined ? undefined : { service }) }
  })

type RunnerVms = { readonly status: string; readonly problem?: RunnerProblemReport }

/** Whether this machine runs Runner `runnerId`: it has the Runner's service or holds its credential. */
const runsRunner = (apiUrl: string, runnerId: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { platform } = yield* ServiceManager

    return (
      (yield* storedHerdrRunnerCredential(apiUrl, runnerId)) !== undefined ||
      (yield* runnerServiceFile(platform, runnerServiceName(runnerId)).pipe(
        Effect.flatMap(serviceFile => fs.exists(serviceFile)),
        Effect.orElseSucceed(() => false)
      ))
    )
  })

/** Looks for Runner `runnerId`'s Egress on this machine. */
const egressLook = (runnerId: string) =>
  Effect.gen(function* () {
    const problem = yield* RunnerEgressProblem
    const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>()

    const look: EgressLook = within => Effect.provideContext(problem(runnerId, within), services)

    return look
  })

/** Whether this machine can start VMs for a Runner it runs; undefined for another machine's, and off Linux. */
const runnerVms = (apiUrl: string, { id: runnerId, role }: Runner) =>
  Effect.gen(function* () {
    if (role === 'deploy') return undefined

    if ((yield* ServiceManager).platform !== 'linux' || !(yield* runsRunner(apiUrl, runnerId))) return undefined
    const { makeVmHost } = yield* agentRuntime

    const { engine, untried } = yield* (yield* OpenRunnerEngine)(runnerId).pipe(
      Effect.match({
        onSuccess: found => ({ engine: found, untried: 'no Engine' }),
        onFailure: error => ({ engine: undefined, untried: error.message })
      })
    )

    const problem = yield* makeVmHost(yield* yield* RunnerKvmDevice, yield* egressLook(runnerId)).check({
      usesVm: true,
      runnerId,
      engine,
      engineFix: yield* runnerEngineFix(runnerId)
    })

    if (problem !== undefined) return { status: problem.code, problem } satisfies RunnerVms

    return { status: engine === undefined ? `not tried: ${untried}` : 'ready' } satisfies RunnerVms
  })

/** Prints doctor's rows, each Problem and its fix below the table, where a cell would be too wide for them. */
const printDiagnoses = (
  diagnoses: readonly {
    readonly runner: Runner
    readonly row: Readonly<Record<string, string | number | boolean | undefined>>
    readonly vms: RunnerVms | undefined
  }[],
  json: boolean | undefined
) =>
  Effect.gen(function* () {
    const { sshAgentProblem } = yield* agentRuntime

    const sshAgentRow = ({ capabilities: { sshAgent } }: Runner, json: boolean | undefined) => {
      const problem = json === true ? sshAgentProblem(sshAgent) : undefined

      return {
        sshAgent: sshAgent ?? '',
        ...(problem === undefined ? undefined : { sshAgentMessage: problem.message, sshAgentFix: problem.fix })
      }
    }

    yield* printRows(
      diagnoses.map(({ runner, row, vms }) => ({
        ...row,
        vms: vms?.status ?? '',
        ...(json === true && vms?.problem !== undefined
          ? { vmsMessage: vms.problem.message, vmsFix: vms.problem.fix }
          : undefined),
        ...sshAgentRow(runner, json),
        ...(json === true && runner.capabilities.dockerBuildUnavailable !== undefined
          ? { dockerBuildUnavailable: runner.capabilities.dockerBuildUnavailable }
          : undefined)
      })),
      json
    )

    if (json === true) return

    for (const { runner, vms } of diagnoses) {
      for (const problem of [vms?.problem, sshAgentProblem(runner.capabilities.sshAgent)])
        if (problem !== undefined)
          yield* Console.log(
            `${runner.name} (${runner.id}): ${problem.code}: ${problem.message}\n  fix: ${problem.fix}`
          )

      const { dockerBuildUnavailable } = runner.capabilities

      if (dockerBuildUnavailable !== undefined)
        yield* Console.log(`${runner.name} (${runner.id}): gets no \`build\` for a platform: ${dockerBuildUnavailable}`)
    }
  })

type ShownTask = Task & { readonly waitingOn?: WaitingOn | undefined }

/** Tasks as a read returned them: `--json` carries each projected status whole, for a program to read. */
const printTasks = (tasks: readonly ShownTask[], json?: boolean) =>
  json
    ? printJson({ items: tasks.map(task => ({ ...taskRow(task), projectedStatus: task.projectedStatus })) })
    : printRows(tasks.map(taskRow))

function taskRow(task: ShownTask) {
  return {
    id: task.id,
    key: task.taskKey,
    title: task.title,
    state: task.state.name,
    priority: task.priority,
    ...(task.waitingOn === undefined ? undefined : { waitingOn: waitingOnWords(task.waitingOn) })
  }
}

/** Whether a Task's state name or category is `state`, in any case. */
function inState(task: Task, state: string | undefined) {
  if (state === undefined) return true

  const wanted = state.toLowerCase()

  return task.state.name.toLowerCase() === wanted || task.state.category === wanted
}

function taskThreadEntryRow(entry: {
  readonly id: string
  readonly taskId: string
  readonly sessionId?: string
  readonly kind: string
  readonly content: string
  readonly createdAt: string
}) {
  return {
    id: entry.id,
    taskId: entry.taskId,
    sessionId: entry.sessionId,
    kind: entry.kind,
    content: entry.content,
    createdAt: entry.createdAt
  }
}

function sessionRow(session: {
  readonly id: string
  readonly taskId: string
  readonly actorType: string
  readonly actorId: string
  readonly actorName?: string
  readonly agentName?: string
  readonly status: string
  readonly startedAt: string
  readonly summary?: string
}) {
  return {
    id: session.id,
    taskId: session.taskId,
    actor: session.actorName ?? session.agentName ?? session.actorId,
    actorType: session.actorType,
    status: session.status,
    startedAt: session.startedAt,
    summary: session.summary
  }
}

function sessionUpdateRow(update: {
  readonly id: string
  readonly sessionId: string
  readonly kind: string
  readonly content: string
  readonly createdAt: string
}) {
  return {
    id: update.id,
    sessionId: update.sessionId,
    kind: update.kind,
    content: update.content,
    createdAt: update.createdAt
  }
}

function dependencyTaskLabel(task: TaskDependencyTaskReference) {
  if (task.redacted) {
    const taskId = task.taskId ?? 'hidden-task'
    const team = task.teamId === undefined ? '' : ` (${task.teamId})`

    return `[redacted] ${taskId}${team}`
  }

  return `${task.taskKey} ${task.title} [${task.state.name}]`
}

function taskDependencyRow(dependency: TaskDependencyView) {
  return {
    id: dependency.id,
    dependent: dependencyTaskLabel(dependency.dependentTask),
    dependentTaskId: dependency.dependentTask.taskId,
    blocking: dependencyTaskLabel(dependency.blockingTask),
    blockingTaskId: dependency.blockingTask.taskId,
    reason: dependency.reason
  }
}

function taskAssetRow(asset: {
  readonly id: string
  readonly filename: string
  readonly contentType: string
  readonly byteSize: number
  readonly status: string
  readonly checksumSha256: string
}) {
  return {
    id: asset.id,
    filename: asset.filename,
    contentType: asset.contentType,
    bytes: asset.byteSize,
    status: asset.status,
    sha256: asset.checksumSha256.slice(0, 12)
  }
}

function downloadPresignedAsset(download: { readonly method: 'GET'; readonly url: string }, outputPath: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const failed = (cause: unknown) => new CliError({ message: `Asset download failed: ${String(cause)}` })
    const response = yield* send(HttpClientRequest.make(download.method)(download.url), failed)

    if (response.status < 200 || response.status >= 300)
      return yield* new CliError({ message: `Asset download failed with ${response.status}` })

    const body = yield* response.arrayBuffer.pipe(Effect.mapError(error => failed(error.message)))

    yield* fs.writeFile(outputPath, new Uint8Array(body))
  })
}

const memoryAlreadyProposed = 'Already proposed: the same Memory waits for a reviewer, so nothing was stored.'

function memoryRow(memory: {
  readonly id: string
  readonly scopeType: string
  readonly scopeId: string
  readonly status: string
  readonly confidence: string
  readonly content: string
}) {
  return {
    id: memory.id,
    scope: `${memory.scopeType}:${memory.scopeId}`,
    status: memory.status,
    confidence: memory.confidence,
    content: memory.content
  }
}

function proposalRow(proposal: Proposal) {
  return {
    id: proposal.id,
    status: proposal.status,
    target: proposal.target.id === undefined ? proposal.target.type : `${proposal.target.type}:${proposal.target.id}`,
    risk: proposal.riskLevel,
    title: proposal.title,
    updatedAt: proposal.updatedAt
  }
}

function proposalDetailRows(detail: ProposalDetail) {
  const latest = detail.revisions[0]

  return [
    proposalRow(detail.proposal),
    {
      id: latest?.id ?? '',
      status: `revision ${latest?.revisionNumber ?? 'none'}`,
      target: `${detail.comments.length} comments`,
      risk: `${detail.checks.length} checks`,
      title: latest?.renderedDiff.summary ?? detail.proposal.summary,
      updatedAt: detail.proposal.updatedAt
    }
  ]
}

function decisionRow(decision: Decision) {
  return {
    id: decision.id,
    status: decision.status,
    scope: `${decision.scopeType}:${decision.scopeId}`,
    title: decision.title,
    decision: decision.decision,
    updatedAt: decision.updatedAt
  }
}

function selectedFlagCount(...selected: readonly boolean[]) {
  return selected.filter(Boolean).length
}

function validateFixFlowAction(action: string): FixFlowRecoveryAction {
  if (!RuntimeType.isOneOf(FixFlowRecoveryActions, action)) throw new Error(`Invalid Fix Flow action: ${action}`)

  return action
}

function validateMemoryStatus(status: string) {
  if (!RuntimeType.isOneOf(MemoryStatuses, status)) throw new Error(`Invalid memory status: ${status}`)

  return status
}

function validateMemoryScope(scope: string) {
  if (!RuntimeType.isOneOf(MemoryScopes, scope)) throw new Error(`Invalid memory scope: ${scope}`)

  return scope
}

function validateProposalStatus(status: string) {
  if (!RuntimeType.isOneOf(ProposalStatuses, status)) throw new Error(`Invalid proposal status: ${status}`)

  return status
}

function validateProposalTargetType(targetType: string) {
  if (!RuntimeType.isOneOf(ProposalTargetTypes, targetType))
    throw new Error(`Invalid proposal target type: ${targetType}`)

  return targetType
}

function validateDecisionStatus(status: string) {
  if (!RuntimeType.isOneOf(DecisionStatuses, status)) throw new Error(`Invalid decision status: ${status}`)

  return status
}

function proposalApplicationInput(command: ParsedCommand): ProposalApplicationInput {
  const revisionId = command.args[1]

  if (!revisionId) throw new Error(`proposal ${command.action} requires revision`)

  return { revisionId }
}

function validateContextPackMode(mode: string) {
  if (!RuntimeType.isOneOf(ContextPackModes, mode)) throw new Error(`Invalid context mode: ${mode}`)

  return mode
}

function namedRunners(value: string) {
  const named = value
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)

  if (named.length === 0) throw new Error('--runners requires at least one Runner, or none')

  return named
}

function validateAgentCapabilities(value: string) {
  const capabilities = value
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)

  if (capabilities.length === 0) throw new Error('--capabilities requires at least one capability')

  return capabilities.map(validateAgentCapability)
}

function validateAgentCapability(capability: string) {
  if (!RuntimeType.isOneOf(KitmanAgentCapabilityNames, capability))
    throw new Error(`Invalid agent capability: ${capability}`)

  return capability
}

function parseLimit(value: string) {
  const limit = Number(value)

  if (!Number.isInteger(limit) || limit < 1 || limit > MaxMemoryListLimit) throw new Error(`Invalid limit: ${value}`)

  return limit
}

function parsePositiveIntegerFlag(flag: string, value: string) {
  const parsed = Number(value)

  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`Invalid ${flag}: ${value}`)

  return parsed
}

function validateRepoBindingProvider(provider: string) {
  if (!RuntimeType.isOneOf(RepoBindingProviders, provider)) throw new Error(`Invalid repo provider: ${provider}`)

  return provider
}

function validateRepoBindingCredentialProviderType(providerType: string) {
  if (!RuntimeType.isOneOf(RepoBindingCredentialProviderTypes, providerType))
    throw new Error(`Invalid repo credential provider type: ${providerType}`)

  return providerType
}

function parseRepoBindingCredentialRef(value: string): RepoBindingCredentialRef {
  if (value === 'none') return { kind: 'none' }

  if (value === 'ssh-agent') return { kind: 'ssh_agent' }

  if (value.startsWith('local-env:')) {
    const envName = value.slice('local-env:'.length)

    if (!envName) throw new Error('Invalid repo credential ref: local-env:<ENV_NAME>')

    return { kind: 'local_env', envName }
  }

  if (value.startsWith('runner-secret:')) {
    const [, runnerSecretName, providerType] = value.split(':')

    if (!runnerSecretName || !providerType)
      throw new Error('Invalid repo credential ref: runner-secret:<NAME>:<env|file|exec>')

    return {
      kind: 'runner_secret',
      runnerSecretName,
      providerType: validateRepoBindingCredentialProviderType(providerType)
    }
  }

  throw new Error(`Invalid repo credential ref: ${value}`)
}

function repoBindingInput(command: ParsedCommand): RepoBindingCreate {
  if (!command.flags.provider) throw new Error('repo add requires --provider')

  if (!command.flags.host) throw new Error('repo add requires --host')

  if (!command.flags.owner) throw new Error('repo add requires --owner')

  if (!command.flags.name) throw new Error('repo add requires --name')

  if (!command.flags.defaultBranch) throw new Error('repo add requires --default-branch')

  return {
    provider: command.flags.provider,
    host: command.flags.host,
    owner: command.flags.owner,
    name: command.flags.name,
    ...(command.flags.repositoryUrl === undefined ? undefined : { repositoryUrl: command.flags.repositoryUrl }),
    defaultTargetBranch: command.flags.defaultBranch,
    ...(command.flags.expectedBranch === undefined ? undefined : { expectedBranch: command.flags.expectedBranch }),
    ...(command.flags.expectedCommitSha === undefined
      ? undefined
      : { expectedCommitSha: command.flags.expectedCommitSha }),
    ...(command.flags.credentialRefs === undefined ? undefined : { credentialRefs: command.flags.credentialRefs })
  }
}

function taskThreadContent(command: ParsedCommand) {
  return Effect.gen(function* () {
    const positional = command.args.slice(1).join(' ').trim()

    const selected = selectedFlagCount(
      positional.length > 0,
      command.flags.content !== undefined,
      command.flags.stdin === true
    )

    if (selected !== 1)
      return yield* new CliError({
        message: `task ${command.action} requires exactly one content source: positional text, --content, or --stdin`
      })

    if (positional.length > 0) return positional

    if (command.flags.content !== undefined) return command.flags.content

    const content = yield* readStdin

    if (!content.trim()) return yield* new CliError({ message: `task ${command.action} requires non-empty content` })

    return content
  })
}

/** The one item whose id is `ref`, else the one whose name it is; refuses a name several items share. */
function uniquelyNamed<Item extends { readonly id: string; readonly name: string }>(
  items: readonly Item[],
  named: string,
  noun: string
) {
  return Effect.gen(function* () {
    const ref = named.trim()
    const byId = items.find(item => item.id === ref)

    if (byId !== undefined) return byId

    const byName = items.filter(item => item.name.toLowerCase() === ref.toLowerCase())
    const [only] = byName

    if (only === undefined) return yield* new CliError({ message: `No ${noun} named ${ref}` })

    if (byName.length > 1)
      return yield* new CliError({ message: `${byName.length} ${noun}s are named ${ref}; name one by its id` })

    return only
  })
}

function memorySubject(client: KitmanEffectClient, workspaceId: string, command: ParsedCommand, required: boolean) {
  return Effect.gen(function* () {
    const { vision, mission } = command.flags

    if (vision !== undefined && mission !== undefined) {
      return yield* new CliError({
        message: `memory ${command.action} takes --vision or ${missionNoun.flag}, not both`
      })
    }

    if (mission !== undefined) {
      const found = yield* uniquelyNamed((yield* client.listMissions(workspaceId)).items, mission, missionNoun.noun)

      return { missionId: found.id }
    }

    if (vision !== undefined) {
      const found = yield* uniquelyNamed((yield* client.listVisions(workspaceId)).items, vision, 'Vision')

      return { visionId: found.id }
    }

    if (required) {
      return yield* new CliError({
        message: `memory ${command.action} requires --vision <vision> or ${missionNoun.flag} <mission>`
      })
    }

    return {}
  })
}

function memoryContent(command: ParsedCommand) {
  return Effect.gen(function* () {
    const positional = command.args.join(' ').trim()

    const selected = selectedFlagCount(
      positional.length > 0,
      command.flags.content !== undefined,
      command.flags.stdin === true
    )

    if (selected !== 1)
      return yield* new CliError({
        message: `memory ${command.action} requires exactly one content source: positional text, --content, or --stdin`
      })

    if (positional.length > 0) return positional

    if (command.flags.content !== undefined) return command.flags.content

    const content = yield* readStdin

    if (!content.trim()) return yield* new CliError({ message: `memory ${command.action} requires non-empty content` })

    return content
  })
}

export function printRows(rows: readonly Record<string, string | number | boolean | undefined>[], json?: boolean) {
  return Effect.gen(function* () {
    if (json) {
      yield* printJson({ items: rows })

      return
    }

    const text = table(rows)

    if (text) yield* Console.log(text)
  })
}

export function resolveApiUrl(apiUrlFlag?: string) {
  return Effect.gen(function* () {
    const { config } = yield* resolveCommandConfig(apiUrlFlag === undefined ? {} : { apiUrl: apiUrlFlag })

    return normalizeResolvedApiUrl(config.apiUrl)
  })
}

function normalizeResolvedApiUrl(apiUrl: string) {
  return apiUrl.replace(/\/+$/g, '') || DefaultApiUrl
}

interface ParsedAuthenticationFlags {
  apiUrl?: string
  all?: boolean
  json?: boolean
}

function parseFlags(args: readonly string[]) {
  const flags: ParsedAuthenticationFlags = {}

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]

    if (arg === '--api-url') {
      const apiUrl = args[++index]

      if (!apiUrl) throw new Error('--api-url requires a value')
      flags.apiUrl = apiUrl
    } else if (arg === '--all') flags.all = true
    else if (arg === '--json') flags.json = true
    else throw new Error(`Unknown option: ${arg}`)
  }

  return flags
}

const leaseDuration = (leaseDurationSeconds: number | undefined) =>
  leaseDurationSeconds === undefined ? undefined : { leaseDurationSeconds }

function leaseOf(work: WorkUnit): WorkUnitLeaseInput {
  return {
    leaseOwnerId: work.lease.leaseOwnerId,
    runnerReplicaId: work.lease.runnerReplicaId,
    leaseId: work.lease.leaseId,
    attempt: work.lease.attempt,
    fencingToken: work.lease.fencingToken,
    capacitySlot: work.lease.capacitySlot
  }
}

/** What herdr's attempt came to, as an agent Step's executor reads it: the agent is done once its Output is in. */
export function agentStepRunOutcome(
  outcome: HerdrLoopStepExecutionResult,
  step: { readonly sandbox: string | undefined; readonly lacksLoginSecret: boolean }
) {
  switch (outcome.status) {
    case 'settled':
      return { status: 'finished' as const }
    case 'canceled':
      return { status: 'canceled' as const, summary: outcome.reason }
    case 'unreported':
      return { status: 'failed' as const, summary: outcome.reason, ...hostCauseOfReason(outcome.reason) }
    case 'blocked':
      return { status: 'failed' as const, summary: outcome.summary }
    case 'failed':
      if (outcome.reason === 'harness_login_lost')
        return { status: 'failed' as const, summary: outcome.summary, restart: { reason: 'login_revoked' as const } }

      if (outcome.reason === 'harness_error')
        return { status: 'failed' as const, summary: outcome.summary, restart: { reason: 'harness_error' as const } }

      if (outcome.reason === 'harness_setup_prompt')
        return { status: 'failed' as const, summary: outcome.summary, restart: { reason: 'setup_prompt' as const } }

      if (outcome.reason === 'terminal_unsettled')
        return { status: 'failed' as const, summary: outcome.summary, failureClass: 'HerdrCoreRpcError' as const }

      // Starting again meets the same prompt, so the Step fails with it.
      if (outcome.reason === 'harness_interactive_prompt')
        return { status: 'failed' as const, summary: outcome.summary, harnessStarted: false as const }

      if (!failedToStart(outcome.reason))
        return { status: 'failed' as const, summary: outcome.summary, ...hostCauseOfReason(outcome.reason) }

      return {
        status: 'failed' as const,
        summary: outcome.summary,
        // In docker the Step's Secrets are the Harness's only login, so without one the failure is the Step's.
        harnessHold:
          step.sandbox === 'docker' && step.lacksLoginSecret
            ? { reason: 'failed_to_start' as const, scope: 'step' as const }
            : { reason: 'failed_to_start' as const }
      }
  }
}

/** `agentStepRunOutcome`, or the failure that has a Step given back whose attempt lost its Environment. */
export const agentStepRan = (...[outcome, step]: Parameters<typeof agentStepRunOutcome>) =>
  Effect.suspend(() => {
    const lost = environmentLostIn(outcome)

    return lost === undefined ? Effect.succeed(agentStepRunOutcome(outcome, step)) : Effect.fail(lost)
  })

const failedToStart = (reason: string | undefined) =>
  reason === 'harness_launch_failed' || reason === 'harness_launch_timeout'

/** Gives work back whose Environment did not open or was lost; only one an agent worked in counts as lost to its Step. */
export const deferredWithoutEnvironment = ({ message, opened, outOfMemoryMib }: CheckEnvironmentLost) => ({
  status: 'deferred' as const,
  crashed: {
    reason: message.slice(0, 500),
    // Also for a Step that ran out of memory: a Kitman that knows no `outOfMemory` goes on with it as with a lost one.
    ...(opened === true ? { environmentLost: true as const } : undefined),
    ...(outOfMemoryMib === undefined
      ? undefined
      : { outOfMemory: { work: { kind: 'agent' as const }, memoryMib: outOfMemoryMib } })
  }
})

/** Gives back a verification whose repository could not be fetched as never started, so Kitman offers it again. */
export const deferredUnfetchedVerification = (unreachable: { readonly message: string }) => ({
  status: 'deferred' as const,
  unstarted: true as const,
  crashed: { reason: unreachable.message.slice(0, 500) }
})

/** Gives a stalled verification back unrun with its error class, so Kitman retries it and names it if retries run out. */
export const deferredStalledVerification = (stalled: CheckStalled) => ({
  status: 'deferred' as const,
  crashed: {
    reason: stalled.message.slice(0, 500),
    failureClass: 'CheckStalled' as const,
    stalled: {
      check: stalled.check,
      silentMs: Math.round(Duration.toMillis(stalled.after)),
      finished: stalled.finished ?? []
    }
  }
})
