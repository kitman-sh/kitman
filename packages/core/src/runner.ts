import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import * as RuntimeType from './runtime-type'
import { DefaultReleaseChannel, newerKitmanVersion, ReleaseChannel, releaseChannelOffers } from './release-channel'
import {
  AgentEnvironment,
  AgentHarnessId,
  AgentHarnessIds,
  type AgentEnvironment as AgentEnvironmentValue
} from './agent-environment'
import { AcceptedDeploys } from './accepted-deploy'
import { BuildArchitecture } from './build-platform'
import { ActorType, Id, Timestamp } from './common'
import { NetworkHost } from './network-host'
import { PinnedImage } from './pinned-image'
import { ProjectPlatform } from './project-platform'
import type { ResourcePool } from './resource-class'
import { defaultSizes } from './runner-size'
import { TaskKey } from './task-key'
import { RunnerRepoBindingCapability } from './repo-binding'
import { UnclaimedEnvironments } from './runner-environment'
import {
  HarnessHoldReasons,
  LoopStep,
  StepAttempt,
  LoopStepImplementationKind,
  LoopStepImplementationKinds,
  LoopStepOutput,
  type LoopAgentStepImplementation,
  type LoopStep as LoopStepValue
} from './loop'
import { nativeExtensionIdentity } from './extension'
import type { DeliveryMode } from './team-context'
import type { ControlCommandList } from './run'
import {
  HarnessWayIn,
  HarnessWayInKinds,
  RunnerExecutionBackend,
  RunnerHarnessUsageEntry,
  RunSandbox
} from './execution-backend'
import { WorkUnitLeaseProjection } from './work-unit'
import { PersonalDevelopmentProfileName } from './personal-development-profile'
import { RunnerProjectedStatus, RunProjectedStatus } from './projected-status'

export { RunnerExecutionRouting } from './runner-routing'

export type { RunnerExecutionRouting as RunnerExecutionRoutingValue } from './runner-routing'

export const DefaultRunnerHeartbeatStaleAfterSeconds = 120

const RunnerStatus = Schema.Union([Schema.Literal('active'), Schema.Literal('disabled')])

const RunnerHealthStatus = Schema.Union([
  Schema.Literal('healthy'),
  Schema.Literal('degraded'),
  Schema.Literal('unhealthy'),
  Schema.Literal('unknown')
])

export const RunnerProblemCodes = [
  'credential_missing',
  'credential_refused',
  'clock_skew',
  'runner_removed',
  'sandbox_missing',
  'herdr_core_missing',
  'update_failed',
  'update_required',
  'processes_unreaped',
  'processes_uncontained',
  'full_access_refused',
  'cli_session_expired',
  'ssh_agent_unusable',
  'disk_nearly_full',
  'disk_low',
  'service_outside_slice',
  'host_overloaded',
  'memory_pressure',
  'memory_short',
  'claims_stalled',
  'no_kvm',
  'egress_down'
] as const

export const SshAgentStates = ['not_set', 'ready', 'empty', 'unreachable'] as const

/** What the SSH agent a Runner's `SSH_AUTH_SOCK` names can do: `empty` holds no keys, and `unreachable` does not answer. */
export const SshAgentState = Schema.Literals(SshAgentStates)

export type SshAgentState = (typeof SshAgentState)['Type']

const RunnerProblemText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))

const HostPressurePercent = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 }))

/** The most available memory, in percent of the host's, that alone counts as memory pressure, with much swap in use. */
export const LowAvailableMemoryPercent = 15

/** The host's load as a Runner measured it; what the host does not measure is left out. */
export const HostPressureMeasurement = Schema.Struct({
  /** The share of the host's CPU time processes outside the Runner's slice used. */
  cpu: Schema.optionalKey(Schema.Struct({ otherProcessesPercent: HostPressurePercent })),
  memory: Schema.optionalKey(Schema.Struct({ availablePercent: HostPressurePercent })),
  /** The share of the last 10 seconds in which some task waited for the CPU, and for memory. */
  psi: Schema.optionalKey(Schema.Struct({ cpuSomeAvg10: HostPressurePercent, memorySomeAvg10: HostPressurePercent }))
})

/** A Runner Problem as the Runner reports it: what only a person can fix, and the one command or action that fixes it. */
export const RunnerProblemReport = Schema.Struct({
  code: Schema.Literals(RunnerProblemCodes),
  message: RunnerProblemText,
  fix: RunnerProblemText,
  /** What the Runner measures now under host pressure, such as `9% RAM free`: for display only, never to parse. */
  reading: Schema.optionalKey(RunnerProblemText),
  /** The measurement that opened a host pressure Problem; absent when the Runner reported none as it opened. */
  measurement: Schema.optionalKey(HostPressureMeasurement),
  /** The RunnerReplica it is a Problem of, for one only that replica can see, such as its claims stalling. */
  runnerReplicaId: Schema.optionalKey(Id)
})

export const RunnerProblem = Schema.Struct({ ...RunnerProblemReport.fields, startedAt: Timestamp })

/** What Kitman says a Runner is doing, derived by `runnerState`. */
export const RunnerState = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('online') }),
  Schema.Struct({ kind: Schema.Literal('offline'), since: Schema.optionalKey(Timestamp) }),
  Schema.Struct({
    kind: Schema.Literal('needs_attention'),
    problems: Schema.Array(RunnerProblem),
    /** It still heartbeats, by the control plane's clock; absent from a control plane from before it said so. */
    online: Schema.optionalKey(Schema.Boolean)
  })
])

const RunnerVersion = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))

export const RunnerCredentialStatus = Schema.Literals(['active', 'revoked', 'never_provisioned'])

const RunnerReplicaStatus = Schema.Union([
  Schema.Literal('active'),
  Schema.Literal('draining'),
  Schema.Literal('stopped'),
  Schema.Literal('disabled')
])

const RunnerReplicaDrainState = Schema.Union([
  Schema.Literal('accepting'),
  Schema.Literal('draining'),
  Schema.Literal('drained')
])

const RunnerTeamAccess = Schema.Union([Schema.Literal('all'), Schema.Literal('selected')])

export const RunnerOwnership = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('workspace'),
    teamAccess: RunnerTeamAccess
  }),
  Schema.Struct({
    kind: Schema.Literal('team'),
    teamId: Id
  }),
  Schema.Struct({
    kind: Schema.Literal('personal'),
    ownerUserId: Id,
    /** `selected` narrows it to granted Teams; it serves only Teams its owner can access either way. */
    teamAccess: RunnerTeamAccess.pipe(Schema.withDecodingDefaultKey(Effect.succeed('all' as const)))
  })
])

const RunnerSecretProviderType = Schema.Union([Schema.Literal('env'), Schema.Literal('file'), Schema.Literal('exec')])

const RunnerDeliveryToolKind = Schema.Union([Schema.Literal('gh'), Schema.Literal('glab')])

const RunnerLoopProviderActionPosture = Schema.Union([
  Schema.Literal('disabled'),
  Schema.Literal('dry_run'),
  Schema.Literal('allowed')
])

const RunnerWorkUnitKind = Schema.Literal('loop_step')

const RunnerWorkUnitStatus = Schema.Union([
  Schema.Literal('pending'),
  Schema.Literal('claimed'),
  Schema.Literal('running'),
  Schema.Literal('blocked'),
  Schema.Literal('completed'),
  Schema.Literal('failed'),
  Schema.Literal('canceled'),
  Schema.Literal('expired')
])

const RunnerWorkUnitCapabilityRequirementKind = Schema.Union([
  Schema.Literal('loop_capability'),
  Schema.Literal('operation_ref'),
  Schema.Literal('package_ref')
])

const RunnerWorkUnitMaterializationSourceMode = Schema.Union([
  Schema.Literal('none'),
  Schema.Literal('repo_binding'),
  Schema.Literal('direct'),
  Schema.Literal('git_backed')
])

const RunnerWorkUnitCompletionStatus = Schema.Union([
  Schema.Literal('completed'),
  Schema.Literal('failed'),
  Schema.Literal('blocked'),
  Schema.Literal('canceled')
])

const RunnerWorkUnitCacheStrategy = Schema.Union([
  Schema.Literal('none'),
  Schema.Literal('best_effort'),
  Schema.Literal('required')
])

const RunnerWorkUnitCacheSharingMode = Schema.Union([
  Schema.Literal('runner'),
  Schema.Literal('replica'),
  Schema.Literal('workspace')
])

const RunnerWorkUnitCacheState = Schema.Union([
  Schema.Literal('hit'),
  Schema.Literal('miss'),
  Schema.Literal('stale'),
  Schema.Literal('corrupt'),
  Schema.Literal('lock_wait'),
  Schema.Literal('invalidated')
])

const RunnerWorkUnitFixFlowOutcome = Schema.Union([
  Schema.Literal('retry'),
  Schema.Literal('repair_task'),
  Schema.Literal('blocked'),
  Schema.Literal('terminal_failure')
])

const RunnerWorkUnitFailureCategory = Schema.Union([
  Schema.Literal('harness_error'),
  Schema.Literal('sandbox_error'),
  Schema.Literal('verification_failed'),
  Schema.Literal('review_failed'),
  Schema.Literal('delivery_failed'),
  Schema.Literal('missing_context'),
  Schema.Literal('rate_limited'),
  Schema.Literal('canceled'),
  Schema.Literal('missing_skill'),
  Schema.Literal('context_stale'),
  Schema.Literal('stale_lease'),
  Schema.Literal('missing_secret'),
  Schema.Literal('materialization_failed'),
  Schema.Literal('runner_unavailable'),
  Schema.Literal('sandbox_unsupported'),
  Schema.Literal('readiness_blocked'),
  Schema.Literal('unknown')
])

const RunnerWorkUnitSourcePath = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(500),
  Schema.isPattern(new RegExp('^(?!/)(?!.*:)(?!.*\\\\)(?!.*//)(?!.*(?:^|/)\\.\\.?($|/))(?!.*\\s).+$', 'u'))
)

const RunnerWorkUnitForbiddenContentPattern =
  '[A-Za-z][A-Za-z0-9+.-]*://\\S+|sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]+|\\b[Bb][Ee][Aa][Rr][Ee][Rr]\\s+[A-Za-z0-9._~+/=-]+|eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+|[dD][iI][fF][fF]\\s+--git|[rR][aA][wW]\\s+(?:[tT][eE][rR][mM][iI][nN][aA][lL]\\s+)?[lL][oO][gG]s?|[tT][eE][rR][mM][iI][nN][aA][lL]\\s+[oO][uU][tT][pP][uU][tT]|[rR][aA][wW]\\s+[tT][rR][aA][nN][sS][cC][rR][iI][pP][tT]s?|[sS][oO][uU][rR][cC][eE]\\s+[cC][oO][dD][eE]|[fF][iI][lL][eE]\\s+[cC][oO][nN][tT][eE][nN][tT]'

const RunnerWorkUnitSafeString = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4000),
  Schema.isPattern(new RegExp(`^(?!.*(?:${RunnerWorkUnitForbiddenContentPattern})).*$`, 'u'))
)

const RunnerWorkUnitCacheKey = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(240),
  Schema.isPattern(new RegExp('^(?!/)(?!.*://)(?!.*\\\\)(?!.*\\s)(?!.*(?:^|/)\\.\\.?($|/))[A-Za-z0-9._:@/-]+$', 'u'))
)

const RunnerWorkUnitForbiddenDataKeys = [
  'raw_log',
  'raw_logs',
  'terminal_log',
  'stdout',
  'stderr',
  'transcript',
  'source_code',
  'file_content',
  'token',
  'secret',
  'password',
  'private_key',
  'credential',
  'authorization',
  'cookie',
  'url',
  'uri',
  'dsn',
  'connection_string'
] as const

const RunnerWorkUnitForbiddenDataKeyPattern = RunnerWorkUnitForbiddenDataKeys.map(runnerForbiddenKeyPattern).join('|')

const RunnerWorkUnitSafeDataKey = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(120),
  Schema.isPattern(new RegExp(`^(?!.*(?:${RunnerWorkUnitForbiddenDataKeyPattern}))[A-Za-z_][A-Za-z0-9_-]*$`, 'u'))
)

function runnerForbiddenKeyPattern(key: string): string {
  const words = key.split(/[_-]+/).filter(Boolean)
  const separated = words.map(word => runnerCaseInsensitiveWordPattern(word)).join('[_-]+')

  const camel = words
    .map((word, index) =>
      index === 0 ? runnerCaseInsensitiveWordPattern(word) : runnerCaseInsensitiveWordPattern(word, true)
    )
    .join('')

  return `(?:(?:^|[_-])${separated}(?=$|[_-])|(?:^|[_-]|(?<=[a-z0-9])(?=[A-Z]))${camel}(?=$|[_-]|[A-Z]))`
}

function runnerCaseInsensitiveWordPattern(word: string, uppercaseFirst = false): string {
  return Array.from(word)
    .map((char, index) => {
      const lower = char.toLowerCase()
      const upper = char.toUpperCase()

      if (uppercaseFirst && index === 0) return `[${upper}${lower}]`

      if (lower !== upper) return `[${lower}${upper}]`

      return char.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
    })
    .join('')
}

const RunnerDeliveryToolCapability = Schema.Struct({
  kind: RunnerDeliveryToolKind,
  available: Schema.Boolean,
  providerHosts: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1)))),
  authenticated: Schema.optionalKey(Schema.Boolean)
})

const RunnerBunCapability = Schema.Struct({
  available: Schema.Boolean,
  version: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

const RunnerResourceLimits = Schema.Struct({
  /** How many `io` Work Units it runs at once. */
  ioConcurrency: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1))),
  /** How many `compute` Work Units it runs at once, or one `exclusive` one. */
  computeConcurrency: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1))),
  maxCpuCores: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1))),
  maxMemoryMb: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1))),
  maxRunSeconds: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1)))
})

const RunnerLoopProviderActionsCapability = Schema.Struct({
  comment: RunnerLoopProviderActionPosture,
  requestChanges: RunnerLoopProviderActionPosture,
  approve: RunnerLoopProviderActionPosture,
  merge: RunnerLoopProviderActionPosture,
  /** Tag and deploy; a Runner that reports none cannot release. */
  release: Schema.optionalKey(RunnerLoopProviderActionPosture)
})

/**
 * Open, validated runtime implementation identifier used for capability
 * advertisement and portable selection (backends, harnesses, sandboxes).
 * Known UI suggestions and config writers stay closed around AgentHarnessId;
 * conforming implementations register through this open identifier instead.
 */
const RuntimeImplementationId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
  Schema.isPattern(new RegExp('^[a-z0-9][a-z0-9_-]*$', 'u'))
)

type RuntimeImplementationId = (typeof RuntimeImplementationId)['Type']

export const RunnerLoopExecutionCapability = Schema.Struct({
  supported: Schema.Boolean,
  stepKinds: Schema.Array(LoopStepImplementationKind),
  executionBackends: Schema.optionalKey(Schema.Array(RunnerExecutionBackend).check(Schema.isMaxLength(10))),
  sandboxBackends: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  providerActions: RunnerLoopProviderActionsCapability,
  cacheSharingModes: Schema.optionalKey(Schema.Array(RunnerWorkUnitCacheSharingMode))
})

const RunnerSandboxCapability = Schema.Struct({
  implementation: RuntimeImplementationId,
  version: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  guestRuntime: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))),
  guestRuntimeVersion: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))),
  moduleLoading: Schema.Boolean,
  longLivedProcesses: Schema.Boolean,
  services: Schema.Boolean,
  tunnels: Schema.Boolean,
  processIsolation: Schema.Boolean,
  filesystemIsolation: Schema.Boolean,
  networkIsolation: Schema.Boolean,
  resourceEnforcement: Schema.Boolean
})

/** A SandboxBackend a Runner does not offer, and what its host lacks for it. */
export const RunnerSandboxUnavailable = Schema.Struct({
  backend: RunnerExecutionBackend,
  missing: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))).check(
    Schema.isMaxLength(20)
  )
})

export type RunnerSandboxUnavailable = (typeof RunnerSandboxUnavailable)['Type']

/** The Harnesses a Runner looks for, in the order its default is picked from (ADR-0067). */
export const DetectedHarnessIds = ['pi', 'claude', 'codex', 'antigravity'] as const

export type DetectedHarnessId = (typeof DetectedHarnessIds)[number]

/** The Harnesses a Runner fetches itself for its Environments, at versions its `kitman` pins. */
export const PinnedHarnessIds = ['claude', 'codex', 'pi', 'opencode', 'antigravity'] as const

export const PinnedHarnessId = Schema.Literals(PinnedHarnessIds)

export type PinnedHarnessId = (typeof PinnedHarnessId)['Type']

/** A Harness a Runner looks for but does not offer, and what it lacks. */
export const RunnerHarnessUnavailable = Schema.Struct({
  harness: RuntimeImplementationId,
  missing: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))).check(
    Schema.isMaxLength(20)
  )
})

export type RunnerHarnessUnavailable = (typeof RunnerHarnessUnavailable)['Type']

/** The provider ids each Harness is signed in to, in the Harness's own naming, and never anything of a credential. */
export const HarnessProviders = Schema.Record(
  RuntimeImplementationId,
  Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160))).check(Schema.isMaxLength(100))
).check(Schema.isMaxProperties(10))

export type HarnessProviders = (typeof HarnessProviders)['Type']

/** Each Harness's ways in, and never anything of a login. */
export const HarnessWaysIn = Schema.Record(
  RuntimeImplementationId,
  Schema.Array(HarnessWayIn).check(Schema.isMaxLength(HarnessWayInKinds.length))
).check(Schema.isMaxProperties(10))

export type HarnessWaysIn = (typeof HarnessWaysIn)['Type']

export const dockerBuildReasonLimit = 500

/** Maximum vector dimensions allowed by pgvector's HNSW `halfvec` index (ADR-0146). */
export const MaxEmbedderDimensions = 4000

/** Fixed probe input a Runner sends to each configured embedder to learn its dimensions. */
export const EmbedderProbeString = 'kitman embedder probe'

export const RunnerEmbedderRouteKind = Schema.Literals(['runner_host', 'network'])

export type RunnerEmbedderRouteKind = (typeof RunnerEmbedderRouteKind)['Type']

export const RunnerEmbedderRoute = Schema.Struct({
  kind: RunnerEmbedderRouteKind,
  /** Loopback or bare network host name (no scheme, path, port, query, or credentials). */
  host: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255))
})

export type RunnerEmbedderRoute = (typeof RunnerEmbedderRoute)['Type']

export const RunnerEmbedderStatus = Schema.Literals(['available', 'unavailable'])

export type RunnerEmbedderStatus = (typeof RunnerEmbedderStatus)['Type']

export const EmbedderSpaceKey = Schema.String.check(Schema.isPattern(new RegExp('^[a-f0-9]{64}$', 'u')))

const EmbedderReason = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))

/** One embedder configured on a Runner, as the Runner reports it in `RunnerCapabilities.embedders`. */
export const RunnerEmbedderReport = Schema.Struct({
  spaceKey: EmbedderSpaceKey,
  model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  revision: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  dimensions: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  maxInputs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  route: RunnerEmbedderRoute,
  status: RunnerEmbedderStatus,
  reason: Schema.optionalKey(EmbedderReason)
})

export type RunnerEmbedderReport = (typeof RunnerEmbedderReport)['Type']

export const RunnerReplicaEmbedderReport = Schema.Struct({
  ...RunnerEmbedderReport.fields,
  reportedAt: Timestamp
})

export type RunnerReplicaEmbedderReport = (typeof RunnerReplicaEmbedderReport)['Type']

export const RunnerReplicaEmbedders = Schema.Struct({
  replicaId: Id,
  replicaName: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  online: Schema.Boolean,
  lastHeartbeatAt: Schema.optionalKey(Timestamp),
  embedders: Schema.Array(RunnerReplicaEmbedderReport)
})

export type RunnerReplicaEmbedders = (typeof RunnerReplicaEmbedders)['Type']

export const RunnerEmbedderStatusList = Schema.Struct({
  runnerId: Id,
  replicas: Schema.Array(RunnerReplicaEmbedders)
})

export type RunnerEmbedderStatusList = (typeof RunnerEmbedderStatusList)['Type']

/** Maximum number of models a Runner reports for one Harness. */
export const MaxHarnessModels = 500

export const RunnerHarnessModelReasons = ['no_list_command', 'failed', 'timed_out', 'unparsable'] as const

export const RunnerHarnessModelReason = Schema.Literals(RunnerHarnessModelReasons)

export type RunnerHarnessModelReason = (typeof RunnerHarnessModelReason)['Type']

export const RunnerHarnessModelEntry = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  label: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  contextWindow: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)))
})

export type RunnerHarnessModelEntry = (typeof RunnerHarnessModelEntry)['Type']

/** The models one Harness lists on a Runner, or `'unknown'` with why. */
export const RunnerHarnessModelReport = Schema.Struct({
  harness: RuntimeImplementationId,
  listedAt: Timestamp,
  models: Schema.Union([
    Schema.Literal('unknown'),
    Schema.Array(RunnerHarnessModelEntry).check(Schema.isMaxLength(MaxHarnessModels))
  ]),
  why: Schema.optionalKey(RunnerHarnessModelReason)
})

export type RunnerHarnessModelReport = (typeof RunnerHarnessModelReport)['Type']

export const RunnerModelsQuery = Schema.Struct({
  teamId: Schema.optionalKey(Id)
})

export type RunnerModelsQuery = (typeof RunnerModelsQuery)['Type']

export const RunnerModelsOfferer = Schema.Struct({
  runnerId: Id,
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160))
})

export type RunnerModelsOfferer = (typeof RunnerModelsOfferer)['Type']

export const RunnerModelOffering = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  label: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  contextWindow: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  runners: Schema.Array(RunnerModelsOfferer)
})

export type RunnerModelOffering = (typeof RunnerModelOffering)['Type']

export const RunnerHarnessUnknownModels = Schema.Struct({
  runnerId: Id,
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  listedAt: Schema.optionalKey(Timestamp),
  why: Schema.optionalKey(RunnerHarnessModelReason)
})

export type RunnerHarnessUnknownModels = (typeof RunnerHarnessUnknownModels)['Type']

export const RunnerHarnessModelsSummary = Schema.Struct({
  harness: RuntimeImplementationId,
  models: Schema.Array(RunnerModelOffering),
  unknownOn: Schema.Array(RunnerHarnessUnknownModels),
  /** Online Runners eligible for this Owner that can run a tool-less classifier Step on this Harness. */
  toollessRunners: Schema.optionalKey(Schema.Array(RunnerModelsOfferer))
})

export type RunnerHarnessModelsSummary = (typeof RunnerHarnessModelsSummary)['Type']

/** The union of models offered by online Runners eligible for the Owner, plus Harnesses whose list is unknown. */
export const RunnerModelsList = Schema.Struct({
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  harnesses: Schema.Array(RunnerHarnessModelsSummary)
})

export type RunnerModelsList = (typeof RunnerModelsList)['Type']

/** Where a Runner runs one Run's agents and checks when a person chose it, whatever its settings say. */
export const RunnerRunSandboxes = Schema.Struct({
  /** The Harnesses it starts agents on in each; none where left out. */
  agents: Schema.Struct({
    vm: Schema.optionalKey(Schema.Array(RuntimeImplementationId).check(Schema.isMaxLength(20))),
    current: Schema.optionalKey(Schema.Array(RuntimeImplementationId).check(Schema.isMaxLength(20)))
  }),
  checks: Schema.Array(RunSandbox).check(Schema.isMaxLength(10))
})

export type RunnerRunSandboxes = (typeof RunnerRunSandboxes)['Type']

export const RunnerCapabilities = Schema.Struct({
  harnesses: Schema.Array(RuntimeImplementationId),
  /** Without an entry for it, a Harness's choices need no sign-in, except OpenCode's (ADR-0117). */
  harnessProviders: Schema.optionalKey(HarnessProviders),
  /** What it can sign each Harness in with in `vm`, whether or not its agents run there now. */
  harnessWaysInVm: Schema.optionalKey(HarnessWaysIn),
  /**
   * The Harnesses an API key signs in where its agents run outside `vm`, each with the providers it has keys for, none
   * where the Harness has a single one. A Runner from before it said so is taken to have no key.
   */
  harnessKeys: Schema.optionalKey(HarnessProviders),
  /** The Harness an Agent that names none launches on. */
  defaultHarness: Schema.optionalKey(RuntimeImplementationId),
  harnessUnavailable: Schema.optionalKey(Schema.Array(RunnerHarnessUnavailable).check(Schema.isMaxLength(10))),
  configWriters: Schema.Array(AgentHarnessId),
  mcpServers: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160))).check(Schema.isMaxLength(100))
  ),
  skillSources: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160))).check(Schema.isMaxLength(100))
  ),
  providerAuthRefs: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))).check(Schema.isMaxLength(100))
  ),
  executionBackends: Schema.optionalKey(Schema.Array(RunnerExecutionBackend).check(Schema.isMaxLength(10))),
  sandboxBackends: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  sandboxCapabilities: Schema.optionalKey(Schema.Array(RunnerSandboxCapability).check(Schema.isMaxLength(20))),
  sandboxUnavailable: Schema.optionalKey(Schema.Array(RunnerSandboxUnavailable).check(Schema.isMaxLength(10))),
  /** The platforms whose projects it runs; one that reports none runs Linux projects. */
  projectPlatforms: Schema.optionalKey(Schema.Array(ProjectPlatform).check(Schema.isMaxLength(10))),
  /** Which Harnesses start in `srt`, reported by a Runner of macOS projects, whose Steps always run there. */
  harnessesInSrt: Schema.optionalKey(Schema.Array(RuntimeImplementationId).check(Schema.isMaxLength(20))),
  /** The state of its machine's SSH agent; a Runner from before it checked reports none. */
  sshAgent: Schema.optionalKey(SshAgentState),
  /** Namespaced native extension identities (id@version) the runner supports. */
  nativeExtensions: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(3), Schema.isMaxLength(128))).check(Schema.isMaxLength(50))
  ),
  deliveryTools: Schema.Array(RunnerDeliveryToolCapability),
  bun: RunnerBunCapability,
  secretProviderTypes: Schema.Array(RunnerSecretProviderType),
  repoBindings: Schema.optionalKey(Schema.Array(RunnerRepoBindingCapability)),
  runs: Schema.optionalKey(RunnerLoopExecutionCapability),
  resourceLimits: Schema.optionalKey(RunnerResourceLimits),
  /** The most memory it gives one Environment, in MiB. */
  environmentMemoryMib: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  /** It benchmarks a verification's measure; a Runner without it is offered none, as one from before measures was. */
  measure: Schema.optionalKey(Schema.Boolean),
  /** It resolves a verification's revisions to commits; a Runner without it is offered none. */
  resolve: Schema.optionalKey(Schema.Boolean),
  /** It claims `resolveRevisions` and `releaseBuild` Steps beside its slots, so its slots' claims are offered none. */
  resolveBesideSlots: Schema.optionalKey(Schema.Boolean),
  /**
   * It looks for a repository's `deploy` command for a tag, and runs it when the Deploy Target names it, or when it is the
   * Run owner's personal Runner and the target names none.
   */
  deploy: Schema.optionalKey(Schema.Boolean),
  /** It claims deploys to targets that name it in a slot of their own; a Runner without it is offered none. */
  deployBesideSlots: Schema.optionalKey(Schema.Boolean),
  /** It claims deploys to targets that name no Runner beside its slots, so its slots' claims are offered none. */
  unnamedDeployBesideSlots: Schema.optionalKey(Schema.Boolean),
  /** It keeps claiming such deploys under memory pressure; one without it holds that claim back like its others. */
  deployUnderMemoryPressure: Schema.optionalKey(Schema.Boolean),
  /**
   * It runs such a deploy from the released tag that supplies its script; a Runner without it is offered none, since it
   * would run the base branch's.
   */
  deployFromRelease: Schema.optionalKey(Schema.Boolean),
  /**
   * It gives such a deploy the Secrets set for its target; a Runner without it is offered none, since it would run the
   * script without them.
   */
  deploySecrets: Schema.optionalKey(Schema.Boolean),
  /** The deploys its machine accepts, as last reported: only a command there changes them. */
  acceptedDeploys: Schema.optionalKey(AcceptedDeploys),
  /** It reads a repository's tags and their ancestry for a verification's versions; a Runner without it is offered none. */
  versions: Schema.optionalKey(Schema.Boolean),
  /** It reads two revisions' histories for a verification's compare; a Runner without it is offered none. */
  compare: Schema.optionalKey(Schema.Boolean),
  /** It reads a repository's Surfaces and brings those a Step is given up; a Runner without it is offered neither. */
  surfaces: Schema.optionalKey(Schema.Boolean),
  /** It runs a branch's code on its host, as a `capture` Step does; a Runner without it is offered none. */
  capture: Schema.optionalKey(Schema.Boolean),
  /** It reads how a Repository Profile differs between two revisions, beside its slots; a Runner without it is offered none. */
  profileChange: Schema.optionalKey(Schema.Boolean),
  /** It reads a release tag's platforms for a `releaseBuild` Step; a Runner without it is offered none. */
  releaseBuild: Schema.optionalKey(Schema.Boolean),
  /** It runs a repository's command for a `command` Step; a Runner without it is offered none. */
  command: Schema.optionalKey(Schema.Boolean),
  /**
   * It reads checks and commands from the Repository Profile at a Run's base branch head; a Runner without it is offered
   * no `verify` that Kitman selects checks for from it, and no command.
   */
  profile: Schema.optionalKey(Schema.Boolean),
  /**
   * It runs `exclusive` work with no other compute beside it on its process; a Runner without it is offered none, since
   * it would run one beside other work.
   */
  isolate: Schema.optionalKey(Schema.Boolean),
  /** It cherry-picks or reverts a merged change for an `applyChange` Step; a Runner without it is offered none. */
  applyChange: Schema.optionalKey(Schema.Boolean),
  /**
   * It pushes finished work held for a person without running the Step's agent again; a Runner without it is offered
   * none, since it would do the work over and complete the Step with the earlier Output.
   */
  finishedWork: Schema.optionalKey(Schema.Boolean),
  /**
   * It runs a tool-less Step inside a host-listed network sandbox with no workspace writes; a Runner without it is
   * offered no classifier Step (choices skipped with `no_toolless_mode`).
   */
  toollessMode: Schema.optionalKey(Schema.Boolean),
  /** Harnesses whose adapter on this Runner supports tool-less execution; absent on older Runners. */
  toollessHarnesses: Schema.optionalKey(Schema.Array(RuntimeImplementationId).check(Schema.isMaxLength(20))),
  /**
   * Docker built an image in an Environment of it, on this CPU architecture; a Runner without it is offered no `build`
   * for a platform.
   */
  dockerBuild: Schema.optionalKey(Schema.Struct({ architecture: BuildArchitecture })),
  /** Why it reports no `dockerBuild`, where it has Environments. */
  dockerBuildUnavailable: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(dockerBuildReasonLimit))
  ),
  /** Where it runs a Run's work when a person chose it; a Runner without it is offered no agents or checks of such a Run. */
  runSandboxes: Schema.optionalKey(RunnerRunSandboxes),
  /** Embedders configured on this Runner and probed on start and heartbeat; absent on older Runners. */
  embedders: Schema.optionalKey(Schema.Array(RunnerEmbedderReport).check(Schema.isMaxLength(50))),
  /** Models each Harness lists on this Runner, probed on start and capability heartbeats; absent on older Runners. */
  harnessModels: Schema.optionalKey(Schema.Array(RunnerHarnessModelReport).check(Schema.isMaxLength(20)))
})

const mibBytes = 1024 ** 2

/** How many `io` Work Units a Runner runs at once with `auto`: they mostly wait, so its machine's size does not matter. */
export const autoIoConcurrency = 12

/**
 * How many `compute` Work Units a Runner runs at once with `auto`: as many as the checks measured on one Runner
 * (`defaultSizes.check`) fit in 85% of its machine's cores and, when known, 80% of its RAM, at least one.
 */
export const autoComputeConcurrency = (cores: number, totalMemoryBytes?: number) => {
  const check = defaultSizes.check
  const byCores = Math.max(1, Math.floor((cores * 0.85) / check.cores))

  if (totalMemoryBytes === undefined || !Number.isFinite(totalMemoryBytes) || totalMemoryBytes <= 0) return byCores

  const byMemory = Math.max(1, Math.floor((totalMemoryBytes * 0.8) / (check.memoryMib * mibBytes)))

  return Math.max(1, Math.min(byCores, byMemory))
}

/** How many Work Units of each pool a Runner process runs at once, `auto` sized by its machine's effective cores and RAM. */
export const poolConcurrency = (
  settings: Pick<RunnerSettings, 'ioConcurrency' | 'computeConcurrency'>,
  cores: number,
  totalMemoryBytes?: number
): Record<ResourcePool, number> => ({
  io: settings.ioConcurrency === 'auto' ? autoIoConcurrency : settings.ioConcurrency,
  compute:
    settings.computeConcurrency === 'auto'
      ? autoComputeConcurrency(cores, totalMemoryBytes)
      : settings.computeConcurrency
})

export const RunnerPriorities = ['normal', 'background'] as const

/** How readily a Runner's work gives way to the rest of its machine: `background` runs it only on CPU nothing else wants. */
export const RunnerPriority = Schema.Literals(RunnerPriorities)

export type RunnerPriority = (typeof RunnerPriority)['Type']

/** How many Work Units of one pool run at once: a number, or `auto`, which the Runner sizes on its machine. */
const PoolConcurrencySetting = Schema.Union([
  Schema.Literal('auto'),
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
])

/** How much of its machine a Runner may use: a number, or `auto`, which leaves room for the machine's other users. */
const RoomSetting = Schema.Union([Schema.Literal('auto'), Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1))])

const RoomAmount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

/** The least disk a Runner may set aside for its Environments, in GiB. */
export const minEnvironmentDiskGib = 20

const EnvironmentDiskSetting = Schema.Union([
  Schema.Literal('auto'),
  Schema.Finite.check(Schema.isGreaterThanOrEqualTo(minEnvironmentDiskGib))
])

const PreviousHarnesses = Schema.Array(PinnedHarnessId).check(Schema.isMaxLength(PinnedHarnessIds.length))

/** How a Runner behaves, kept in the control plane (KIT-186). */
export const RunnerSettings = Schema.Struct({
  /** How many `io` Work Units, such as agent Steps, each of its processes runs at once. */
  ioConcurrency: PoolConcurrencySetting,
  /** How many `compute` Work Units, such as Verifications, each of its processes runs at once. */
  computeConcurrency: PoolConcurrencySetting,
  /** The GiB of memory it may use; it starts no work by this yet. */
  memoryGib: RoomSetting.pipe(Schema.withDecodingDefaultKey(Effect.succeed('auto' as const))),
  /** The processor cores it may use; it starts no work by this yet. */
  cpuCores: RoomSetting.pipe(Schema.withDecodingDefaultKey(Effect.succeed('auto' as const))),
  priority: RunnerPriority,
  /** Where its agents and checks run; `host` only where its machine allows it locally. */
  sandbox: RunnerExecutionBackend,
  /** Where its checks run instead; null follows `sandbox`. */
  checkSandbox: Schema.NullOr(RunnerExecutionBackend).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /** The image `docker` runs agents in. */
  dockerImage: Schema.NullOr(PinnedImage),
  /** Hosts a sandboxed check may also reach. */
  checkHosts: Schema.Array(NetworkHost).check(Schema.isMaxLength(50)),
  /** The `docker:*-dind-rootless` image a pipeline check's own Docker daemon runs; unused in `vm`. */
  checkDockerImage: Schema.NullOr(PinnedImage),
  /** The `registry:3` image a pipeline check's daemon pulls Docker Hub through; unused in `vm`. */
  checkRegistryImage: Schema.NullOr(PinnedImage),
  /** Hours to keep a failed Run's workspace for debugging before deleting it; 0 deletes it immediately. */
  failedWorkspaceRetentionHours: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(0))
  ),
  /** Harnesses whose previous pinned version its next Environments get, instead of the current one. */
  previousHarnesses: PreviousHarnesses.pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /** The GiB of disk its Environments' snapshots, images and Harnesses may take together; `auto` is a third of the disk. */
  environmentDiskGib: EnvironmentDiskSetting.pipe(Schema.withDecodingDefaultKey(Effect.succeed('auto' as const))),
  /** Harnesses opted out on this Runner; excluded from claim capabilities. */
  disabledHarnesses: Schema.optionalKey(Schema.Array(RuntimeImplementationId).check(Schema.isMaxLength(50))),
  /** Models (`model` or `harness/model`) opted out on this Runner; skipped during claiming. */
  disabledModels: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))).check(Schema.isMaxLength(200))
  )
})

export type RunnerSettings = (typeof RunnerSettings)['Type']

export type RunnerSettingName = keyof RunnerSettings

/** A mutable, partial RunnerSettings. */
export type RunnerSettingsDraft = { -readonly [Name in RunnerSettingName]?: RunnerSettings[Name] }

export const copyRunnerSetting = <Name extends RunnerSettingName>(
  target: RunnerSettingsDraft,
  source: RunnerSettingsDraft,
  setting: Name
) => {
  target[setting] = source[setting]
}

export const RunnerSettingNames = [
  'ioConcurrency',
  'computeConcurrency',
  'priority',
  'sandbox',
  'checkSandbox',
  'dockerImage',
  'checkHosts',
  'checkDockerImage',
  'checkRegistryImage',
  'failedWorkspaceRetentionHours',
  'memoryGib',
  'cpuCores',
  'previousHarnesses',
  'environmentDiskGib'
] as const satisfies readonly RunnerSettingName[]

/** Changes some of a Runner's settings; null clears an image, or `checkSandbox`. */
export const RunnerSettingsUpdate = Schema.Struct({
  ioConcurrency: Schema.optionalKey(RunnerSettings.fields.ioConcurrency),
  computeConcurrency: Schema.optionalKey(RunnerSettings.fields.computeConcurrency),
  memoryGib: Schema.optionalKey(RoomSetting),
  cpuCores: Schema.optionalKey(RoomSetting),
  priority: Schema.optionalKey(RunnerSettings.fields.priority),
  sandbox: Schema.optionalKey(RunnerSettings.fields.sandbox),
  checkSandbox: Schema.optionalKey(Schema.NullOr(RunnerExecutionBackend)),
  dockerImage: Schema.optionalKey(RunnerSettings.fields.dockerImage),
  checkHosts: Schema.optionalKey(RunnerSettings.fields.checkHosts),
  checkDockerImage: Schema.optionalKey(RunnerSettings.fields.checkDockerImage),
  checkRegistryImage: Schema.optionalKey(RunnerSettings.fields.checkRegistryImage),
  failedWorkspaceRetentionHours: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  previousHarnesses: Schema.optionalKey(PreviousHarnesses),
  environmentDiskGib: Schema.optionalKey(EnvironmentDiskSetting),
  disabledHarnesses: Schema.optionalKey(Schema.Array(RuntimeImplementationId).check(Schema.isMaxLength(50))),
  disabledModels: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))).check(Schema.isMaxLength(200))
  )
})

export type RunnerSettingsUpdate = (typeof RunnerSettingsUpdate)['Type']

export const runnerContainersOutsideSliceMaxLengths = { containers: 200, reason: 500, replicaName: 160 } as const

const {
  containers: containersMax,
  reason: reasonMax,
  replicaName: replicaNameMax
} = runnerContainersOutsideSliceMaxLengths

/** Docker containers a Runner's Steps and checks start that its slice does not limit, and why. */
export const RunnerContainersOutsideSlice = Schema.Struct({
  containers: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(containersMax)),
  reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(reasonMax)),
  /** The Runner cannot tell whether they run outside, or whether any started. */
  uncertain: Schema.optionalKey(Schema.Boolean)
})

export type RunnerContainersOutsideSlice = (typeof RunnerContainersOutsideSlice)['Type']

/** One replica's report of the containers its Runner's slice does not limit; none outside for a replica with none. */
export const RunnerReplicaContainersOutsideSlice = Schema.Struct({
  replicaId: Id,
  replicaName: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(replicaNameMax)),
  outside: Schema.Array(RunnerContainersOutsideSlice).check(Schema.isMaxLength(16))
})

export type RunnerReplicaContainersOutsideSlice = (typeof RunnerReplicaContainersOutsideSlice)['Type']

/**
 * The reports to keep once a replica of the Runner sends `reported`: each sending replica's latest, in the place of its
 * last, and the earlier ones of the other replicas, each only while `live` names it, under its registered name. A
 * report with nothing outside is dropped.
 */
export const mergeContainersOutsideSlice = (
  kept: readonly RunnerReplicaContainersOutsideSlice[] | undefined,
  reported: readonly RunnerReplicaContainersOutsideSlice[] | undefined,
  live: ReadonlyMap<string, string>
): RunnerReplicaContainersOutsideSlice[] => {
  const merged = new Map<string, RunnerReplicaContainersOutsideSlice>()

  for (const report of kept ?? []) merged.set(report.replicaId, report)

  for (const report of reported ?? []) merged.set(report.replicaId, report)

  return [...merged.values()].flatMap(report => {
    const name = live.get(report.replicaId)

    return name === undefined || report.outside.length === 0
      ? []
      : [{ ...report, replicaName: name.slice(0, replicaNameMax) }]
  })
}

/** The settings a Runner applies now, which can differ from its settings until it restarts, and what its machine allows. */
export const RunnerAppliedSettings = Schema.Struct({
  ...RunnerSettings.fields,
  /** The number of `io` Work Units it runs at once; a Runner from before resource classes reports none. */
  ioConcurrency: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  /** The number of `compute` Work Units it runs at once; a Runner from before resource classes reports none. */
  computeConcurrency: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  /** The GiB of memory it may use now; a Runner from before this setting reports none. */
  memoryGib: Schema.optionalKey(RoomAmount),
  /** The processor cores it may use now; a Runner from before this setting reports none. */
  cpuCores: Schema.optionalKey(RoomAmount),
  /** What processes outside the Runner's slice use of its machine now, each left out where the Runner cannot tell. */
  othersUse: Schema.optionalKey(
    Schema.Struct({ memoryGib: Schema.optionalKey(RoomAmount), cpuCores: Schema.optionalKey(RoomAmount) })
  ),
  /** Where its checks run, reported while `checkSandbox` is set; otherwise they follow its `sandbox`. */
  checkSandbox: Schema.optionalKey(Schema.NullOr(RunnerExecutionBackend)),
  /** The Priority in effect; a Runner from before Priority reports none. */
  priority: Schema.optionalKey(RunnerPriority),
  /** Hours to keep a failed Run's workspace; a Runner from before this setting reports none. */
  failedWorkspaceRetentionHours: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** No Runner reports it: each Environment reads the setting when it is made. */
  previousHarnesses: Schema.optionalKey(PreviousHarnesses),
  /** The GiB of disk its Environments may take now; a Runner from before this setting reports none. */
  environmentDiskGib: Schema.optionalKey(RoomAmount),
  /** Why its Priority setting is not in effect. */
  priorityNotApplied: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))),
  /** Started outside its service, so its own process and Verifications are outside its slice and Priority. */
  outsideSlice: Schema.optionalKey(Schema.Boolean),
  /** Per live replica, which Docker containers its Steps and checks start run outside its slice, and why. */
  containersOutsideSlice: Schema.optionalKey(Schema.Array(RunnerReplicaContainersOutsideSlice)),
  /** Its machine lets it run agents on the host, with `KITMAN_RUNNER_ALLOW_FULL_ACCESS=1`. */
  fullAccessAllowed: Schema.Boolean
})

export type RunnerAppliedSettings = (typeof RunnerAppliedSettings)['Type']

/** What one replica reports it applies: its own container report, which the control plane keeps beside its other live replicas'. */
export const RunnerAppliedSettingsReport = Schema.Struct({
  ...RunnerAppliedSettings.fields,
  /** Its Loop programs run in Environments; a personal Runner's never do. */
  programsInVm: Schema.optionalKey(Schema.Boolean),
  containersOutsideSlice: Schema.optionalKey(
    Schema.Array(RunnerReplicaContainersOutsideSlice).check(Schema.isMaxLength(1))
  )
})

export type RunnerAppliedSettingsReport = (typeof RunnerAppliedSettingsReport)['Type']

/** What the control plane keeps of the reports of a Runner's replicas; `programsInVm` is for its claims alone. */
export type StoredRunnerAppliedSettings = RunnerAppliedSettings & Pick<RunnerAppliedSettingsReport, 'programsInVm'>

/** The settings of a Runner nobody has set any of: srt for a personal Runner, docker for a shared one. */
export const defaultRunnerSettings = (personal: boolean): RunnerSettings => ({
  ioConcurrency: 'auto',
  computeConcurrency: 'auto',
  memoryGib: 'auto',
  cpuCores: 'auto',
  priority: 'normal',
  sandbox: personal ? 'srt' : 'docker',
  checkSandbox: null,
  dockerImage: null,
  checkHosts: [],
  checkDockerImage: null,
  checkRegistryImage: null,
  failedWorkspaceRetentionHours: 0,
  previousHarnesses: [],
  environmentDiskGib: 'auto'
})

/** The kinds of work a Runner can run in VMs. */
export type RunnerVmWork = 'agents' | 'checks' | 'programs'

/** The Harnesses whose agents can run in a VM; every other runs in its Runner's other sandbox. */
export const HarnessesInVm: readonly string[] = [
  'claude',
  'codex',
  'pi',
  'opencode'
] satisfies readonly PinnedHarnessId[]

export const harnessRunsInVm = (harness: string) => HarnessesInVm.includes(harness)

/** Harnesses whose session Kitman keeps, so a parked Step can resume to answer replies or carry on. */
export const SessionKeptHarnessIds: readonly string[] = [
  'claude',
  'codex',
  'pi',
  'opencode',
  'antigravity'
] satisfies readonly PinnedHarnessId[]

export const keepsHarnessSession = (harness: string) => SessionKeptHarnessIds.includes(harness)

/** The agents and checks a Runner's settings run in VMs. */
export const vmWorkOf = (settings: Pick<RunnerSettings, 'sandbox' | 'checkSandbox'>): readonly RunnerVmWork[] => [
  ...(settings.sandbox === 'vm' ? ['agents' as const] : []),
  ...((settings.checkSandbox ?? settings.sandbox) === 'vm' ? ['checks' as const] : [])
]

/** The work a Runner runs in Environments now, by what it last reported it applies and, for its checks, else its settings. */
export const environmentWorkOf = (runner: {
  readonly settings: Pick<RunnerSettings, 'sandbox' | 'checkSandbox'>
  readonly appliedSettings?: Pick<StoredRunnerAppliedSettings, 'sandbox' | 'checkSandbox' | 'programsInVm'> | undefined
}): readonly RunnerVmWork[] => {
  const { settings, appliedSettings: applied } = runner

  return [
    ...vmWorkOf({
      // Agents run elsewhere until the Runner says otherwise: its kitman may run only checks in `vm`.
      sandbox: applied?.sandbox ?? 'srt',
      checkSandbox: applied?.checkSandbox ?? settings.checkSandbox ?? settings.sandbox
    }),
    ...(applied?.programsInVm === true ? ['programs' as const] : [])
  ]
}

const RunnerSettingValue = Schema.Union([Schema.Finite, Schema.String, Schema.Array(Schema.String), Schema.Null])

export type RunnerSettingValue = (typeof RunnerSettingValue)['Type']

/** One change to one of a Runner's settings: who, when, and the old and new value. */
export const RunnerSettingChange = Schema.Struct({
  id: Id,
  setting: Schema.Literals(RunnerSettingNames),
  from: RunnerSettingValue,
  to: RunnerSettingValue,
  actorType: ActorType,
  actorId: Schema.String,
  /** `environment`: adopted from the Runner's environment variables at its first start with settings. */
  source: Schema.Literals(['person', 'environment']),
  changedAt: Timestamp
})

export type RunnerSettingChange = (typeof RunnerSettingChange)['Type']

export const RunnerSettingsHistory = Schema.Struct({ items: Schema.Array(RunnerSettingChange) })

export type RunnerSettingsHistory = (typeof RunnerSettingsHistory)['Type']

export const sameRunnerSetting = (a: RunnerSettingValue, b: RunnerSettingValue) =>
  JSON.stringify(a) === JSON.stringify(b)

/** A setting's value as people read it: a list comma-separated, and `none` for no value. */
export const shownRunnerSetting = (value: RunnerSettingValue) =>
  Array.isArray(value) ? (value.length === 0 ? 'none' : value.join(',')) : value === null ? 'none' : String(value)

/** Each setting `after` changes from `before`, with both values. */
export const runnerSettingChanges = (before: RunnerSettings, after: RunnerSettings) =>
  RunnerSettingNames.flatMap(setting =>
    sameRunnerSetting(before[setting], after[setting]) ? [] : [{ setting, from: before[setting], to: after[setting] }]
  )

/** A Runner's drain for an update, as it reports it: it stopped claiming at `since` and switches by `until`. */
export const RunnerUpdateDrainReport = Schema.Struct({ version: RunnerVersion, since: Timestamp, until: Timestamp })

/** A Runner that drains for an update, and the Runs whose work it waits for before it switches. */
export const RunnerUpdateDrain = Schema.Struct({
  ...RunnerUpdateDrainReport.fields,
  waitingFor: Schema.Array(
    Schema.Struct({ runId: Id, loopId: Schema.String, taskKey: Schema.optionalKey(Schema.String) })
  ),
  /** Runs it also waits for in a Workspace or private Team the reader may not see. */
  othersWaitingFor: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)))
})

/** The most Runs a Runner names among what its services' update waits for. */
export const MaxServicesUpdateRuns = 100

/**
 * An update of the Engine and Egress beside a Runner, to the version of each that is named, as the Runner reports it:
 * it has waited since `since` for a moment when no Environment runs, and claims no work that needs one from
 * `claimsUntil` on. `runIds` are the Runs of the Environments that run.
 */
export const RunnerServicesUpdateReport = Schema.Struct({
  engine: Schema.optionalKey(RunnerVersion),
  egress: Schema.optionalKey(RunnerVersion),
  since: Timestamp,
  claimsUntil: Timestamp,
  runIds: Schema.Array(Id).check(Schema.isMaxLength(MaxServicesUpdateRuns))
})

const { runIds: _runIds, ...servicesUpdateFields } = RunnerServicesUpdateReport.fields

/** An update of the services beside a Runner, and the Runs whose Environments it waits for. */
export const RunnerServicesUpdate = Schema.Struct({
  ...servicesUpdateFields,
  waitingFor: RunnerUpdateDrain.fields.waitingFor,
  othersWaitingFor: RunnerUpdateDrain.fields.othersWaitingFor
})

/** What a Runner is registered for, when not any work: `deploy` takes only deploys to targets that name it. */
export const RunnerRole = Schema.Literals(['deploy'])

export type RunnerRole = typeof RunnerRole.Type

export const Runner = Schema.Struct({
  id: Id,
  workspaceId: Id,
  agentIdentityId: Id,
  ownership: RunnerOwnership,
  teamGrantIds: Schema.Array(Id),
  credentialHostId: Schema.optionalKey(Id),
  name: Schema.String.check(Schema.isMinLength(1)),
  /** Absent for a Runner that takes any work. */
  role: Schema.optionalKey(RunnerRole),
  status: RunnerStatus,
  state: RunnerState,
  credentialStatus: RunnerCredentialStatus,
  capabilities: RunnerCapabilities,
  /** The owner's choice of default Harness; `capabilities.defaultHarness` is the one in effect. */
  preferredHarness: Schema.optionalKey(Schema.Literals(DetectedHarnessIds)),
  labels: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  /** The `kitman` version the Runner last reported. */
  version: Schema.optionalKey(RunnerVersion),
  /** The `kitman` version this control plane serves; a Runner on another version is told to update to it. */
  latestVersion: Schema.optionalKey(RunnerVersion),
  /** Runs in a container, which never updates itself. */
  container: Schema.Boolean,
  automaticUpdates: Schema.Boolean,
  /** While it is online and drains for an update: it takes no work until it switches. */
  updateDrain: Schema.optionalKey(RunnerUpdateDrain),
  /** While it is online and waits to update the Engine or Egress beside it. */
  servicesUpdate: Schema.optionalKey(RunnerServicesUpdate),
  /** Its Workspace's release channel, which decides the releases it updates itself to. */
  releaseChannel: Schema.optionalKey(ReleaseChannel),
  /** Absent from a control plane that keeps none. */
  settings: Schema.optionalKey(RunnerSettings),
  /** Settings explicitly overridden by a person or environment, as opposed to defaults. */
  explicitSettings: Schema.optionalKey(Schema.Array(Schema.Literals(RunnerSettingNames))),
  /** What the Runner last reported it applies. */
  appliedSettings: Schema.optionalKey(RunnerAppliedSettings),
  /** Only in the answer for one Runner. */
  unclaimedEnvironments: Schema.optionalKey(UnclaimedEnvironments),
  lastHeartbeatAt: Schema.optionalKey(Timestamp),
  createdByUserId: Schema.optionalKey(Id),
  createdAt: Timestamp,
  updatedAt: Timestamp
})

/** A Runner as a read returns it; what Kitman answers the Runner itself with carries no projected status. */
export const ProjectedRunner = Schema.Struct({ ...Runner.fields, projectedStatus: RunnerProjectedStatus })

/** `applied` without what the Runner may use of its machine and what others use, which it measures at each heartbeat. */
export const withoutMeasuredRoom = (applied: StoredRunnerAppliedSettings): StoredRunnerAppliedSettings => {
  const { memoryGib: _memory, cpuCores: _cores, othersUse: _others, ...rest } = applied

  return rest
}

/** `runner` as a Runner from before `memoryGib` and `cpuCores` reads it. */
export const runnerBeforeRoom = (runner: Runner): Runner => {
  const { settings, explicitSettings, appliedSettings, ...rest } = runner

  const settingsBefore = () => {
    if (settings === undefined) return undefined
    const { memoryGib: _memory, cpuCores: _cores, ...kept } = settings

    // SAFETY: only a Runner from before these settings reads this, and it knows no such setting to miss.
    return { settings: kept as RunnerSettings }
  }

  return {
    ...rest,
    ...settingsBefore(),
    ...(explicitSettings === undefined
      ? undefined
      : { explicitSettings: explicitSettings.filter(setting => setting !== 'memoryGib' && setting !== 'cpuCores') }),
    ...(appliedSettings === undefined ? undefined : { appliedSettings: withoutMeasuredRoom(appliedSettings) })
  }
}

/** `runner` as a Runner from before `setting` reads it. */
export const runnerBeforeSetting = (runner: Runner, setting: 'previousHarnesses' | 'environmentDiskGib'): Runner => {
  const { settings, explicitSettings, appliedSettings, ...rest } = runner

  const settingsBefore = () => {
    if (settings === undefined) return undefined
    const { [setting]: _, ...kept } = settings

    // SAFETY: only a Runner from before this setting reads this, and it knows no such setting to miss.
    return { settings: kept as RunnerSettings }
  }

  const appliedBefore = () => {
    if (appliedSettings === undefined) return undefined
    const { [setting]: _, ...kept } = appliedSettings

    return { appliedSettings: kept }
  }

  return {
    ...rest,
    ...settingsBefore(),
    ...(explicitSettings === undefined
      ? undefined
      : { explicitSettings: explicitSettings.filter(name => name !== setting) }),
    ...appliedBefore()
  }
}

const withoutVm = <Backend extends string>(backends: readonly Backend[]) => backends.filter(backend => backend !== 'vm')

/** `runner` as a Runner from before `vm` reads it: the default sandbox instead of `vm`, and no `checkSandbox`. */
export const runnerBeforeVm = (runner: Runner): Runner => {
  const { settings, explicitSettings, appliedSettings, ...rest } = runner
  const { executionBackends, sandboxUnavailable, runs } = runner.capabilities
  const fallback = defaultRunnerSettings(runner.ownership.kind === 'personal').sandbox

  const readable = <Settings extends Pick<RunnerSettings, 'sandbox'>>(kept: Settings) => ({
    ...kept,
    sandbox: kept.sandbox === 'vm' ? fallback : kept.sandbox
  })

  const settingsBefore = () => {
    if (settings === undefined) return undefined
    const { checkSandbox: _, ...kept } = settings

    // SAFETY: only a Runner from before `checkSandbox` reads this, and it knows no such setting to miss.
    return { settings: readable(kept) as RunnerSettings }
  }

  const appliedBefore = () => {
    if (appliedSettings === undefined) return undefined
    const { checkSandbox: _, ...kept } = appliedSettings

    return { appliedSettings: readable(kept) }
  }

  const { runSandboxes: _runSandboxes, ...capabilities } = runner.capabilities

  return {
    ...rest,
    capabilities: {
      ...capabilities,
      sandboxBackends: withoutVm(runner.capabilities.sandboxBackends),
      ...(executionBackends === undefined ? undefined : { executionBackends: withoutVm(executionBackends) }),
      ...(sandboxUnavailable === undefined
        ? undefined
        : { sandboxUnavailable: sandboxUnavailable.filter(({ backend }) => backend !== 'vm') }),
      ...(runs === undefined
        ? undefined
        : {
            runs: {
              ...runs,
              sandboxBackends: withoutVm(runs.sandboxBackends),
              ...(runs.executionBackends === undefined
                ? undefined
                : { executionBackends: withoutVm(runs.executionBackends) })
            }
          })
    },
    ...settingsBefore(),
    ...(explicitSettings === undefined
      ? undefined
      : { explicitSettings: explicitSettings.filter(setting => setting !== 'checkSandbox') }),
    ...appliedBefore()
  }
}

export const RunnerTeamGrant = Schema.Struct({
  id: Id,
  runnerId: Id,
  workspaceId: Id,
  teamId: Id,
  createdByUserId: Schema.optionalKey(Id),
  createdAt: Timestamp,
  updatedAt: Timestamp
})

export const RunnerTeamGrantCreate = Schema.Struct({
  teamId: Id
})

export const RunnerRescope = Schema.Struct({
  ownership: RunnerOwnership
})

export const RunnerUpdate = Schema.Struct({
  name: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  automaticUpdates: Schema.optionalKey(Schema.Boolean)
})

/** The version a Runner's replicas were told to update to. */
export const RunnerUpdateRequested = Schema.Struct({
  version: RunnerVersion,
  /** It updates automatically or was already draining, so it was told to switch without waiting for its work. */
  switchingNow: Schema.optionalKey(Schema.Boolean)
})

export const RunnerRemoveResult = Schema.Struct({
  removed: Schema.Boolean
})

/** The owner's default Harness for a Runner; null goes back to the first the Runner offers. */
export const RunnerDefaultHarnessInput = Schema.Struct({
  harness: Schema.NullOr(Schema.Literals(DetectedHarnessIds))
})

export const RunnerTeamGrantList = Schema.Struct({
  items: Schema.Array(RunnerTeamGrant)
})

export const RunnerTeamGrantDeleteResult = Schema.Struct({
  removed: Schema.Boolean
})

/** A Harness and model the Runner launches no Step on until `until`, because its provider refused it there. */
export const RunnerHarnessHoldEntry = Schema.Struct({
  harness: Schema.String,
  /** Empty for the Harness's own default model. */
  model: Schema.String,
  /** Which way in is held; absent holds both, as holds from before this or without a known way in do. */
  wayIn: Schema.optionalKey(HarnessWayIn),
  reason: Schema.Literals(HarnessHoldReasons),
  until: Timestamp,
  /** The reset the provider named; absent when `until` is Kitman's backoff. */
  quotaResetsAt: Schema.optionalKey(Timestamp),
  since: Timestamp
})

export const RunnerHarnessHoldList = Schema.Struct({
  items: Schema.Array(RunnerHarnessHoldEntry),
  /** Latest rate-limit usage readings per `(harness, model, wayIn)`, with windows past their reset dropped. */
  usage: Schema.optionalKey(Schema.Array(RunnerHarnessUsageEntry))
})

export const RunnerHarnessHoldClearResult = Schema.Struct({
  cleared: Schema.Int
})

/** The makers whose subscription login a personal Runner takes, by the Harness that signs in with it. */
export const RunnerLoginHarnesses = ['claude', 'codex'] as const

/** `setup_token` is made for scripts by `claude setup-token`; `normal` is one a person signs in with. */
export const RunnerLoginKinds = ['setup_token', 'normal'] as const

/** That a Runner's machine keeps its owner's subscription login. The login itself never reaches Kitman. */
export const RunnerLogin = Schema.Struct({
  harness: Schema.Literals(RunnerLoginHarnesses),
  kind: Schema.Literals(RunnerLoginKinds),
  /** When the owner accepted what the login risks. */
  acceptedAt: Timestamp
})

export const RunnerLoginInput = Schema.Struct({
  kind: Schema.Literals(RunnerLoginKinds)
})

export const RunnerLoginList = Schema.Struct({
  items: Schema.Array(RunnerLogin)
})

export const RunnerLoginRemoveResult = Schema.Struct({
  removed: Schema.Boolean
})

/** Why shared Runner `name` takes no subscription login, and what it takes instead. */
export const sharedRunnerLoginRefusal = (name: string) =>
  `${name} is a shared Runner, and only a personal Runner takes a subscription login. Shared Runners use API keys: set ANTHROPIC_API_KEY or OPENAI_API_KEY for it instead.`

/** Another Workspace a personal Runner serves, for the Teams its owner can read there, while the owner is a member. */
export const RunnerWorkspaceAttachment = Schema.Struct({
  runnerId: Id,
  workspaceId: Id,
  createdAt: Timestamp
})

export const RunnerWorkspaceAttachmentCreate = Schema.Struct({
  workspaceId: Id
})

export const RunnerWorkspaceAttachmentList = Schema.Struct({
  items: Schema.Array(RunnerWorkspaceAttachment)
})

export const RunnerWorkspaceAttachmentDeleteResult = Schema.Struct({
  removed: Schema.Boolean
})

export const RunnerReplicaPlacement = Schema.Struct({
  kind: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  label: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160))),
  zone: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)))
})

/** How many held compute slots a replica reports at most; it leaves out the rest. */
export const MaxReportedStepChecks = 256

export const RunnerReplicaTelemetry = Schema.Struct({
  activeWorkUnits: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  queuedWorkUnits: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  cacheHitRate: Schema.optionalKey(
    Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1))
  ),
  /** The agent Steps whose `kitman verify` checks hold compute slots now, by Work Unit, once per slot. */
  stepChecks: Schema.optionalKey(Schema.Array(Id).check(Schema.isMaxLength(MaxReportedStepChecks)))
})

export const RunnerReplicaCacheHint = Schema.Struct({
  key: RunnerWorkUnitCacheKey,
  sharing: RunnerWorkUnitCacheSharingMode,
  warmed: Schema.Boolean,
  cacheClass: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(80),
      Schema.isPattern(new RegExp('^[A-Za-z0-9._:-]+$', 'u'))
    )
  ),
  developmentEnvironmentHash: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(64),
      Schema.isMaxLength(64),
      Schema.isPattern(new RegExp('^[a-fA-F0-9]{64}$', 'u'))
    )
  ),
  agentEnvironmentHash: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(64),
      Schema.isMaxLength(64),
      Schema.isPattern(new RegExp('^[a-fA-F0-9]{64}$', 'u'))
    )
  ),
  sandboxPolicyHash: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(64),
      Schema.isMaxLength(64),
      Schema.isPattern(new RegExp('^[a-fA-F0-9]{64}$', 'u'))
    )
  ),
  secretScopeHash: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(64),
      Schema.isMaxLength(64),
      Schema.isPattern(new RegExp('^[a-fA-F0-9]{64}$', 'u'))
    )
  ),
  cacheState: Schema.optionalKey(RunnerWorkUnitCacheState)
})

export const RunnerReplica = Schema.Struct({
  id: Id,
  workspaceId: Id,
  runnerId: Id,
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  status: RunnerReplicaStatus,
  healthStatus: RunnerHealthStatus,
  drainState: RunnerReplicaDrainState,
  capacity: RunnerResourceLimits,
  cacheHints: Schema.Array(RunnerReplicaCacheHint),
  placement: Schema.optionalKey(RunnerReplicaPlacement),
  telemetry: RunnerReplicaTelemetry,
  lastHeartbeatAt: Schema.optionalKey(Timestamp),
  createdAt: Timestamp,
  updatedAt: Timestamp
})

export const RunnerReplicaCreate = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  capacity: Schema.optionalKey(RunnerResourceLimits),
  cacheHints: Schema.optionalKey(Schema.Array(RunnerReplicaCacheHint)),
  placement: Schema.optionalKey(RunnerReplicaPlacement),
  telemetry: Schema.optionalKey(RunnerReplicaTelemetry)
})

export const RunnerReplicaHeartbeatInput = Schema.Struct({
  healthStatus: Schema.optionalKey(RunnerHealthStatus),
  drainState: Schema.optionalKey(RunnerReplicaDrainState),
  capacity: Schema.optionalKey(RunnerResourceLimits),
  cacheHints: Schema.optionalKey(Schema.Array(RunnerReplicaCacheHint)),
  placement: Schema.optionalKey(RunnerReplicaPlacement),
  telemetry: Schema.optionalKey(RunnerReplicaTelemetry)
})

export const RunnerReplicaList = Schema.Struct({
  items: Schema.Array(RunnerReplica)
})

export const RunnerCreate = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  ownership: Schema.optionalKey(RunnerOwnership),
  teamId: Schema.optionalKey(Id),
  role: Schema.optionalKey(RunnerRole),
  capabilities: Schema.optionalKey(RunnerCapabilities),
  labels: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(Schema.isMaxLength(50)))
})

export const RunnerCredentialProvisionInput = Schema.Struct({
  publicKey: Schema.Record(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(40)),
    Schema.Union([
      Schema.String.check(Schema.isMaxLength(4000)),
      Schema.Boolean,
      Schema.Array(Schema.String.check(Schema.isMaxLength(4000)))
    ])
  )
})

const RunnerCredentialReference = Schema.Struct({
  agentIdentityId: Id,
  hostId: Id,
  status: Schema.Union([Schema.Literal('issued'), Schema.Literal('referenced')]),
  rotatable: Schema.Literal(true)
})

export const RunnerRegistrationResult = Schema.Struct({
  runner: Runner,
  agentCredential: RunnerCredentialReference,
  setup: Schema.optionalKey(
    Schema.Struct({
      profile: Schema.Literal(PersonalDevelopmentProfileName),
      identityCreated: Schema.Boolean,
      capabilityNames: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
      readiness: Schema.Union([
        Schema.Literal('registered'),
        Schema.Literal('ready'),
        Schema.Literal('needs_runner_preflight')
      ])
    })
  )
})

export const RunnerHeartbeatInput = Schema.Struct({
  version: Schema.optionalKey(RunnerVersion),
  container: Schema.optionalKey(Schema.Boolean),
  /**
   * The Runner's open Problems, replacing those it reported before; empty clears them. Those of another live
   * RunnerReplica stay until that replica reports again.
   */
  problems: Schema.optionalKey(Schema.Array(RunnerProblemReport).check(Schema.isMaxLength(RunnerProblemCodes.length))),
  /** The RunnerReplica that sends it, whose own Problems its `problems` replace. */
  runnerReplicaId: Schema.optionalKey(Id),
  capabilities: Schema.optionalKey(RunnerCapabilities),
  labels: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(Schema.isMaxLength(50))),
  /** The settings its environment variables still give, adopted for each one nobody has set. */
  environmentSettings: Schema.optionalKey(RunnerSettingsUpdate),
  appliedSettings: Schema.optionalKey(RunnerAppliedSettingsReport),
  /** Its drain for an update; left out while it takes work. */
  updateDrain: Schema.optionalKey(RunnerUpdateDrainReport),
  /** The update of its Engine or Egress that waits for its Environments; left out while none does. */
  servicesUpdate: Schema.optionalKey(RunnerServicesUpdateReport)
})

export const RunnerCapabilitiesUpdate = Schema.Struct({
  capabilities: RunnerCapabilities,
  labels: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(Schema.isMaxLength(50)))
})

const RunnerWorkUnitLease = WorkUnitLeaseProjection

const RunnerWorkUnitCapacityRequirements = Schema.Struct({
  maxRunSeconds: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1))),
  maxMemoryMb: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1))),
  maxCpuCores: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1)))
})

const RunnerWorkUnitCapabilityRequirement = Schema.Struct({
  kind: RunnerWorkUnitCapabilityRequirementKind,
  ref: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  scopeKind: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  scopeId: Schema.optionalKey(Id)
})

const RunnerWorkUnitSandboxRequirement = Schema.Struct({
  sandboxPolicyRefId: Schema.optionalKey(Id),
  sandboxBackend: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  failClosed: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true)))
})

const RunnerWorkUnitEnvironmentRequirement = Schema.Struct({
  harness: Schema.optionalKey(AgentHarnessId),
  configWriterRequired: Schema.optionalKey(Schema.Boolean),
  secretProviderTypes: Schema.optionalKey(Schema.Array(RunnerSecretProviderType)),
  runtimeConstraints: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)))
  )
})

const RunnerWorkUnitEnvironmentHashes = Schema.Struct({
  developmentEnvironmentHash: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(64),
      Schema.isMaxLength(64),
      Schema.isPattern(new RegExp('^[a-fA-F0-9]{64}$', 'u'))
    )
  ),
  agentEnvironmentHash: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(64),
      Schema.isMaxLength(64),
      Schema.isPattern(new RegExp('^[a-fA-F0-9]{64}$', 'u'))
    )
  ),
  sandboxPolicyHash: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(64),
      Schema.isMaxLength(64),
      Schema.isPattern(new RegExp('^[a-fA-F0-9]{64}$', 'u'))
    )
  ),
  secretScopeHash: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(64),
      Schema.isMaxLength(64),
      Schema.isPattern(new RegExp('^[a-fA-F0-9]{64}$', 'u'))
    )
  )
})

const RunnerWorkUnitCacheRequirement = Schema.Struct({
  key: RunnerWorkUnitCacheKey,
  strategy: RunnerWorkUnitCacheStrategy,
  sharing: RunnerWorkUnitCacheSharingMode
})

const RunnerWorkUnitWarmStartCacheHit = Schema.Struct({
  key: RunnerWorkUnitCacheKey,
  sharing: RunnerWorkUnitCacheSharingMode,
  validated: Schema.Boolean
})

const RunnerWorkUnitWarmStartPhaseTiming = Schema.Struct({
  phase: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(80),
    Schema.isPattern(new RegExp('^[A-Za-z0-9._:-]+$', 'u'))
  ),
  mode: Schema.Union([Schema.Literal('cold'), Schema.Literal('warm')]),
  durationMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(86400000)),
  cacheState: Schema.optionalKey(RunnerWorkUnitCacheState),
  cacheKey: Schema.optionalKey(RunnerWorkUnitCacheKey)
})

const RunnerWorkUnitWarmStartInvalidation = Schema.Struct({
  cacheClass: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(80),
    Schema.isPattern(new RegExp('^[A-Za-z0-9._:-]+$', 'u'))
  ),
  key: RunnerWorkUnitCacheKey,
  reason: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(80),
    Schema.isPattern(new RegExp('^[A-Za-z0-9._:-]+$', 'u'))
  )
})

export const RunnerWorkUnitWarmStart = Schema.Struct({
  strategy: RunnerWorkUnitCacheStrategy,
  sharing: RunnerWorkUnitCacheSharingMode,
  cacheHits: Schema.Array(RunnerWorkUnitWarmStartCacheHit),
  cacheMisses: Schema.Array(RunnerWorkUnitCacheKey),
  executedOperations: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  skippedOperations: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  phaseTimings: Schema.optionalKey(Schema.Array(RunnerWorkUnitWarmStartPhaseTiming).check(Schema.isMaxLength(100))),
  invalidations: Schema.optionalKey(Schema.Array(RunnerWorkUnitWarmStartInvalidation).check(Schema.isMaxLength(100))),
  environmentHashes: Schema.optionalKey(RunnerWorkUnitEnvironmentHashes)
})

const RunnerNoopWorkUnitMaterialization = Schema.Struct({
  sourceMode: Schema.Literal('none')
})

const RunnerRepoBindingWorkUnitMaterialization = Schema.Struct({
  sourceMode: Schema.Literal('repo_binding'),
  repoBindingId: Id,
  materialRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))
})

const RunnerDirectWorkUnitMaterialization = Schema.Struct({
  sourceMode: Schema.Literal('direct'),
  packageName: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  version: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  entrypoint: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  contentSha256: Schema.String.check(
    Schema.isMinLength(64),
    Schema.isMaxLength(64),
    Schema.isPattern(new RegExp('^[a-fA-F0-9]{64}$', 'u'))
  ),
  materialRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))
})

const RunnerGitBackedWorkUnitMaterialization = Schema.Struct({
  sourceMode: Schema.Literal('git_backed'),
  repoBindingId: Id,
  commitSha: Schema.String.check(
    Schema.isMinLength(40),
    Schema.isMaxLength(64),
    Schema.isPattern(new RegExp('^[a-fA-F0-9]+$', 'u'))
  ),
  sourcePath: RunnerWorkUnitSourcePath,
  packageName: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  version: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  entrypoint: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  contentSha256: Schema.String.check(
    Schema.isMinLength(64),
    Schema.isMaxLength(64),
    Schema.isPattern(new RegExp('^[a-fA-F0-9]{64}$', 'u'))
  )
})

const RunnerWorkUnitMaterialization = Schema.Union([
  RunnerNoopWorkUnitMaterialization,
  RunnerRepoBindingWorkUnitMaterialization,
  RunnerDirectWorkUnitMaterialization,
  RunnerGitBackedWorkUnitMaterialization
])

const RunnerWorkUnitMaterializationSummary = Schema.Struct({
  sourceMode: RunnerWorkUnitMaterializationSourceMode,
  repoBindingId: Schema.optionalKey(Id),
  commitSha: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(40),
      Schema.isMaxLength(64),
      Schema.isPattern(new RegExp('^[a-fA-F0-9]+$', 'u'))
    )
  ),
  sourcePath: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))),
  packageName: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  version: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  entrypoint: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))),
  contentSha256: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(64),
      Schema.isMaxLength(64),
      Schema.isPattern(new RegExp('^[a-fA-F0-9]{64}$', 'u'))
    )
  ),
  materialRef: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)))
})

type RunnerWorkUnitDataValue =
  | string
  | number
  | boolean
  | null
  | readonly RunnerWorkUnitDataValue[]
  | { readonly [key: string]: RunnerWorkUnitDataValue }

const RunnerWorkUnitDataValue: Schema.Codec<RunnerWorkUnitDataValue> = Schema.Union([
  RunnerWorkUnitSafeString,
  Schema.Finite,
  Schema.Boolean,
  Schema.Null,
  Schema.Array(Schema.suspend(() => RunnerWorkUnitDataValue)).check(Schema.isMaxLength(200)),
  Schema.Record(
    RunnerWorkUnitSafeDataKey,
    Schema.suspend(() => RunnerWorkUnitDataValue)
  ).check(Schema.isMaxProperties(200))
]).annotate({ identifier: 'RunnerWorkUnitDataValue' })

export const RunnerWorkUnitData = Schema.Record(RunnerWorkUnitSafeDataKey, RunnerWorkUnitDataValue)

export const RunnerWorkUnitInput = Schema.Struct({
  schemaRef: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))),
  schemaSha256: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(64),
      Schema.isMaxLength(64),
      Schema.isPattern(new RegExp('^[a-fA-F0-9]{64}$', 'u'))
    )
  ),
  data: RunnerWorkUnitData
})

const RunnerWorkUnitSafeRef = Schema.Struct({
  kind: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(120),
    Schema.isPattern(new RegExp(`^(?!.*(?:${RunnerWorkUnitForbiddenContentPattern})).*$`, 'u'))
  ),
  id: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(240),
      Schema.isPattern(new RegExp(`^(?!.*(?:${RunnerWorkUnitForbiddenContentPattern})).*$`, 'u'))
    )
  ),
  title: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(240),
      Schema.isPattern(new RegExp(`^(?!.*(?:${RunnerWorkUnitForbiddenContentPattern})).*$`, 'u'))
    )
  )
})

const RunnerWorkUnitCompletion = Schema.Struct({
  workUnitKind: RunnerWorkUnitKind,
  workUnitId: Id,
  leaseOwnerId: Id,
  fencingToken: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(240),
    Schema.isPattern(new RegExp('^[A-Za-z0-9._:-]+$', 'u'))
  ),
  attempt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  status: RunnerWorkUnitCompletionStatus,
  safeOutput: Schema.optionalKey(RunnerWorkUnitData),
  safeRefs: Schema.optionalKey(Schema.Array(RunnerWorkUnitSafeRef)),
  failureSummary: Schema.optionalKey(RunnerWorkUnitSafeString),
  runtimeMetadata: Schema.optionalKey(RunnerWorkUnitData)
})

const RunnerWorkUnitRepairTaskSeed = Schema.Struct({
  title: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(240),
    Schema.isPattern(new RegExp(`^(?!.*(?:${RunnerWorkUnitForbiddenContentPattern})).*$`, 'u'))
  ),
  reason: RunnerWorkUnitSafeString,
  blocksCurrentTask: Schema.Boolean,
  suggestedStatus: Schema.optionalKey(
    Schema.Union([Schema.Literal('ready'), Schema.Literal('blocked'), Schema.Literal('backlog')])
  )
})

const RunnerWorkUnitFixFlow = Schema.Struct({
  outcome: RunnerWorkUnitFixFlowOutcome,
  category: RunnerWorkUnitFailureCategory,
  summary: RunnerWorkUnitSafeString,
  retryAfterSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(86400))
  ),
  repairTask: Schema.optionalKey(RunnerWorkUnitRepairTaskSeed),
  evidenceRefs: Schema.optionalKey(Schema.Array(RunnerWorkUnitSafeRef)),
  metadata: Schema.optionalKey(RunnerWorkUnitData)
})

const RunnerWorkUnitHeartbeatInput = Schema.Struct({
  workUnitKind: RunnerWorkUnitKind,
  workUnitId: Id,
  leaseOwnerId: Id,
  fencingToken: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(240),
    Schema.isPattern(new RegExp('^[A-Za-z0-9._:-]+$', 'u'))
  ),
  status: Schema.optionalKey(RunnerWorkUnitStatus),
  runtimeMetadata: Schema.optionalKey(RunnerWorkUnitData)
})

export const RunnerStepAttempt = Schema.Struct({
  kind: Schema.Literal('step_attempt'),
  attempt: StepAttempt,
  step: Schema.Struct({
    title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
    implementation: LoopStep.fields.implementation,
    inputSchemaRef: LoopStep.fields.inputSchemaRef,
    outputSchemaRef: LoopStep.fields.outputSchemaRef,
    allowedCapabilities: LoopStep.fields.allowedCapabilities,
    retryPolicy: LoopStep.fields.retryPolicy,
    timeoutPolicy: LoopStep.fields.timeoutPolicy,
    metadata: LoopStep.fields.metadata
  })
})

export const RunnerStepAttemptDiagnostic = Schema.Struct({
  id: Id,
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  kind: Schema.Literal('step_attempt'),
  runId: Id,
  stepKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  runtimeKind: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))),
  attempt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  status: RunnerWorkUnitStatus,
  lease: RunnerWorkUnitLease,
  capacity: RunnerWorkUnitCapacityRequirements,
  capabilities: Schema.Array(RunnerWorkUnitCapabilityRequirement),
  environment: Schema.optionalKey(RunnerWorkUnitEnvironmentRequirement),
  environmentHashes: Schema.optionalKey(RunnerWorkUnitEnvironmentHashes),
  caches: Schema.optionalKey(Schema.Array(RunnerWorkUnitCacheRequirement)),
  warmStart: Schema.optionalKey(RunnerWorkUnitWarmStart),
  sandbox: RunnerWorkUnitSandboxRequirement,
  materialization: Schema.Struct({
    sourceMode: RunnerWorkUnitMaterializationSourceMode,
    repoBindingId: Schema.optionalKey(Id),
    commitSha: Schema.optionalKey(
      Schema.String.check(
        Schema.isMinLength(40),
        Schema.isMaxLength(64),
        Schema.isPattern(new RegExp('^[a-fA-F0-9]+$', 'u'))
      )
    ),
    packageName: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
    version: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
    entrypoint: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))),
    contentSha256: Schema.optionalKey(
      Schema.String.check(
        Schema.isMinLength(64),
        Schema.isMaxLength(64),
        Schema.isPattern(new RegExp('^[a-fA-F0-9]{64}$', 'u'))
      )
    )
  }),
  createdAt: Timestamp,
  updatedAt: Timestamp
})

const RunnerStepAttemptList = Schema.Struct({
  items: Schema.Array(RunnerStepAttempt)
})

const RunnerStepAttemptDiagnosticList = Schema.Struct({
  items: Schema.Array(RunnerStepAttemptDiagnostic)
})

const RunnerOperationsStepAttemptGroup = Schema.Struct({
  runnerId: Id,
  loopId: Id,
  loopName: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  runId: Id,
  items: Schema.Array(RunnerStepAttemptDiagnostic)
})

export const RunnerOperationsOverview = Schema.Struct({
  runners: Schema.Array(Runner),
  stepAttempts: Schema.Array(RunnerOperationsStepAttemptGroup)
})

export const RunnerOperationsLiveSnapshot = Schema.Struct({
  overview: RunnerOperationsOverview,
  snapshot: Schema.Struct({
    source: Schema.Literal('http_snapshot'),
    collection: Schema.Literal('runner_operations'),
    scope: Schema.Struct({
      kind: Schema.Literal('team'),
      workspaceId: Id,
      teamId: Id
    }),
    window: Schema.Struct({
      runnerLimit: Schema.Literal(50),
      loopLimit: Schema.Literal(50),
      recentRunsPerLoop: Schema.Literal(3),
      stepAttemptsPerRunnerRun: Schema.Literal(10)
    }),
    capturedAt: Timestamp,
    consistency: Schema.Literal('lower_bound'),
    lowerBound: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
    isComplete: Schema.Literal(false)
  })
})

const RunnerFlightDeckDigest = Schema.String.check(
  Schema.isMinLength(64),
  Schema.isMaxLength(64),
  Schema.isPattern(new RegExp('^[a-fA-F0-9]{64}$', 'u'))
)

const RunnerFlightDeckEvidenceRefId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(240),
  Schema.isPattern(
    new RegExp(
      '^(?!.*://)(?!.*[\\\\/])(?!.*\\b(?:raw|log|source|diff|secret|token|password|credential|authorization|transcript|stdout|stderr|path|url|uri)\\b).+$',
      'u'
    )
  )
)

export const RunnerFlightDeckReadiness = Schema.Struct({
  status: Schema.Literals(['ready', 'degraded', 'blocked', 'unknown']),
  reasons: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))).check(
    Schema.isMaxLength(30)
  ),
  nextActions: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))).check(
    Schema.isMaxLength(10)
  )
})

export const RunnerFlightDeckClaimability = Schema.Struct({
  status: Schema.Literals(['claimable', 'not_claimable', 'unknown']),
  reasons: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))).check(
    Schema.isMaxLength(30)
  ),
  nextActions: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))).check(
    Schema.isMaxLength(10)
  )
})

export const RunnerFlightDeckTrust = Schema.Struct({
  status: Schema.Literals(['verified', 'unavailable', 'stale', 'revoked', 'unknown']),
  enrollment: Schema.Literals(['enrolled', 'pending_enrollment', 'lost_host', 'revoked', 'unknown']),
  preflight: Schema.Literals(['accepted', 'expired', 'revoked', 'unavailable', 'unknown']),
  profileDigest: Schema.optionalKey(RunnerFlightDeckDigest),
  artifactDigest: Schema.optionalKey(RunnerFlightDeckDigest),
  certificationDigest: Schema.optionalKey(RunnerFlightDeckDigest),
  configDigest: Schema.optionalKey(RunnerFlightDeckDigest),
  closureDigest: Schema.optionalKey(RunnerFlightDeckDigest),
  candidateDigest: Schema.optionalKey(RunnerFlightDeckDigest),
  acceptanceDigest: Schema.optionalKey(RunnerFlightDeckDigest),
  launchSnapshotHash: Schema.optionalKey(RunnerFlightDeckDigest),
  architecture: Schema.optionalKey(Schema.Literals(['amd64', 'arm64'])),
  blockers: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))).check(
    Schema.isMaxLength(30)
  )
})

export const RunnerFlightDeckEnvironment = Schema.Struct({
  status: Schema.Literals(['resolved', 'blocked', 'stale', 'unknown']),
  sourceMode: Schema.optionalKey(RunnerWorkUnitMaterializationSourceMode),
  sandboxBackend: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  sandboxPosture: Schema.Literals(['verified', 'trusted', 'unknown']),
  developmentEnvironmentHash: Schema.optionalKey(RunnerFlightDeckDigest),
  syncKitHash: Schema.optionalKey(RunnerFlightDeckDigest),
  agentEnvironmentHash: Schema.optionalKey(RunnerFlightDeckDigest),
  sandboxPolicyHash: Schema.optionalKey(RunnerFlightDeckDigest),
  cacheStatus: Schema.Literals(['hit', 'miss', 'stale', 'corrupt', 'unknown']),
  warmCacheHits: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  warmCacheMisses: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  blockers: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))).check(
    Schema.isMaxLength(30)
  )
})

export const RunnerFlightDeckQuota = Schema.Struct({
  status: Schema.Literals(['available', 'waiting', 'blocked_manual', 'unknown']),
  freshness: Schema.Literals(['fresh', 'stale', 'expired', 'unknown']),
  evidenceGrade: Schema.Literals(['authoritative', 'strong', 'supporting', 'none']),
  observedAt: Schema.optionalKey(Timestamp),
  reason: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  blockers: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))).check(
    Schema.isMaxLength(20)
  )
})

export const RunnerFlightDeckCleanup = Schema.Struct({
  status: Schema.Literals(['clean', 'pending', 'incomplete', 'unknown']),
  knownResourceClasses: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  unknownResourceClasses: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  blockers: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))).check(
    Schema.isMaxLength(20)
  )
})

export const RunnerFlightDeckLifecycleAction = Schema.Struct({
  kind: Schema.Literals(['drain', 'rotate', 'revoke', 'update', 'rollback']),
  allowed: Schema.Boolean,
  reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))
})

const RunnerFlightDeckLifecycle = Schema.Struct({
  enrollment: Schema.Literals(['enrolled', 'pending_enrollment', 'lost_host', 'revoked', 'unknown']),
  rotation: Schema.Literals(['available', 'required', 'blocked', 'unknown']),
  revocation: Schema.Literals(['active', 'draining', 'revoked', 'unknown']),
  update: Schema.Literals(['available', 'blocked', 'unknown']),
  rollback: Schema.Literals(['available', 'blocked', 'unknown']),
  actions: Schema.Array(RunnerFlightDeckLifecycleAction).check(Schema.isMaxLength(10))
})

export const RunnerFlightDeckRunnerDiagnostics = Schema.Struct({
  readiness: RunnerFlightDeckReadiness,
  claimability: RunnerFlightDeckClaimability,
  trust: RunnerFlightDeckTrust,
  environment: RunnerFlightDeckEnvironment,
  quota: RunnerFlightDeckQuota,
  cleanup: RunnerFlightDeckCleanup,
  lifecycle: RunnerFlightDeckLifecycle
})

const RunnerFlightDeckReplicaSummary = Schema.Struct({
  replicaId: Id,
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  status: RunnerReplicaStatus,
  healthStatus: RunnerHealthStatus,
  drainState: RunnerReplicaDrainState,
  heartbeatAgeSeconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  activeWorkUnits: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  capacitySlots: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  cacheHints: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  cacheHitRate: Schema.optionalKey(
    Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1))
  ),
  placement: Schema.optionalKey(RunnerReplicaPlacement)
})

const RunnerFlightDeckRunnerSummary = Schema.Struct({
  runnerId: Id,
  name: Schema.String.check(Schema.isMinLength(1)),
  status: RunnerStatus,
  state: RunnerState,
  projectedStatus: RunnerProjectedStatus,
  heartbeatAgeSeconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  replicaCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  acceptingReplicas: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  activeWorkUnits: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  labels: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  harnesses: Schema.Array(RuntimeImplementationId),
  sandboxBackends: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  blockers: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  diagnostics: Schema.optionalKey(RunnerFlightDeckRunnerDiagnostics),
  replicas: Schema.Array(RunnerFlightDeckReplicaSummary)
})

const RunnerFlightDeckCommandPhases = [
  'queued',
  'claiming',
  'preparation',
  'sandbox_launch',
  'harness_execution',
  'verification',
  'review',
  'delivery',
  'completion',
  'blocked',
  'completed',
  'failed',
  'canceled',
  'expired',
  'unknown'
] as const

const RunnerFlightDeckCachePhases = ['not_required', 'unknown', 'hit', 'miss', 'mixed'] as const

const RunnerFlightDeckEvidenceKinds = ['work_unit', 'run', 'runner_replica'] as const

const RunnerFlightDeckCommandPhase = Schema.Literals(RunnerFlightDeckCommandPhases)

const RunnerFlightDeckCachePhase = Schema.Literals(RunnerFlightDeckCachePhases)

const RunnerFlightDeckEvidenceKind = Schema.Literals(RunnerFlightDeckEvidenceKinds)

export const RunnerFlightDeckEvidenceRef = Schema.Struct({
  kind: RunnerFlightDeckEvidenceKind,
  id: RunnerFlightDeckEvidenceRefId
})

const RunnerFlightDeckWorkUnitSummary = Schema.Struct({
  workUnitId: Id,
  runId: Id,
  stepKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  attempt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  status: RunnerWorkUnitStatus,
  runnerReplicaId: Schema.optionalKey(Id),
  fencePresent: Schema.Boolean,
  leaseExpiresAt: Schema.optionalKey(Timestamp),
  heartbeatAgeSeconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  queueAgeSeconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  elapsedSeconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  participant: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  harness: Schema.optionalKey(AgentHarnessId),
  sandboxBackend: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  cacheStrategy: Schema.optionalKey(RunnerWorkUnitCacheStrategy),
  cachePhase: Schema.optionalKey(RunnerFlightDeckCachePhase),
  commandPhase: Schema.optionalKey(RunnerFlightDeckCommandPhase),
  currentBlocker: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  evidenceRefs: Schema.optionalKey(Schema.Array(RunnerFlightDeckEvidenceRef).check(Schema.isMaxLength(10))),
  warmCacheHits: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  warmCacheMisses: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  materializationSourceMode: RunnerWorkUnitMaterializationSourceMode,
  blockers: Schema.Array(Schema.String.check(Schema.isMinLength(1)))
})

const RunnerFlightDeckMetrics = Schema.Struct({
  runnerCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  replicaCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  acceptingReplicaCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  activeWorkUnitCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  blockedWorkUnitCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  failedWorkUnitCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  warmCacheHits: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  warmCacheMisses: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  staleReplicaCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  notClaimableRunnerCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  unknownQuotaRunnerCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  unknownCleanupRunnerCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))
})

export const RunnerFlightDeck = Schema.Struct({
  generatedAt: Timestamp,
  staleAfterSeconds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  coverage: Schema.Struct({
    runnerLimit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)),
    returnedRunners: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(100)),
    hasMore: Schema.Boolean,
    isComplete: Schema.Boolean
  }),
  metrics: RunnerFlightDeckMetrics,
  runners: Schema.Array(RunnerFlightDeckRunnerSummary),
  workUnits: Schema.Array(RunnerFlightDeckWorkUnitSummary)
})

export const RunnerFlightDeckInput = Schema.Struct({
  runIds: Schema.optionalKey(Schema.Array(Id).check(Schema.isMaxLength(150))),
  limitPerRunnerRun: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))
  ),
  staleAfterSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(3600))
  )
})

export const RunnerFlightDeckLiveSnapshotInput = Schema.Struct({
  runIds: Schema.optionalKey(Schema.Array(Id).check(Schema.isMaxLength(150))),
  limitPerRunnerRun: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))
  ),
  staleAfterSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(3600))
  ),
  consistency: Schema.Literal('lower_bound'),
  workspaceCursor: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512))
})

export const RunnerFlightDeckLiveSnapshot = Schema.Struct({
  data: RunnerFlightDeck,
  snapshot: Schema.Struct({
    source: Schema.Literal('http_snapshot'),
    collection: Schema.Literal('runner_flight_deck'),
    scope: Schema.Struct({
      kind: Schema.Literal('workspace'),
      workspaceId: Id
    }),
    input: Schema.Struct({
      runIds: Schema.Array(Id).check(Schema.isMaxLength(150)),
      limitPerRunnerRun: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)),
      staleAfterSeconds: Schema.optionalKey(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(3600))
      )
    }),
    capturedAt: Timestamp,
    consistency: Schema.Literal('lower_bound'),
    lowerBound: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
    isComplete: Schema.Boolean
  })
})

const RunnerStepAttemptClaimResult = Schema.Struct({
  attempt: Schema.optionalKey(RunnerStepAttempt)
})

export const RunnerControlCommandListInput = Schema.Union([
  Schema.Struct({
    runId: Id,
    stepKey: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)))
  }),
  Schema.Struct({ taskId: Id })
])

export const RunnerStepAttemptListInput = Schema.Struct({
  runId: Id,
  limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)))
})

export const RunnerTeamStepAttemptListInput = Schema.Struct({
  teamId: Id,
  limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)))
})

export const RunnerStepAttemptClaimInput = Schema.Struct({
  attemptId: Id,
  runnerReplicaId: Id,
  capacitySlot: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  idempotencyKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  leaseDurationSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(3600))
  )
})

/** Claims the oldest eligible Work Unit for a team; callers never select an attempt ID. */
const RunnerWorkUnitClaimInput = Schema.Struct({
  teamId: Id,
  runnerReplicaId: Id,
  capacitySlot: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  idempotencyKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  leaseDurationSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(3600))
  )
})

export const RunnerStepAttemptHeartbeat = Schema.Struct({
  attemptId: Id,
  runnerReplicaId: Id,
  leaseId: Id,
  fencingToken: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(240),
    Schema.isPattern(new RegExp('^[A-Za-z0-9._:-]+$', 'u'))
  ),
  capacitySlot: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  leaseDurationSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(3600))
  )
})

export const RunnerStepAttemptCompletion = Schema.Struct({
  attemptId: Id,
  runnerReplicaId: Id,
  leaseId: Id,
  fencingToken: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(240),
    Schema.isPattern(new RegExp('^[A-Za-z0-9._:-]+$', 'u'))
  ),
  capacitySlot: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  idempotencyKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  result: LoopStepOutput
})

export const RunnerStepAttemptFailure = Schema.Struct({
  attemptId: Id,
  runnerReplicaId: Id,
  leaseId: Id,
  fencingToken: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(240),
    Schema.isPattern(new RegExp('^[A-Za-z0-9._:-]+$', 'u'))
  ),
  capacitySlot: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  idempotencyKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  failureSummary: RunnerWorkUnitSafeString,
  outcome: Schema.Union([Schema.Literal('retrying'), Schema.Literal('blocked'), Schema.Literal('failed')])
})

export const RunnerList = Schema.Struct({
  items: Schema.Array(ProjectedRunner)
})

/** What a Runner is doing now: the work it runs, and how many slots its replicas offer. */
export const RunnerActivity = Schema.Struct({
  runnerId: Id,
  working: Schema.Array(
    Schema.Struct({
      runId: Id,
      /** Absent while the Run's orchestration, not one of its Steps, holds the slot. */
      stepKey: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
      /** The Step its Run is in, as the Run's graph titles it; `stepKey` is only for links. */
      stepTitle: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
      /** The slot is held by checks the Step's agent runs with `kitman verify`, beside the slot the Step itself holds. */
      agentChecks: Schema.optionalKey(Schema.Literal(true)),
      /** A deploy the Runner runs beside its slots, holding none of them. */
      besideSlots: Schema.optionalKey(Schema.Literal(true)),
      task: Schema.optionalKey(Schema.Struct({ id: Id, taskKey: TaskKey, title: Schema.String })),
      /** Its Run's, for a reader who may read the Run. */
      projectedStatus: Schema.optionalKey(RunProjectedStatus)
    })
  ),
  capacitySlots: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)))
})

export const RunnerActivityList = Schema.Struct({ items: Schema.Array(RunnerActivity) })

/** The slots of both pools a replica with this capacity offers; 0 when it reports none. */
export const replicaSlots = (capacity: (typeof RunnerResourceLimits)['Type'] | null | undefined) =>
  (capacity?.ioConcurrency ?? 0) + (capacity?.computeConcurrency ?? 0)

/** The slots a Runner's live replicas offer together, at most the largest whole number the activity carries; none for 0. */
export const runnerCapacitySlots = (replicaCapacities: readonly number[]) => {
  const total = Math.floor(replicaCapacities.reduce((sum, capacity) => sum + capacity, 0))

  return total < 1 ? undefined : Math.min(Number.MAX_SAFE_INTEGER, total)
}

export const RunnerEnvironmentMatchInput = Schema.Struct({
  runnerId: Id,
  agentEnvironment: AgentEnvironment,
  now: Schema.optionalKey(Timestamp),
  staleAfterSeconds: Schema.optionalKey(
    Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(3600))
  )
})

export const RunnerEnvironmentMatch = Schema.Struct({
  runnerId: Id,
  match: Schema.Boolean,
  reasons: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  evaluatedAt: Timestamp
})

export const RunnerLoopStepMatchInput = Schema.Struct({
  runnerId: Id,
  loopStep: LoopStep
})

export const RunnerLoopStepMatch = Schema.Struct({
  runnerId: Id,
  match: Schema.Boolean,
  reasons: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  evaluatedAt: Timestamp
})

type RunnerStatus = (typeof RunnerStatus)['Type']

type RunnerHealthStatus = (typeof RunnerHealthStatus)['Type']

type RunnerReplicaStatus = (typeof RunnerReplicaStatus)['Type']

type RunnerReplicaDrainState = (typeof RunnerReplicaDrainState)['Type']

export type RunnerOwnership = (typeof RunnerOwnership)['Type']

export type RunnerUpdate = (typeof RunnerUpdate)['Type']

export type RunnerUpdateRequested = (typeof RunnerUpdateRequested)['Type']

export type RunnerUpdateDrainReport = (typeof RunnerUpdateDrainReport)['Type']

export type RunnerUpdateDrain = (typeof RunnerUpdateDrain)['Type']

export type RunnerServicesUpdateReport = (typeof RunnerServicesUpdateReport)['Type']

export type RunnerServicesUpdate = (typeof RunnerServicesUpdate)['Type']

export type RunnerRemoveResult = (typeof RunnerRemoveResult)['Type']

export type RunnerTeamGrant = (typeof RunnerTeamGrant)['Type']

export type RunnerTeamGrantCreate = (typeof RunnerTeamGrantCreate)['Type']

export type RunnerRescope = (typeof RunnerRescope)['Type']

export type RunnerDefaultHarnessInput = (typeof RunnerDefaultHarnessInput)['Type']

export type RunnerTeamGrantList = (typeof RunnerTeamGrantList)['Type']

export type RunnerTeamGrantDeleteResult = (typeof RunnerTeamGrantDeleteResult)['Type']

export type RunnerHarnessHoldEntry = (typeof RunnerHarnessHoldEntry)['Type']

export type RunnerHarnessHoldList = (typeof RunnerHarnessHoldList)['Type']

export type RunnerHarnessHoldClearResult = (typeof RunnerHarnessHoldClearResult)['Type']

export type RunnerLogin = (typeof RunnerLogin)['Type']

export type RunnerLoginHarness = RunnerLogin['harness']

export type RunnerLoginKind = RunnerLogin['kind']

export type RunnerLoginInput = (typeof RunnerLoginInput)['Type']

export type RunnerLoginList = (typeof RunnerLoginList)['Type']

export type RunnerLoginRemoveResult = (typeof RunnerLoginRemoveResult)['Type']

export type RunnerWorkspaceAttachment = (typeof RunnerWorkspaceAttachment)['Type']

export type RunnerWorkspaceAttachmentCreate = (typeof RunnerWorkspaceAttachmentCreate)['Type']

export type RunnerWorkspaceAttachmentList = (typeof RunnerWorkspaceAttachmentList)['Type']

export type RunnerWorkspaceAttachmentDeleteResult = (typeof RunnerWorkspaceAttachmentDeleteResult)['Type']

type RunnerSecretProviderType = (typeof RunnerSecretProviderType)['Type']

type RunnerDeliveryToolKind = (typeof RunnerDeliveryToolKind)['Type']

type RunnerLoopProviderActionPosture = (typeof RunnerLoopProviderActionPosture)['Type']

type RunnerWorkUnitKind = (typeof RunnerWorkUnitKind)['Type']

type RunnerWorkUnitStatus = (typeof RunnerWorkUnitStatus)['Type']

type RunnerWorkUnitCapabilityRequirementKind = (typeof RunnerWorkUnitCapabilityRequirementKind)['Type']

type RunnerWorkUnitMaterializationSourceMode = (typeof RunnerWorkUnitMaterializationSourceMode)['Type']

type RunnerWorkUnitCompletionStatus = (typeof RunnerWorkUnitCompletionStatus)['Type']

type RunnerWorkUnitCacheState = (typeof RunnerWorkUnitCacheState)['Type']

type RunnerDeliveryToolCapability = (typeof RunnerDeliveryToolCapability)['Type']

type RunnerBunCapability = (typeof RunnerBunCapability)['Type']

type RunnerResourceLimits = (typeof RunnerResourceLimits)['Type']

type RunnerLoopProviderActionsCapability = (typeof RunnerLoopProviderActionsCapability)['Type']

export type RunnerLoopExecutionCapability = (typeof RunnerLoopExecutionCapability)['Type']

export type RunnerCapabilities = (typeof RunnerCapabilities)['Type']

/**
 * Registration advertises the runner's materialization surface, not a chosen
 * harness. `executionBackends` includes direct host execution; `sandboxBackends`
 * contains only actual isolation backends. The connected process should
 * heartbeat a narrower profile when its host does not provide one of these
 * capabilities.
 */
export function defaultRunnerCapabilities(): RunnerCapabilities {
  return {
    harnesses: [...AgentHarnessIds],
    configWriters: [...AgentHarnessIds],
    mcpServers: [],
    skillSources: [],
    providerAuthRefs: [],
    executionBackends: ['host'],
    sandboxBackends: [],
    deliveryTools: [],
    bun: { available: true },
    secretProviderTypes: ['env', 'file', 'exec'],
    runs: {
      supported: true,
      stepKinds: [...LoopStepImplementationKinds],
      executionBackends: ['host'],
      sandboxBackends: [],
      providerActions: {
        comment: 'dry_run',
        requestChanges: 'dry_run',
        approve: 'disabled',
        merge: 'disabled',
        release: 'disabled'
      },
      cacheSharingModes: ['runner', 'replica', 'workspace']
    }
  }
}

export type Runner = (typeof Runner)['Type']

export type ProjectedRunner = (typeof ProjectedRunner)['Type']

export type RunnerReplicaPlacement = (typeof RunnerReplicaPlacement)['Type']

export type RunnerReplicaTelemetry = (typeof RunnerReplicaTelemetry)['Type']

export type RunnerReplicaCacheHint = (typeof RunnerReplicaCacheHint)['Type']

export type RunnerReplica = (typeof RunnerReplica)['Type']

export type RunnerReplicaCreate = (typeof RunnerReplicaCreate)['Type']

export type RunnerReplicaHeartbeatInput = (typeof RunnerReplicaHeartbeatInput)['Type']

export type RunnerReplicaList = (typeof RunnerReplicaList)['Type']

export type RunnerCreate = (typeof RunnerCreate)['Type']

export type RunnerCredentialProvisionInput = (typeof RunnerCredentialProvisionInput)['Type']

type RunnerCredentialReference = (typeof RunnerCredentialReference)['Type']

export type RunnerRegistrationResult = (typeof RunnerRegistrationResult)['Type']

export type RunnerHeartbeatInput = (typeof RunnerHeartbeatInput)['Type']

export type RunnerProblemCode = (typeof RunnerProblemCodes)[number]

export type RunnerProblemReport = (typeof RunnerProblemReport)['Type']

export type RunnerProblem = (typeof RunnerProblem)['Type']

export type HostPressureMeasurement = (typeof HostPressureMeasurement)['Type']

export type RunnerState = (typeof RunnerState)['Type']

export type RunnerCredentialStatus = (typeof RunnerCredentialStatus)['Type']

export type RunnerCapabilitiesUpdate = (typeof RunnerCapabilitiesUpdate)['Type']

type RunnerWorkUnitLease = (typeof RunnerWorkUnitLease)['Type']

type RunnerWorkUnitCapacityRequirements = (typeof RunnerWorkUnitCapacityRequirements)['Type']

type RunnerWorkUnitCapabilityRequirement = (typeof RunnerWorkUnitCapabilityRequirement)['Type']

type RunnerWorkUnitSandboxRequirement = (typeof RunnerWorkUnitSandboxRequirement)['Type']

type RunnerWorkUnitEnvironmentRequirement = (typeof RunnerWorkUnitEnvironmentRequirement)['Type']

type RunnerWorkUnitEnvironmentHashes = (typeof RunnerWorkUnitEnvironmentHashes)['Type']

type RunnerWorkUnitCacheRequirement = (typeof RunnerWorkUnitCacheRequirement)['Type']

type RunnerWorkUnitWarmStartCacheHit = (typeof RunnerWorkUnitWarmStartCacheHit)['Type']

type RunnerWorkUnitWarmStartPhaseTiming = (typeof RunnerWorkUnitWarmStartPhaseTiming)['Type']

type RunnerWorkUnitWarmStartInvalidation = (typeof RunnerWorkUnitWarmStartInvalidation)['Type']

export type RunnerWorkUnitWarmStart = (typeof RunnerWorkUnitWarmStart)['Type']

type RunnerWorkUnitFixFlowOutcome = (typeof RunnerWorkUnitFixFlowOutcome)['Type']

type RunnerWorkUnitFailureCategory = (typeof RunnerWorkUnitFailureCategory)['Type']

type RunnerNoopWorkUnitMaterialization = (typeof RunnerNoopWorkUnitMaterialization)['Type']

type RunnerRepoBindingWorkUnitMaterialization = (typeof RunnerRepoBindingWorkUnitMaterialization)['Type']

type RunnerDirectWorkUnitMaterialization = (typeof RunnerDirectWorkUnitMaterialization)['Type']

type RunnerGitBackedWorkUnitMaterialization = (typeof RunnerGitBackedWorkUnitMaterialization)['Type']

type RunnerWorkUnitMaterialization = (typeof RunnerWorkUnitMaterialization)['Type']

type RunnerWorkUnitMaterializationSummary = (typeof RunnerWorkUnitMaterializationSummary)['Type']

export type RunnerWorkUnitData = (typeof RunnerWorkUnitData)['Type']

export type RunnerWorkUnitInput = (typeof RunnerWorkUnitInput)['Type']

type RunnerWorkUnitSafeRef = (typeof RunnerWorkUnitSafeRef)['Type']

type RunnerWorkUnitCompletion = (typeof RunnerWorkUnitCompletion)['Type']

type RunnerWorkUnitHeartbeatInput = (typeof RunnerWorkUnitHeartbeatInput)['Type']

type RunnerWorkUnitRepairTaskSeed = (typeof RunnerWorkUnitRepairTaskSeed)['Type']

type RunnerWorkUnitFixFlow = (typeof RunnerWorkUnitFixFlow)['Type']

export type RunnerStepAttempt = (typeof RunnerStepAttempt)['Type']

export type RunnerStepAttemptDiagnostic = (typeof RunnerStepAttemptDiagnostic)['Type']

type RunnerStepAttemptList = (typeof RunnerStepAttemptList)['Type']

type RunnerStepAttemptDiagnosticList = (typeof RunnerStepAttemptDiagnosticList)['Type']

type RunnerOperationsStepAttemptGroup = (typeof RunnerOperationsStepAttemptGroup)['Type']

export type RunnerOperationsOverview = (typeof RunnerOperationsOverview)['Type']

export type RunnerOperationsLiveSnapshot = (typeof RunnerOperationsLiveSnapshot)['Type']

export type RunnerFlightDeckReadiness = (typeof RunnerFlightDeckReadiness)['Type']

export type RunnerFlightDeckClaimability = (typeof RunnerFlightDeckClaimability)['Type']

export type RunnerFlightDeckTrust = (typeof RunnerFlightDeckTrust)['Type']

export type RunnerFlightDeckEnvironment = (typeof RunnerFlightDeckEnvironment)['Type']

export type RunnerFlightDeckQuota = (typeof RunnerFlightDeckQuota)['Type']

export type RunnerFlightDeckCleanup = (typeof RunnerFlightDeckCleanup)['Type']

export type RunnerFlightDeckLifecycleAction = (typeof RunnerFlightDeckLifecycleAction)['Type']

type RunnerFlightDeckLifecycle = (typeof RunnerFlightDeckLifecycle)['Type']

export type RunnerFlightDeckRunnerDiagnostics = (typeof RunnerFlightDeckRunnerDiagnostics)['Type']

type RunnerFlightDeckCommandPhase = (typeof RunnerFlightDeckCommandPhase)['Type']

type RunnerFlightDeckCachePhase = (typeof RunnerFlightDeckCachePhase)['Type']

type RunnerFlightDeckEvidenceKind = (typeof RunnerFlightDeckEvidenceKind)['Type']

export type RunnerFlightDeckEvidenceRef = (typeof RunnerFlightDeckEvidenceRef)['Type']

type RunnerFlightDeckReplicaSummary = (typeof RunnerFlightDeckReplicaSummary)['Type']

type RunnerFlightDeckRunnerSummary = (typeof RunnerFlightDeckRunnerSummary)['Type']

type RunnerFlightDeckWorkUnitSummary = (typeof RunnerFlightDeckWorkUnitSummary)['Type']

type RunnerFlightDeckMetrics = (typeof RunnerFlightDeckMetrics)['Type']

export type RunnerFlightDeck = (typeof RunnerFlightDeck)['Type']

export type RunnerFlightDeckInput = (typeof RunnerFlightDeckInput)['Type']

export type RunnerFlightDeckLiveSnapshotInput = (typeof RunnerFlightDeckLiveSnapshotInput)['Type']

export type RunnerFlightDeckLiveSnapshot = (typeof RunnerFlightDeckLiveSnapshot)['Type']

type RunnerStepAttemptClaimResult = (typeof RunnerStepAttemptClaimResult)['Type']

export type RunnerControlCommandListInput = (typeof RunnerControlCommandListInput)['Type']

export type RunnerControlCommandList = (typeof ControlCommandList)['Type']

export type RunnerStepAttemptListInput = (typeof RunnerStepAttemptListInput)['Type']

export type RunnerTeamStepAttemptListInput = (typeof RunnerTeamStepAttemptListInput)['Type']

export type RunnerStepAttemptClaimInput = (typeof RunnerStepAttemptClaimInput)['Type']

type RunnerWorkUnitClaimInput = (typeof RunnerWorkUnitClaimInput)['Type']

export type RunnerStepAttemptHeartbeat = (typeof RunnerStepAttemptHeartbeat)['Type']

export type RunnerStepAttemptCompletion = (typeof RunnerStepAttemptCompletion)['Type']

export type RunnerStepAttemptFailure = (typeof RunnerStepAttemptFailure)['Type']

export type RunnerList = (typeof RunnerList)['Type']

export type RunnerActivityList = (typeof RunnerActivityList)['Type']

export type RunnerActivity = (typeof RunnerActivity)['Type']

export type RunnerEnvironmentMatchInput = (typeof RunnerEnvironmentMatchInput)['Type']

export type RunnerEnvironmentMatch = (typeof RunnerEnvironmentMatch)['Type']

export type RunnerLoopStepMatchInput = (typeof RunnerLoopStepMatchInput)['Type']

export type RunnerLoopStepMatch = (typeof RunnerLoopStepMatch)['Type']

/** Whether the Runner reaches only the Teams granted to it. */
export const servesSelectedTeams = (ownership: RunnerOwnership) =>
  ownership.kind !== 'team' && ownership.teamAccess === 'selected'

/** Whether the Runner may work for `teamId`, a Team of its own Workspace. */
export const servesTeam = (runner: Pick<Runner, 'ownership' | 'teamGrantIds'>, teamId: string) =>
  runner.ownership.kind === 'team'
    ? runner.ownership.teamId === teamId
    : !servesSelectedTeams(runner.ownership) || runner.teamGrantIds.includes(teamId)

/** Whether the Runner may work in a repository of its own Workspace: one of Team `teamId`, or of no Team without it. */
export const servesRepository = (runner: Pick<Runner, 'ownership' | 'teamGrantIds'>, teamId: string | undefined) =>
  teamId === undefined
    ? runner.ownership.kind !== 'workspace' || !servesSelectedTeams(runner.ownership) || runner.teamGrantIds.length > 0
    : servesTeam(runner, teamId)

export function runnerOwnershipFromStorage(input: {
  readonly scopeKind?: string | null
  readonly scopeTeamId?: string | null
  readonly ownerUserId?: string | null
  readonly teamAccessMode?: string | null
}): RunnerOwnership {
  if (input.scopeKind === undefined || input.scopeKind === null) {
    return { kind: 'workspace', teamAccess: 'all' }
  }

  if (input.scopeKind === 'workspace') {
    if (input.teamAccessMode === 'all') return { kind: 'workspace', teamAccess: 'all' }

    if (input.teamAccessMode === 'selected') return { kind: 'workspace', teamAccess: 'selected' }

    return { kind: 'workspace', teamAccess: 'selected' }
  }

  if (input.scopeKind === 'team' && input.scopeTeamId !== undefined && input.scopeTeamId !== null) {
    return { kind: 'team', teamId: input.scopeTeamId }
  }

  if (
    input.scopeKind === 'personal' &&
    input.ownerUserId !== undefined &&
    input.ownerUserId !== null &&
    (input.teamAccessMode === 'all' || input.teamAccessMode === 'selected')
  ) {
    return { kind: 'personal', ownerUserId: input.ownerUserId, teamAccess: input.teamAccessMode }
  }

  // Invalid persisted scope state is narrowed to an empty selected scope until
  // an operator repairs it; it must never broaden to workspace-wide access.
  return { kind: 'workspace', teamAccess: 'selected' }
}

export function findForbiddenRunnerCapabilitiesPath(capabilities: RunnerCapabilities): string | undefined {
  // `AcceptedDeploy` itself refuses a token and a local path, and `acme/task-scheduler` would read as an `sk-` key here.
  const { acceptedDeploys: _acceptedDeploys, ...rest } = capabilities

  return findForbiddenRunnerValuePath(rest, [])
}

/**
 * Whether what a Runner reports stops the claim it makes for deploys alone, which memory pressure does not. A replica
 * under memory pressure drains just as one that updates or whose disk is low does, so its drain state cannot say.
 */
export const stopsNamedDeploys = (reported: {
  readonly updating: boolean
  readonly problems: readonly Pick<RunnerProblemReport, 'code'>[]
}) => reported.updating || reported.problems.some(problem => problem.code === 'disk_low')

export function matchRunnerReplicaForWork(input: {
  readonly runner: Runner
  readonly replica: RunnerReplica
  readonly now: Date
  readonly staleAfterSeconds?: number
  /** The claim asks only for deploys to targets that name the Runner. */
  readonly deployOnly?: boolean
}) {
  const { now } = input
  const staleAfterSeconds = input.staleAfterSeconds ?? DefaultRunnerHeartbeatStaleAfterSeconds
  const reasons: string[] = []

  if (input.replica.runnerId !== input.runner.id) reasons.push('replica_runner_mismatch')

  if (input.runner.status !== 'active') reasons.push('runner_not_active')

  if (isHeartbeatStale(input.runner.lastHeartbeatAt, now, staleAfterSeconds)) reasons.push('runner_heartbeat_stale')

  if (input.replica.status !== 'active') reasons.push('replica_not_active')

  // A degraded replica is under host pressure: it still takes the work its drain state lets it.
  if (input.replica.healthStatus !== 'healthy' && input.replica.healthStatus !== 'degraded')
    reasons.push('replica_unhealthy')

  const drainsForMemoryAlone =
    input.replica.healthStatus === 'degraded' &&
    !stopsNamedDeploys({
      updating: input.runner.updateDrain !== undefined,
      problems: input.runner.state.kind === 'needs_attention' ? input.runner.state.problems : []
    })

  if (input.replica.drainState !== 'accepting' && !(input.deployOnly === true && drainsForMemoryAlone))
    reasons.push('replica_not_accepting')

  if (isHeartbeatStale(input.replica.lastHeartbeatAt, now, staleAfterSeconds)) reasons.push('replica_heartbeat_stale')

  return {
    replicaId: input.replica.id,
    match: reasons.length === 0,
    reasons,
    evaluatedAt: now.toISOString()
  }
}

export function matchRunnerToAgentEnvironment(input: {
  readonly runner: Runner
  readonly agentEnvironment: AgentEnvironmentValue
  readonly now: Date
  readonly staleAfterSeconds?: number
}): RunnerEnvironmentMatch {
  const { now } = input
  const staleAfterSeconds = input.staleAfterSeconds ?? DefaultRunnerHeartbeatStaleAfterSeconds
  const reasons: string[] = []
  const capabilities = input.runner.capabilities

  if (input.runner.status !== 'active') reasons.push('runner_not_active')

  if (isHeartbeatStale(input.runner.lastHeartbeatAt, now, staleAfterSeconds)) reasons.push('runner_heartbeat_stale')

  if (!capabilities.harnesses.includes(input.agentEnvironment.harness))
    reasons.push(`harness_not_supported:${input.agentEnvironment.harness}`)

  if (
    requiresConfigWriter(input.agentEnvironment) &&
    !capabilities.configWriters.includes(input.agentEnvironment.harness)
  ) {
    reasons.push(`config_writer_not_supported:${input.agentEnvironment.harness}`)
  }

  const supportedMcpServers = capabilities.mcpServers ?? []

  for (const entry of input.agentEnvironment.mcpServers) {
    if (entry.item.policy === 'required' && !supportedMcpServers.includes(entry.item.name))
      reasons.push(`mcp_server_not_supported:${entry.item.name}`)
  }

  const supportedSkillSources = capabilities.skillSources ?? []

  for (const entry of input.agentEnvironment.skills) {
    if (entry.item.policy !== 'required') continue
    const sourceKind = entry.item.source.kind

    if (!supportedSkillSources.includes(sourceKind) && !supportedSkillSources.includes(entry.item.name))
      reasons.push(`skill_source_not_supported:${sourceKind}`)
  }

  const supportedProviderAuthRefs = capabilities.providerAuthRefs ?? []

  for (const entry of input.agentEnvironment.providerAuthRefs) {
    if (entry.item.policy !== 'required') continue
    const key = providerAuthRefKey(entry.item)

    if (!supportedProviderAuthRefs.includes(key)) reasons.push(`provider_auth_ref_not_supported:${key}`)
  }

  for (const providerType of requiredSecretProviderTypes(input.agentEnvironment)) {
    if (!capabilities.secretProviderTypes.includes(providerType))
      reasons.push(`secret_provider_not_supported:${providerType}`)
  }

  if (requiresBun(input.agentEnvironment) && !capabilities.bun.available) reasons.push('bun_not_available')

  return {
    runnerId: input.runner.id,
    match: reasons.length === 0,
    reasons,
    evaluatedAt: now.toISOString()
  }
}

/** Whether a Runner takes program agent Steps; a shared Runner that cannot sandbox advertises no `agent` step kind. */
export const runnerTakesAgentSteps = (capabilities: RunnerCapabilities) =>
  (capabilities.runs?.stepKinds ?? ['agent']).includes('agent')

/** Whether a Runner takes `capture` Steps, which run a branch's code on its host; a shared Runner never does. */
export const runnerTakesCaptures = (runner: {
  readonly personal: boolean
  readonly capabilities: Pick<RunnerCapabilities, 'surfaces' | 'capture'>
}) => runner.personal && runner.capabilities.surfaces === true && runner.capabilities.capture === true

export function matchRunnerToLoopStep(input: {
  readonly runner: Runner
  readonly loopStep: LoopStepValue
  readonly now: Date
  readonly staleAfterSeconds?: number
  /** The Team's delivery mode; unstated, a person decides each approval, merge and release. */
  readonly delivery?: DeliveryMode
  /** A person has decided this Step's gated provider actions, so a gated Team lets the Runner take them. */
  readonly decidedByPerson?: boolean
}): RunnerLoopStepMatch {
  const { now } = input
  const staleAfterSeconds = input.staleAfterSeconds ?? DefaultRunnerHeartbeatStaleAfterSeconds
  const reasons: string[] = []
  const capabilities = input.runner.capabilities
  const runs = capabilities.runs

  if (input.runner.status !== 'active') addReason(reasons, 'runner_not_active')

  if (isHeartbeatStale(input.runner.lastHeartbeatAt, now, staleAfterSeconds))
    addReason(reasons, 'runner_heartbeat_stale')

  if (runs?.supported !== true) {
    addReason(reasons, 'loop_execution_not_supported')
  } else {
    const stepKind: string = input.loopStep.implementation.kind

    if (!RuntimeType.isOneOf(runs.stepKinds, stepKind)) addReason(reasons, `loop_step_kind_not_supported:${stepKind}`)

    if (input.loopStep.implementation.kind === 'agent')
      addLoopAgentRuntimeCapabilityReasons(reasons, capabilities, input.loopStep.implementation)

    const postures = deliveryProviderActions(
      runs.providerActions,
      input.decidedByPerson === true ? 'auto' : (input.delivery ?? 'gated')
    )

    for (const providerAction of requiredProviderActions(input.loopStep)) {
      const posture = postures[providerAction]

      if (posture === 'gated') addReason(reasons, `provider_action_gated:${providerActionReason(providerAction)}`)
      else if (posture !== 'allowed')
        addReason(reasons, `provider_action_not_allowed:${providerActionReason(providerAction)}`)
    }
  }

  addLoopResourceLimitReasons(reasons, capabilities.resourceLimits, input.loopStep)

  return {
    runnerId: input.runner.id,
    match: reasons.length === 0,
    reasons,
    evaluatedAt: now.toISOString()
  }
}

function buildRunnerFlightDeckDiagnostics(input: {
  readonly runner: Runner
  readonly replicas: readonly RunnerReplica[]
  readonly workUnits: readonly RunnerStepAttemptDiagnostic[]
  readonly now: Date
  readonly staleAfterSeconds?: number
}): RunnerFlightDeckRunnerDiagnostics {
  const { now } = input
  const staleAfterSeconds = input.staleAfterSeconds ?? DefaultRunnerHeartbeatStaleAfterSeconds
  const rawBlockers = runnerBlockers(input.runner, input.replicas, now, staleAfterSeconds)

  const runnerWorkUnits = input.workUnits.filter(workUnit => {
    if (workUnit.lease.leaseOwnerId === input.runner.id) return true

    return (
      workUnit.lease.runnerReplicaId !== undefined &&
      input.replicas.some(replica => replica.id === workUnit.lease.runnerReplicaId)
    )
  })

  const firstWorkUnit = runnerWorkUnits[0]

  const warmCacheHits = runnerWorkUnits.reduce(
    (total, workUnit) => total + (workUnit.warmStart?.cacheHits.length ?? 0),
    0
  )

  const warmCacheMisses = runnerWorkUnits.reduce(
    (total, workUnit) => total + (workUnit.warmStart?.cacheMisses.length ?? 0),
    0
  )

  const environmentBlockers = ['canonical_environment_snapshot_unavailable']

  if (firstWorkUnit === undefined) environmentBlockers.push('environment_projection_unavailable')

  const trustBlockers = [
    'signed_preflight_evidence_unavailable',
    'runner_enrollment_evidence_unavailable',
    'artifact_attestation_evidence_unavailable'
  ]

  const readinessReasons = uniqueReasons([...rawBlockers, ...trustBlockers])

  const claimabilityReasons = uniqueReasons([
    ...rawBlockers,
    'signed_preflight_acceptance_required',
    'quota_evidence_unknown',
    'cleanup_evidence_unknown'
  ])

  const backend = firstWorkUnit?.sandbox.sandboxBackend
  let sandboxPosture: RunnerFlightDeckEnvironment['sandboxPosture'] = 'unknown'

  if (backend === 'host') sandboxPosture = 'trusted'
  let cacheStatus: RunnerFlightDeckEnvironment['cacheStatus'] = 'unknown'

  if (warmCacheHits > 0 && warmCacheMisses === 0) cacheStatus = 'hit'
  else if (warmCacheMisses > 0) cacheStatus = 'miss'

  const environment: RunnerFlightDeckEnvironment = {
    status: 'unknown',
    ...(firstWorkUnit?.materialization.sourceMode === undefined
      ? undefined
      : { sourceMode: firstWorkUnit.materialization.sourceMode }),
    ...(backend === undefined ? undefined : { sandboxBackend: backend }),
    ...(firstWorkUnit?.environmentHashes?.developmentEnvironmentHash === undefined
      ? undefined
      : { developmentEnvironmentHash: firstWorkUnit.environmentHashes.developmentEnvironmentHash }),
    ...(firstWorkUnit?.environmentHashes?.agentEnvironmentHash === undefined
      ? undefined
      : { agentEnvironmentHash: firstWorkUnit.environmentHashes.agentEnvironmentHash }),
    ...(firstWorkUnit?.environmentHashes?.sandboxPolicyHash === undefined
      ? undefined
      : { sandboxPolicyHash: firstWorkUnit.environmentHashes.sandboxPolicyHash }),
    sandboxPosture,
    cacheStatus,
    warmCacheHits,
    warmCacheMisses,
    blockers: environmentBlockers
  }

  return {
    readiness: {
      status: 'blocked',
      reasons: readinessReasons,
      nextActions: ['Obtain a fresh signed profile, artifact, and preflight acceptance before claiming work.']
    },
    claimability: {
      status: 'not_claimable',
      reasons: claimabilityReasons,
      nextActions: ['Resolve trust, quota, cleanup, and lease blockers; then re-run preflight.']
    },
    trust: {
      status: 'unknown',
      enrollment: 'unknown',
      preflight: 'unknown',
      blockers: trustBlockers
    },
    environment,
    quota: {
      status: 'unknown',
      freshness: 'unknown',
      evidenceGrade: 'none',
      reason: 'No authoritative provider quota observation is attached to this runner.',
      blockers: ['quota_evidence_unknown']
    },
    cleanup: {
      status: 'unknown',
      knownResourceClasses: 0,
      unknownResourceClasses: 1,
      blockers: ['cleanup_evidence_unknown']
    },
    lifecycle: {
      enrollment: 'unknown',
      rotation: 'unknown',
      revocation: 'unknown',
      update: 'blocked',
      rollback: 'blocked',
      actions: [
        { kind: 'drain', allowed: false, reason: 'Signed lifecycle control authority is unavailable.' },
        { kind: 'rotate', allowed: false, reason: 'Enrollment evidence is unavailable for key rotation.' },
        { kind: 'revoke', allowed: false, reason: 'Control-plane revocation capability is unavailable.' },
        { kind: 'update', allowed: false, reason: 'No certified replacement artifact is available.' },
        { kind: 'rollback', allowed: false, reason: 'No exact certified rollback target is available.' }
      ]
    }
  }
}

function flightDeckTimestampSeconds(value: string | undefined, now: Date): number | undefined {
  if (value === undefined) return undefined
  const timestamp = Date.parse(value)

  if (!Number.isFinite(timestamp)) return undefined

  return Math.max(0, Math.floor((now.getTime() - timestamp) / 1_000))
}

function flightDeckElapsedSeconds(workUnit: RunnerStepAttemptDiagnostic, now: Date): number | undefined {
  const createdAt = Date.parse(workUnit.createdAt)
  const updatedAt = Date.parse(workUnit.updatedAt)

  if (!Number.isFinite(createdAt)) return undefined
  const active = workUnit.status === 'claimed' || workUnit.status === 'running'
  const end = active || !Number.isFinite(updatedAt) ? now.getTime() : updatedAt

  return Math.max(0, Math.floor((end - createdAt) / 1_000))
}

function flightDeckParticipant(workUnit: RunnerStepAttemptDiagnostic): string | undefined {
  return workUnit.environment?.harness ?? workUnit.materialization.packageName ?? workUnit.sandbox.sandboxBackend
}

function flightDeckCachePhase(workUnit: RunnerStepAttemptDiagnostic): RunnerFlightDeckCachePhase {
  if ((workUnit.caches?.length ?? 0) === 0 && workUnit.warmStart === undefined) return 'not_required'

  if (workUnit.warmStart === undefined) return 'unknown'
  const hits = workUnit.warmStart.cacheHits.length
  const misses = workUnit.warmStart.cacheMisses.length

  if (hits > 0 && misses > 0) return 'mixed'

  if (hits > 0) return 'hit'

  if (misses > 0) return 'miss'

  return 'unknown'
}

function flightDeckCommandPhase(workUnit: RunnerStepAttemptDiagnostic): RunnerFlightDeckCommandPhase {
  if (workUnit.status === 'pending') return 'queued'

  if (workUnit.status === 'claimed') return 'preparation'

  if (workUnit.status === 'blocked') return 'blocked'

  if (workUnit.status === 'completed') return 'completed'

  if (workUnit.status === 'failed') return 'failed'

  if (workUnit.status === 'canceled') return 'canceled'

  if (workUnit.status === 'expired') return 'expired'

  if (workUnit.status !== 'running') return 'unknown'

  const stepKey = workUnit.stepKey.toLowerCase()

  if (stepKey.includes('review') && !stepKey.includes('preview')) return 'review'

  if (stepKey.includes('deliver') || stepKey.includes('ship')) return 'delivery'

  if (stepKey.includes('verif') || stepKey.includes('test')) return 'verification'

  if (stepKey.includes('prepare') || stepKey.includes('setup')) return 'preparation'

  return 'harness_execution'
}

function flightDeckEvidenceId(value: string): string {
  if (
    value.length > 240 ||
    !/^[A-Za-z0-9._:@-]+$/u.test(value) ||
    /\b(?:raw|log|source|diff|secret|token|password|credential|authorization|transcript|stdout|stderr|path|url|uri)\b/iu.test(
      value
    )
  )
    return 'redacted'

  return value
}

function flightDeckEvidenceRefs(workUnit: RunnerStepAttemptDiagnostic): RunnerFlightDeckEvidenceRef[] {
  const refs: RunnerFlightDeckEvidenceRef[] = [
    { kind: 'work_unit', id: flightDeckEvidenceId(workUnit.id) },
    { kind: 'run', id: flightDeckEvidenceId(workUnit.runId) }
  ]

  if (workUnit.lease.runnerReplicaId !== undefined)
    refs.push({ kind: 'runner_replica', id: flightDeckEvidenceId(workUnit.lease.runnerReplicaId) })

  return refs
}

export function buildRunnerFlightDeck(input: {
  readonly runners: readonly ProjectedRunner[]
  readonly replicas: readonly RunnerReplica[]
  readonly workUnits: readonly RunnerStepAttemptDiagnostic[]
  readonly matchReasons?: Readonly<Record<string, readonly string[]>>
  readonly diagnostics?: Readonly<Record<string, RunnerFlightDeckRunnerDiagnostics>>
  readonly now: Date
  readonly staleAfterSeconds?: number
  readonly runnerLimit?: number
  readonly hasMoreRunners?: boolean
}): RunnerFlightDeck {
  const { now } = input
  const staleAfterSeconds = input.staleAfterSeconds ?? DefaultRunnerHeartbeatStaleAfterSeconds
  const replicasByRunner = new Map<string, RunnerReplica[]>()
  const workUnitsByReplica = new Map<string, RunnerStepAttemptDiagnostic[]>()

  for (const replica of input.replicas) {
    const replicas = replicasByRunner.get(replica.runnerId) ?? []
    replicas.push(replica)
    replicasByRunner.set(replica.runnerId, replicas)
  }

  for (const workUnit of input.workUnits) {
    const replicaId = workUnit.lease.runnerReplicaId

    if (replicaId === undefined) continue
    const workUnits = workUnitsByReplica.get(replicaId) ?? []
    workUnits.push(workUnit)
    workUnitsByReplica.set(replicaId, workUnits)
  }

  const runnerSummaries = input.runners.map((runner): RunnerFlightDeckRunnerSummary => {
    const replicas = replicasByRunner.get(runner.id) ?? []

    const replicaSummaries = replicas.map((replica): RunnerFlightDeckReplicaSummary => {
      const heartbeatAge = heartbeatAgeSeconds(replica.lastHeartbeatAt, now)
      const trackedWorkUnits = workUnitsByReplica.get(replica.id)

      const activeWorkUnits =
        trackedWorkUnits === undefined
          ? replica.status === 'active' && !isHeartbeatStale(replica.lastHeartbeatAt, now, staleAfterSeconds)
            ? (replica.telemetry.activeWorkUnits ?? 0)
            : 0
          : trackedWorkUnits.filter(workUnit => isActiveWorkUnit(workUnit, now)).length

      return {
        replicaId: replica.id,
        name: replica.name,
        status: replica.status,
        healthStatus: replica.healthStatus,
        drainState: replica.drainState,
        ...(heartbeatAge === undefined ? undefined : { heartbeatAgeSeconds: heartbeatAge }),
        activeWorkUnits,
        ...(replicaSlots(replica.capacity) === 0 ? undefined : { capacitySlots: replicaSlots(replica.capacity) }),
        cacheHints: replica.cacheHints.length,
        ...(replica.telemetry.cacheHitRate === undefined
          ? undefined
          : { cacheHitRate: replica.telemetry.cacheHitRate }),
        ...(replica.placement === undefined ? undefined : { placement: replica.placement })
      }
    })

    const activeWorkUnits = replicaSummaries.reduce((total, replica) => total + replica.activeWorkUnits, 0)
    const blockers = runnerBlockers(runner, replicas, now, staleAfterSeconds)

    const diagnostics =
      input.diagnostics?.[runner.id] ??
      buildRunnerFlightDeckDiagnostics({
        runner,
        replicas,
        workUnits: input.workUnits,
        now,
        staleAfterSeconds
      })

    const heartbeatAge = heartbeatAgeSeconds(runner.lastHeartbeatAt, now)

    return {
      runnerId: runner.id,
      name: runner.name,
      status: runner.status,
      state: runner.state,
      projectedStatus: runner.projectedStatus,
      ...(heartbeatAge === undefined ? undefined : { heartbeatAgeSeconds: heartbeatAge }),
      replicaCount: replicas.length,
      acceptingReplicas: replicas.filter(
        replica =>
          replica.status === 'active' &&
          replica.healthStatus === 'healthy' &&
          replica.drainState === 'accepting' &&
          !isHeartbeatStale(replica.lastHeartbeatAt, now, staleAfterSeconds)
      ).length,
      activeWorkUnits,
      labels: [...runner.labels],
      harnesses: [...runner.capabilities.harnesses],
      sandboxBackends: [...runner.capabilities.sandboxBackends],
      blockers,
      diagnostics,
      replicas: replicaSummaries
    }
  })

  const workUnitSummaries = input.workUnits.map((workUnit): RunnerFlightDeckWorkUnitSummary => {
    const heartbeatAge = heartbeatAgeSeconds(workUnit.lease.lastHeartbeatAt, now)
    const queueAge = flightDeckTimestampSeconds(workUnit.createdAt, now)
    const elapsed = flightDeckElapsedSeconds(workUnit, now)
    const blockers = [...(input.matchReasons?.[workUnit.id] ?? [])]

    if (workUnit.status === 'blocked' && blockers.length === 0) blockers.push('work_unit_blocked')
    const participant = flightDeckParticipant(workUnit)
    const currentBlocker = blockers[0]

    return {
      workUnitId: workUnit.id,
      runId: workUnit.runId,
      stepKey: workUnit.stepKey,
      attempt: workUnit.attempt,
      status: workUnit.status,
      ...(workUnit.lease.runnerReplicaId === undefined
        ? undefined
        : { runnerReplicaId: workUnit.lease.runnerReplicaId }),
      fencePresent: workUnit.lease.fencingToken !== undefined,
      ...(workUnit.lease.leaseExpiresAt === undefined ? undefined : { leaseExpiresAt: workUnit.lease.leaseExpiresAt }),
      ...(heartbeatAge === undefined ? undefined : { heartbeatAgeSeconds: heartbeatAge }),
      ...(queueAge === undefined ? undefined : { queueAgeSeconds: queueAge }),
      ...(elapsed === undefined ? undefined : { elapsedSeconds: elapsed }),
      ...(participant === undefined ? undefined : { participant }),
      ...(workUnit.environment?.harness === undefined ? undefined : { harness: workUnit.environment.harness }),
      ...(workUnit.sandbox.sandboxBackend === undefined
        ? undefined
        : { sandboxBackend: workUnit.sandbox.sandboxBackend }),
      ...(workUnit.warmStart?.strategy === undefined ? undefined : { cacheStrategy: workUnit.warmStart.strategy }),
      cachePhase: flightDeckCachePhase(workUnit),
      commandPhase: flightDeckCommandPhase(workUnit),
      ...(currentBlocker === undefined ? undefined : { currentBlocker }),
      evidenceRefs: flightDeckEvidenceRefs(workUnit),
      warmCacheHits: workUnit.warmStart?.cacheHits.length ?? 0,
      warmCacheMisses: workUnit.warmStart?.cacheMisses.length ?? 0,
      materializationSourceMode: workUnit.materialization.sourceMode,
      blockers
    }
  })

  const diagnostics = runnerSummaries.map(runner => runner.diagnostics)

  const notClaimableRunnerCount = diagnostics.filter(
    diagnostic => diagnostic?.claimability.status !== 'claimable'
  ).length

  const unknownQuotaRunnerCount = diagnostics.filter(diagnostic => diagnostic?.quota.status === 'unknown').length
  const unknownCleanupRunnerCount = diagnostics.filter(diagnostic => diagnostic?.cleanup.status === 'unknown').length

  return {
    generatedAt: now.toISOString(),
    staleAfterSeconds,
    coverage: {
      runnerLimit: input.runnerLimit ?? 100,
      returnedRunners: input.runners.length,
      hasMore: input.hasMoreRunners ?? false,
      isComplete: !(input.hasMoreRunners ?? false)
    },
    metrics: {
      runnerCount: input.runners.length,
      replicaCount: input.replicas.length,
      acceptingReplicaCount: runnerSummaries.reduce((total, runner) => total + runner.acceptingReplicas, 0),
      activeWorkUnitCount: input.workUnits.filter(workUnit => isActiveWorkUnit(workUnit, now)).length,
      blockedWorkUnitCount: input.workUnits.filter(workUnit => workUnit.status === 'blocked').length,
      failedWorkUnitCount: input.workUnits.filter(workUnit => workUnit.status === 'failed').length,
      warmCacheHits: input.workUnits.reduce(
        (total, workUnit) => total + (workUnit.warmStart?.cacheHits.length ?? 0),
        0
      ),
      warmCacheMisses: input.workUnits.reduce(
        (total, workUnit) => total + (workUnit.warmStart?.cacheMisses.length ?? 0),
        0
      ),
      staleReplicaCount: input.replicas.filter(
        replica => replica.status !== 'stopped' && isHeartbeatStale(replica.lastHeartbeatAt, now, staleAfterSeconds)
      ).length,
      notClaimableRunnerCount,
      unknownQuotaRunnerCount,
      unknownCleanupRunnerCount
    },
    runners: runnerSummaries,
    workUnits: workUnitSummaries
  }
}

type LoopProviderAction = keyof RunnerProviderActionPostures

/** The actions full auto takes with nobody asked, and a gated Team leaves to a person. */
const deliveryDecidedProviderActions: ReadonlySet<LoopProviderAction> = new Set(['approve', 'merge', 'release'])

/** A provider action's posture for a Team: `gated` is one the Runner may take, but only once a person decides. */
export type RunnerProviderActionPosture = RunnerLoopProviderActionPosture | 'gated'

export type RunnerProviderActionPostures = {
  readonly comment: RunnerProviderActionPosture
  readonly requestChanges: RunnerProviderActionPosture
  readonly approve: RunnerProviderActionPosture
  readonly merge: RunnerProviderActionPosture
  readonly release: RunnerProviderActionPosture
}

/** What a Runner's provider actions come to under a Team's delivery mode. */
export function deliveryProviderActions(
  providerActions: RunnerLoopProviderActionsCapability,
  delivery: DeliveryMode
): RunnerProviderActionPostures {
  const reported = { ...providerActions, release: providerActions.release ?? 'disabled' }

  const posture = (action: LoopProviderAction): RunnerProviderActionPosture =>
    reported[action] === 'allowed' && delivery === 'gated' && deliveryDecidedProviderActions.has(action)
      ? 'gated'
      : reported[action]

  return {
    comment: posture('comment'),
    requestChanges: posture('requestChanges'),
    approve: posture('approve'),
    merge: posture('merge'),
    release: posture('release')
  }
}

function addReason(reasons: string[], reason: string) {
  if (!reasons.includes(reason)) reasons.push(reason)
}

function addLoopAgentRuntimeCapabilityReasons(
  reasons: string[],
  capabilities: RunnerCapabilities,
  implementation: LoopAgentStepImplementation
) {
  const runs = capabilities.runs

  if (runs?.supported !== true) addReason(reasons, 'loop_execution_not_supported')
  // 'required' selectors are hard constraints the runner must advertise; a
  // 'preferred' selector may fall back to the runner's default implementation.
  // Both use the same capability lists the runtime selection freezes against.
  const harness = implementation.harness

  if (harness !== undefined && harness.kind === 'required' && !capabilities.harnesses.includes(harness.implementation))
    addReason(reasons, `harness_not_supported:${harness.implementation}`)
  const sandbox = implementation.sandbox

  if (
    sandbox !== undefined &&
    sandbox.kind === 'required' &&
    !capabilities.sandboxBackends.includes(sandbox.implementation)
  )
    addReason(reasons, `sandbox_backend_not_supported:${sandbox.implementation}`)

  for (const extension of implementation.extensions ?? []) {
    if (extension.policy === 'required' && !capabilities.nativeExtensions?.includes(nativeExtensionIdentity(extension)))
      addReason(reasons, `native_extension_not_supported:${nativeExtensionIdentity(extension)}`)
  }
}

function uniqueReasons(reasons: readonly string[]) {
  return [...new Set(reasons)]
}

function requiredProviderActions(step: LoopStepValue): readonly LoopProviderAction[] {
  const actions = new Set<LoopProviderAction>()

  if (step.implementation.kind === 'built_in_action')
    addProviderActionForBuiltInAction(actions, step.implementation.action)

  for (const grant of step.allowedCapabilities) addProviderActionForCapability(actions, grant.capability)

  return [...actions]
}

function addProviderActionForBuiltInAction(actions: Set<LoopProviderAction>, action: string) {
  switch (action) {
    case 'write_provider_comment':
      actions.add('comment')

      return
    case 'request_provider_changes':
      actions.add('requestChanges')

      return
    case 'approve_provider_change_request':
      actions.add('approve')

      return
    case 'merge_provider_change_request':
      actions.add('merge')

      return
    default:
      return
  }
}

function addProviderActionForCapability(actions: Set<LoopProviderAction>, capability: string) {
  switch (capability) {
    case 'write_provider_comment':
      actions.add('comment')

      return
    case 'request_provider_changes':
      actions.add('requestChanges')

      return
    case 'approve_provider_change_request':
      actions.add('approve')

      return
    case 'merge_provider_change_request':
      actions.add('merge')

      return
    default:
      return
  }
}

function providerActionReason(action: LoopProviderAction) {
  return action === 'requestChanges' ? 'request_changes' : action
}

function addLoopResourceLimitReasons(reasons: string[], limits: RunnerResourceLimits | undefined, step: LoopStepValue) {
  const maxRunSeconds = limits?.maxRunSeconds

  if (maxRunSeconds === undefined) return

  if (exceedsLimit(step.timeoutPolicy.timeoutSeconds, maxRunSeconds))
    addReason(reasons, 'resource_limit_exceeded:maxRunSeconds')
}

function exceedsLimit(value: number | undefined, limit: number) {
  return value !== undefined && value > limit
}

/** Needs attention while any Runner Problem is open, online or not; otherwise online, or offline since its last heartbeat. */
export function runnerState(
  runner: { readonly lastHeartbeatAt?: string; readonly problems: readonly RunnerProblem[] },
  now: Date,
  staleAfterSeconds = DefaultRunnerHeartbeatStaleAfterSeconds
): RunnerState {
  const online = !isHeartbeatStale(runner.lastHeartbeatAt, now, staleAfterSeconds)

  if (runner.problems.length > 0) return { kind: 'needs_attention', problems: runner.problems, online }

  if (online) return { kind: 'online' }

  return runner.lastHeartbeatAt === undefined ? { kind: 'offline' } : { kind: 'offline', since: runner.lastHeartbeatAt }
}

/**
 * The update a Runner is due, when its control plane serves a release on the Runner's channel newer than its version:
 * `automatic` is signalled to it, `manual` waits for a person's "Update now", and a `container` Runner is never updated
 * in place. On `stable` a release candidate is never due, and a dev build never is on either channel.
 */
export function runnerUpdate(
  runner: Pick<Runner, 'version' | 'latestVersion' | 'container' | 'automaticUpdates'> &
    Partial<Pick<Runner, 'releaseChannel'>>
):
  | {
      readonly from: string
      readonly version: string
      readonly how: 'automatic' | 'manual' | 'container'
    }
  | undefined {
  const { version, latestVersion } = runner

  if (
    version === undefined ||
    latestVersion === undefined ||
    !releaseChannelOffers(runner.releaseChannel ?? DefaultReleaseChannel, latestVersion) ||
    !newerKitmanVersion(latestVersion, version)
  )
    return undefined

  if (runner.container) return { from: version, version: latestVersion, how: 'container' }

  return { from: version, version: latestVersion, how: runner.automaticUpdates ? 'automatic' : 'manual' }
}

/** `host` is the status of the host the Runner's credential was provisioned on; none until it is provisioned. */
export function runnerCredentialStatus(credential: {
  readonly identity: string
  readonly host?: string
}): RunnerCredentialStatus {
  if (credential.host === undefined) return 'never_provisioned'

  return credential.identity === 'revoked' || credential.host === 'revoked' ? 'revoked' : 'active'
}

/** No heartbeat within `staleAfterSeconds`, or none ever: the Runner or replica is offline. */
export function isHeartbeatStale(lastHeartbeatAt: string | undefined, now: Date, staleAfterSeconds: number) {
  if (lastHeartbeatAt === undefined) return true
  const heartbeatAt = new Date(lastHeartbeatAt)

  if (Number.isNaN(heartbeatAt.getTime())) return true

  return now.getTime() - heartbeatAt.getTime() > staleAfterSeconds * 1000
}

function runnerBlockers(runner: Runner, replicas: readonly RunnerReplica[], now: Date, staleAfterSeconds: number) {
  const blockers: string[] = []

  if (runner.status !== 'active') addReason(blockers, 'runner_not_active')

  if (isHeartbeatStale(runner.lastHeartbeatAt, now, staleAfterSeconds)) addReason(blockers, 'runner_heartbeat_stale')

  if (replicas.length === 0) addReason(blockers, 'runner_has_no_replicas')

  if (replicas.length > 0 && replicas.every(replica => replica.drainState !== 'accepting'))
    addReason(blockers, 'runner_replicas_not_accepting')

  if (
    replicas.length > 0 &&
    replicas.every(replica => isHeartbeatStale(replica.lastHeartbeatAt, now, staleAfterSeconds))
  )
    addReason(blockers, 'runner_replicas_heartbeat_stale')

  return blockers
}

function isActiveWorkUnit(workUnit: Pick<RunnerStepAttemptDiagnostic, 'status' | 'lease'>, now: Date) {
  if (workUnit.status === 'running') return true

  if (workUnit.status !== 'claimed' || workUnit.lease.leaseExpiresAt === undefined) return false

  return Date.parse(workUnit.lease.leaseExpiresAt) > now.getTime()
}

function heartbeatAgeSeconds(lastHeartbeatAt: string | undefined, now: Date) {
  if (lastHeartbeatAt === undefined) return undefined
  const heartbeatAt = new Date(lastHeartbeatAt)

  if (Number.isNaN(heartbeatAt.getTime())) return undefined

  return Math.max(0, Math.floor((now.getTime() - heartbeatAt.getTime()) / 1000))
}

function requiresConfigWriter(environment: AgentEnvironmentValue) {
  return (
    environment.skills.some(entry => entry.item.policy === 'required') ||
    environment.plugins.some(entry => entry.item.policy === 'required') ||
    environment.mcpServers.some(entry => entry.item.policy === 'required') ||
    environment.harnessSettings.some(entry => entry.item.policy === 'required')
  )
}

function providerAuthRefKey(ref: AgentEnvironmentValue['providerAuthRefs'][number]['item']) {
  if (ref.kind === 'local_env') return `${ref.provider}:local_env:${ref.envName}`

  if (ref.kind === 'runner_secret') return `${ref.provider}:runner_secret:${ref.runnerSecretName}`

  if (ref.kind === 'managed_oauth') return `${ref.provider}:managed_oauth:${ref.grantId ?? 'managed'}`

  return `${ref.provider}:existing_harness_login:${ref.accountHint ?? 'default'}`
}

function requiredSecretProviderTypes(environment: AgentEnvironmentValue) {
  const required = new Set<RunnerSecretProviderType>()

  for (const entry of environment.providerAuthRefs) {
    if (entry.item.policy !== 'required') continue

    if (entry.item.kind === 'local_env') required.add('env')
  }

  for (const entry of environment.runnerSecretRefs) {
    if (entry.item.policy !== 'required') continue
    required.add(entry.item.source.kind)
  }

  return required
}

function requiresBun(environment: AgentEnvironmentValue) {
  return environment.runtimeConstraints.some(
    entry =>
      entry.item.policy === 'required' &&
      (entry.item.key === 'bun' || entry.item.key === 'bun.available') &&
      entry.item.value === true
  )
}

function findForbiddenRunnerValuePath<ValueType>(value: ValueType, path: readonly string[]): string | undefined {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = findForbiddenRunnerValuePath(item, [...path, String(index)])

      if (found !== undefined) return found
    }

    return undefined
  }

  if (!RuntimeType.isObject(value) || value === null) return forbiddenStringPath(value, path)

  for (const key of Object.keys(value)) {
    const nextPath = [...path, key]

    if (isForbiddenSecretKey(key) || isForbiddenLocalPathKey(key)) return nextPath.join('.')
    const found = findForbiddenRunnerValuePath(Object.getOwnPropertyDescriptor(value, key)?.value, nextPath)

    if (found !== undefined) return found
  }

  return undefined
}

function forbiddenStringPath<ValueType>(value: ValueType, path: readonly string[]) {
  if (!RuntimeType.isString(value)) return undefined
  const key = path[path.length - 1] ?? ''

  if (isSecretValueKey(key) && /secret|token|password|private|sk-[A-Za-z0-9_-]{8,}/i.test(value)) return path.join('.')

  if (
    /sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]+|\bBearer\s+[A-Za-z0-9._~+/=-]+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(
      value
    )
  )
    return path.join('.')

  if (isUnsafeHostPath(value)) return path.join('.')

  return undefined
}

function isUnsafeHostPath(value: string) {
  return /^(?:\/|~[\\/]|[A-Za-z]:[\\/]|\.\.?[\\/]|file:\/\/)/i.test(value)
}

function isForbiddenSecretKey(key: string) {
  return /^(password|token|privateKey|secretValue|apiKey|accessKey|credentialValue)$/i.test(key)
}

function isSecretValueKey(key: string) {
  return /^(value|secretValue)$/i.test(key)
}

function isForbiddenLocalPathKey(key: string) {
  return /^(path|localPath|checkoutPath|filePath|directory|dir)$/i.test(key)
}
