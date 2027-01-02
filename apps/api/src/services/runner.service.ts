import { guard } from '@kitman/core/schema'
import { decodeJsonStringOption, encodeJsonStringSync, storableText } from '@kitman/core/json'
import { compactVerify, decodeJwt, importJWK, type JWTPayload } from 'jose'
import * as Clock from 'effect/Clock'
import * as Config from 'effect/Config'
import * as Option from 'effect/Option'
import { currentDate, toDate } from '@kitman/core/time'
import { RunnerRpcProtocolVersion } from '@kitman/live/rpc/runner'
import { kitSecretNames, SetupArchive } from '@kitman/core/kit-setup'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { LessonProposed } from '@kitman-sh/sdk/program'
import type { RecordedWriteBack, WriteBackItem } from '@kitman/core/decision'
import type { JsonObject } from '@kitman/core/runtime-type'
import {
  claimCapabilities,
  RunnerCapabilitiesUpdate as RunnerCapabilitiesUpdateSchema,
  DefaultRunnerHeartbeatStaleAfterSeconds,
  isHeartbeatStale,
  isHostPressureProblem,
  MaxEmbedderDimensions,
  EmbeddingClaimInput,
  EmbeddingCompleteInput,
  type EmbeddingClaimResult,
  type EmbeddingCompleteResult,
  mergeContainersOutsideSlice,
  projectRunnerStatus,
  resolvedRunnerProblems,
  summarizeRunners,
  type ProjectedRunner,
  type RunnerProjectedStatus,
  type RunnerSummary,
  type HeldVerification,
  type RefusedPush,
  type RunnerAppliedSettings,
  type StoredRunnerAppliedSettings,
  DetectedHarnessIds,
  runnerCredentialStatus,
  runnerState,
  runnerUpdate,
  DefaultReleaseChannel,
  type ReleaseChannel,
  type RunnerCredentialStatus,
  type RunnerProblem,
  type RunnerProblemReport,
  runnerOwnershipFromStorage,
  servesSelectedTeams,
  RunnerOwnership as RunnerOwnershipSchema,
  RunnerTeamGrantCreate as RunnerTeamGrantCreateSchema,
  RunnerDefaultHarnessInput as RunnerDefaultHarnessInputSchema,
  RunnerLoginHarnesses,
  RunnerLoginInput as RunnerLoginInputSchema,
  sharedRunnerLoginRefusal,
  RunnerRescope as RunnerRescopeSchema,
  RunnerUpdate as RunnerUpdateSchema,
  RunnerSettingsUpdate as RunnerSettingsUpdateSchema,
  defaultRunnerSettings,
  runnerBeforeSetting,
  runnerBeforeRoom,
  runnerBeforeVm,
  runnerSettingChanges,
  sameRunnerSetting,
  withoutMeasuredRoom,
  replicaSlots,
  runnerCapacitySlots,
  copyRunnerSetting,
  RunnerSettingNames,
  RunnerSettingChange as RunnerSettingChangeSchema,
  type RunnerSettingsDraft,
  type RunnerSettings,
  type RunnerSettingsUpdate,
  type RunnerSettingsHistory,
  type RunnerEnvironments,
  type RunnerEnvironmentsQuery,
  type RunnerRoom,
  type RunnerRoomQuery,
  type RunnerSizes,
  type ReportedEnvironmentEnd,
  type ReportedUnclaimedEnvironment,
  type UnclaimedEnvironments,
  type ReportedSize,
  type RunnerSettingChange,
  environmentWorkOf,
  vmLoginsOf,
  type WorkSize,
  type WorkToExpect,
  type WorkUnit,
  RunnerCredentialProvisionInput as RunnerCredentialProvisionInputSchema,
  RunnerEnvironmentMatchInput as RunnerEnvironmentMatchInputSchema,
  RunnerFlightDeckInput as RunnerFlightDeckInputSchema,
  RunnerHeartbeatInput as RunnerHeartbeatInputSchema,
  RunnerControlCommandListInput as RunnerControlCommandListInputSchema,
  WorkUnitClaimInput as WorkUnitClaimInputSchema,
  WorkUnitCompletion as WorkUnitCompletionSchema,
  WorkUnitHeartbeatInput as WorkUnitHeartbeatInputSchema,
  WorkUnitReleaseInput as WorkUnitReleaseInputSchema,
  RunnerReplicaCreate as RunnerReplicaCreateSchema,
  RunnerReplicaHeartbeatInput as RunnerReplicaHeartbeatInputSchema,
  createId,
  defaultRunnerCapabilities,
  PersonalDevelopmentProfile,
  PersonalDevelopmentProfileName,
  canonicalJson,
  buildRunnerFlightDeck,
  findForbiddenRunnerCapabilitiesPath,
  matchRunnerReplicaForWork,
  matchRunnerToAgentEnvironment,
  redactCredentials,
  redactDurableSurface,
  type ForgeAccessPurpose,
  type FurtherRepository,
  type HeldRepository,
  type RegistryPushAccess,
  type HeldConstraints,
  type ProfileChecks,
  type ProfileConstraints,
  type ResolvedChecks,
  type ApprovedBaseline,
  type SurfaceDefinition,
  secretHostsMissing,
  type SurfacePrepareSecrets,
  type SurfaceRef,
  type Runner,
  type RunnerOwnership,
  type RunnerTeamGrant,
  type RunnerTeamGrantCreate,
  type RunnerTeamGrantDeleteResult,
  type RunnerTeamGrantList,
  type RunnerHarnessHoldClearResult,
  type RunnerEmbedderReport,
  type RunnerEmbedderStatusList,
  type RunnerHarnessHoldList,
  type RunnerLogin,
  type RunnerLoginHarness,
  type RunnerLoginInput,
  type RunnerLoginList,
  type RunnerLoginRemoveResult,
  RunnerWorkspaceAttachmentCreate as RunnerWorkspaceAttachmentCreateSchema,
  type RunnerWorkspaceAttachment,
  type RunnerWorkspaceAttachmentCreate,
  type RunnerWorkspaceAttachmentDeleteResult,
  type RunnerWorkspaceAttachmentList,
  type RunnerDefaultHarnessInput,
  type RunnerRescope,
  type RunnerUpdate,
  type RunnerUpdateRequested,
  type RunnerRemoveResult,
  type RunnerCapabilities,
  type RunnerVmWork,
  type RunnerControlCommandListInput,
  type ControlCommand,
  type ControlCommandList,
  type RunnerCapabilitiesUpdate,
  type RunnerCredentialProvisionInput,
  type RunnerCreate,
  type RunnerEnvironmentMatch,
  type RunnerActivityList,
  type RunProjectedStatus,
  type RunnerModelsList,
  type RunnerModelsQuery,
  type RunnerFlightDeck,
  type RunnerFlightDeckInput,
  type RunnerEnvironmentMatchInput,
  type RunnerHeartbeatInput,
  type RunnerReplica,
  type RunnerReplicaCreate,
  type RunnerReplicaHeartbeatInput,
  type RunnerReplicaList,
  type RunnerStepAttemptDiagnostic,
  type TranscriptAppendEntry,
  type WorkUnitClaimInput,
  type WorkUnitCompletion,
  type WorkUnitHeartbeatInput,
  type WorkUnitHeartbeatResult,
  type AskerReplyCreate,
  type Question,
  type QuestionMessage,
  type StepBrief,
  type StepCheckOutput,
  type StepRunFile,
  type StepSessionUpdate,
  type VisionRecordPage,
  type VisionRecordQuery,
  type StepFailedCheck,
  type StepOutputSubmissionResult,
  buildStepBriefFromLaunch,
  mintProgramCredential,
  mintStepCredential,
  programCredentialMatches,
  programStepContext,
  type AgentStepWorkUnit,
  type CaptureWorkUnit,
  type VerificationWorkUnit,
  type CommandWork,
  type WorkUnitReleaseInput,
  type WorkUnitClaimResult,
  type RunnerRegistrationResult,
  type StepAttempt,
  LiveEventTypes,
  type LiveEvent,
  type LiveEventPayload,
  projectPlatformsOf,
  runnerTakesAgentSteps,
  runnerTakesCaptures,
  deployCommandName,
  type RunnerServicesUpdate,
  type RunnerUpdateDrain,
  withPolicyBlock,
  type BlockedPolicies,
  type WorkUnitHold,
  type WorkUnitNetworkHosts,
  type NetworkHostRequest,
  type NetworkHostRequested
} from '@kitman/core'
import {
  auditEvents,
  runnerEmbedderReports,
  runnerHarnessHolds,
  workspaceEmbedderSpaces,
  runnerLogins,
  runnerTeamGrants,
  runnerWorkspaceAttachments,
  repoBindings,
  stepAttempts,
  workUnits,
  runnerReplicas,
  agentHosts,
  controlCommands,
  runners,
  agentCapabilityGrants,
  agents as betterAuthAgents,
  members as betterAuthMembers,
  organizations,
  teams,
  runs as runRecords,
  runVerifications,
  tasks,
  type ProgramStepLaunch
} from '@kitman/db'
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  not,
  notInArray,
  or,
  sql,
  type SQL
} from 'drizzle-orm'
import * as Cause from 'effect/Cause'
import * as Context from 'effect/Context'
import * as Deferred from 'effect/Deferred'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Equal from 'effect/Equal'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import type { ActorContext } from '../auth/actor-context'
import { errorStatus, isDeliberate } from '../error-status'
import { BadRequestError, ConflictError, ForbiddenError, InternalError, NotFoundError, toApiError } from '../http-error'
import { loggedFailure } from '../logged-failure'
import { invalidateAgentSessionCache } from '../plugins/actor'
import { Db } from '../infra/db'
import { inRunsBelow } from '@kitman/db/runs-below'
import { readableTeam, TeamReader } from '@kitman/db/team-reader'
import {
  humanUserIdForSelfJoin,
  requireTeamContentAccessForActor,
  WorkspaceAccessService,
  teamContent
} from './workspace-access.service'
import { LiveEventService, type LiveEventTransactionDb } from './live-event.service'
import { LiveEventFanoutService, type WorkSignalFanoutNotification } from './live-event-fanout.service'
import { strictLiveEvent } from './live-event-builder'
import { type AuditEventMetadata, recordAuditEvent } from './audit.service'
import { RunService } from './run.service'
import { ForgeContentAccess } from './forge-content-access.service'
import { ForgeTokens, type ForgeTokenRequest } from './forge-tokens.service'
import { bindingForgeConnection } from './repo-binding.service'
import { MemoryService } from './memory.service'
import { programProposals, type ProposeInput } from './program-proposals'
import { ProposalService } from './proposal.service'
import { MissionCommands, VisionMeasures } from '@kitman/tasks/application'
import { MeasureId, MissionId, UserId, VisionId } from '@kitman/tasks/domain'
import { ContextPackService } from './context-pack.service'
import { createStandingOrdersModule } from './standing-orders'
import { renderStandingOrders, renderTasteMemories } from '@kitman/context'
import {
  HostEffects,
  ProgramRunStore,
  RegistryConnectionStore,
  SecretStore,
  secretsMissing,
  NetworkHostStore,
  networkHostsRevision,
  type NetworkHostStoreValue,
  PolicyStore,
  TranscriptStore,
  recordSizes,
  environmentsOf,
  recordEnvironmentEnds,
  recordUnclaimedEnvironment,
  unclaimedEnvironmentsOf,
  recordRoomClaimStarted,
  recordRoomPlan,
  recordRoomUnclaimedTransition,
  runnerRoomOf,
  RunnerRoomHooks,
  runsRoomComparison,
  syncRoomEnvironmentSizes,
  sizesOf,
  type SecretStoreValue,
  type HostEffect,
  type OpenedChangeRequest,
  type ProgramLease,
  type LessonRequest,
  type ResumedCheckpoint,
  type StepCheckpoint,
  type CaptureClaim,
  type ClaimedAgentStep,
  type VerificationClaim,
  type ProgramRunStoreValue,
  type RunFileScope,
  type RunFileStoreValue,
  type StepQuestion,
  type WorkWaitingOnRunner,
  type ClaimKind,
  ApplicationError,
  claimInOrder,
  currentStepTitles,
  runProjectedStatuses,
  type ClaimPass,
  expectedSize,
  holdConfigConstraintsIn,
  recordDeployNeedsSshAgent,
  knownToBlockSubscriptions,
  recordProjectPlatform,
  recordSubscriptionsBlocked,
  attachedToWorkspace,
  attachedWork,
  ObjectStorage,
  RunFileStore,
  stepAttemptFromRow,
  drainWaits,
  experimentSideGrantFor,
  isExperimentSideAttempt,
  notifyRunnerPeople as notifyRunnerPeopleOf,
  runsBesideSlots,
  recordRunnerReachChange,
  replicaEnded,
  replicaHeartbeat,
  isDeployVerification,
  liveHarnessUsage,
  ownerRunnerModelsList,
  runsHeldBy,
  runsNamed,
  servedRepository,
  stepAttemptSummaryColumns,
  workspaceReleaseChannel
} from '@kitman/application'
import { Notifications } from '@kitman/tasks/application'

const HeartbeatInputValidator = guard(RunnerHeartbeatInputSchema)

const OwnershipValidator = guard(RunnerOwnershipSchema)

const RescopeValidator = guard(RunnerRescopeSchema)

const RunnerUpdateValidator = guard(RunnerUpdateSchema)

const RunnerSettingsUpdateValidator = guard(RunnerSettingsUpdateSchema)

const DefaultHarnessInputValidator = guard(RunnerDefaultHarnessInputSchema)

const LoginInputValidator = guard(RunnerLoginInputSchema)

const TeamGrantCreateValidator = guard(RunnerTeamGrantCreateSchema)

const WorkspaceAttachmentCreateValidator = guard(RunnerWorkspaceAttachmentCreateSchema)

const ControlCommandListInputValidator = guard(RunnerControlCommandListInputSchema)

const CapabilitiesUpdateValidator = guard(RunnerCapabilitiesUpdateSchema)

const ReplicaCreateValidator = guard(RunnerReplicaCreateSchema)

const ReplicaHeartbeatInputValidator = guard(RunnerReplicaHeartbeatInputSchema)

const CredentialProvisionInputValidator = guard(RunnerCredentialProvisionInputSchema)

const FlightDeckInputValidator = guard(RunnerFlightDeckInputSchema)

function runnerLiveEvent(input: {
  readonly time: Date
  readonly actor: ActorContext
  readonly type: string
  readonly workspaceId: string
  readonly runnerId: string
  readonly runnerReplicaId?: string
  readonly stepAttemptId?: string
  readonly runId?: string
  readonly leaseId?: string
  readonly stepKey?: string
  readonly status?: string
  readonly health?: 'healthy' | 'degraded' | 'unhealthy' | 'unknown'
  readonly ownership?: RunnerOwnership
  readonly entityVersion: string
  readonly fenceState?: 'valid' | 'stale' | 'released' | 'unknown'
  readonly fenceVersion?: string
}): LiveEvent {
  let operation = 'updated'

  if (input.type.includes('heartbeat')) operation = 'heartbeat'
  else if (input.type.includes('created')) operation = 'created'
  else if (input.type.includes('lease')) operation = 'lease_changed'
  else if (input.type.includes('status')) operation = 'status_changed'

  let data: LiveEventPayload

  if (input.stepAttemptId !== undefined) {
    // SAFETY: the literal matches one variant of the live-event payload union; the spreads stop TypeScript from picking the variant.
    data = {
      kind: 'step_attempt',
      operation,
      workspaceId: input.workspaceId,
      stepAttemptId: input.stepAttemptId,
      runnerId: input.runnerId,
      ...(input.runnerReplicaId === undefined ? undefined : { runnerReplicaId: input.runnerReplicaId }),
      ...(input.runId === undefined ? undefined : { runId: input.runId }),
      ...(input.leaseId === undefined ? undefined : { leaseId: input.leaseId }),
      ...(input.stepKey === undefined ? undefined : { stepKey: input.stepKey }),
      ...(input.fenceState === undefined ? undefined : { fenceState: input.fenceState }),
      ...(input.fenceVersion === undefined ? undefined : { fenceVersion: input.fenceVersion }),
      ...(input.status === undefined ? undefined : { status: input.status })
    } as LiveEventPayload
  } else if (input.runnerReplicaId !== undefined) {
    // SAFETY: the literal matches one variant of the live-event payload union; the spreads stop TypeScript from picking the variant.
    data = {
      kind: 'runner_replica',
      operation,
      workspaceId: input.workspaceId,
      runnerId: input.runnerId,
      runnerReplicaId: input.runnerReplicaId,
      ...(input.status === undefined ? undefined : { status: input.status }),
      ...(input.health === undefined ? undefined : { health: input.health })
    } as LiveEventPayload
  } else {
    // SAFETY: the literal matches one variant of the live-event payload union; the spreads stop TypeScript from picking the variant.
    data = {
      kind: 'runner',
      operation,
      workspaceId: input.workspaceId,
      runnerId: input.runnerId,
      ...(input.status === undefined ? undefined : { status: input.status }),
      ...(input.health === undefined ? undefined : { health: input.health }),
      ...(input.ownership === undefined || input.ownership.kind === 'personal'
        ? undefined
        : { ownership: input.ownership })
    } as LiveEventPayload
  }

  return strictLiveEvent({
    type: input.type,
    actor: input.actor,
    workspaceId: input.workspaceId,
    time: input.time,
    source: `/runners/${input.runnerId}`,
    entityVersion: input.entityVersion,
    data
  })
}

const EnvironmentMatchInputValidator = guard(RunnerEnvironmentMatchInputSchema)

const WorkUnitClaimInputValidator = guard(WorkUnitClaimInputSchema)

const WorkUnitHeartbeatInputValidator = guard(WorkUnitHeartbeatInputSchema)

const WorkUnitCompletionValidator = guard(WorkUnitCompletionSchema)

const WorkUnitReleaseInputValidator = guard(WorkUnitReleaseInputSchema)

const MaxRunnerListLimit = 100

const heartbeatLive = (lastHeartbeatAt: Date | null, now: Date) =>
  lastHeartbeatAt !== null &&
  now.getTime() - lastHeartbeatAt.getTime() <= DefaultRunnerHeartbeatStaleAfterSeconds * 1000

const decodeSetupArchive = Schema.decodeEffect(Schema.fromJsonString(SetupArchive))

/** A skill's SKILL.md from the first archive that has it. */
const skillFile = (archives: readonly SetupArchive[], name: string) =>
  archives.flatMap(archive => {
    const source = archive.setup.skills?.find(skill => skill.name === name)?.source
    const file = source?.kind === 'local_path' ? archive.files[`${source.path}/SKILL.md`] : undefined

    return file !== undefined && 'utf8' in file ? [file.utf8] : []
  })[0]

/** Who a Run acts as: its requester, or for an automatic start the subject of the activating Proposal. */
const runAuthority = (run: ClaimedAgentStep['run']) => {
  const userId = run.triggerJson.metadata.requestedByUserId

  return RuntimeType.isString(userId)
    ? Effect.succeed<ActorContext>({ actorType: 'human', actorId: userId, userId, workspaceId: run.workspaceId })
    : Effect.fail(new ForbiddenError('The Run has no requester to read its Task as'))
}

/**
 * The brief a program's agent Step launches with: the program's prompt, its Task's ContextPack
 * (including `contextPack.contextPackId` for Replay Experiments) and the Output's schema.
 */
export const buildProgramStepBrief = (
  deps: {
    readonly contextPacks: {
      readonly generate: (
        actor: ActorContext,
        taskId: string,
        input: { readonly mode: 'implementation' },
        run: {
          readonly repoBindingId?: string | undefined
          readonly loopId?: string | undefined
          readonly runId?: string | undefined
        }
      ) => Effect.Effect<
        { readonly contextPackId: string; readonly mode: string; readonly contentMarkdown: string },
        Error
      >
    }
    readonly standingOrdersOfRun: (runId: string) => Effect.Effect<Parameters<typeof renderStandingOrders>[0], Error>
    readonly tasteMemoriesOfRun?: (runId: string) => Effect.Effect<Parameters<typeof renderTasteMemories>[0], Error>
    readonly kitArchivesOf: (workspaceId: string, kits: StepBrief['kits']) => Effect.Effect<readonly SetupArchive[]>
  },
  store: Pick<ProgramRunStoreValue, 'lineageArtifacts' | 'taskArtifacts' | 'lineageAnswers'>,
  claimed: ClaimedAgentStep
) =>
  Effect.gen(function* () {
    const { attempt, run, launch } = claimed

    const outputSchema = RuntimeType.isJsonObject(launch.outputSchema) ? launch.outputSchema : {}

    // A Judgement's brief is its Intent and its evidence alone, and the untrusted evidence goes last.
    if (launch.untrustedEvidence !== undefined || launch.toolless === true) {
      return buildStepBriefFromLaunch({
        stepAttemptId: attempt.id,
        launch: {
          harness: launch.harness,
          ...(launch.model === undefined ? undefined : { model: launch.model }),
          ...(launch.effort === undefined ? undefined : { effort: launch.effort }),
          prompt: launch.prompt,
          outputSchema,
          ...(launch.toolless === true ? { toolless: true } : undefined),
          ...(launch.untrustedEvidence === undefined ? undefined : { untrustedEvidence: launch.untrustedEvidence })
        }
      })
    }

    const taskPack =
      run.taskId === null
        ? undefined
        : yield* deps.contextPacks.generate(
            yield* runAuthority(run),
            run.taskId,
            { mode: 'implementation' },
            { repoBindingId: run.repoBindingId ?? undefined, loopId: run.loopId, runId: run.id }
          )

    const taskContext = taskPack?.contentMarkdown

    const standingOrders =
      run.taskId === null
        ? joinedSections([
            renderStandingOrders(yield* deps.standingOrdersOfRun(run.id)),
            deps.tasteMemoriesOfRun === undefined
              ? undefined
              : renderTasteMemories(yield* deps.tasteMemoriesOfRun(run.id))
          ])
        : undefined

    const contextMarkdown = programStepContext({
      ...(taskContext === undefined ? undefined : { taskContext }),
      ...(standingOrders === undefined ? undefined : { standingOrders }),
      runArtifacts: yield* store.lineageArtifacts(run.id),
      earlierArtifacts:
        run.taskId === null
          ? []
          : yield* store.taskArtifacts({
              workspaceId: run.workspaceId,
              taskId: run.taskId,
              excludeLineageOf: run.id
            }),
      handoff: claimed.handoff,
      answers: yield* store.lineageAnswers(run.id),
      ...(claimed.intent === undefined ? undefined : { intent: claimed.intent }),
      steering: claimed.steering
    })

    const kits =
      run.kitPinsJson === null || run.kitPinsJson.length === 0
        ? undefined
        : run.kitPinsJson.map(({ name, version, setupDigest }) => ({ name, version, setupDigest }))

    const listedSkills = launch.skills ?? []

    const archives =
      listedSkills.length === 0 && launch.skill === undefined ? [] : yield* deps.kitArchivesOf(run.workspaceId, kits)

    const installed = new Set(archives.flatMap(archive => (archive.setup.skills ?? []).map(skill => skill.name)))

    return buildStepBriefFromLaunch({
      stepAttemptId: attempt.id,
      launch: {
        harness: launch.harness,
        ...(launch.model === undefined ? undefined : { model: launch.model }),
        ...(launch.effort === undefined ? undefined : { effort: launch.effort }),
        prompt: launch.prompt,
        outputSchema,
        ...(launch.tools === undefined ? undefined : { tools: launch.tools }),
        ...(launch.skills === undefined ? undefined : { skills: launch.skills }),
        ...(launch.skill === undefined ? undefined : { skill: launch.skill })
      },
      ...(kits === undefined ? undefined : { kits }),
      installedSkills: installed,
      ...(launch.skill === undefined ? undefined : { runSkillFile: skillFile(archives, launch.skill) }),
      ...(contextMarkdown === undefined ? undefined : { contextMarkdown }),
      ...(taskPack === undefined
        ? undefined
        : {
            contextPack: {
              contextPackId: taskPack.contextPackId,
              mode: taskPack.mode,
              contentMarkdown: taskPack.contentMarkdown
            }
          })
    })
  })

interface RunnerListValue {
  readonly items: ProjectedRunner[]
}

interface RunnerListOptions {
  readonly limit?: number
}

export interface RunnerServiceValue {
  readonly list: (
    actor: ActorContext,
    workspaceId: string,
    options?: RunnerListOptions
  ) => Effect.Effect<RunnerListValue, Error>
  /** How many of the active Runners the caller can see are in each projected kind, and the line that says so. */
  readonly summary: (actor: ActorContext, workspaceId: string) => Effect.Effect<RunnerSummary, Error>
  /** The projected status of each of these Runners the caller can see, by its id. */
  readonly projectedStatuses: (
    actor: ActorContext,
    workspaceId: string,
    runnerIds: readonly string[]
  ) => Effect.Effect<ReadonlyMap<string, RunnerProjectedStatus>, Error>
  /** The work each Runner the caller can see holds a live lease for, and its replicas' slots. */
  readonly activity: (actor: ActorContext, workspaceId: string) => Effect.Effect<RunnerActivityList, Error>
  /** The union of models offered by online Runners eligible for the Workspace or Team, plus unknown Harness lists. */
  readonly listModels: (
    actor: ActorContext,
    workspaceId: string,
    query?: RunnerModelsQuery
  ) => Effect.Effect<RunnerModelsList, Error>
  /**
   * Return only the authenticated human/delegated owner's personal runners
   * that are discoverable for a Team. This is intentionally separate from
   * the operator inventory so a Team member can choose their own
   * foreground target without receiving the Workspace runner registry.
   */
  readonly listForegroundCandidates?: (actor: ActorContext, teamId: string) => Effect.Effect<RunnerListValue, Error>
  /** `runnerId` names the new Runner, so a caller that retries registers it once. */
  readonly register: (
    actor: ActorContext,
    workspaceId: string,
    input: RunnerCreate,
    runnerId?: string
  ) => Effect.Effect<RunnerRegistrationResult, Error>
  readonly rescope?: (
    actor: ActorContext,
    runnerId: string,
    input: RunnerRescope
  ) => Effect.Effect<ProjectedRunner, Error>
  /** One Runner, for its operators or the Runner itself. */
  readonly get?: (actor: ActorContext, runnerId: string) => Effect.Effect<ProjectedRunner, Error>
  /** The Environments a Runner made without a claim that are wanted or running, for those who may read the Runner. */
  readonly unclaimedEnvironments?: (
    actor: ActorContext,
    runnerId: string
  ) => Effect.Effect<UnclaimedEnvironments, Error>
  /** Signals the Runner's replicas to update to the version this control plane serves: its owner or a Workspace admin. */
  readonly requestUpdate?: (actor: ActorContext, runnerId: string) => Effect.Effect<RunnerUpdateRequested, Error>
  /** Signals a container Runner's replicas to drain and exit so its pod can be replaced from a new image. */
  readonly drain?: (actor: ActorContext, runnerId: string) => Effect.Effect<RunnerUpdateRequested, Error>
  /** Offers each of the Workspace's Runners the release its channel now makes due, after the channel changed. */
  readonly offerChannelUpdates?: (workspaceId: string) => Effect.Effect<void, Error>
  /** Renames a Runner, or turns its automatic updates on or off: a personal Runner's owner, or a Workspace admin. */
  readonly update?: (
    actor: ActorContext,
    runnerId: string,
    input: RunnerUpdate
  ) => Effect.Effect<ProjectedRunner, Error>
  /** Opens `credential_refused` on Runner `runnerId` when Agent Auth refused `token`, signed by its current identity's key. */
  readonly credentialRefused?: (runnerId: string, token: string) => Effect.Effect<void, Error>
  /** Opens `update_required` on Runner `runnerId`, which Kitman refused for sending client protocol `sent`. */
  readonly clientProtocolOutdated?: (runnerId: string, sent: string | undefined) => Effect.Effect<void, Error>
  /** Removes a Runner's registration, so no more work goes to it: a personal Runner's owner, or a Workspace admin. */
  readonly remove?: (actor: ActorContext, runnerId: string) => Effect.Effect<RunnerRemoveResult, Error>
  /** Changes a Runner's settings, recording each change: a personal Runner's owner, or a Workspace admin. */
  readonly updateSettings?: (
    actor: ActorContext,
    runnerId: string,
    input: RunnerSettingsUpdate
  ) => Effect.Effect<ProjectedRunner, Error>
  /** Each change to a Runner's settings, newest first: for its operators or the Runner itself. */
  readonly settingsHistory?: (actor: ActorContext, runnerId: string) => Effect.Effect<RunnerSettingsHistory, Error>
  /** What it learned that work needs, in the repositories the actor may read: for its operators or the Runner itself. */
  readonly sizes?: (actor: ActorContext, runnerId: string) => Effect.Effect<RunnerSizes, Error>
  /**
   * How many of its Environments were lost, in its last 200 Runs that used `vm` or in all that began after `since`: for
   * its operators or the Runner itself.
   */
  readonly environments?: (
    actor: ActorContext,
    runnerId: string,
    query: RunnerEnvironmentsQuery
  ) => Effect.Effect<RunnerEnvironments, Error>
  /** Shadow comparison of what `auto` would have started versus what the set numbers started. */
  readonly room?: (actor: ActorContext, runnerId: string, query: RunnerRoomQuery) => Effect.Effect<RunnerRoom, Error>
  /** Sets the owner's default Harness: a personal Runner's owner, or a Workspace admin for any other. */
  readonly setDefaultHarness?: (
    actor: ActorContext,
    runnerId: string,
    input: RunnerDefaultHarnessInput
  ) => Effect.Effect<Runner, Error>
  readonly addTeamGrant?: (
    actor: ActorContext,
    runnerId: string,
    input: RunnerTeamGrantCreate
  ) => Effect.Effect<RunnerTeamGrant, Error>
  readonly listTeamGrants?: (actor: ActorContext, runnerId: string) => Effect.Effect<RunnerTeamGrantList, Error>
  readonly removeTeamGrant?: (
    actor: ActorContext,
    runnerId: string,
    teamId: string
  ) => Effect.Effect<RunnerTeamGrantDeleteResult, Error>
  /** The Harnesses the Runner launches no Step on until their hold ends. */
  readonly listHarnessHolds?: (actor: ActorContext, runnerId: string) => Effect.Effect<RunnerHarnessHoldList, Error>
  /** Embedders reported by each replica of this Runner, with each replica's online status. */
  readonly listEmbedders?: (actor: ActorContext, runnerId: string) => Effect.Effect<RunnerEmbedderStatusList, Error>
  /** Ends a Harness's holds on the Runner, for every model, such as once it is logged in again. */
  readonly clearHarnessHold?: (
    actor: ActorContext,
    runnerId: string,
    harness: string
  ) => Effect.Effect<RunnerHarnessHoldClearResult, Error>
  /** The subscription logins its machine keeps, by kind and date: for its operators or the Runner itself. */
  readonly listLogins?: (actor: ActorContext, runnerId: string) => Effect.Effect<RunnerLoginList, Error>
  /** Records that its machine keeps its owner's login, whose risk they accepted: a personal Runner's owner, in person. */
  readonly setLogin?: (
    actor: ActorContext,
    runnerId: string,
    harness: string,
    input: RunnerLoginInput
  ) => Effect.Effect<RunnerLogin, Error>
  /** Forgets a login its machine no longer keeps: a personal Runner's owner, in person. */
  readonly removeLogin?: (
    actor: ActorContext,
    runnerId: string,
    harness: string
  ) => Effect.Effect<RunnerLoginRemoveResult, Error>
  /** Confirms a human may open a terminal or attach on `runnerId` for `workspaceId` (owner for personal, Workspace owner/admin for shared). */
  readonly authorizeTerminal?: (
    actor: ActorContext,
    runnerId: string,
    workspaceId: string
  ) => Effect.Effect<{ readonly runnerId: string; readonly userId: string }, Error>
  /** Confirms a human may list, open, or close forwarded ports on `runnerId` for `workspaceId` (same rule as `authorizeTerminal`). */
  readonly authorizePorts?: (
    actor: ActorContext,
    runnerId: string,
    workspaceId: string
  ) => Effect.Effect<{ readonly runnerId: string; readonly userId: string }, Error>
  /** Attaches a personal Runner to another Workspace its owner is a member of: its owner only. */
  readonly attachWorkspace?: (
    actor: ActorContext,
    runnerId: string,
    input: RunnerWorkspaceAttachmentCreate
  ) => Effect.Effect<RunnerWorkspaceAttachment, Error>
  readonly listWorkspaceAttachments?: (
    actor: ActorContext,
    runnerId: string
  ) => Effect.Effect<RunnerWorkspaceAttachmentList, Error>
  /** Detaches a personal Runner from a Workspace: its owner, or an admin of its own Workspace. */
  readonly detachWorkspace?: (
    actor: ActorContext,
    runnerId: string,
    workspaceId: string
  ) => Effect.Effect<RunnerWorkspaceAttachmentDeleteResult, Error>
  readonly provisionCredential?: (
    actor: ActorContext,
    runnerId: string,
    input: RunnerCredentialProvisionInput
  ) => Effect.Effect<Runner, Error>
  readonly getFlightDeck?: (
    actor: ActorContext,
    workspaceId: string,
    input?: RunnerFlightDeckInput
  ) => Effect.Effect<RunnerFlightDeck, Error>
  /**
   * `protocolOutdated` keeps `update_required` open: the Runner heartbeats on a protocol Kitman refuses new work.
   * `beforeVm`: the Runner cannot read `vm`, so its answer leaves it out; `beforeRoom`: nor `memoryGib` and `cpuCores`;
   * `beforePreviousHarnesses`: nor `previousHarnesses`; `beforeEnvironmentDisk`: nor `environmentDiskGib`.
   */
  readonly heartbeat: (
    actor: ActorContext,
    runnerId: string,
    input: RunnerHeartbeatInput,
    options?: {
      readonly protocolOutdated?: boolean
      readonly beforeVm?: boolean
      readonly beforeRoom?: boolean
      readonly beforePreviousHarnesses?: boolean
      readonly beforeEnvironmentDisk?: boolean
    }
  ) => Effect.Effect<Runner, Error>
  readonly updateCapabilities: (
    actor: ActorContext,
    runnerId: string,
    input: RunnerCapabilitiesUpdate
  ) => Effect.Effect<Runner, Error>
  readonly listReplicas: (actor: ActorContext, runnerId: string) => Effect.Effect<RunnerReplicaList, Error>
  readonly registerReplica: (
    actor: ActorContext,
    runnerId: string,
    input: RunnerReplicaCreate
  ) => Effect.Effect<RunnerReplica, Error>
  readonly heartbeatReplica: (
    actor: ActorContext,
    runnerId: string,
    replicaId: string,
    input: RunnerReplicaHeartbeatInput
  ) => Effect.Effect<RunnerReplica, Error>
  readonly stopReplica?: (
    actor: ActorContext,
    runnerId: string,
    replicaId: string
  ) => Effect.Effect<RunnerReplica, Error>
  readonly matchEnvironment: (
    actor: ActorContext,
    input: RunnerEnvironmentMatchInput
  ) => Effect.Effect<RunnerEnvironmentMatch, Error>
  readonly listControlCommands: (
    actor: ActorContext,
    runnerId: string,
    input: RunnerControlCommandListInput
  ) => Effect.Effect<ControlCommandList, Error>
  readonly claimWorkUnit?: (
    actor: ActorContext,
    runnerId: string,
    input: WorkUnitClaimInput
  ) => Effect.Effect<WorkUnitClaimResult, Error>
  readonly heartbeatWorkUnit?: (
    actor: ActorContext,
    runnerId: string,
    input: WorkUnitHeartbeatInput
  ) => Effect.Effect<WorkUnitHeartbeatResult, Error>
  readonly completeWorkUnit?: (
    actor: ActorContext,
    runnerId: string,
    input: WorkUnitCompletion
  ) => Effect.Effect<void, Error>
  readonly releaseWorkUnit?: (
    actor: ActorContext,
    runnerId: string,
    input: WorkUnitReleaseInput
  ) => Effect.Effect<void, Error>
  readonly claimEmbedding?: (
    actor: ActorContext,
    runnerId: string,
    input: EmbeddingClaimInput
  ) => Effect.Effect<EmbeddingClaimResult, Error>
  readonly completeEmbedding?: (
    actor: ActorContext,
    runnerId: string,
    input: EmbeddingCompleteInput
  ) => Effect.Effect<EmbeddingCompleteResult, Error>
  /** Wake hints for work in the Runner's workspace, delivered until the subscription is disposed. */
  readonly subscribeWorkSignals?: (
    actor: ActorContext,
    runnerId: string,
    handler: (notification: WorkSignalFanoutNotification) => Effect.Effect<void, Error>
  ) => Effect.Effect<{ readonly dispose: () => Effect.Effect<void, Error> }, Error>
  /** Whether a Work Unit is still leased to `leaseId`, so a replica can stop work it no longer owns. */
  readonly workUnitLeaseState?: (
    actor: ActorContext,
    runnerId: string,
    input: { readonly workUnitId: string; readonly leaseId: string }
  ) => Effect.Effect<'held' | 'revoked' | 'settled', Error>
  /** The network hosts of a Work Unit the Runner holds as they are now, under its lease. */
  readonly networkHosts?: (
    actor: ActorContext,
    runnerId: string,
    lease: ProgramLease
  ) => Effect.Effect<WorkUnitNetworkHosts, Error>
  /** The Work Units a replica of the Runner holds that a change of network hosts applies to. */
  readonly heldUnderNetworkHosts?: (
    runnerId: string,
    runnerReplicaId: string,
    changed: Pick<WorkSignalFanoutNotification, 'workspaceId' | 'teamId' | 'runId'>
  ) => Effect.Effect<readonly string[], Error>
  /** Steers waiting to be pushed into the live Session of an agent Step this Runner holds. */
  readonly pendingSteers?: (
    actor: ActorContext,
    runnerId: string,
    workUnitId: string
  ) => Effect.Effect<readonly { readonly messageId: string; readonly text: string }[], Error>
  /** Records whether a steer this Runner pushed reached its agent Session. */
  readonly reportSteer?: (
    actor: ActorContext,
    runnerId: string,
    report: { readonly workUnitId: string; readonly messageId: string; readonly delivered: boolean }
  ) => Effect.Effect<void, Error>
  /** Stores the Transcript entries of an agent Step this Runner holds. */
  readonly appendTranscript?: (
    actor: ActorContext,
    runnerId: string,
    input: { readonly workUnitId: string; readonly entries: readonly TranscriptAppendEntry[] }
  ) => Effect.Effect<void, Error>
  /** Stores what work on this Runner used, each size once. */
  readonly reportSizes?: (
    actor: ActorContext,
    runnerId: string,
    sizes: readonly ReportedSize[]
  ) => Effect.Effect<void, Error>
  /** What work this Runner starts without a claim is expected to need. */
  readonly expectedSize?: (
    actor: ActorContext,
    runnerId: string,
    input: { readonly repoBindingId?: string; readonly work: WorkToExpect }
  ) => Effect.Effect<WorkSize, Error>
  /** Stores how Environments of this Runner ended, each once. */
  readonly reportEnvironments?: (
    actor: ActorContext,
    runnerId: string,
    ends: readonly ReportedEnvironmentEnd[]
  ) => Effect.Effect<void, Error>
  /** Stores when an Environment this Runner made without a claim came to a state, each state once. */
  readonly reportUnclaimedEnvironment?: (
    actor: ActorContext,
    runnerId: string,
    reported: ReportedUnclaimedEnvironment
  ) => Effect.Effect<void, Error>
  /** Replaces an agent Step's checkpoint under its lease; its session names the attempt's checkpoint file. */
  readonly saveCheckpoint?: (
    actor: ActorContext,
    runnerId: string,
    input: { readonly lease: ProgramLease; readonly checkpoint: StepCheckpoint }
  ) => Effect.Effect<void, Error>
  /** Asks a person about a push of an agent Step the forge refused for a workflow file, under its lease. */
  readonly askAboutRefusedPush?: (
    actor: ActorContext,
    runnerId: string,
    input: { readonly lease: ProgramLease } & RefusedPush & { readonly commit?: string }
  ) => Effect.Effect<void, Error>
  /** Keeps a finished command's or train's commit the forge refused, and asks a person about it, under its lease. */
  readonly holdRefusedPush?: (
    actor: ActorContext,
    runnerId: string,
    input: { readonly lease: ProgramLease; readonly commit: string } & RefusedPush & HeldVerification
  ) => Effect.Effect<void, Error>
  /** The last checkpoint the Step's earlier attempts left, for this attempt to continue from. */
  readonly resumeCheckpoint?: (
    actor: ActorContext,
    runnerId: string,
    lease: ProgramLease
  ) => Effect.Effect<ResumedCheckpoint | undefined, Error>
  /** A git credential for the repository of a Work Unit the Runner holds, for `purpose` alone; a refusal is audited. */
  readonly forgeAccess?: (
    actor: ActorContext,
    runnerId: string,
    request: { readonly lease: ProgramLease; readonly purpose: ForgeAccessPurpose; readonly repository?: string }
  ) => Effect.Effect<{ readonly username: string; readonly password: string } | undefined, Error>
  /** Records the further repositories the held command may use, from the Repository Profile its Runner read. */
  readonly commandRepositories?: (
    actor: ActorContext,
    runnerId: string,
    request: { readonly lease: ProgramLease; readonly repositories: readonly FurtherRepository[] }
  ) => Effect.Effect<readonly HeldRepository[], Error>
  /** A short-lived token that pushes to the one repository of a Registry Connection, for the held `build` command. */
  readonly registryPushAccess?: (
    actor: ActorContext,
    runnerId: string,
    request: { readonly lease: ProgramLease; readonly connection: string }
  ) => Effect.Effect<RegistryPushAccess, Error>
  /**
   * A git credential that only reads a RepoBinding the Runner may serve, a removed one only while `settledCheckpoints`
   * has one there for it; a refusal is audited.
   */
  readonly repositoryFetchAccess?: (
    actor: ActorContext,
    runnerId: string,
    repoBindingId: string
  ) => Effect.Effect<{ readonly username: string; readonly password: string } | undefined, Error>
  /**
   * A git credential to delete checkpoint refs from a RepoBinding the Runner may serve, while `settledCheckpoints` has
   * one there for it; a refusal is audited.
   */
  readonly checkpointCleanupAccess?: (
    actor: ActorContext,
    runnerId: string,
    repoBindingId: string
  ) => Effect.Effect<{ readonly username: string; readonly password: string } | undefined, Error>
  /** For older Runners: a git credential for a RepoBinding the Runner serves, as wide as its ForgeConnection. */
  readonly gitCredential?: (
    actor: ActorContext,
    runnerId: string,
    repoBindingId: string
  ) => Effect.Effect<{ readonly username: string; readonly password: string } | undefined, Error>
  /** Checkpoints of the settled Team Runs the Runner serves that are still to be deleted. */
  readonly settledCheckpoints?: (
    actor: ActorContext,
    runnerId: string
  ) => Effect.Effect<
    readonly {
      readonly stepAttemptId: string
      readonly ref?: string
      readonly repoBinding?: ReturnType<typeof workUnitRepoBinding>
    }[],
    Error
  >
  /** The Runner deleted these checkpoints' refs; their stored sessions and records go too. */
  readonly forgetCheckpoints?: (
    actor: ActorContext,
    runnerId: string,
    stepAttemptIds: readonly string[]
  ) => Effect.Effect<void, Error>
  /** Which of these Runs in the Runner's Workspace have settled. */
  readonly settledRuns?: (
    actor: ActorContext,
    runnerId: string,
    runIds: readonly string[]
  ) => Effect.Effect<readonly string[], Error>
  /** Which of these Runs in the Runner's Workspace have settled, with their terminal status and timestamp. */
  readonly settledRunStates?: (
    actor: ActorContext,
    runnerId: string,
    runIds: readonly string[]
  ) => Effect.Effect<
    readonly {
      readonly runId: string
      readonly status: 'completed' | 'failed' | 'canceled'
      readonly settledAt: string
    }[],
    Error
  >
  /** Who holds each of these Work Units, of those the Runner serves. */
  readonly workUnitHolds?: (
    actor: ActorContext,
    runnerId: string,
    workUnitIds: readonly string[]
  ) => Effect.Effect<readonly WorkUnitHold[], Error>
  /** Checks the Runner holds a program's orchestration lease and hands back the journal it may write. */
  /** A bundle the Runner may load: stored in its Workspace or a Kit the Workspace installed, or one of its Runs pins. */
  readonly loopBundle?: (actor: ActorContext, runnerId: string, digest: string) => Effect.Effect<string, Error>
  readonly authorizeProgramLease?: (
    caller: ProgramCaller,
    runnerId: string,
    lease: ProgramLease
  ) => Effect.Effect<ProgramRunStoreValue, Error>
  /** Kitman's public storage origin, which a Runner's sandboxes must reach to upload Run Files. */
  readonly storageOrigin?: string
  /**
   * The Run File store and the scope a lease uploads under, in the Runner's Workspace: a program's, or a verification's
   * or a `capture`'s that only the Runner itself holds.
   */
  readonly runFiles?: (
    caller: ProgramCaller,
    runnerId: string,
    lease: ProgramLease
  ) => Effect.Effect<{ readonly store: RunFileStoreValue; readonly scope: RunFileScope }, Error>
  /** The Run File store and the scope an agent StepAttempt's Runner uploads its session under. */
  readonly checkpointFiles?: (
    actor: ActorContext,
    runnerId: string,
    lease: ProgramLease
  ) => Effect.Effect<{ readonly store: RunFileStoreValue; readonly scope: RunFileScope }, Error>
  /** Makes a program's write outside Kitman under its orchestration lease, once per Run and Step. */
  readonly performHostEffect?: (
    caller: ProgramCaller,
    runnerId: string,
    lease: ProgramLease,
    request: { readonly step: string; readonly effect: HostEffect }
  ) => Effect.Effect<OpenedChangeRequest | undefined, Error>
  /** The values of the Secrets a program's Loop declares, for the program process of the lease alone. */
  readonly programSecrets?: (
    caller: ProgramCaller,
    runnerId: string,
    lease: ProgramLease
  ) => Effect.Effect<Readonly<Record<string, string>>, Error>
  /**
   * A program's settled Runs of the last `days`, of one Team and one Project when it names them, read as the person its
   * Run acts for.
   */
  readonly readTranscripts?: (
    caller: ProgramCaller,
    runnerId: string,
    lease: ProgramLease,
    request: {
      readonly step: string
      readonly days: number
      readonly teamId?: string
      readonly projectId?: string
      readonly fileIntoProjectId?: string
    }
  ) => ReturnType<ProgramRunStoreValue['readTranscripts']>
  /** Reads real duration, token totals, refused/requested hosts and lost Environments for named Runs and descendants. */
  readonly readRunTelemetry?: (
    caller: ProgramCaller,
    runnerId: string,
    lease: ProgramLease,
    request: { readonly runIds: readonly string[] }
  ) => ReturnType<ProgramRunStoreValue['readRunTelemetry']>
  /** Selects newest finished Tasks with a merged ChangeRequest, approved Review and base revision across repositories. */
  readonly selectComparisonTasks?: (
    caller: ProgramCaller,
    runnerId: string,
    lease: ProgramLease,
    request: { readonly count: number }
  ) => ReturnType<ProgramRunStoreValue['selectComparisonTasks']>
  /** Proposes Memory or a Task for a program, as the person its Run acts for; a Step proposes once. */
  readonly propose?: (
    caller: ProgramCaller,
    runnerId: string,
    lease: ProgramLease,
    request: { readonly step: string; readonly proposal: ProposeInput }
  ) => ReturnType<ProgramRunStoreValue['propose']>
  readonly proposeLesson?: (
    caller: ProgramCaller,
    runnerId: string,
    lease: ProgramLease,
    lesson: LessonRequest
  ) => Effect.Effect<LessonProposed, Error>
  readonly applyDecisionWriteBacks?: (
    caller: ProgramCaller,
    runnerId: string,
    lease: ProgramLease,
    request: {
      readonly step: string
      readonly decisionId: string
      readonly items: readonly WriteBackItem[]
      readonly reason?: string
    }
  ) => Effect.Effect<readonly RecordedWriteBack[], Error>
  /** A Project's activity since its latest Update, read as the person the program's Run acts for. */
  readonly readProject?: (
    caller: ProgramCaller,
    runnerId: string,
    lease: ProgramLease,
    projectId: string
  ) => ReturnType<ProgramRunStoreValue['readMission']>
  /** Drafts a Mission Update as the Run's agent, for whom the addressee rule picks; once per draft key. */
  readonly draftUpdate?: (
    caller: ProgramCaller,
    runnerId: string,
    lease: ProgramLease,
    request: {
      readonly projectId: string
      /** The Step that drafts it, which keys its replay unless `draftKey` does. */
      readonly step: string
      /** Keys it across the PM Runs of the Mission, which only its PM may. */
      readonly draftKey?: string
      readonly health: 'on_track' | 'at_risk' | 'off_track'
      readonly note: string
      readonly writtenFrom: { readonly runs: number; readonly taskChanges: number; readonly since?: string }
    }
  ) => Effect.Effect<{ readonly id: string }, Error>
  /** Sets the Mission's target date to the one its PM's deadline Question was answered with, as the Delivery Owner. */
  readonly moveTargetDate?: (
    caller: ProgramCaller,
    runnerId: string,
    lease: ProgramLease,
    request: { readonly missionId: string; readonly questionId: string }
  ) => ReturnType<ProgramRunStoreValue['moveTargetDate']>
  /**
   * Records a value of a Vision's measure as the Run's agent, once per Step, seeing the Vision as the person the Run acts
   * for sees it.
   */
  readonly recordMeasure?: (
    caller: ProgramCaller,
    runnerId: string,
    lease: ProgramLease,
    request: {
      readonly step: string
      readonly visionId: string
      readonly measureId: string
      readonly value: number
      readonly at?: Date
    }
  ) => Effect.Effect<{ readonly at: string; readonly recordedAt: string }, Error>
  /** Checks the Runner holds the orchestration lease and hands back the host effects it may make. */
  readonly programHostEffects?: (
    caller: ProgramCaller,
    runnerId: string,
    lease: ProgramLease
  ) => Effect.Effect<HostEffects['Service'], Error>
  /**
   * What Kitman already holds of a verification's trees, for its Runner to run only the rest. Of the commits in
   * `sameTree`, only one whose pipeline Kitman heard pass, and the forge still shows green, proves the head.
   */
  readonly knownVerificationEvidence?: (
    actor: ActorContext,
    runnerId: string,
    lease: ProgramLease,
    at: {
      readonly trees: readonly string[]
      readonly targetHead?: string | undefined
      readonly sameTree?: readonly string[] | undefined
    }
  ) => Effect.Effect<Effect.Success<ReturnType<ProgramRunStoreValue['knownEvidence']>>, Error>
  /**
   * The checks a verification's Runner runs, selected from the Repository Profile it read at the Run's base branch
   * head, and by the files its change touched, with the values and hosts of the Secrets the selected checks name.
   */
  readonly resolveVerificationChecks?: (
    actor: ActorContext,
    runnerId: string,
    lease: ProgramLease,
    profile: ProfileChecks | undefined,
    changedFiles?: readonly string[]
  ) => Effect.Effect<ResolvedChecks, Error>
  /**
   * Holds the Run of the agent Step or verification the lease is for to the standing constraints of the Repository
   * Profile its Runner read at the Run's base branch head; names those the Run was not held to yet.
   */
  readonly holdProfileConstraints?: (
    actor: ActorContext,
    runnerId: string,
    lease: ProgramLease,
    profile: ProfileConstraints
  ) => Effect.Effect<HeldConstraints, Error>
  /** The approved definition of a Surface the agent Step the lease is for was given, as `HostEffects` judges it. */
  readonly approvedSurface?: (
    actor: ActorContext,
    runnerId: string,
    lease: ProgramLease,
    ref: SurfaceRef
  ) => Effect.Effect<SurfaceDefinition, Error>
  /** Refuses the commit a `captureBaseline` Step captures unless it stands, as `HostEffects` judges it. */
  readonly checkBaseline?: (actor: ActorContext, runnerId: string, lease: ProgramLease) => Effect.Effect<void, Error>
  /** Approves the baseline a `captureBaseline` Step captures, as `HostEffects` judges it, with its Secrets' versions. */
  readonly approveBaseline?: (
    actor: ActorContext,
    runnerId: string,
    lease: ProgramLease,
    definition: SurfaceDefinition | null
  ) => Effect.Effect<ApprovedBaseline, Error>
  /**
   * The values of the named Secrets for the prepare hook of a Surface the agent Step was given. A name is refused unless
   * the approved definition names it, the Run has a value for it, and it names a host.
   */
  readonly surfacePrepareSecrets?: (
    actor: ActorContext,
    runnerId: string,
    lease: ProgramLease,
    ref: SurfaceRef,
    names: readonly string[]
  ) => Effect.Effect<SurfacePrepareSecrets, Error>
  /** Authorized by the StepAttempt credential the agent holds, not by an actor. */
  readonly stepBrief?: (stepAttemptId: string, credential: string) => Effect.Effect<StepBrief, Error>
  /** The Run File store and the scope the StepAttempt's agent keeps files under, in its Step. */
  readonly stepRunFiles?: (
    stepAttemptId: string,
    credential: string,
    options?: { readonly write?: boolean }
  ) => Effect.Effect<
    {
      readonly store: RunFileStoreValue
      readonly scope: RunFileScope
      readonly step: string
      readonly teamId?: string | null
    },
    Error
  >
  readonly stepFailedChecks?: (
    stepAttemptId: string,
    credential: string
  ) => Effect.Effect<readonly StepFailedCheck[], Error>
  /** A failed check's output, its log as a presigned URL whose issue is audited. */
  readonly stepCheckOutput?: (
    stepAttemptId: string,
    credential: string,
    evidenceId: string
  ) => Effect.Effect<StepCheckOutput, Error>
  /** A Run File under the same root Run as the StepAttempt's, as a presigned URL whose issue is audited. */
  readonly stepRunFile?: (
    stepAttemptId: string,
    credential: string,
    fileId: string
  ) => Effect.Effect<StepRunFile, Error>
  /** What a Vision's PM ranks Missions by; refused to the agent of any other Run. */
  readonly stepVisionRecord?: (
    stepAttemptId: string,
    credential: string,
    query: VisionRecordQuery
  ) => Effect.Effect<VisionRecordPage, Error>
  readonly recordStepSessionUpdate?: (
    stepAttemptId: string,
    credential: string,
    update: StepSessionUpdate
  ) => Effect.Effect<void, Error>
  readonly submitStepOutput?: (
    stepAttemptId: string,
    credential: string,
    output: JsonObject
  ) => Effect.Effect<StepOutputSubmissionResult, Error>
  readonly askFromStep?: (
    stepAttemptId: string,
    credential: string,
    question: StepQuestion
  ) => Effect.Effect<Question, Error>
  readonly requestNetworkHostFromStep?: (
    stepAttemptId: string,
    credential: string,
    request: NetworkHostRequest
  ) => Effect.Effect<NetworkHostRequested, Error>
  /** Records on the StepAttempt an operation the Kitman API refused it with a 403. */
  readonly recordStepRefusal?: (
    stepAttemptId: string,
    credential: string,
    operation: string
  ) => Effect.Effect<void, Error>
  /** The agent's Question; with `wait`, an open one is read again once it closes, or when `wait` runs out. */
  readonly stepQuestion?: (
    stepAttemptId: string,
    credential: string,
    questionId: string,
    wait?: Duration.Duration
  ) => Effect.Effect<Question, Error>
  /** Withdraws an open Question this StepAttempt asked. */
  readonly withdrawStepQuestion?: (
    stepAttemptId: string,
    credential: string,
    questionId: string
  ) => Effect.Effect<Question, Error>
  /** The asker's reply in the conversation of a Question its Run asked, with an option it drafts. */
  readonly askerReply?: (
    stepAttemptId: string,
    credential: string,
    questionId: string,
    reply: AskerReplyCreate
  ) => Effect.Effect<QuestionMessage, Error>
}

/** Set by a caller that can wake the replica again when offered work could not be claimed. */
export const ClaimMissed = Context.Reference<(() => void) | undefined>('kitman/api/ClaimMissed', {
  defaultValue: () => undefined
})

export class RunnerService extends Context.Service<RunnerService, RunnerServiceValue>()('RunnerService') {}

type RunnerRow = typeof runners.$inferSelect

type RunnerReplicaRow = typeof runnerReplicas.$inferSelect

function parseCredentialProvisionInput(value: RunnerCredentialProvisionInput): RunnerCredentialProvisionInput {
  if (!CredentialProvisionInputValidator(value)) throw new BadRequestError('Invalid Runner credential provision input')

  return value
}

export function assertRunnerCredentialPublicKey(publicKey: RunnerCredentialProvisionInput['publicKey']) {
  if ('d' in publicKey || publicKey.kty !== 'OKP' || publicKey.crv !== 'Ed25519' || !RuntimeType.isString(publicKey.x))
    throw new BadRequestError('Runner credential public key must be an Ed25519 public JWK')
}

const decodeRunnerPublicKey = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RunnerCredentialProvisionInputSchema.fields.publicKey)
)

function publicKeysEqual(value: string | null, publicKey: RunnerCredentialProvisionInput['publicKey']) {
  if (value === null || value.length === 0) return false

  return Option.match(decodeJsonStringOption(value), {
    onNone: () => false,
    onSome: parsed => canonicalJson(parsed) === canonicalJson(publicKey)
  })
}

function parseHeartbeatInput(value: RunnerHeartbeatInput): RunnerHeartbeatInput {
  if (!HeartbeatInputValidator(value)) throw new BadRequestError('Invalid Runner heartbeat input')

  return value
}

function parseOwnership(value: RunnerOwnership): RunnerOwnership {
  if (!OwnershipValidator(value)) throw new BadRequestError('Invalid Runner ownership scope')

  return value
}

function parseRescope(value: RunnerRescope): RunnerRescope {
  if (!RescopeValidator(value)) throw new BadRequestError('Invalid Runner re-scope input')

  return value
}

function parseRunnerUpdate(value: RunnerUpdate): RunnerUpdate {
  if (!RunnerUpdateValidator(value)) throw new BadRequestError('Invalid Runner update')

  return value
}

function parseRunnerSettingsUpdate(value: RunnerSettingsUpdate): RunnerSettingsUpdate {
  if (!RunnerSettingsUpdateValidator(value)) throw new BadRequestError('Invalid Runner settings')

  return value
}

function parseDefaultHarnessInput(value: RunnerDefaultHarnessInput): RunnerDefaultHarnessInput {
  if (!DefaultHarnessInputValidator(value)) throw new BadRequestError('Invalid default Harness')

  return value
}

function parseLoginInput(value: RunnerLoginInput): RunnerLoginInput {
  if (!LoginInputValidator(value)) throw new BadRequestError('Invalid Runner login')

  return value
}

function parseLoginHarness(value: string): RunnerLoginHarness {
  const harness = RunnerLoginHarnesses.find(known => known === value)

  if (harness === undefined) throw new BadRequestError(`Kitman takes no ${value} login on a Runner`)

  return harness
}

function parseTeamGrantCreate(value: RunnerTeamGrantCreate): RunnerTeamGrantCreate {
  if (!TeamGrantCreateValidator(value)) throw new BadRequestError('Invalid Runner Team grant input')

  return value
}

function parseWorkspaceAttachmentCreate(value: RunnerWorkspaceAttachmentCreate): RunnerWorkspaceAttachmentCreate {
  if (!WorkspaceAttachmentCreateValidator(value)) throw new BadRequestError('Invalid Runner Workspace attachment input')

  return value
}

function parseCapabilitiesUpdate(value: RunnerCapabilitiesUpdate): RunnerCapabilitiesUpdate {
  if (!CapabilitiesUpdateValidator(value)) throw new BadRequestError('Invalid Runner capabilities update')

  return value
}

function parseReplicaCreate(value: RunnerReplicaCreate): RunnerReplicaCreate {
  if (!ReplicaCreateValidator(value)) throw new BadRequestError('Invalid RunnerReplica create input')

  return value
}

function parseReplicaHeartbeatInput(value: RunnerReplicaHeartbeatInput): RunnerReplicaHeartbeatInput {
  if (!ReplicaHeartbeatInputValidator(value)) throw new BadRequestError('Invalid RunnerReplica heartbeat input')

  return value
}

function parseFlightDeckInput(value: RunnerFlightDeckInput | undefined): RunnerFlightDeckInput {
  const candidate = value ?? ({} satisfies RunnerFlightDeckInput)

  if (!FlightDeckInputValidator(candidate)) throw new BadRequestError('Invalid Runner Flight Deck input')

  return candidate
}

function parseEnvironmentMatchInput(value: RunnerEnvironmentMatchInput): RunnerEnvironmentMatchInput {
  if (!EnvironmentMatchInputValidator(value)) throw new BadRequestError('Invalid Runner environment match input')

  return value
}

function parseControlCommandListInput(value: RunnerControlCommandListInput): RunnerControlCommandListInput {
  if (!ControlCommandListInputValidator(value)) throw new BadRequestError('Invalid Runner control command list input')

  return value
}

function parseWorkUnitClaimInput(value: WorkUnitClaimInput): WorkUnitClaimInput {
  if (!WorkUnitClaimInputValidator(value)) throw new BadRequestError('Invalid Work Unit claim input')

  return value
}

function parseWorkUnitHeartbeatInput(value: WorkUnitHeartbeatInput): WorkUnitHeartbeatInput {
  if (!WorkUnitHeartbeatInputValidator(value)) throw new BadRequestError('Invalid Work Unit heartbeat input')

  return value
}

function parseWorkUnitCompletion(value: WorkUnitCompletion): WorkUnitCompletion {
  if (!WorkUnitCompletionValidator(value)) throw new BadRequestError('Invalid Work Unit completion')

  return value
}

function parseWorkUnitReleaseInput(value: WorkUnitReleaseInput): WorkUnitReleaseInput {
  if (!WorkUnitReleaseInputValidator(value)) throw new BadRequestError('Invalid Work Unit release input')

  return value
}

function runnerListLimit(value: number | undefined): number {
  if (value === undefined) return MaxRunnerListLimit

  if (!Number.isInteger(value) || value < 1) throw new BadRequestError('Runner list limit must be a positive integer')

  return Math.min(value, MaxRunnerListLimit)
}

function parseInput<InputType, OutputType>(parse: (value: InputType) => OutputType, value: InputType) {
  return Effect.try({
    try: () => parse(value),
    catch: toApiError
  })
}

function runnerStepAttemptDiagnostic(attempt: StepAttempt): RunnerStepAttemptDiagnostic {
  const lease = attempt.lease
  const status = attempt.status === 'waiting' ? (lease === undefined ? 'pending' : 'claimed') : attempt.status

  return {
    id: attempt.id,
    workspaceId: attempt.workspaceId,
    ...(attempt.teamId === undefined ? undefined : { teamId: attempt.teamId }),
    kind: 'step_attempt',
    runId: attempt.runId,
    stepKey: attempt.stepKey,
    attempt: attempt.attempt,
    status,
    lease: {
      ...(lease === undefined ? undefined : { leaseOwnerId: lease.ownerId }),
      ...(lease?.runnerReplicaId === undefined ? undefined : { runnerReplicaId: lease.runnerReplicaId }),
      ...(lease?.leaseId === undefined ? undefined : { leaseId: lease.leaseId }),
      ...(lease?.fencingToken === undefined ? undefined : { fencingToken: lease.fencingToken }),
      ...(lease?.capacitySlot === undefined ? undefined : { capacitySlot: lease.capacitySlot }),
      ...(lease?.expiresAt === undefined ? undefined : { leaseExpiresAt: lease.expiresAt }),
      ...(lease?.lastHeartbeatAt === undefined ? undefined : { lastHeartbeatAt: lease.lastHeartbeatAt })
    },
    capacity: {},
    capabilities: [],
    sandbox: { failClosed: true },
    materialization: { sourceMode: 'none' },
    createdAt: attempt.createdAt,
    updatedAt: attempt.updatedAt
  }
}

/** The Runner's settings, or the defaults while it has none. */
function runnerSettingsOf(row: RunnerRow): RunnerSettings {
  return { ...defaultRunnerSettings(row.scopeKind === 'personal'), ...row.settingsJson }
}

const RunnerSettingChangeAction = 'runner_setting_changed'

const jsonSettingValue = (value: RunnerSettings[keyof RunnerSettings]) => (Array.isArray(value) ? [...value] : value)

const RecordedSettingChange = Schema.Struct({
  setting: RunnerSettingChangeSchema.fields.setting,
  from: RunnerSettingChangeSchema.fields.from,
  to: RunnerSettingChangeSchema.fields.to,
  source: RunnerSettingChangeSchema.fields.source
})

const decodeRecordedSettingChange = Schema.decodeUnknownOption(RecordedSettingChange)

function toRunnerSettingChange(row: typeof auditEvents.$inferSelect): RunnerSettingChange[] {
  return Option.match(decodeRecordedSettingChange(row.metadataJson), {
    onNone: () => [],
    onSome: recorded => [
      {
        id: row.id,
        ...recorded,
        actorType: row.actorType === 'agent' || row.actorType === 'delegated_agent' ? row.actorType : 'human',
        actorId: row.actorId,
        changedAt: row.createdAt.toISOString()
      }
    ]
  })
}

/**
 * The settings a Runner takes from the environment variables it reported: each one nobody has set yet, and never a
 * shared Runner's sandbox, which those variables did not give it. Undefined when it takes none.
 */
function adoptedEnvironmentSettings(row: RunnerRow, environment: RunnerSettingsUpdate) {
  const set: RunnerSettingsUpdate = row.settingsJson ?? {}
  const adopted: RunnerSettingsDraft = {}

  for (const setting of RunnerSettingNames)
    if (
      environment[setting] !== undefined &&
      set[setting] === undefined &&
      !(setting === 'sandbox' && row.scopeKind !== 'personal')
    )
      copyRunnerSetting(adopted, environment, setting)

  if (Object.keys(adopted).length === 0) return undefined

  const before = runnerSettingsOf(row)

  return { settingsJson: { ...set, ...adopted }, changes: runnerSettingChanges(before, { ...before, ...adopted }) }
}

type RunnerViewContext = {
  readonly now: Date
  readonly credentialStatus: RunnerCredentialStatus
  readonly latestVersion: string | undefined
  readonly releaseChannel: ReleaseChannel
  /** The Runs it waits for while it drains for an update, as the reader may see them. */
  readonly drainWaits: Pick<RunnerUpdateDrain, 'waitingFor' | 'othersWaitingFor'>
  /** The Runs whose Environments an update of its services waits for, as the reader may see them. */
  readonly servicesUpdateWaits: Pick<RunnerServicesUpdate, 'waitingFor' | 'othersWaitingFor'>
}

/** A Runner's applied settings; its replicas' container reports and measured room ended when it stopped heartbeating. */
function appliedSettingsOf(
  { programsInVm: _programs, ...applied }: StoredRunnerAppliedSettings,
  heartbeat: { readonly lastHeartbeatAt: string } | undefined,
  now: Date
): RunnerAppliedSettings {
  if (runnerState({ ...heartbeat, problems: [] }, now).kind !== 'offline') return applied
  const { containersOutsideSlice: _, ...rest } = withoutMeasuredRoom(applied)

  return rest
}

function toRunner(row: RunnerRow, teamGrantIds: readonly string[] = [], view: RunnerViewContext): Runner {
  const lastHeartbeatAt = row.lastHeartbeatAt === null ? undefined : row.lastHeartbeatAt.toISOString()

  const preferredHarness = DetectedHarnessIds.find(harness => harness === row.preferredHarness)

  const heartbeat = lastHeartbeatAt === undefined ? undefined : { lastHeartbeatAt }
  // What it reported it was doing ended when it stopped heartbeating.
  const offline = runnerState({ ...heartbeat, problems: [] }, view.now).kind === 'offline'

  const servicesUpdate = () => {
    if (row.servicesUpdateJson === null || offline) return undefined
    const { runIds: _, ...update } = row.servicesUpdateJson

    return { servicesUpdate: { ...update, ...view.servicesUpdateWaits } }
  }

  return {
    id: row.id,
    workspaceId: row.workspaceId,
    agentIdentityId: row.agentIdentityId,
    ownership: runnerOwnershipFromStorage(row),
    teamGrantIds: [...teamGrantIds],
    ...(row.credentialHostId === null ? undefined : { credentialHostId: row.credentialHostId }),
    name: row.name,
    ...(row.role === null ? undefined : { role: row.role }),
    status: row.status === 'disabled' ? 'disabled' : 'active',
    state: runnerState({ ...heartbeat, problems: row.problemsJson }, view.now),
    credentialStatus: view.credentialStatus,
    capabilities: claimCapabilities(row.capabilitiesJson, row.preferredHarness, row.settingsJson?.disabledHarnesses),
    ...(preferredHarness === undefined ? undefined : { preferredHarness }),
    labels: row.labels,
    ...(row.reportedVersion === null ? undefined : { version: row.reportedVersion }),
    ...(view.latestVersion === undefined ? undefined : { latestVersion: view.latestVersion }),
    container: row.inContainer,
    automaticUpdates: row.automaticUpdates,
    ...(row.updateDrainJson === null || offline
      ? undefined
      : { updateDrain: { ...row.updateDrainJson, ...view.drainWaits } }),
    ...servicesUpdate(),
    releaseChannel: view.releaseChannel,
    settings: runnerSettingsOf(row),
    explicitSettings: RunnerSettingNames.filter(name => row.settingsJson?.[name] !== undefined),
    ...(row.appliedSettingsJson === null
      ? undefined
      : { appliedSettings: appliedSettingsOf(row.appliedSettingsJson, heartbeat, view.now) }),
    ...(lastHeartbeatAt === undefined ? undefined : { lastHeartbeatAt }),
    ...(row.createdByUserId === null ? undefined : { createdByUserId: row.createdByUserId }),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  }
}

type RunnerStatusRow = Pick<
  RunnerRow,
  'problemsJson' | 'lastHeartbeatAt' | 'onlineSince' | 'problemResolvedAt' | 'personFixableProblemResolvedAt'
>

const runnerStatusColumns = {
  problemsJson: runners.problemsJson,
  lastHeartbeatAt: runners.lastHeartbeatAt,
  onlineSince: runners.onlineSince,
  problemResolvedAt: runners.problemResolvedAt,
  personFixableProblemResolvedAt: runners.personFixableProblemResolvedAt
}

const projectedStatusOf = (row: RunnerStatusRow, now: Date) =>
  projectRunnerStatus(
    {
      problems: row.problemsJson,
      lastHeartbeatAt: row.lastHeartbeatAt?.toISOString(),
      onlineSince: row.onlineSince?.toISOString(),
      problemResolvedAt: row.problemResolvedAt?.toISOString(),
      personFixableProblemResolvedAt: row.personFixableProblemResolvedAt?.toISOString()
    },
    now
  )

const toProjectedRunner = (
  row: RunnerRow,
  teamGrantIds: readonly string[] | undefined,
  view: RunnerViewContext
): ProjectedRunner => ({ ...toRunner(row, teamGrantIds, view), projectedStatus: projectedStatusOf(row, view.now) })

/** The recorded times a heartbeat at `now` that leaves `problems` open changes, from which its status since is read. */
const heartbeatTransitions = (row: RunnerRow, problems: readonly RunnerProblem[], now: Date) => {
  const resolved = resolvedRunnerProblems(row.problemsJson, problems)

  return {
    ...(isHeartbeatStale(row.lastHeartbeatAt?.toISOString(), now, DefaultRunnerHeartbeatStaleAfterSeconds)
      ? { onlineSince: now }
      : undefined),
    ...(resolved.any ? { problemResolvedAt: now } : undefined),
    ...(resolved.personFixable ? { personFixableProblemResolvedAt: now } : undefined)
  }
}

type RunnerTeamGrantRow = typeof runnerTeamGrants.$inferSelect

function toRunnerTeamGrant(row: RunnerTeamGrantRow): RunnerTeamGrant {
  return {
    id: row.id,
    runnerId: row.runnerId,
    workspaceId: row.workspaceId,
    teamId: row.teamId,
    ...(row.createdByUserId === null ? undefined : { createdByUserId: row.createdByUserId }),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  }
}

function toRunnerWorkspaceAttachment(row: typeof runnerWorkspaceAttachments.$inferSelect): RunnerWorkspaceAttachment {
  return { runnerId: row.runnerId, workspaceId: row.workspaceId, createdAt: row.createdAt.toISOString() }
}

function toRunnerLogin({ harness, kind, acceptedAt }: typeof runnerLogins.$inferSelect): RunnerLogin {
  return { harness, kind, acceptedAt: acceptedAt.toISOString() }
}

function controlCommandFromRow(row: typeof controlCommands.$inferSelect): ControlCommand {
  return {
    contractVersion: 'run.v1',
    id: row.id,
    workspaceId: row.workspaceId,
    ...(row.teamId === null ? undefined : { teamId: row.teamId }),
    target: row.targetJson,
    kind: row.kind,
    payload: row.payloadJson,
    requestedBy: row.requestedByJson,
    idempotencyKey: row.idempotencyKey,
    ...(row.expectedResourceVersion === null ? undefined : { expectedResourceVersion: row.expectedResourceVersion }),
    status: row.status,
    ...(row.rejectionJson === null
      ? undefined
      : // SAFETY: runner control commands store ControlCommand rejections in this column.
        { rejection: row.rejectionJson as NonNullable<ControlCommand['rejection']> }),
    createdAt: row.createdAt.toISOString(),
    ...(row.appliedAt === null ? undefined : { appliedAt: row.appliedAt.toISOString() })
  }
}

function toRunnerReplica(row: RunnerReplicaRow): RunnerReplica {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    runnerId: row.runnerId,
    name: row.name,
    status: row.status === 'draining' || row.status === 'disabled' ? row.status : 'active',
    healthStatus: toHealthStatus(row.healthStatus),
    drainState: row.drainState === 'draining' || row.drainState === 'drained' ? row.drainState : 'accepting',
    capacity: row.capacityJson ?? {},
    cacheHints: row.cacheHintsJson,
    ...(row.placementJson === null ? undefined : { placement: row.placementJson }),
    telemetry: row.telemetryJson,
    ...(row.lastHeartbeatAt === null ? undefined : { lastHeartbeatAt: row.lastHeartbeatAt.toISOString() }),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  }
}

function toHealthStatus(status: string): RunnerReplica['healthStatus'] {
  switch (status) {
    case 'healthy':
    case 'degraded':
    case 'unhealthy':
    case 'unknown':
      return status
    default:
      return 'unknown'
  }
}

function assertSafeCapabilities(capabilities: RunnerCapabilities) {
  const forbiddenPath = findForbiddenRunnerCapabilitiesPath(capabilities)

  if (forbiddenPath !== undefined)
    throw new BadRequestError(`Runner capabilities must not contain secrets or local paths: ${forbiddenPath}`)
}

// Keeps valid-dimension spaces even if a probe is transiently unavailable, so the catalogue does not flap during outages (AC6).
const isCatalogableEmbedderSpace = (report: { readonly dimensions: number }) =>
  report.dimensions >= 1 && report.dimensions <= MaxEmbedderDimensions

/** Upserts valid reported embedder spaces into the catalogue for each served Workspace. */
const upsertWorkspaceEmbedderSpaces = (
  transactionDb: LiveEventTransactionDb,
  workspaceIds: readonly string[],
  reports: readonly Pick<RunnerEmbedderReport, 'spaceKey' | 'model' | 'revision' | 'dimensions'>[],
  now: Date
) =>
  Effect.gen(function* () {
    const uniqueWorkspaces = [...new Set(workspaceIds)]

    const catalogable = [
      ...new Map(reports.flatMap(r => (isCatalogableEmbedderSpace(r) ? [[r.spaceKey, r]] : []))).values()
    ]

    if (uniqueWorkspaces.length === 0 || catalogable.length === 0) return

    for (const workspaceId of uniqueWorkspaces)
      for (const space of catalogable)
        yield* transactionDb
          .insert(workspaceEmbedderSpaces)
          .values({
            workspaceId,
            spaceKey: space.spaceKey,
            model: space.model,
            revision: space.revision,
            dimensions: space.dimensions,
            firstSeenAt: now,
            lastSeenAt: now
          })
          .onConflictDoUpdate({
            target: [workspaceEmbedderSpaces.workspaceId, workspaceEmbedderSpaces.spaceKey],
            set: {
              model: space.model,
              revision: space.revision,
              dimensions: space.dimensions,
              lastSeenAt: now
            }
          })
  })

/**
 * Drops any catalogued space in each Workspace that no Runner owned by or attached to that Workspace currently
 * reports via any of its replicas.
 */
const reconcileWorkspaceEmbedderSpaces = (transactionDb: LiveEventTransactionDb, workspaceIds: readonly string[]) =>
  Effect.gen(function* () {
    for (const workspaceId of new Set(workspaceIds)) {
      const ownRunners = transactionDb
        .select({ id: runners.id })
        .from(runners)
        .where(eq(runners.workspaceId, workspaceId))

      const attachedRunners = transactionDb
        .select({ id: runnerWorkspaceAttachments.runnerId })
        .from(runnerWorkspaceAttachments)
        .where(eq(runnerWorkspaceAttachments.workspaceId, workspaceId))

      const reportedSpaces = yield* transactionDb
        .selectDistinct({ spaceKey: runnerEmbedderReports.spaceKey })
        .from(runnerEmbedderReports)
        .innerJoin(runnerReplicas, eq(runnerEmbedderReports.replicaId, runnerReplicas.id))
        .where(
          and(
            gte(runnerEmbedderReports.dimensions, 1),
            lte(runnerEmbedderReports.dimensions, MaxEmbedderDimensions),
            or(inArray(runnerReplicas.runnerId, ownRunners), inArray(runnerReplicas.runnerId, attachedRunners))
          )
        )

      if (reportedSpaces.length === 0)
        yield* transactionDb.delete(workspaceEmbedderSpaces).where(eq(workspaceEmbedderSpaces.workspaceId, workspaceId))
      else
        yield* transactionDb.delete(workspaceEmbedderSpaces).where(
          and(
            eq(workspaceEmbedderSpaces.workspaceId, workspaceId),
            notInArray(
              workspaceEmbedderSpaces.spaceKey,
              reportedSpaces.map(row => row.spaceKey)
            )
          )
        )
    }
  })

/** Replaces one replica's embedder report rows and catalogues any valid spaces for every Workspace its Runner serves. */
const replaceReplicaEmbedderReports = (
  transactionDb: LiveEventTransactionDb,
  runner: Pick<RunnerRow, 'id' | 'workspaceId'>,
  replicaId: string,
  embedders: readonly RunnerEmbedderReport[],
  now: Date
) =>
  Effect.gen(function* () {
    const [replica] = yield* transactionDb
      .select({ id: runnerReplicas.id })
      .from(runnerReplicas)
      .where(
        and(
          eq(runnerReplicas.id, replicaId),
          eq(runnerReplicas.runnerId, runner.id),
          eq(runnerReplicas.workspaceId, runner.workspaceId)
        )
      )
      .limit(1)

    if (replica === undefined) return

    yield* transactionDb.delete(runnerEmbedderReports).where(eq(runnerEmbedderReports.replicaId, replicaId))

    if (embedders.length === 0) return

    yield* transactionDb.insert(runnerEmbedderReports).values(
      embedders.map(embedder => ({
        id: createId(),
        replicaId,
        workspaceId: runner.workspaceId,
        spaceKey: embedder.spaceKey,
        model: embedder.model,
        revision: embedder.revision,
        dimensions: embedder.dimensions,
        maxInputs: embedder.maxInputs,
        routeKind: embedder.route.kind,
        routeHost: embedder.route.host,
        status: embedder.status,
        reason: embedder.reason ?? null,
        reportedAt: now
      }))
    )

    const attached = yield* transactionDb
      .select({ workspaceId: runnerWorkspaceAttachments.workspaceId })
      .from(runnerWorkspaceAttachments)
      .where(eq(runnerWorkspaceAttachments.runnerId, runner.id))

    yield* upsertWorkspaceEmbedderSpaces(
      transactionDb,
      [runner.workspaceId, ...attached.map(row => row.workspaceId)],
      embedders,
      now
    )
  })

function foregroundOwnerUserId(actor: ActorContext) {
  if (actor.actorType === 'human') return actor.userId

  if (actor.actorType === 'delegated_agent') return actor.delegatedByUserId

  throw new ForbiddenError('Human owner or durable delegated actor required for foreground runner selection')
}

/**
 * Whether a heartbeat changes what readers of the live channel show: a changed value, or a new minute for the
 * last-seen time they show to the minute. A heartbeat every few seconds that changes neither appends no live event.
 */
function heartbeatShows(changed: boolean, lastHeartbeatAt: Date | null, now: Date) {
  return (
    changed ||
    lastHeartbeatAt === null ||
    Math.floor(lastHeartbeatAt.getTime() / 60_000) !== Math.floor(now.getTime() / 60_000)
  )
}

/** How long after its `iat` Agent Auth accepts a token. */
const agentAuthTokenMaxAgeSeconds = 60

/**
 * The Problem a token signed by a Runner's own key means when Agent Auth refused it, judged by Agent Auth's claim rules:
 * a clock off by enough to fail them, or else a refused credential. An expired token blames neither, since it may be a
 * replay.
 */
function refusalProblem(claims: JWTPayload, now: Date): RunnerProblemReport | undefined {
  const nowSeconds = Math.floor(now.getTime() / 1000)

  if (claims.exp === undefined || claims.exp <= nowSeconds) return undefined

  if (claims.iat === undefined || (claims.iat <= nowSeconds && nowSeconds - claims.iat <= agentAuthTokenMaxAgeSeconds))
    return {
      code: 'credential_refused',
      message: "Kitman refused this Runner's credential.",
      fix: 'Mint a Pairing Code on the Runners page and run the `kitman pair` command it shows on this machine.'
    }

  // Kitman's signers set `exp` 60 s after the machine's own time.
  const offset = claims.exp - agentAuthTokenMaxAgeSeconds - nowSeconds

  return {
    code: 'clock_skew',
    message: `This Runner's clock runs about ${Math.abs(offset)} s ${offset >= 0 ? 'ahead of' : 'behind'} Kitman's, so Kitman refused its requests.`,
    fix: 'Turn on time sync on this machine, for example with `timedatectl set-ntp true`. The Runner signs in again once its clock is right, with no need to pair it again.'
  }
}

/** How often a Runner's heartbeats look for work waiting on its version. */
const waitingCheckMillis = 5 * 60_000

const servedRelease = (latestVersion: string | undefined) =>
  latestVersion === undefined ? 'the kitman this control plane serves' : `kitman ${latestVersion}`

/** How Kitman's own update_required for its client protocol ends, which a Runner's own report does not. */
const protocolRefusal = (latestVersion: string | undefined) =>
  `so Kitman refuses its calls until it runs ${servedRelease(latestVersion)}.`

/** Why Kitman refuses a Runner on another client protocol, and how a person updates it when it cannot itself. */
function updateRequiredProblem(
  runner: Pick<RunnerRow, 'reportedVersion' | 'inContainer'>,
  sent: string | undefined,
  latestVersion: string | undefined
): RunnerProblemReport {
  const release = servedRelease(latestVersion)
  const running = runner.reportedVersion === null ? 'Its kitman' : `Its kitman ${runner.reportedVersion}`

  return {
    code: 'update_required',
    message:
      `${running} speaks client protocol ${sent ?? 'none'}, and Kitman speaks ${RunnerRpcProtocolVersion}, ${protocolRefusal(latestVersion)}`.slice(
        0,
        500
      ),
    fix: (runner.inContainer
      ? `Run it from an image with ${release}.`
      : `It updates itself to ${release}. If it stays here, mint a Pairing Code for it on the Runners page and run the command it shows on its machine.`
    ).slice(0, 500)
  }
}

/** How long after its last heartbeat a RunnerReplica's own Problems stay open, as long as its leases stay live. */
const ReplicaProblemsLiveFor = 120_000

/** A Problem's identity: its code, and the RunnerReplica it is of when only that replica sees it. */
const problemKey = (problem: Pick<RunnerProblemReport, 'code' | 'runnerReplicaId'>) =>
  problem.runnerReplicaId === undefined ? problem.code : `${problem.code}:${problem.runnerReplicaId}`

/**
 * The Problems a Runner reported, each keeping when it started and the measurement that opened it if it was already
 * open. A report replaces the Runner's Problems and those of the replica that sent it; another replica's stay while
 * that replica is live.
 */
function reportedProblems(
  open: readonly RunnerProblem[],
  reports: readonly RunnerProblemReport[],
  now: Date,
  sender: { readonly runnerReplicaId?: string; readonly liveReplicaIds: ReadonlySet<string> } = {
    liveReplicaIds: new Set()
  }
): RunnerProblem[] {
  const openByKey = new Map(open.map(problem => [problemKey(problem), problem]))

  const othersOpen = open.filter(
    ({ runnerReplicaId }) =>
      runnerReplicaId !== undefined &&
      runnerReplicaId !== sender.runnerReplicaId &&
      sender.liveReplicaIds.has(runnerReplicaId)
  )

  const reported = [...new Map(reports.map(report => [problemKey(report), report])).values()].map(
    ({ measurement, ...report }) => {
      const { startedAt, measurement: openedBy } = openByKey.get(problemKey(report)) ?? {
        startedAt: now.toISOString(),
        measurement
      }

      return { ...report, ...(openedBy === undefined ? undefined : { measurement: openedBy }), startedAt }
    }
  )

  return [
    ...othersOpen.filter(problem => !reported.some(next => problemKey(next) === problemKey(problem))),
    ...reported
  ]
}

/** Whether a heartbeat's `next` value differs from the stored one; an absent value keeps it. */
const differs = <Value>(next: Value | undefined, stored: Value) => next !== undefined && !Equal.equals(next, stored)

/** Whether applied settings changed, leaving out the measured room, which moves at nearly every heartbeat. */
const appliedSettingsDiffer = (
  next: StoredRunnerAppliedSettings | undefined,
  stored: StoredRunnerAppliedSettings | null
) => next !== undefined && differs(withoutMeasuredRoom(next), stored === null ? null : withoutMeasuredRoom(stored))

const isRunnerItself = (actor: ActorContext, runner: RunnerRow) =>
  actor.actorType === 'agent' && actor.agentId === runner.agentIdentityId && actor.runnerId === runner.id

function requireRunnerActor(actor: ActorContext, runner: RunnerRow) {
  if (!isRunnerItself(actor, runner)) {
    throw new ForbiddenError('Runner credential required')
  }
}

export function isWorkspaceOwnerOrAdminRole(role: string | undefined) {
  return role === 'owner' || role === 'admin'
}

function runnersVisibleTo(workspaceId: string, userId: string, role: string | undefined) {
  return and(
    eq(runners.workspaceId, workspaceId),
    isWorkspaceOwnerOrAdminRole(role)
      ? undefined
      : or(ne(runners.scopeKind, 'personal'), eq(runners.ownerUserId, userId))
  )
}

function runnerScopeColumns(ownership: RunnerOwnership) {
  switch (ownership.kind) {
    case 'workspace':
      return {
        scopeKind: 'workspace',
        scopeTeamId: null,
        ownerUserId: null,
        teamAccessMode: ownership.teamAccess
      } as const
    case 'team':
      return {
        scopeKind: 'team',
        scopeTeamId: ownership.teamId,
        ownerUserId: null,
        teamAccessMode: null
      } as const
    case 'personal':
      return {
        scopeKind: 'personal',
        scopeTeamId: null,
        ownerUserId: ownership.ownerUserId,
        teamAccessMode: ownership.teamAccess
      } as const
  }
}

/** Ownership without the owner's user id, which audit metadata may not hold. */
function auditedOwnership(ownership: RunnerOwnership) {
  if (ownership.kind !== 'personal') return ownership
  const { ownerUserId: _owner, ...rest } = ownership

  return rest
}

function auditActor(actor: ActorContext) {
  return actor
}

/** The Runner, or the program process it spawned, which holds a credential for its one orchestration lease. */
export type ProgramCaller = { readonly actor: ActorContext } | { readonly programCredential: string }

/** A dedicated secret, else the auth secret; test runs sign with a fixed one. */
export const stepCredentialSecret = Effect.gen(function* () {
  const configured = yield* Config.NonEmptyString('KITMAN_STEP_CREDENTIAL_SECRET').pipe(
    Config.orElse(() => Config.NonEmptyString('BETTER_AUTH_SECRET')),
    Config.option
  )

  if (Option.isSome(configured)) return configured.value.trim()

  if (Option.getOrUndefined(yield* Config.String('NODE_ENV').pipe(Config.option)) === 'test')
    return 'step-credential-test-secret'

  return yield* new InternalError({ message: 'StepAttempt credential secret is not configured' })
})

/** Capabilities forwarded from a Runner's claim-normalized view into `claimantOf` and live claims. */
export function claimantCapabilitiesOf(
  capabilities: RunnerCapabilities,
  context: {
    readonly inEnvironments: readonly RunnerVmWork[]
    readonly ownerUserId: string | undefined
    readonly recorded: readonly string[]
    readonly personal?: boolean
  }
) {
  return {
    harnesses: capabilities.harnesses,
    ...(capabilities.defaultHarness === undefined ? undefined : { defaultHarness: capabilities.defaultHarness }),
    ...(capabilities.harnessesInSrt === undefined ? undefined : { harnessesInSrt: capabilities.harnessesInSrt }),
    ...(capabilities.harnessProviders === undefined ? undefined : { harnessProviders: capabilities.harnessProviders }),
    ...(capabilities.harnessKeys === undefined ? undefined : { harnessKeys: capabilities.harnessKeys }),
    ...(capabilities.toollessMode === undefined ? undefined : { toollessMode: capabilities.toollessMode }),
    ...(capabilities.toollessHarnesses === undefined
      ? undefined
      : { toollessHarnesses: capabilities.toollessHarnesses }),
    ...vmLoginsOf({
      capabilities,
      inEnvironments: context.inEnvironments,
      ownerUserId: context.ownerUserId,
      recorded: context.recorded
    }),
    sandboxBackends: capabilities.sandboxBackends,
    ...(capabilities.runSandboxes === undefined ? undefined : { runSandboxes: capabilities.runSandboxes }),
    appliesChanges: capabilities.applyChange === true,
    pushesFinishedWork: capabilities.finishedWork === true,
    isolates: capabilities.isolate === true,
    bringsUpSurfaces: capabilities.surfaces === true,
    takesCaptures: runnerTakesCaptures({
      personal: context.personal === true,
      capabilities
    }),
    projectPlatforms: projectPlatformsOf(capabilities),
    ...(capabilities.dockerBuild === undefined
      ? undefined
      : { buildArchitecture: capabilities.dockerBuild.architecture })
  }
}

export const RunnerServiceLive = Layer.effect(
  RunnerService,
  Effect.gen(function* () {
    const db = yield* Db
    const notifications = yield* Notifications
    const workspaceAccess = yield* WorkspaceAccessService
    const runs = yield* RunService
    const liveEvents = yield* LiveEventService
    const contextPacks = yield* ContextPackService
    const standingOrdersModule = createStandingOrdersModule(db)
    const fanout = yield* Effect.serviceOption(LiveEventFanoutService)
    const programs = Option.getOrUndefined(yield* Effect.serviceOption(ProgramRunStore))
    const secretStore = Option.getOrUndefined(yield* Effect.serviceOption(SecretStore))
    const transcripts = Option.getOrUndefined(yield* Effect.serviceOption(TranscriptStore))
    const networkHostStore = Option.getOrUndefined(yield* Effect.serviceOption(NetworkHostStore))
    const registryConnections = Option.getOrUndefined(yield* Effect.serviceOption(RegistryConnectionStore))
    const policyStore = Option.getOrUndefined(yield* Effect.serviceOption(PolicyStore))

    /**
     * What the Workspace, the Team, the Run or the Step's own Agent blocks for it; subscription logins as they were when
     * it was claimed, so a Step already on one finishes.
     */
    const policiesOf = (runId: string, launch: Pick<ProgramStepLaunch, 'webSearch' | 'subscriptionsBlockedBy'>) =>
      (policyStore === undefined ? Effect.succeed<BlockedPolicies>({}) : policyStore.blockedForRun(runId)).pipe(
        Effect.map(({ subscriptions: _now, ...blocked }) => {
          const claimed =
            launch.subscriptionsBlockedBy === undefined
              ? blocked
              : { ...blocked, subscriptions: { level: launch.subscriptionsBlockedBy } }

          return launch.webSearch === undefined ? claimed : withPolicyBlock(claimed, 'webSearch', 'agent')
        }),
        Effect.mapError(error => new InternalError({ message: 'Policies could not be read', cause: error }))
      )

    /** What a Run's Workspace, Team and Run allow, and its Workspace and Team block. */
    const effectiveNetworkHosts = (input: Parameters<NetworkHostStoreValue['allowed']>[0]) =>
      (networkHostStore === undefined
        ? Effect.succeed({ allowed: [], blocked: [] })
        : networkHostStore.allowed(input)
      ).pipe(Effect.mapError(error => new InternalError({ message: 'Network hosts could not be read', cause: error })))

    /** `effectiveNetworkHosts` as a Work Unit's `hosts` and `blockedHosts`. */
    const networkHostsOf = (input: Parameters<NetworkHostStoreValue['allowed']>[0]) =>
      Effect.map(effectiveNetworkHosts(input), ({ allowed, blocked }) => ({
        ...(allowed.length === 0 ? undefined : { hosts: [...allowed] }),
        ...(blocked.length === 0 ? undefined : { blockedHosts: [...blocked] })
      }))

    /** The network hosts of a Work Unit as they are now, with the revision its heartbeats carry. */
    const currentNetworkHosts = (unit: {
      readonly runId: string
      readonly runWorkspaceId: string
      readonly runTeamId: string | null
    }) =>
      Effect.map(
        effectiveNetworkHosts({ workspaceId: unit.runWorkspaceId, teamId: unit.runTeamId, runId: unit.runId }),
        hosts => ({ revision: networkHostsRevision(hosts), ...hosts })
      )

    const latestVersion = Option.getOrUndefined(yield* Config.option(Config.NonEmptyString('KITMAN_VERSION')))

    /** A Run's Secrets in the clear, for the Work Unit a Runner was handed. */
    const deliverSecrets = (input: Parameters<SecretStoreValue['deliver']>[0]) =>
      secretStore === undefined
        ? Effect.fail(new BadRequestError('Secrets are not available'))
        : secretStore
            .deliver(input)
            .pipe(
              Effect.map(opened =>
                Object.fromEntries([...opened].map(([name, value]) => [name, Redacted.value(value)]))
              )
            )

    /** Every Secret set for the target of a named deploy, in the clear, for the Runner that was handed it. */
    const deliverDeploySecrets = (input: Parameters<SecretStoreValue['deliverToDeploy']>[0]) =>
      secretStore === undefined
        ? Effect.fail(new BadRequestError('Secrets are not available'))
        : Effect.map(secretStore.deliverToDeploy(input), opened =>
            Object.fromEntries([...opened].map(([name, value]) => [name, Redacted.value(value)]))
          )

    /** As `deliverSecrets`, with whose each is, its hosts and its version, from the rows the values came from. */
    const deliverStepSecrets = (input: Parameters<SecretStoreValue['deliverToStep']>[0]) =>
      secretStore === undefined
        ? Effect.fail(new BadRequestError('Secrets are not available'))
        : secretStore.deliverToStep(input).pipe(
            Effect.map(delivered => ({
              secrets: Object.fromEntries([...delivered.values].map(([name, value]) => [name, Redacted.value(value)])),
              secretDestinations: Object.fromEntries(delivered.destinations)
            }))
          )

    const hostEffects = Option.getOrUndefined(yield* Effect.serviceOption(HostEffects))
    const checkpoints = Option.getOrUndefined(yield* Effect.serviceOption(ObjectStorage))
    const runFileStore = Option.getOrUndefined(yield* Effect.serviceOption(RunFileStore))
    const forgeContent = Option.getOrUndefined(yield* Effect.serviceOption(ForgeContentAccess))
    const forgeTokens = Option.getOrUndefined(yield* Effect.serviceOption(ForgeTokens))
    const memoryService = Option.getOrUndefined(yield* Effect.serviceOption(MemoryService))
    const proposalService = Option.getOrUndefined(yield* Effect.serviceOption(ProposalService))
    const projectCommands = Option.getOrUndefined(yield* Effect.serviceOption(MissionCommands))
    const visionMeasures = Option.getOrUndefined(yield* Effect.serviceOption(VisionMeasures))

    const proposing =
      forgeContent === undefined || memoryService === undefined || proposalService === undefined
        ? undefined
        : programProposals({ forgeContent, memories: memoryService, proposals: proposalService })

    const workUnitOf = (workUnitId: string) =>
      programs === undefined ? Effect.undefined : programs.workUnit(workUnitId)

    const requireWorkspaceOperatorAccess = (actor: ActorContext, workspaceId: string) =>
      Effect.gen(function* () {
        const userId = yield* Effect.try({
          try: () => humanUserIdForSelfJoin(actor),
          catch: toApiError
        })

        const snapshot = yield* workspaceAccess.requireWorkspaceMember(actor, workspaceId)

        return { userId, snapshot }
      })

    const requireWorkspaceAdmin = (actor: ActorContext, workspaceId: string) =>
      Effect.gen(function* () {
        const { userId, snapshot } = yield* requireWorkspaceOperatorAccess(actor, workspaceId)

        if (!isWorkspaceOwnerOrAdminRole(snapshot.workspaceRole))
          return yield* new ForbiddenError('Workspace owner/admin required')

        return userId
      })

    /** A personal Runner's owner, in person: no agent of theirs may accept what a login risks for them. */
    const requireLoginOwner = (actor: ActorContext, runner: Pick<RunnerRow, 'name' | 'scopeKind' | 'ownerUserId'>) =>
      Effect.gen(function* () {
        if (runner.scopeKind !== 'personal') return yield* new ConflictError(sharedRunnerLoginRefusal(runner.name))

        if (actor.actorType !== 'human' || actor.userId !== runner.ownerUserId)
          return yield* new ForbiddenError(`Only ${runner.name}'s owner can add or remove its logins.`)
      })

    /** The person managing a Runner: a personal Runner's owner, or a Workspace admin. */
    const requireRunnerManager = (
      actor: ActorContext,
      runner: RunnerRow,
      change: 'it' | 'its Team access' | 'its settings' | 'its Harness holds'
    ) =>
      Effect.gen(function* () {
        const { userId, snapshot } = yield* requireWorkspaceOperatorAccess(actor, runner.workspaceId)
        const ownership = runnerOwnershipFromStorage(runner)

        if (isWorkspaceOwnerOrAdminRole(snapshot.workspaceRole)) return userId

        if (ownership.kind === 'personal' && ownership.ownerUserId === userId) return userId

        return yield* new ForbiddenError(
          ownership.kind === 'personal'
            ? `Only ${runner.name}'s owner or a Workspace admin can change ${change}.`
            : `Only a Workspace admin can change ${change === 'it' ? runner.name : `${runner.name}'s ${change.replace('its ', '')}`}.`
        )
      })

    const recordSettingChanges = (
      transactionDb: LiveEventTransactionDb,
      actor: ActorContext,
      runner: RunnerRow,
      changes: ReturnType<typeof runnerSettingChanges>,
      source: RunnerSettingChange['source']
    ) =>
      Effect.forEach(
        changes,
        ({ setting, from, to }) =>
          recordAuditEvent(transactionDb, {
            actor: auditActor(actor),
            workspaceId: runner.workspaceId,
            action: RunnerSettingChangeAction,
            entityType: 'runner',
            entityId: runner.id,
            metadata: { setting, from: jsonSettingValue(from), to: jsonSettingValue(to), source }
          }),
        { discard: true }
      )

    /** Refuses a grant change on a Runner that does not reach selected Teams, saying why. */
    const requireSelectedTeams = (runner: RunnerRow) => {
      const ownership = runnerOwnershipFromStorage(runner)

      if (servesSelectedTeams(ownership)) return Effect.void

      if (ownership.kind === 'team')
        return Effect.fail(new BadRequestError(`${runner.name} belongs to one Team and takes no grants.`))

      return Effect.fail(
        new ConflictError(
          `${runner.name} already reaches every Team ${ownership.kind === 'personal' ? 'its owner can access' : 'in the Workspace'}. Switch it to selected Teams before granting one.`
        )
      )
    }

    const findRunner = (runnerId: string) =>
      Effect.gen(function* () {
        const [row] = yield* db.select().from(runners).where(eq(runners.id, runnerId)).limit(1)

        if (!row) return yield* new NotFoundError('Runner not found')

        return row
      })

    /** Read through `database`, so a transaction sees its own writes. */
    const viewRunners = <View>(
      toView: (row: RunnerRow, teamGrantIds: readonly string[] | undefined, view: RunnerViewContext) => View,
      database: Pick<LiveEventTransactionDb, 'select'>,
      rows: readonly RunnerRow[],
      teamGrantIds: ReadonlyMap<string, readonly string[]> = new Map(),
      readIn?: string
    ) =>
      Effect.gen(function* () {
        const credentials =
          rows.length === 0
            ? []
            : yield* database
                .select({
                  runnerId: runners.id,
                  identity: betterAuthAgents.status,
                  host: agentHosts.status,
                  provisionedAt: runners.credentialProvisionedAt
                })
                .from(runners)
                .innerJoin(betterAuthAgents, eq(betterAuthAgents.id, runners.agentIdentityId))
                .leftJoin(agentHosts, eq(agentHosts.id, runners.credentialHostId))
                .where(
                  inArray(
                    runners.id,
                    rows.map(row => row.id)
                  )
                )

        const credentialStatuses = new Map(
          credentials.map(({ runnerId, identity, host, provisionedAt }) => [
            runnerId,
            runnerCredentialStatus({
              identity,
              ...(host === null || provisionedAt === null ? undefined : { host })
            })
          ])
        )

        const workspaceIds = [...new Set(rows.map(row => row.workspaceId))]

        const workspaces =
          workspaceIds.length === 0
            ? []
            : yield* database
                .select({ id: organizations.id, metadata: organizations.metadata })
                .from(organizations)
                .where(inArray(organizations.id, workspaceIds))

        const releaseChannels = new Map(workspaces.map(({ id, metadata }) => [id, workspaceReleaseChannel(metadata)]))
        const now = yield* currentDate

        const heldRuns = yield* runsHeldBy(
          database,
          rows.flatMap(row => (row.updateDrainJson === null ? [] : [row.id])),
          now
        )

        const updateWaitsFor = yield* runsNamed(database, [
          ...new Set(rows.flatMap(row => row.servicesUpdateJson?.runIds ?? []))
        ])

        const seenOf = (row: RunnerRow) => (run: { readonly workspaceId: string }) =>
          run.workspaceId === (readIn ?? row.workspaceId)

        return rows.map(row =>
          toView(row, teamGrantIds.get(row.id), {
            now,
            credentialStatus: credentialStatuses.get(row.id) ?? 'never_provisioned',
            latestVersion,
            releaseChannel: releaseChannels.get(row.workspaceId) ?? DefaultReleaseChannel,
            drainWaits: drainWaits(heldRuns.get(row.id) ?? [], seenOf(row)),
            servicesUpdateWaits: drainWaits(
              [...updateWaitsFor.values()].filter(({ runId }) => row.servicesUpdateJson?.runIds.includes(runId)),
              seenOf(row)
            )
          })
        )
      })

    const viewRunner = <View>(
      toView: Parameters<typeof viewRunners<View>>[0],
      database: Pick<LiveEventTransactionDb, 'select'>,
      row: RunnerRow,
      teamGrantIds: readonly string[] = [],
      readIn?: string
    ) =>
      Effect.flatMap(viewRunners(toView, database, [row], new Map([[row.id, teamGrantIds]]), readIn), ([runner]) =>
        runner === undefined ? Effect.die('A Runner view is missing') : Effect.succeed(runner)
      )

    type ViewedRunner = [
      database: Pick<LiveEventTransactionDb, 'select'>,
      row: RunnerRow,
      teamGrantIds?: readonly string[],
      readIn?: string
    ]

    /** A Runner as Kitman answers the Runner itself, and as its own checks read it. */
    const runnerView = (...viewed: ViewedRunner) => viewRunner(toRunner, ...viewed)

    const projectedRunnerView = (...viewed: ViewedRunner) => viewRunner(toProjectedRunner, ...viewed)

    /**
     * `applied` with the container reports of the Runner's live replicas: the sending replica's own replaces its last, and
     * a replica stopped or silent past the heartbeat window drops out. A replica counts as live while it reports.
     */
    const withReplicaContainerReports = (
      database: Pick<LiveEventTransactionDb, 'select'>,
      runner: RunnerRow,
      applied: StoredRunnerAppliedSettings,
      now: Date
    ) =>
      Effect.gen(function* () {
        const { containersOutsideSlice: reported, ...rest } = applied
        const kept = runner.appliedSettingsJson?.containersOutsideSlice

        // PostgreSQL text holds no NUL, so such an id matches no replica.
        const ids = [...new Set([...(kept ?? []), ...(reported ?? [])].map(report => report.replicaId))].filter(
          id => !id.includes('\u0000')
        )

        if (ids.length === 0) return rest

        const replicas = yield* database
          .select({
            id: runnerReplicas.id,
            name: runnerReplicas.name,
            status: runnerReplicas.status,
            lastHeartbeatAt: runnerReplicas.lastHeartbeatAt
          })
          .from(runnerReplicas)
          .where(
            and(
              eq(runnerReplicas.runnerId, runner.id),
              eq(runnerReplicas.workspaceId, runner.workspaceId),
              inArray(runnerReplicas.id, ids)
            )
          )

        const reporting = new Set((reported ?? []).map(report => report.replicaId))

        const live = new Map(
          replicas
            .filter(
              replica =>
                replica.status !== 'stopped' &&
                replica.status !== 'disabled' &&
                (reporting.has(replica.id) || heartbeatLive(replica.lastHeartbeatAt, now))
            )
            .map(replica => [replica.id, replica.name] as const)
        )

        const reports = mergeContainersOutsideSlice(kept, reported, live)

        return reports.length === 0 ? rest : { ...rest, containersOutsideSlice: reports }
      })

    const dropReplicaContainerReport = (transactionDb: LiveEventTransactionDb, runnerId: string, replicaId: string) =>
      Effect.gen(function* () {
        const [locked] = yield* transactionDb
          .select({ appliedSettingsJson: runners.appliedSettingsJson })
          .from(runners)
          .where(eq(runners.id, runnerId))
          .for('update')
          .limit(1)

        const applied = locked?.appliedSettingsJson
        const reports = applied?.containersOutsideSlice

        if (applied == null || reports === undefined || !reports.some(report => report.replicaId === replicaId)) return

        const { containersOutsideSlice: _, ...rest } = applied
        const left = reports.filter(report => report.replicaId !== replicaId)

        yield* transactionDb
          .update(runners)
          .set({ appliedSettingsJson: left.length === 0 ? rest : { ...rest, containersOutsideSlice: left } })
          .where(eq(runners.id, runnerId))
      })

    /** Tells the people who can fix a Runner about each of its Problems that was not open before. */
    const notifyOpenedProblems = (
      database: Pick<LiveEventTransactionDb, 'select'>,
      runner: RunnerRow,
      before: readonly RunnerProblem[]
    ) =>
      Effect.gen(function* () {
        const opened = runner.problemsJson.filter(
          problem =>
            // Work that waits for other work to give memory back needs nobody.
            problem.code !== 'memory_short' && !before.some(open => problemKey(open) === problemKey(problem))
        )

        for (const problem of opened) yield* notifyProblem(database, runner, problem)
      })

    /** Tells a personal Runner's owner, or a shared Runner's Workspace admins, about `problem`, unless it passes on its own. */
    const notifyProblem = (
      database: Pick<LiveEventTransactionDb, 'select'>,
      runner: RunnerRow,
      problem: Pick<RunnerProblem, 'code' | 'message' | 'fix' | 'startedAt'>
    ) =>
      isHostPressureProblem(problem)
        ? Effect.void
        : notifyRunnerPeople(database, runner, { ...problem, cause: `${problem.code}:${problem.startedAt}` })

    const notifyRunnerPeople = (
      database: Pick<LiveEventTransactionDb, 'select'>,
      runner: RunnerRow,
      problem: { readonly cause: string; readonly message: string; readonly fix: string }
    ) => notifyRunnerPeopleOf(database, runner, problem).pipe(Effect.provideService(Notifications, notifications))

    /** Tells the people who can fix a Runner that work waits on its version, once per Work Unit. */
    const notifyWorkWaiting = (runner: RunnerRow, work: WorkWaitingOnRunner) =>
      notifyRunnerPeople(db, runner, {
        cause: `work_waiting:${work.workUnitId}`,
        message: `Step ${work.step} of Run ${work.runId} waits, as no online Runner can run it: ${work.why}.`.slice(
          0,
          500
        ),
        fix: (runner.inContainer
          ? `Run it from an image with ${servedRelease(latestVersion)}.`
          : `Update it to ${servedRelease(latestVersion)} with Update now on the Runners page, or restart it if it already updated itself.`
        ).slice(0, 500)
      })

    /** When each Runner last looked for work waiting on its version, so its heartbeats look only now and then. */
    const waitingCheckedAt = new Map<string, number>()

    /** Tells the people who can fix the Runner of work that waits on its version, from its heartbeat, busy or not. */
    const noticeWorkWaiting = (runnerRow: RunnerRow) =>
      Effect.gen(function* () {
        if (programs === undefined) return
        const now = yield* currentDate
        const checkedAt = waitingCheckedAt.get(runnerRow.id)

        if (checkedAt !== undefined && now.getTime() - checkedAt < waitingCheckMillis) return
        waitingCheckedAt.set(runnerRow.id, now.getTime())

        const {
          reach,
          capabilities,
          measures,
          resolves,
          deploys,
          readsVersions,
          compares,
          readsProfileChanges,
          readsReleaseBuilds,
          runsCommands,
          readsProfiles,
          environments
        } = yield* claimantOf(runnerRow, undefined)

        if (
          capabilities.appliesChanges &&
          capabilities.pushesFinishedWork &&
          capabilities.isolates &&
          measures &&
          resolves &&
          deploys &&
          readsVersions &&
          compares &&
          capabilities.bringsUpSurfaces &&
          readsProfileChanges &&
          readsReleaseBuilds &&
          runsCommands &&
          readsProfiles
        )
          return

        const waiting = yield* programs.workWaitingOnRunner({
          ...reach,
          ...capabilities,
          ...environments,
          runnerId: runnerRow.id,
          measures,
          resolves,
          deploys,
          readsVersions,
          compares,
          readsProfileChanges,
          readsReleaseBuilds,
          runsCommands,
          readsProfiles,
          now
        })

        yield* Effect.forEach(waiting, work => notifyWorkWaiting(runnerRow, work), { discard: true })
      }).pipe(Effect.ignoreCause({ log: true, message: 'Could not tell a Runner of work waiting on its version' }))

    const validateOwnership = (workspaceId: string, ownership: RunnerOwnership) =>
      Effect.gen(function* () {
        switch (ownership.kind) {
          case 'workspace':
            return
          case 'team': {
            const [team] = yield* db
              .select({ id: teams.id })
              .from(teams)
              .where(and(eq(teams.id, ownership.teamId), eq(teams.organizationId, workspaceId)))
              .limit(1)

            if (team === undefined) return yield* new NotFoundError('Runner ownership resource not found')

            return
          }

          case 'personal': {
            const [member] = yield* db
              .select({ userId: betterAuthMembers.userId })
              .from(betterAuthMembers)
              .where(
                and(
                  eq(betterAuthMembers.organizationId, workspaceId),
                  eq(betterAuthMembers.userId, ownership.ownerUserId)
                )
              )
              .limit(1)

            if (member === undefined) return yield* new NotFoundError('Runner ownership resource not found')
          }
        }
      })

    const teamGrantIdsForRunner = (runnerId: string, workspaceId?: string) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select()
          .from(runnerTeamGrants)
          .where(
            and(
              eq(runnerTeamGrants.runnerId, runnerId),
              ...(workspaceId === undefined ? [] : [eq(runnerTeamGrants.workspaceId, workspaceId)])
            )
          )

        return rows.map(row => row.teamId)
      })

    /** The Workspace's Runners as Runner views, with every Runner's Team grants read in one statement. */
    const toRunnersWithGrants = (workspaceId: string, rows: readonly RunnerRow[]) =>
      Effect.gen(function* () {
        const grants =
          rows.length === 0
            ? []
            : yield* db
                .select({ runnerId: runnerTeamGrants.runnerId, teamId: runnerTeamGrants.teamId })
                .from(runnerTeamGrants)
                .where(
                  and(
                    eq(runnerTeamGrants.workspaceId, workspaceId),
                    inArray(
                      runnerTeamGrants.runnerId,
                      rows.map(row => row.id)
                    )
                  )
                )

        const byRunner = new Map<string, string[]>()

        for (const grant of grants)
          byRunner.set(grant.runnerId, [...(byRunner.get(grant.runnerId) ?? []), grant.teamId])

        return yield* viewRunners(toProjectedRunner, db, rows, byRunner, workspaceId)
      })

    /**
     * Tells the Runner's replicas to update to `version`; `now` switches at once, ending a drain or a wait for a quiet
     * moment. `requested`: a person asked for it on a Runner without automatic updates, so it drains at once.
     */
    const signalUpdate = (
      runner: Runner,
      version: string,
      options: { readonly now?: boolean; readonly requested?: boolean } = {}
    ) => {
      const notification = {
        workspaceId: runner.workspaceId,
        runnerId: runner.id,
        updateVersion: version,
        ...(options.now === true ? { updateNow: true } : undefined),
        ...(options.requested === true ? { updateRequested: true } : undefined)
      }

      return db.execute(sql`SELECT pg_notify('kitman_work_signal_fanout', ${encodeJsonStringSync(notification)})`)
    }

    /** A claim holds its replica's lock until it commits, so none leases through an attachment removed after this. */
    const lockReplicas = (transactionDb: Pick<LiveEventTransactionDb, 'select'>, runnerId: string) =>
      transactionDb
        .select({ id: runnerReplicas.id })
        .from(runnerReplicas)
        .where(eq(runnerReplicas.runnerId, runnerId))
        .orderBy(asc(runnerReplicas.id))
        .for('no key update')

    /** Wakes the Runner's idle slots, which reread its Workspaces, after its attachments change. */
    const signalAttachments = (runner: RunnerRow) =>
      db.execute(
        sql`SELECT pg_notify('kitman_work_signal_fanout', ${encodeJsonStringSync({ workspaceId: runner.workspaceId, runnerId: runner.id })})`
      )

    const findTeamInWorkspace = (workspaceId: string, teamId: string) =>
      Effect.gen(function* () {
        const [team] = yield* db
          .select({ id: teams.id })
          .from(teams)
          .where(and(eq(teams.id, teamId), eq(teams.organizationId, workspaceId)))
          .limit(1)

        if (team === undefined) return yield* new NotFoundError('Runner Team grant resource not found')

        return team
      })

    /** `attached` when the Runner's owner attached it to the Team's Workspace. */
    const agentIdentityHasTeamAuthority = (
      runner: Pick<RunnerRow, 'agentIdentityId' | 'workspaceId'>,
      team: { readonly workspaceId: string },
      attached = false
    ) =>
      Effect.gen(function* () {
        const [identity] = yield* db
          .select({ id: betterAuthAgents.id })
          .from(betterAuthAgents)
          .where(and(eq(betterAuthAgents.id, runner.agentIdentityId), eq(betterAuthAgents.status, 'active')))
          .limit(1)

        return identity !== undefined && (attached || runner.workspaceId === team.workspaceId)
      })

    const requireOperatorOrRunner = (actor: ActorContext, runner: RunnerRow) =>
      Effect.gen(function* () {
        if (isRunnerItself(actor, runner)) return yield* requireRunnerCredential(actor, runner)

        const { userId, snapshot } = yield* requireWorkspaceOperatorAccess(actor, runner.workspaceId)
        const ownership = runnerOwnershipFromStorage(runner)

        if (
          ownership.kind === 'personal' &&
          !isWorkspaceOwnerOrAdminRole(snapshot.workspaceRole) &&
          userId !== ownership.ownerUserId
        )
          return yield* new ForbiddenError('Only the personal runner owner or Workspace admin may inspect it')
      })

    /** The Workspaces a Runner works in that `actor` may read. */
    const servedWorkspacesReadBy = (actor: ActorContext, runner: RunnerRow) =>
      Effect.gen(function* () {
        const served = yield* workspaceIdsOf(runner)

        return isRunnerItself(actor, runner)
          ? served
          : yield* Effect.filter(served, workspaceId =>
              workspaceAccess.requireWorkspaceMember(actor, workspaceId).pipe(
                Effect.as(true),
                Effect.catchIf(
                  error => error instanceof ForbiddenError,
                  () => Effect.succeed(false)
                )
              )
            )
      })

    const requireRunnerCredential = (actor: ActorContext, runner: RunnerRow) =>
      Effect.try({
        try: () => {
          requireRunnerActor(actor, runner)

          if (
            actor.workspaceId === undefined ||
            actor.activeWorkspaceId === undefined ||
            actor.workspaceId !== runner.workspaceId ||
            actor.activeWorkspaceId !== runner.workspaceId
          )
            throw new ForbiddenError('Runner Workspace does not match the authenticated AgentIdentity Workspace')
        },
        catch: toApiError
      })

    const requireRunnerReplica = (runner: RunnerRow, replicaId: string) =>
      Effect.gen(function* () {
        const [row] = yield* db
          .select()
          .from(runnerReplicas)
          .where(
            and(
              eq(runnerReplicas.id, replicaId),
              eq(runnerReplicas.runnerId, runner.id),
              eq(runnerReplicas.workspaceId, runner.workspaceId)
            )
          )
          .limit(1)

        if (!row) return yield* new NotFoundError('RunnerReplica not found')

        return row
      })

    const requireClaimableReplica = (runner: RunnerRow, replicaId: string, deployOnly: boolean) =>
      Effect.gen(function* () {
        const row = yield* requireRunnerReplica(runner, replicaId)

        const admission = matchRunnerReplicaForWork({
          runner: yield* runnerView(db, runner),
          replica: toRunnerReplica(row),
          now: yield* currentDate,
          deployOnly
        })

        if (!admission.match)
          return yield* new BadRequestError(`RunnerReplica cannot claim work: ${admission.reasons.join(',')}`)

        return row
      })

    const replicaOf = (runnerId: string, replicaId: string) =>
      db
        .select()
        .from(runnerReplicas)
        .where(and(eq(runnerReplicas.id, replicaId), eq(runnerReplicas.runnerId, runnerId)))
        .limit(1)
        .pipe(Effect.map(rows => rows[0]))

    const requireLiveReplicaForLease = (runner: RunnerRow, replicaId: string) =>
      Effect.flatMap(replicaOf(runner.id, replicaId), row => requireLiveReplica(runner, row))

    /**
     * A lease call's Runner, RunnerReplica and Work Unit, read at once. Callers check them in the order they
     * were read in before, so a refused credential still answers ahead of a missing or stale replica.
     */
    const leaseRows = (runnerId: string, lease: { readonly runnerReplicaId: string; readonly workUnitId: string }) =>
      Effect.all(
        {
          runner: findRunner(runnerId),
          replica: replicaOf(runnerId, lease.runnerReplicaId),
          unit: workUnitOf(lease.workUnitId)
        },
        { concurrency: 'unbounded' }
      )

    const requireLiveReplica = (runner: RunnerRow, row: RunnerReplicaRow | undefined) =>
      Effect.gen(function* () {
        if (row === undefined || row.workspaceId !== runner.workspaceId)
          return yield* new NotFoundError('RunnerReplica not found')
        const replica = toRunnerReplica(row)
        const heartbeat = replica.lastHeartbeatAt === undefined ? undefined : Date.parse(replica.lastHeartbeatAt)

        // A degraded replica, one under host pressure, drains: it claims nothing new but keeps the work it holds.
        if (
          runner.status !== 'active' ||
          replica.status === 'disabled' ||
          (replica.healthStatus !== 'healthy' && replica.healthStatus !== 'degraded') ||
          heartbeat === undefined ||
          !Number.isFinite(heartbeat) ||
          (yield* Clock.currentTimeMillis) - heartbeat > 120_000
        )
          return yield* new ConflictError('RunnerReplica lease is stale or disabled')

        return row
      })

    /** The other Workspaces a personal Runner's owner attached it to and is still a member of. */
    const attachedWorkspaceIdsOf = (runner: Pick<RunnerRow, 'id' | 'scopeKind' | 'ownerUserId'>) =>
      runner.scopeKind !== 'personal' || runner.ownerUserId === null
        ? Effect.succeed<readonly string[]>([])
        : db
            .select({ workspaceId: runnerWorkspaceAttachments.workspaceId })
            .from(runnerWorkspaceAttachments)
            .innerJoin(
              betterAuthMembers,
              and(
                eq(betterAuthMembers.organizationId, runnerWorkspaceAttachments.workspaceId),
                eq(betterAuthMembers.userId, runner.ownerUserId)
              )
            )
            .where(eq(runnerWorkspaceAttachments.runnerId, runner.id))
            .orderBy(asc(runnerWorkspaceAttachments.workspaceId))
            .pipe(Effect.map(rows => rows.map(row => row.workspaceId)))

    /** The Workspaces the Runner works in: its own, and those its owner attached it to. */
    const workspaceIdsOf = (runner: RunnerRow) =>
      Effect.map(attachedWorkspaceIdsOf(runner), attached => [runner.workspaceId, ...attached])

    /** Whether the Runner works in Workspace `workspaceId`: its own, or one its owner attached it to. */
    const servesWorkspace = (runner: RunnerRow, workspaceId: string) =>
      workspaceId === runner.workspaceId
        ? Effect.succeed(true)
        : Effect.map(attachedWorkspaceIdsOf(runner), attached => attached.includes(workspaceId))

    /** Runs the Runner works for: in its own Workspace, or `attachedWork` of its owner. */
    const servedRun = (runner: Pick<RunnerRow, 'id' | 'workspaceId' | 'scopeKind' | 'ownerUserId'>) =>
      runner.scopeKind !== 'personal' || runner.ownerUserId === null
        ? eq(runRecords.workspaceId, runner.workspaceId)
        : or(
            eq(runRecords.workspaceId, runner.workspaceId),
            attachedWork(runner.id, runner.ownerUserId, {
              workspaceId: runRecords.workspaceId,
              teamId: runRecords.teamId,
              runId: runRecords.id
            })
          )

    /** requireRunnerRun for a lease row that brought its Run's Workspace along. */
    const requireRunnerRunOf = (runner: RunnerRow, row: { readonly runWorkspaceId: string }) =>
      Effect.flatMap(servesWorkspace(runner, row.runWorkspaceId), serves =>
        serves ? Effect.void : Effect.fail(new NotFoundError('Run not found'))
      )

    /** Fails unless the Runner serves the Run, read along with its Workspace. */
    const requireServedRunOf = (runner: RunnerRow, unit: { readonly runId: string; readonly runWorkspaceId: string }) =>
      Effect.gen(function* () {
        if (unit.runWorkspaceId === runner.workspaceId) return

        const [served] = yield* db
          .select({ id: runRecords.id })
          .from(runRecords)
          .where(and(eq(runRecords.id, unit.runId), servedRun(runner)))
          .limit(1)

        if (served === undefined) return yield* new NotFoundError('Run not found')
      })

    /**
     * What a Runner hears of a work signal from a Workspace its owner attached it to: all of it for a Run it serves now
     * or a Work Unit it holds, else only the wake, so it learns nothing of work its owner cannot see (ADR-0076). Its
     * owner is read at the signal, since a change of owner need not reach the subscription first.
     */
    const attachedSignal = (runnerId: string, notification: WorkSignalFanoutNotification) =>
      Effect.gen(function* () {
        const wake =
          notification.claimable === false || notification.sessionUpdated === true
            ? undefined
            : { workspaceId: notification.workspaceId }

        // `heldUnderNetworkHosts` tells the Runner only of Work Units it holds.
        if (notification.networkHostsChange !== undefined) return notification

        if (notification.runId === undefined && notification.workUnitId === undefined) return wake
        const [runner] = yield* db.select().from(runners).where(eq(runners.id, runnerId)).limit(1)

        if (runner === undefined) return wake

        const ofWorkUnit = (condition: SQL | undefined) =>
          notification.workUnitId === undefined
            ? undefined
            : exists(
                db
                  .select({ id: workUnits.id })
                  .from(workUnits)
                  .where(and(eq(workUnits.id, notification.workUnitId), eq(workUnits.runId, runRecords.id), condition))
              )

        const [heard] = yield* db
          .select({ id: runRecords.id })
          .from(runRecords)
          .where(
            and(
              notification.runId === undefined ? undefined : eq(runRecords.id, notification.runId),
              ofWorkUnit(undefined),
              or(servedRun(runner), ofWorkUnit(eq(workUnits.leaseOwnerId, runner.id)))
            )
          )
          .limit(1)

        return heard === undefined ? wake : notification
      })

    const requireRunnerRun = (runner: RunnerRow, runId: string) =>
      Effect.gen(function* () {
        const run = yield* runs.get(runId)
        yield* requireServedRunOf(runner, { runId: run.id, runWorkspaceId: run.workspaceId })

        return run
      })

    /** The setup archives of a brief's Kits that this control plane holds, highest priority first. */
    const kitArchivesOf = (workspaceId: string, kits: StepBrief['kits']) =>
      Effect.forEach(kits ?? [], (kit): Effect.Effect<readonly SetupArchive[]> =>
        programs === undefined
          ? Effect.succeed([])
          : programs.bundle({ workspaceId, digest: kit.setupDigest }).pipe(
              Effect.flatMap(archive =>
                archive === undefined
                  ? Effect.succeed([])
                  : Effect.map(decodeSetupArchive(archive), decoded => [decoded])
              ),
              Effect.orElseSucceed(() => [])
            )
      ).pipe(Effect.map(archives => archives.flat()))

    const kitSetupsOf = (workspaceId: string, kits: StepBrief['kits']) =>
      Effect.map(kitArchivesOf(workspaceId, kits), archives => archives.map(archive => archive.setup))

    /**
     * The Secrets the brief's Kits' MCP servers read. An archive that does not load reads none here; the Runner fails
     * the Step on it before launch.
     */
    const kitSecretsOf = (workspaceId: string, brief: StepBrief) =>
      Effect.map(kitSetupsOf(workspaceId, brief.kits), kitSecretNames)

    /** What an agent carrying on must hear: a brief already built holds no steers sent since. */
    const stepResumeNotes = ({ attempt, lastQuestion, questionReply, steering }: ClaimedAgentStep) =>
      questionReply !== undefined
        ? []
        : [
            ...(lastQuestion === undefined
              ? []
              : [
                  lastQuestion.answer === undefined
                    ? `Your last question to the person was closed without an answer: ${lastQuestion.prompt}`
                    : `Your last question to the person: ${lastQuestion.prompt}\n\nThe answer, which your \`ask\` call may not have returned: ${lastQuestion.answer}`
                ]),
            ...(attempt.briefJson === null
              ? []
              : steering.map(steer => `A person following this Run sent this: ${steer}`))
          ]

    /** The Step's Work Unit, or undefined once the Step failed because the Run's authority cannot see its Task. */
    const agentStepWorkUnit = (store: ProgramRunStoreValue, claimed: ClaimedAgentStep) =>
      Effect.gen(function* () {
        const { attempt, unit } = claimed

        if (
          unit.leaseOwnerId === null ||
          unit.leaseRunnerReplicaId === null ||
          unit.leaseId === null ||
          unit.fencingToken === null ||
          unit.capacitySlot === null ||
          unit.leaseExpiresAt === null ||
          unit.lastHeartbeatAt === null
        )
          return yield* new InternalError({ message: 'Claimed agent Step has no lease' })

        const lease = {
          workUnitId: attempt.id,
          leaseOwnerId: unit.leaseOwnerId,
          runnerReplicaId: unit.leaseRunnerReplicaId,
          leaseId: unit.leaseId,
          attempt: attempt.attempt,
          fencingToken: unit.fencingToken,
          capacitySlot: unit.capacitySlot
        }

        const existingBrief = attempt.briefJson

        const brief =
          existingBrief !== null
            ? yield* (() => {
                const liveArm = claimed.launch.arm

                return !isExperimentSideAttempt(attempt) &&
                  (liveArm?.design === 'paired' || liveArm?.design === 'shadow') &&
                  runs.recordStepBrief !== undefined
                  ? runs.recordStepBrief({ attemptId: attempt.id, brief: existingBrief }).pipe(
                      Effect.catch(error =>
                        Effect.logWarning('experiment_paired.record_brief_resume_failed', {
                          stepAttemptId: attempt.id,
                          experimentId: liveArm.experimentId,
                          error: error instanceof Error ? error.message : String(error)
                        }).pipe(Effect.as(existingBrief))
                      )
                    )
                  : Effect.succeed(existingBrief)
              })()
            : yield* buildProgramStepBrief(
                {
                  contextPacks,
                  standingOrdersOfRun: standingOrdersModule.ofRun,
                  tasteMemoriesOfRun: standingOrdersModule.tasteOfRun,
                  kitArchivesOf
                },
                store,
                claimed
              ).pipe(
                Effect.flatMap(built =>
                  runs.recordStepBrief === undefined
                    ? Effect.fail(new InternalError({ message: 'Step briefs are not available' }))
                    : runs.recordStepBrief({ attemptId: attempt.id, brief: built })
                ),
                Effect.catchIf(
                  error => error instanceof ForbiddenError || error instanceof NotFoundError,
                  error =>
                    store
                      .completeAgentStep(lease, {
                        status: 'failed',
                        failureSummary: `The Run's requester cannot read its Task: ${error.message}`
                      })
                      .pipe(Effect.as(undefined))
                ),
                // The claim has committed the lease: a brief that cannot be built fails the attempt now. Left to expire,
                // each retry's claim failed the same way and the Run waited on it for good.
                Effect.catchCauseIf(
                  cause => !Cause.hasInterruptsOnly(cause),
                  cause =>
                    Effect.logError('step_brief_failed', attempt.id, loggedFailure(cause)).pipe(
                      Effect.andThen(
                        store.completeAgentStep(lease, {
                          status: 'failed',
                          failureSummary: 'Kitman could not prepare this Step for its Runner'
                        })
                      ),
                      Effect.as(undefined)
                    )
                )
              )

        if (brief === undefined) return undefined

        const isToolless = brief.toolless === true
        const named = isToolless ? [] : (claimed.launch.secrets ?? [])
        const kitSecrets = isToolless ? [] : yield* kitSecretsOf(claimed.run.workspaceId, brief)

        const delivered =
          named.length === 0 && kitSecrets.length === 0
            ? undefined
            : yield* deliverStepSecrets({
                runId: attempt.runId,
                names: named,
                ifSet: kitSecrets,
                runnerId: unit.leaseOwnerId,
                recipient: attempt.stepKey
              }).pipe(
                Effect.catch(error =>
                  Effect.gen(function* () {
                    if (errorStatus(error) === 500)
                      yield* Effect.logError('step_secrets_failed', attempt.id, loggedFailure(error))
                    yield* store.completeAgentStep(lease, {
                      status: 'failed',
                      failureSummary: isDeliberate(error)
                        ? error.message
                        : 'Kitman could not deliver the Secrets of this Step'
                    })

                    return null
                  })
                )
              )

        if (delivered === null) return undefined

        const resumeNotes = stepResumeNotes(claimed)

        const hosts = isToolless
          ? undefined
          : yield* networkHostsOf({
              workspaceId: claimed.run.workspaceId,
              teamId: attempt.teamId,
              runId: attempt.runId
            })

        const policies = yield* policiesOf(attempt.runId, claimed.launch)
        const sideAttempt = isExperimentSideAttempt(attempt) ? claimed.launch.experimentSide : undefined

        return {
          kind: 'agent_step',
          id: attempt.id,
          workspaceId: attempt.workspaceId,
          ...(attempt.teamId === null ? undefined : { teamId: attempt.teamId }),
          runId: attempt.runId,
          stepKey: attempt.stepKey,
          attempt: attempt.attempt,
          resourceClass: unit.resourceClass,
          ...(resumeNotes.length === 0 ? undefined : { resumeNotes }),
          ...(claimed.questionReply === undefined ? undefined : { questionReply: claimed.questionReply }),
          ...(attempt.briefJson === null || claimed.steering.length === 0 ? undefined : { steers: claimed.steering }),
          ...(claimed.transcriptSequence === undefined
            ? undefined
            : { transcriptSequence: claimed.transcriptSequence }),
          lease: {
            leaseOwnerId: unit.leaseOwnerId,
            runnerReplicaId: unit.leaseRunnerReplicaId,
            leaseId: unit.leaseId,
            attempt: attempt.attempt,
            fencingToken: unit.fencingToken,
            capacitySlot: unit.capacitySlot,
            leaseExpiresAt: unit.leaseExpiresAt.toISOString(),
            lastHeartbeatAt: unit.lastHeartbeatAt.toISOString()
          },
          ...(attempt.deadlineAt === null ? undefined : { deadlineAt: attempt.deadlineAt.toISOString() }),
          brief,
          stepCredential: mintStepCredential(yield* stepCredentialSecret, {
            stepAttemptId: attempt.id,
            leaseId: unit.leaseId,
            fencingToken: unit.fencingToken
          }),
          checkout: isToolless ? 'none' : (attempt.checkout ?? 'none'),
          ...(sideAttempt === undefined ? undefined : { experimentSide: experimentSideGrantFor(sideAttempt) }),
          ...(isToolless || claimed.repoBinding === undefined
            ? undefined
            : { repoBinding: workUnitRepoBinding(claimed.repoBinding) }),
          ...(isToolless || sideAttempt !== undefined || attempt.branch === null
            ? undefined
            : { branch: attempt.branch }),
          ...(isToolless
            ? undefined
            : sideAttempt !== undefined
              ? { baseRevision: sideAttempt.pinnedCommitSha }
              : attempt.baseRevision === null
                ? undefined
                : { baseRevision: attempt.baseRevision }),
          ...(isToolless || claimed.baselineBranch === undefined || claimed.baselineBranch === null
            ? undefined
            : { baseline: `origin/${claimed.baselineBranch}` }),
          ...(claimed.projectPlatform === undefined ? undefined : { projectPlatform: claimed.projectPlatform }),
          ...(isToolless || claimed.repoBinding?.deployNeedsSshAgent !== true
            ? undefined
            : { deployNeedsSshAgent: true }),
          ...(isToolless ||
          claimed.repoBinding === undefined ||
          !knownToBlockSubscriptions(claimed.repoBinding, claimed.run)
            ? undefined
            : { subscriptionsBlocked: true }),
          ...(isToolless || claimed.launch.network === undefined ? undefined : { network: claimed.launch.network }),
          ...hosts,
          ...(Object.keys(policies).length === 0 ? undefined : { policies }),
          ...(claimed.launch.sandbox === undefined ? undefined : { sandbox: claimed.launch.sandbox }),
          ...(claimed.run.sandbox === null ? undefined : { runSandbox: claimed.run.sandbox }),
          ...delivered,
          ...(claimed.runBaseRevision === undefined ? undefined : { runBaseRevision: claimed.runBaseRevision }),
          ...(isToolless ||
          sideAttempt !== undefined ||
          claimed.launch.mergeTarget === undefined ||
          attempt.checkout !== 'write'
            ? undefined
            : { mergeTarget: claimed.launch.mergeTarget }),
          ...(claimed.launch.leavesConflicts === true ? { leavesConflicts: true as const } : undefined),
          ...(isToolless ||
          sideAttempt !== undefined ||
          claimed.launch.applyChange === undefined ||
          attempt.checkout !== 'write'
            ? undefined
            : { applyChange: claimed.launch.applyChange }),
          ...(claimed.launch.surfaces === undefined ? undefined : { surfaces: claimed.launch.surfaces }),
          ...(sideAttempt !== undefined || claimed.launch.finishedWork !== true
            ? undefined
            : { finishedWork: true as const }),
          ...(claimed.launch.ranIn === undefined ? undefined : { ranIn: claimed.launch.ranIn }),
          ...(claimed.launch.wayIn === undefined ? undefined : { wayIn: claimed.launch.wayIn })
        } satisfies AgentStepWorkUnit
      })

    const captureWorkUnit = ({ attempt, unit, repoBinding, capture }: CaptureClaim) =>
      Effect.gen(function* () {
        if (
          unit.leaseOwnerId === null ||
          unit.leaseRunnerReplicaId === null ||
          unit.leaseId === null ||
          unit.fencingToken === null ||
          unit.capacitySlot === null ||
          unit.leaseExpiresAt === null ||
          unit.lastHeartbeatAt === null
        )
          return yield* new InternalError({ message: 'Claimed capture has no lease' })

        return {
          kind: 'capture',
          id: attempt.id,
          workspaceId: attempt.workspaceId,
          ...(attempt.teamId === null ? undefined : { teamId: attempt.teamId }),
          runId: attempt.runId,
          stepKey: attempt.stepKey,
          attempt: attempt.attempt,
          lease: {
            leaseOwnerId: unit.leaseOwnerId,
            runnerReplicaId: unit.leaseRunnerReplicaId,
            leaseId: unit.leaseId,
            attempt: attempt.attempt,
            fencingToken: unit.fencingToken,
            capacitySlot: unit.capacitySlot,
            leaseExpiresAt: unit.leaseExpiresAt.toISOString(),
            lastHeartbeatAt: unit.lastHeartbeatAt.toISOString()
          },
          repoBinding: workUnitRepoBinding(repoBinding),
          capture
        } satisfies CaptureWorkUnit
      })

    const verificationWorkUnit = (
      claimed: VerificationClaim
    ): Effect.Effect<VerificationWorkUnit | undefined, InternalError> => {
      const { verification, unit } = claimed

      if (
        unit.leaseOwnerId === null ||
        unit.leaseRunnerReplicaId === null ||
        unit.leaseId === null ||
        unit.fencingToken === null ||
        unit.capacitySlot === null ||
        unit.leaseExpiresAt === null ||
        unit.lastHeartbeatAt === null
      )
        return Effect.fail(new InternalError({ message: 'Claimed verification has no lease' }))

      const workUnit = {
        kind: 'verification',
        id: verification.id,
        workspaceId: verification.workspaceId,
        ...(verification.teamId === null ? undefined : { teamId: verification.teamId }),
        runId: verification.runId,
        stepKey: verification.step,
        lease: {
          leaseOwnerId: unit.leaseOwnerId,
          runnerReplicaId: unit.leaseRunnerReplicaId,
          leaseId: unit.leaseId,
          attempt: verification.attempt,
          fencingToken: unit.fencingToken,
          capacitySlot: unit.capacitySlot,
          leaseExpiresAt: unit.leaseExpiresAt.toISOString(),
          lastHeartbeatAt: unit.lastHeartbeatAt.toISOString()
        },
        repoBinding: workUnitRepoBinding(claimed.repoBinding),
        ...(claimed.projectPlatform === undefined ? undefined : { projectPlatform: claimed.projectPlatform }),
        ...(claimed.runSandbox === undefined ? undefined : { runSandbox: claimed.runSandbox }),
        ...(claimed.repoBinding.deployNeedsSshAgent ? { deployNeedsSshAgent: true } : undefined),
        ...(knownToBlockSubscriptions(claimed.repoBinding, claimed.run) ? { subscriptionsBlocked: true } : undefined),
        revision: verification.revision,
        ...(claimed.baselineBranch === null ? undefined : { baseline: `origin/${claimed.baselineBranch}` }),
        checks: [...verification.checksJson],
        ...(verification.measureJson === null ? undefined : { measure: verification.measureJson }),
        ...(verification.resolveJson === null ? undefined : { resolve: verification.resolveJson }),
        ...(verification.deployJson === null
          ? undefined
          : {
              deploy: {
                ...verification.deployJson,
                ...(claimed.runsDeployScript ? { runsScript: true } : undefined),
                ...(verification.releasedJson === null ? undefined : { released: verification.releasedJson })
              }
            }),
        ...(verification.versionsJson === null ? undefined : { versions: verification.versionsJson }),
        ...(verification.compareJson === null ? undefined : { compare: verification.compareJson }),
        ...(verification.profileChangeJson === null ? undefined : { profileChange: verification.profileChangeJson }),
        ...(verification.releaseBuildJson === null ? undefined : { releaseBuild: verification.releaseBuildJson }),
        ...(verification.trainJson === null ? undefined : { train: verification.trainJson }),
        ...(verification.surfacesJson === null ? undefined : { surfaces: verification.surfacesJson }),
        ...(verification.requestJson?.changedSince === undefined
          ? undefined
          : { changedSince: verification.requestJson.changedSince }),
        ...(verification.heldWorkJson === null ? undefined : { heldWork: verification.heldWorkJson }),
        resourceClass: unit.resourceClass
      } satisfies VerificationWorkUnit

      return Effect.gen(function* () {
        const hosts = yield* networkHostsOf({
          workspaceId: verification.workspaceId,
          teamId: verification.teamId,
          runId: verification.runId
        })

        const { leaseExpiresAt: _expires, lastHeartbeatAt: _heartbeat, ...lease } = workUnit.lease

        const held = { ...lease, workUnitId: verification.id }

        const deploySecrets =
          verification.releasedJson === null || !claimed.runsDeployScript
            ? {}
            : yield* orFailVerification(
                held,
                deliverDeploySecrets({ verificationId: verification.id, runnerId: lease.leaseOwnerId })
              )

        if (deploySecrets === null) return undefined
        const command = verification.commandJson === null ? undefined : yield* commandWork(claimed, held, deploySecrets)

        if (command === null) return undefined
        const { deploy } = workUnit

        const checkFiles = yield* checkFileRoom(
          { workspaceId: verification.workspaceId, runId: verification.runId },
          verification.checksJson.length
        )

        return {
          ...workUnit,
          ...hosts,
          ...(deploy === undefined || Object.keys(deploySecrets).length === 0
            ? undefined
            : { deploy: { ...deploy, deploySecrets } }),
          ...(command === undefined ? undefined : { command }),
          ...(checkFiles === undefined ? undefined : { checkFiles })
        }
      })
    }

    /** A log for each check at the head, at the baseline and once more on a fresh service. */
    const logsPerCheck = 3

    /**
     * The files a verification's checks may keep beyond their logs, so a check that leaves many cannot crowd out a later
     * check's log; left out when the Run's room cannot be read, so its checks keep what they can. Checks a Repository
     * Profile declares are counted once Kitman resolves them, so a claim before that leaves it out.
     */
    const checkFileRoom = (run: { readonly workspaceId: string; readonly runId: string }, checkCount: number) =>
      runFileStore === undefined || checkCount === 0
        ? Effect.undefined
        : runFileStore.fileRoom(run).pipe(
            Effect.map(room => Math.max(0, room - logsPerCheck * checkCount)),
            Effect.orElseSucceed(() => undefined)
          )

    /** Fails the verification when its Secrets cannot be delivered, and is null then. */
    const orFailVerification = <A>(lease: ProgramLease, delivery: Effect.Effect<A, Error>) =>
      delivery.pipe(
        Effect.catch(error =>
          Effect.gen(function* () {
            if (errorStatus(error) === 500)
              yield* Effect.logError('command_secrets_failed', lease.workUnitId, loggedFailure(error))

            if (programs !== undefined)
              yield* programs
                .completeVerification(lease, {
                  status: 'failed',
                  failureSummary: isDeliberate(error)
                    ? error.message
                    : 'Kitman could not deliver the Secrets of this command'
                })
                .pipe(Effect.ignore)

            return null
          })
        )
      )

    /**
     * A command as its Runner runs it, which reads its line from the base branch's Repository Profile, with its Secrets'
     * values and the hosts each may go to, and the `deploySecrets` of the target it deploys to. One whose Secrets cannot
     * be delivered fails, and is null.
     */
    const commandWork = (
      claimed: VerificationClaim,
      lease: ProgramLease,
      deploySecrets: Readonly<Record<string, string>>
    ) =>
      Effect.gen(function* () {
        const { verification } = claimed
        const launched = verification.commandJson

        if (launched === null) return yield* new InternalError({ message: 'Claimed command has no request' })

        const { releaseShips: _releaseShips, ...spec } = launched

        // It ran already and only its push is left, so it is given none of its Secrets.
        if (verification.heldWorkJson !== null) return spec

        // Only looks for the file, so it is given none of the command's Secrets or image digests.
        if (spec.run === deployCommandName && !claimed.runsDeployScript) {
          const { digests: _digests, ...findsOnly } = spec

          return { ...findsOnly, findsOnly: true as const }
        }

        const names = (spec.secrets ?? []).filter(name => !(name in deploySecrets))

        const delivered =
          names.length === 0
            ? undefined
            : yield* orFailVerification(
                lease,
                deliverStepSecrets({
                  runId: verification.runId,
                  names,
                  runnerId: lease.leaseOwnerId,
                  recipient: verification.step
                })
              )

        if (delivered === null) return null

        return {
          ...spec,
          ...(verification.releasedJson === null ? undefined : { released: verification.releasedJson }),
          ...(Object.keys(deploySecrets).length === 0 ? undefined : { deploySecrets }),
          ...(delivered === undefined
            ? undefined
            : { secretValues: delivered.secrets, secretDestinations: delivered.secretDestinations })
        } satisfies CommandWork
      })

    /** A Runner's own identity and credential host, keyed when `key` is given. */
    const insertRunnerIdentity = (
      database: LiveEventTransactionDb,
      input: {
        readonly name: string
        readonly userId: string
        readonly key?: { readonly publicKey: string; readonly kid: string | null }
        readonly now: Date
      }
    ) =>
      Effect.gen(function* () {
        const { name, userId, key, now } = input
        const hostId = createId()
        const keyed = key === undefined ? undefined : { ...key, activatedAt: now }

        yield* database
          .insert(agentHosts)
          .values({
            id: hostId,
            name,
            userId,
            defaultCapabilities: encodeJsonStringSync(PersonalDevelopmentProfile.capabilityNames),
            status: 'active',
            ...keyed,
            createdAt: now,
            updatedAt: now
          })
          .returning()

        const [identity] = yield* database
          .insert(betterAuthAgents)
          .values({
            id: createId(),
            name,
            hostId,
            status: 'active',
            mode: 'autonomous',
            publicKey: 'pending-public-key',
            ...keyed,
            createdAt: now,
            updatedAt: now
          })
          .returning()

        if (identity === undefined)
          return yield* new InternalError({ message: 'Runner identity insert did not return a row' })

        yield* database
          .insert(agentCapabilityGrants)
          .values(
            PersonalDevelopmentProfile.capabilityNames.map(capabilityName => ({
              id: createId(),
              agentId: identity.id,
              capability: capabilityName,
              grantedBy: userId,
              status: 'active',
              reason: PersonalDevelopmentProfileName,
              constraints: null,
              createdAt: now,
              updatedAt: now
            }))
          )
          .returning()

        return { id: identity.id, hostId }
      })

    const revokeRunnerIdentity = (
      database: LiveEventTransactionDb,
      runner: Pick<RunnerRow, 'agentIdentityId' | 'credentialHostId'>,
      now: Date
    ) =>
      Effect.gen(function* () {
        yield* database
          .update(betterAuthAgents)
          .set({ status: 'revoked', updatedAt: now })
          .where(eq(betterAuthAgents.id, runner.agentIdentityId))

        if (runner.credentialHostId !== null)
          yield* database
            .update(agentHosts)
            .set({ status: 'revoked', updatedAt: now })
            .where(eq(agentHosts.id, runner.credentialHostId))

        invalidateAgentSessionCache(runner.agentIdentityId)
      })

    /** A member registers their own personal Runner; a Workspace admin registers a shared one. */
    const runnerRegistrant = (actor: ActorContext, workspaceId: string, ownership: RunnerOwnership | undefined) =>
      Effect.gen(function* () {
        if (ownership !== undefined && ownership.kind !== 'personal') {
          const userId = yield* requireWorkspaceAdmin(actor, workspaceId)
          yield* validateOwnership(workspaceId, parseOwnership(ownership))

          return { userId, ownership }
        }

        if (actor.actorType !== 'human')
          return yield* new ForbiddenError('Human session required for personal runner setup')

        if (ownership !== undefined && ownership.ownerUserId !== actor.userId)
          return yield* new BadRequestError('Personal runner setup owns the runner for the current user')

        yield* workspaceAccess.requireWorkspaceMember(actor, workspaceId)

        return {
          userId: actor.userId,
          ownership: { kind: 'personal', ownerUserId: actor.userId, teamAccess: 'all' } satisfies RunnerOwnership
        }
      })

    /** A program agent Step the Runner was last leased; its lease may have just ended with the Session. */
    const heldAgentStep = (actor: ActorContext, runnerId: string, workUnitId: string) =>
      Effect.gen(function* () {
        const runner = yield* findRunner(runnerId)
        yield* requireRunnerCredential(actor, runner)

        const [step] = yield* db
          .select({ leaseOwnerId: workUnits.leaseOwnerId })
          .from(workUnits)
          .where(and(eq(workUnits.id, workUnitId), eq(workUnits.kind, 'agent_step')))
          .limit(1)

        if (step === undefined) return yield* new NotFoundError('Agent Step not found')

        if (step.leaseOwnerId !== null && step.leaseOwnerId !== runner.id)
          return yield* new ForbiddenError('The agent Step belongs to another Runner')
      })

    /** The Teams whose work the Runner may run. */
    const runnerTeamIds = (runner: Runner) =>
      runner.ownership.kind === 'team'
        ? Effect.succeed([runner.ownership.teamId])
        : servesSelectedTeams(runner.ownership)
          ? Effect.succeed(runner.teamGrantIds)
          : db
              .select({ id: teams.id })
              .from(teams)
              .where(eq(teams.organizationId, runner.workspaceId))
              .pipe(Effect.map(rows => rows.map(team => team.id)))

    /** What the Runner can claim: the work it reaches, for one Team when `teamId` names one, and what it can run. */
    const claimantOf = (runnerRow: RunnerRow, teamId: string | undefined) =>
      Effect.gen(function* () {
        const ownership = runnerOwnershipFromStorage(runnerRow)

        const runner = yield* runnerView(
          db,
          runnerRow,
          servesSelectedTeams(ownership) ? yield* teamGrantIdsForRunner(runnerRow.id, runnerRow.workspaceId) : undefined
        )

        const wholeWorkspace = teamId === undefined && ownership.kind === 'workspace' && ownership.teamAccess === 'all'

        // A Runner of every Team has the claim check the work's Team, rather than list the Workspace's first.
        const everyTeam =
          wholeWorkspace || (teamId === undefined && ownership.kind === 'personal' && ownership.teamAccess === 'all')

        const teamIds = teamId !== undefined ? [teamId] : everyTeam ? [] : yield* runnerTeamIds(runner)

        // A claim for one Team stays in the Runner's own Workspace; the claim itself checks each attachment again.
        const attachedWorkspaceIds = teamId === undefined ? yield* attachedWorkspaceIdsOf(runnerRow) : []

        const ownerUserId = runner.ownership.kind === 'personal' ? runner.ownership.ownerUserId : undefined
        const personalOwner = ownerUserId === undefined ? undefined : { personalOwnerUserId: ownerUserId }

        const inEnvironments = environmentWorkOf({
          settings: runnerSettingsOf(runnerRow),
          appliedSettings: runnerRow.appliedSettingsJson ?? undefined
        })

        const recorded = yield* db
          .select({ harness: runnerLogins.harness })
          .from(runnerLogins)
          .where(eq(runnerLogins.runnerId, runnerRow.id))

        return {
          runner,
          reach: {
            ...personalOwner,
            workspaceId: runnerRow.workspaceId,
            teamIds,
            everyTeam,
            wholeWorkspace,
            attachedWorkspaceIds
          },
          capabilities: claimantCapabilitiesOf(runner.capabilities, {
            inEnvironments,
            ownerUserId,
            recorded: recorded.map(({ harness }) => harness),
            personal: ownership.kind === 'personal'
          }),
          measures: runner.capabilities.measure === true,
          resolves: runner.capabilities.resolve === true,
          /**
           * Its slots' claims take a `resolveRevisions` Step; a Runner that resolves beside its slots claims it apart, and
           * a `profileChange` or `releaseBuild` with it.
           */
          slotsResolve: runner.capabilities.resolve === true && runner.capabilities.resolveBesideSlots !== true,
          deploys: runner.capabilities.deploy === true,
          deploysBesideSlots: runner.capabilities.unnamedDeployBesideSlots === true,
          deploysToNamedTargets:
            runner.capabilities.deployFromRelease === true && runner.capabilities.deploySecrets === true,
          readsVersions: runner.capabilities.versions === true,
          compares: runner.capabilities.compare === true,
          readsProfileChanges: runner.capabilities.profileChange === true,
          slotsReadProfileChanges:
            runner.capabilities.profileChange === true && runner.capabilities.resolveBesideSlots !== true,
          readsReleaseBuilds: runner.capabilities.releaseBuild === true,
          slotsReadReleaseBuilds:
            runner.capabilities.releaseBuild === true && runner.capabilities.resolveBesideSlots !== true,
          runsCommands: runner.capabilities.command === true,
          readsProfiles: runner.capabilities.profile === true,
          environments: {
            inEnvironments,
            environmentMemoryMib: runner.capabilities.environmentMemoryMib
          }
        }
      })

    const observeRoom = <A>(effect: Effect.Effect<A, Error>) =>
      Effect.gen(function* () {
        const hooks = yield* RunnerRoomHooks

        if (!hooks.enabled) return undefined

        return yield* effect.pipe(
          Effect.catchCause(cause => Effect.as(Effect.logWarning('room_plan_record_failed', cause), undefined))
        )
      })

    const roomClaimantOf = (
      runnerRow: RunnerRow,
      teamId?: string,
      extra?: { readonly runnerReplicaId?: string | undefined; readonly pool?: 'io' | 'compute' | undefined }
    ) =>
      Effect.map(claimantOf(runnerRow, teamId), claimant => ({
        ...claimant.reach,
        runnerId: runnerRow.id,
        runnerReplicaId: extra?.runnerReplicaId,
        pool: extra?.pool,
        settings: runnerSettingsOf(runnerRow),
        appliedSettings: runnerRow.appliedSettingsJson ?? undefined,
        capabilities: claimant.capabilities,
        measures: claimant.measures,
        resolves: claimant.resolves,
        deploys: claimant.deploys,
        deploysBesideSlots: claimant.deploysBesideSlots,
        readsVersions: claimant.readsVersions,
        compares: claimant.compares,
        readsProfileChanges: claimant.readsProfileChanges,
        readsReleaseBuilds: claimant.readsReleaseBuilds,
        runsCommands: claimant.runsCommands,
        readsProfiles: claimant.readsProfiles,
        isolates: claimant.capabilities.isolates,
        pushesFinishedWork: claimant.capabilities.pushesFinishedWork,
        projectPlatforms: claimant.capabilities.projectPlatforms,
        buildArchitecture: claimant.capabilities.buildArchitecture,
        inEnvironments: claimant.environments.inEnvironments,
        environmentMemoryMib: claimant.environments.environmentMemoryMib
      }))

    const checkpointRunner = (actor: ActorContext, runnerId: string) =>
      Effect.gen(function* () {
        if (programs === undefined) return yield* new BadRequestError('Step checkpoints are not available')
        const runner = yield* findRunner(runnerId)
        yield* requireRunnerCredential(actor, runner)

        return { programs, runner }
      })

    /** The binding's git credential through its Workspace's ForgeConnection, as narrow as the forge can make it. */
    const bindingCredential = (binding: typeof repoBindings.$inferSelect, request: ForgeTokenRequest) =>
      Effect.gen(function* () {
        if (forgeTokens === undefined) return undefined
        const connection = yield* bindingForgeConnection(db, binding)

        if (connection === undefined) return undefined

        // GitHub takes an installation token as the password of `x-access-token`, GitLab any of its tokens of `oauth2`.
        return {
          username: binding.provider === 'github' ? 'x-access-token' : 'oauth2',
          password: yield* forgeTokens.forRunner(connection, binding, request)
        }
      })

    const findRepoBinding = (repoBindingId: string) =>
      Effect.map(db.select().from(repoBindings).where(eq(repoBindings.id, repoBindingId)), ([binding]) => binding)

    /** `servedRepository`; a Runner that may not serve the RepoBinding is told no more than that it isn't there. */
    const requireServedRepository = (runner: RunnerRow, repoBindingId: string) =>
      Effect.gen(function* () {
        // PostgreSQL text holds no NUL, so no RepoBinding has such an id.
        const served = repoBindingId.includes('\u0000')
          ? undefined
          : yield* servedRepository(db, runner.id, repoBindingId)

        return served ?? (yield* new NotFoundError('RepoBinding not found'))
      })

    /** What a Runner names to ask for forge access. */
    type ForgeAccessSubject =
      | { readonly workUnitId: string; readonly leaseId: string }
      | { readonly repoBindingId: string }

    type ForgeAccessAsked = {
      readonly subject: ForgeAccessSubject
      readonly purpose: ForgeAccessPurpose
      /** One of a command's further repositories, which only a token for it alone serves. */
      readonly repository?: string | undefined
    }

    const subjectWorkspaceId = (subject: ForgeAccessSubject) =>
      'workUnitId' in subject
        ? Effect.map(workUnitOf(storableText(subject.workUnitId)), unit => unit?.runWorkspaceId)
        : Effect.map(findRepoBinding(storableText(subject.repoBindingId)), binding => binding?.workspaceId)

    /** The Runner's own text: what the audit log does not take would keep the refusal out of it. */
    const auditableId = (id: string) =>
      redactDurableSurface(storableText(redactCredentials(storableText(id)).slice(0, 240))).value

    /**
     * Audited in the subject's Workspace when the Runner works there, else in the Runner's own. A failure to audit is
     * only logged: in the refusal's place it would read as an outage, and the Runner would use its own git auth.
     */
    const auditAccessRefusal = (
      actor: ActorContext,
      runner: RunnerRow,
      refused: {
        readonly action: 'forge_access_refused' | 'registry_push_refused'
        readonly subject: ForgeAccessSubject
        readonly asked: AuditEventMetadata
        readonly refusal: Error
      }
    ) =>
      Effect.gen(function* () {
        const workspaceId = yield* subjectWorkspaceId(refused.subject)
        const served = workspaceId !== undefined && (yield* servesWorkspace(runner, workspaceId))

        yield* recordAuditEvent(db, {
          actor: auditActor(actor),
          workspaceId: served ? workspaceId : runner.workspaceId,
          action: refused.action,
          entityType: 'runner',
          entityId: runner.id,
          metadata: {
            runnerId: runner.id,
            ...('workUnitId' in refused.subject
              ? { workUnitId: auditableId(refused.subject.workUnitId) }
              : { repoBindingId: auditableId(refused.subject.repoBindingId) }),
            ...refused.asked,
            reason:
              'code' in refused.refusal && RuntimeType.isString(refused.refusal.code) ? refused.refusal.code : 'refused'
          }
        })
      }).pipe(
        Effect.catchCause(cause =>
          Effect.logError('access_refusal_audit_failed', runner.id, refused.action, loggedFailure(cause))
        )
      )

    /** The credential for `purpose` in the RepoBinding `allowed` answers, auditing whatever refuses it. */
    const auditedForgeAccess = (
      actor: ActorContext,
      runnerId: string,
      asked: ForgeAccessAsked,
      allowed: (runner: RunnerRow) => Effect.Effect<typeof repoBindings.$inferSelect, Error>
    ) =>
      Effect.gen(function* () {
        const runner = yield* findRunner(runnerId)

        return yield* requireRunnerCredential(actor, runner).pipe(
          Effect.andThen(allowed(runner)),
          Effect.flatMap(binding =>
            Effect.gen(function* () {
              const workflows =
                programs !== undefined &&
                asked.purpose === 'push' &&
                asked.repository === undefined &&
                'workUnitId' in asked.subject &&
                (yield* programs.workflowsGranted(asked.subject.workUnitId))

              return yield* bindingCredential(binding, {
                runnerId: runner.id,
                purpose: asked.purpose,
                ...(asked.repository === undefined ? undefined : { narrowOnly: true }),
                ...(workflows ? { workflows } : undefined)
              })
            })
          ),
          Effect.filterOrFail(
            credential => credential !== undefined || asked.repository === undefined,
            () =>
              new ApplicationError('capability_denied', `No connection of this Workspace reaches ${asked.repository}`)
          ),
          Effect.tapError(refusal =>
            errorStatus(refusal) >= 500
              ? Effect.void
              : auditAccessRefusal(actor, runner, {
                  action: 'forge_access_refused',
                  subject: asked.subject,
                  asked: {
                    purpose: asked.purpose,
                    ...(asked.repository === undefined ? undefined : { repository: auditableId(asked.repository) })
                  },
                  refusal
                })
          )
        )
      })

    const authorizedProgramLease = (caller: ProgramCaller, runnerId: string, lease: ProgramLease) =>
      Effect.gen(function* () {
        if (programs === undefined) return yield* new BadRequestError('Program Runs are not available')
        const { runner, replica, unit: program } = yield* leaseRows(runnerId, lease)

        if ('actor' in caller) yield* requireRunnerCredential(caller.actor, runner)
        else if (!programCredentialMatches(yield* stepCredentialSecret, caller.programCredential, lease))
          return yield* new ForbiddenError('The program credential is for another lease')
        yield* requireLiveReplica(runner, replica)

        if (program?.kind !== 'orchestration') return yield* new NotFoundError('Work Unit not found')

        if (!('actor' in caller) && (program.status !== 'active' || program.leaseId !== lease.leaseId))
          return yield* new ForbiddenError('The program credential’s lease is no longer held')

        if (lease.leaseOwnerId !== runner.id) return yield* new ForbiddenError('The lease belongs to another Runner')
        yield* requireRunnerRunOf(runner, program)

        return { programs, runner, program }
      })

    const authorizedVerificationLease = (actor: ActorContext, runnerId: string, lease: ProgramLease) =>
      Effect.gen(function* () {
        if (programs === undefined) return yield* new BadRequestError('Program Runs are not available')
        const runner = yield* findRunner(runnerId)
        yield* requireRunnerCredential(actor, runner)
        yield* requireLiveReplicaForLease(runner, lease.runnerReplicaId)
        const unit = yield* workUnitOf(lease.workUnitId)

        if (unit?.kind !== 'verification') return yield* new NotFoundError('Verification not found')

        if (lease.leaseOwnerId !== runner.id) return yield* new ForbiddenError('The lease belongs to another Runner')
        yield* requireRunnerRunOf(runner, unit)

        return { programs, runner, runId: unit.runId, workspaceId: unit.runWorkspaceId }
      })

    /** What judges a Surface, for the Runner that holds the agent or `capture` Step's lease. */
    const surfaceJudge = (actor: ActorContext, runnerId: string, lease: ProgramLease) =>
      Effect.gen(function* () {
        if (hostEffects === undefined) return yield* new BadRequestError('Host effects are not available')
        const runner = yield* findRunner(runnerId)
        yield* requireRunnerCredential(actor, runner)
        yield* requireLiveReplicaForLease(runner, lease.runnerReplicaId)
        const unit = yield* workUnitOf(lease.workUnitId)

        if (unit?.kind !== 'agent_step') return yield* new NotFoundError('Agent Step not found')

        if (lease.leaseOwnerId !== runner.id) return yield* new ForbiddenError('The lease belongs to another Runner')

        if (unit.leaseId !== lease.leaseId)
          return yield* new ApplicationError('stale_lease', 'The lease does not match')
        yield* requireRunnerRunOf(runner, unit)

        return { hostEffects, runId: unit.runId }
      })

    /** The approved definition of a Surface, for the Runner that holds the agent or `capture` Step's lease. */
    const approvedStepSurface = (actor: ActorContext, runnerId: string, lease: ProgramLease, ref: SurfaceRef) =>
      Effect.flatMap(surfaceJudge(actor, runnerId, lease), judge => judge.hostEffects.approvedSurface(lease, ref))

    const authorizeProgramLease = (caller: ProgramCaller, runnerId: string, lease: ProgramLease) =>
      Effect.map(authorizedProgramLease(caller, runnerId, lease), authorized => authorized.programs)

    /** Presigns a Run File for the StepAttempt's agent, and audits it as the agent of the Runner that holds its lease. */
    const issueStepFileUrl = (
      store: RunFileStoreValue,
      stepAttemptId: string,
      file: { readonly workspaceId: string; readonly runId: string; readonly fileId: string }
    ) =>
      Effect.gen(function* () {
        const [presigned] = yield* store.urls({ workspaceId: file.workspaceId, runId: file.runId }, [file.fileId])

        if (presigned === undefined) return undefined
        const { lease } = yield* runs.getStepAttempt(stepAttemptId)

        if (lease === undefined) return yield* new ApplicationError('stale_lease', 'StepAttempt is no longer running')
        const runner = yield* findRunner(lease.ownerId)

        yield* recordAuditEvent(db, {
          actor: { actorType: 'agent', actorId: runner.agentIdentityId },
          workspaceId: file.workspaceId,
          action: 'run_file_urls_issued',
          entityType: 'run',
          entityId: file.runId,
          metadata: { fileIds: [file.fileId], use: 'view', stepAttemptId, runnerId: runner.id }
        })

        return presigned
      })

    return RunnerService.of({
      list: (actor, workspaceId, options = {}) =>
        Effect.gen(function* () {
          const { userId, snapshot } = yield* requireWorkspaceOperatorAccess(actor, workspaceId)
          const limit = runnerListLimit(options.limit)

          const rows = yield* db
            .select()
            .from(runners)
            .where(runnersVisibleTo(workspaceId, userId, snapshot.workspaceRole))
            .orderBy(desc(runners.updatedAt), desc(runners.id))
            .limit(limit)

          return { items: yield* toRunnersWithGrants(workspaceId, rows) }
        }),
      summary: (actor, workspaceId) =>
        Effect.gen(function* () {
          const { userId, snapshot } = yield* requireWorkspaceOperatorAccess(actor, workspaceId)

          const rows = yield* db
            .select(runnerStatusColumns)
            .from(runners)
            .where(and(runnersVisibleTo(workspaceId, userId, snapshot.workspaceRole), eq(runners.status, 'active')))

          const now = yield* currentDate

          return summarizeRunners(rows.map(row => projectedStatusOf(row, now)))
        }),
      projectedStatuses: (actor, workspaceId, runnerIds) =>
        Effect.gen(function* () {
          const { userId, snapshot } = yield* requireWorkspaceOperatorAccess(actor, workspaceId)

          if (runnerIds.length === 0) return new Map()

          const rows = yield* db
            .select({ id: runners.id, ...runnerStatusColumns })
            .from(runners)
            .where(
              and(runnersVisibleTo(workspaceId, userId, snapshot.workspaceRole), inArray(runners.id, [...runnerIds]))
            )

          const now = yield* currentDate

          return new Map(rows.map(row => [row.id, projectedStatusOf(row, now)]))
        }),
      listModels: (actor, workspaceId, query = {}) =>
        Effect.gen(function* () {
          const { userId } = yield* requireWorkspaceOperatorAccess(actor, workspaceId)
          const teamId = query.teamId

          if (teamId !== undefined) {
            const [team] = yield* db
              .select({ id: teams.id, workspaceId: teams.organizationId })
              .from(teams)
              .where(and(eq(teams.id, teamId), eq(teams.organizationId, workspaceId)))
              .limit(1)

            if (team === undefined) return yield* new NotFoundError('Team not found')

            yield* requireTeamContentAccessForActor(workspaceAccess, actor, teamContent(team)).pipe(
              Effect.catchIf(
                error => error instanceof ForbiddenError,
                () => Effect.fail(new NotFoundError('Team not found'))
              )
            )
          }

          const now = yield* currentDate

          return yield* ownerRunnerModelsList(db, { workspaceId, teamId, userId, now })
        }),
      activity: (actor, workspaceId) =>
        Effect.gen(function* () {
          const { userId, snapshot } = yield* requireWorkspaceOperatorAccess(actor, workspaceId)
          const now = yield* currentDate

          const replicaRows = yield* db
            .select({
              id: runnerReplicas.id,
              runnerId: runnerReplicas.runnerId,
              capacity: runnerReplicas.capacityJson,
              telemetry: runnerReplicas.telemetryJson,
              lastHeartbeatAt: runnerReplicas.lastHeartbeatAt
            })
            .from(runnerReplicas)
            .innerJoin(runners, eq(runners.id, runnerReplicas.runnerId))
            .where(
              and(runnersVisibleTo(workspaceId, userId, snapshot.workspaceRole), eq(runnerReplicas.status, 'active'))
            )

          if (replicaRows.length === 0) return { items: [] }

          const replicaIds = replicaRows.map(replica => replica.id)

          const leasedNow = and(
            eq(workUnits.workspaceId, workspaceId),
            inArray(workUnits.leaseRunnerReplicaId, replicaIds),
            eq(workUnits.status, 'active'),
            gt(workUnits.leaseExpiresAt, now)
          )

          const stepRows = yield* db
            .select({
              id: stepAttempts.id,
              replicaId: workUnits.leaseRunnerReplicaId,
              runId: stepAttempts.runId,
              stepKey: stepAttempts.stepKey,
              taskId: tasks.id,
              taskKey: tasks.taskKey,
              title: tasks.title
            })
            .from(stepAttempts)
            .innerJoin(workUnits, eq(workUnits.id, stepAttempts.id))
            .innerJoin(runRecords, eq(runRecords.id, stepAttempts.runId))
            .leftJoin(tasks, eq(tasks.id, runRecords.taskId))
            .where(
              and(leasedNow, eq(workUnits.kind, 'agent_step'), inArray(stepAttempts.status, ['running', 'waiting']))
            )
            .orderBy(asc(stepAttempts.createdAt), asc(stepAttempts.id))

          const orchestrationRows = yield* db
            .select({
              replicaId: workUnits.leaseRunnerReplicaId,
              runId: runRecords.id,
              taskId: tasks.id,
              taskKey: tasks.taskKey,
              title: tasks.title
            })
            .from(workUnits)
            .innerJoin(runRecords, eq(runRecords.id, workUnits.runId))
            .leftJoin(tasks, eq(tasks.id, runRecords.taskId))
            .where(and(leasedNow, eq(workUnits.kind, 'orchestration')))
            .orderBy(asc(workUnits.createdAt), asc(workUnits.id))

          const verificationRows = yield* db
            .select({
              replicaId: workUnits.leaseRunnerReplicaId,
              runId: runVerifications.runId,
              stepKey: runVerifications.step,
              besideSlots: runsBesideSlots(workUnits.id, workUnits.leaseRunnerReplicaId),
              taskId: tasks.id,
              taskKey: tasks.taskKey,
              title: tasks.title
            })
            .from(runVerifications)
            .innerJoin(workUnits, eq(workUnits.id, runVerifications.id))
            .innerJoin(runRecords, eq(runRecords.id, runVerifications.runId))
            .leftJoin(tasks, eq(tasks.id, runRecords.taskId))
            .where(
              and(
                leasedNow,
                eq(workUnits.kind, 'verification'),
                eq(runVerifications.status, 'waiting'),
                or(isDeployVerification, not(runsBesideSlots(workUnits.id, workUnits.leaseRunnerReplicaId)))
              )
            )
            .orderBy(asc(runVerifications.createdAt), asc(runVerifications.id))

          const agentCheckRows = replicaRows.flatMap(replica =>
            (replica.telemetry.stepChecks ?? []).flatMap(stepId =>
              stepRows.filter(step => step.id === stepId && step.replicaId === replica.id)
            )
          )

          const runnerOf = new Map(replicaRows.map(replica => [replica.id, replica.runnerId]))

          const leased = [
            ...orchestrationRows.map(row => ({ ...row, stepKey: null, agentChecks: false, besideSlots: false })),
            ...stepRows.map(row => ({ ...row, agentChecks: false, besideSlots: false })),
            ...verificationRows.map(row => ({ ...row, agentChecks: false })),
            ...agentCheckRows.map(row => ({ ...row, agentChecks: true, besideSlots: false }))
          ]

          const stepTitles =
            programs === undefined
              ? new Map<string, string>()
              : yield* currentStepTitles(
                  db,
                  programs,
                  leased.map(row => row.runId),
                  now
                ).pipe(
                  Effect.mapError(
                    error => new InternalError({ message: "The Runs' current Steps could not be read", cause: error })
                  )
                )

          const statuses =
            programs === undefined
              ? new Map<string, RunProjectedStatus>()
              : yield* db
                  .transaction(
                    () =>
                      runProjectedStatuses(
                        db,
                        programs,
                        leased.map(row => row.runId),
                        now
                      ),
                    { isolationLevel: 'repeatable read', accessMode: 'read only' }
                  )
                  .pipe(
                    Effect.mapError(
                      error => new InternalError({ message: "The Runs' statuses could not be read", cause: error })
                    )
                  )

          const shownOf = (runId: string) => {
            const stepTitle = stepTitles.get(runId)
            const projectedStatus = statuses.get(runId)

            return {
              ...(stepTitle === undefined ? undefined : { stepTitle }),
              ...(projectedStatus === undefined ? undefined : { projectedStatus })
            }
          }

          const held = leased.map(row => ({
            runnerId: row.replicaId === null ? undefined : runnerOf.get(row.replicaId),
            work: {
              runId: row.runId,
              ...(row.stepKey === null ? undefined : { stepKey: row.stepKey }),
              ...shownOf(row.runId),
              ...(row.agentChecks ? { agentChecks: true as const } : undefined),
              ...(row.besideSlots ? { besideSlots: true as const } : undefined),
              ...(row.taskId === null || row.taskKey === null || row.title === null
                ? undefined
                : { task: { id: row.taskId, taskKey: row.taskKey, title: row.title } })
            }
          }))

          return {
            items: [...new Set(replicaRows.map(replica => replica.runnerId))].map(runnerId => {
              // A replica that stopped heartbeating, such as one a restarted Runner left, claims nothing.
              const capacitySlots = runnerCapacitySlots(
                replicaRows
                  .filter(replica => replica.runnerId === runnerId && heartbeatLive(replica.lastHeartbeatAt, now))
                  .map(replica => replicaSlots(replica.capacity))
              )

              return {
                runnerId,
                working: held.flatMap(row => (row.runnerId === runnerId ? [row.work] : [])),
                ...(capacitySlots === undefined ? undefined : { capacitySlots })
              }
            })
          }
        }),
      listForegroundCandidates: (actor, teamId) =>
        Effect.gen(function* () {
          const ownerUserId = yield* Effect.try({
            try: () => foregroundOwnerUserId(actor),
            catch: toApiError
          })

          const [team] = yield* db
            .select({ id: teams.id, workspaceId: teams.organizationId })
            .from(teams)
            .where(eq(teams.id, teamId))
            .limit(1)

          if (team === undefined) return yield* new NotFoundError('Team not found')

          yield* requireTeamContentAccessForActor(workspaceAccess, actor, teamContent(team)).pipe(
            Effect.catchIf(
              error => error instanceof ForbiddenError,
              () => Effect.fail(new NotFoundError('Team not found'))
            )
          )

          const rows = yield* db
            .select()
            .from(runners)
            .where(
              and(
                eq(runners.scopeKind, 'personal'),
                eq(runners.ownerUserId, ownerUserId),
                isNull(runners.role),
                or(eq(runners.workspaceId, team.workspaceId), attachedToWorkspace(db, team.workspaceId))
              )
            )
            .orderBy(desc(runners.updatedAt), desc(runners.id))

          const own = rows.filter(row => row.workspaceId === team.workspaceId)

          // An attached Runner serves every Team its owner can read there, which the Team route already checked.
          const attached = rows.filter(row => row.workspaceId !== team.workspaceId)

          const reaching = [
            ...(yield* toRunnersWithGrants(team.workspaceId, own)).filter(
              runner => !servesSelectedTeams(runner.ownership) || runner.teamGrantIds.includes(team.id)
            ),
            ...(yield* Effect.forEach(attached, row =>
              Effect.flatMap(teamGrantIdsForRunner(row.id, row.workspaceId), grants =>
                projectedRunnerView(db, row, grants, team.workspaceId)
              )
            ))
          ]

          const items = yield* Effect.forEach(reaching, runner =>
            agentIdentityHasTeamAuthority(runner, team, runner.workspaceId !== team.workspaceId).pipe(
              Effect.map(authorized => (authorized ? runner : undefined))
            )
          )

          return {
            items: items.filter((item): item is ProjectedRunner => item !== undefined)
          }
        }),
      register: (actor, workspaceId, input, runnerId = createId()) =>
        Effect.gen(function* () {
          const capabilities = input.capabilities ?? defaultRunnerCapabilities()
          assertSafeCapabilities(capabilities)
          const { userId, ownership } = yield* runnerRegistrant(actor, workspaceId, input.ownership)
          const grantedTeamId = servesSelectedTeams(ownership) ? input.teamId : undefined

          if (grantedTeamId !== undefined) yield* findTeamInWorkspace(workspaceId, grantedTeamId)
          const now = yield* currentDate

          return yield* liveEvents.withTransaction(({ db: transactionDb, append }) =>
            Effect.gen(function* () {
              const identity = yield* insertRunnerIdentity(transactionDb, { name: input.name, userId, now })

              const [runner] = yield* transactionDb
                .insert(runners)
                .values({
                  id: runnerId,
                  workspaceId,
                  agentIdentityId: identity.id,
                  ...runnerScopeColumns(ownership),
                  credentialHostId: identity.hostId,
                  name: input.name,
                  role: input.role ?? null,
                  status: 'active',
                  capabilitiesJson: capabilities,
                  labels: input.labels ?? [],
                  createdByUserId: userId,
                  createdAt: now,
                  updatedAt: now
                })
                .returning()

              if (runner === undefined)
                return yield* new InternalError({ message: 'Runner insert did not return a row' })

              if (grantedTeamId !== undefined)
                yield* transactionDb.insert(runnerTeamGrants).values({
                  id: createId(),
                  runnerId: runner.id,
                  workspaceId,
                  teamId: grantedTeamId,
                  createdByUserId: userId,
                  createdAt: now,
                  updatedAt: now
                })
              yield* recordAuditEvent(transactionDb, {
                actor: auditActor(actor),
                workspaceId,
                action: 'runner_registered',
                entityType: 'runner',
                entityId: runner.id,
                metadata: { ownership: auditedOwnership(ownership) }
              })
              yield* append(
                runnerLiveEvent({
                  time: yield* currentDate,
                  actor,
                  type: LiveEventTypes.RunnerCreated,
                  workspaceId,
                  runnerId: runner.id,
                  status: runner.status,
                  ownership,
                  entityVersion: runner.updatedAt.toISOString()
                })
              )

              return {
                runner: yield* runnerView(transactionDb, runner),
                agentCredential: {
                  agentIdentityId: identity.id,
                  hostId: identity.hostId,
                  status: 'issued' as const,
                  rotatable: true as const
                },
                ...(ownership.kind === 'personal'
                  ? {
                      setup: {
                        profile: PersonalDevelopmentProfileName,
                        identityCreated: true,
                        capabilityNames: [...PersonalDevelopmentProfile.capabilityNames],
                        readiness: 'needs_runner_preflight' as const
                      }
                    }
                  : undefined)
              }
            })
          )
        }),
      rescope: (actor, runnerId, candidate) =>
        Effect.gen(function* () {
          const input = yield* parseInput(parseRescope, candidate)
          const runner = yield* findRunner(runnerId)
          const current = runnerOwnershipFromStorage(runner)

          const sameOwner =
            current.kind === 'personal' &&
            input.ownership.kind === 'personal' &&
            input.ownership.ownerUserId === current.ownerUserId

          if (sameOwner) yield* requireRunnerManager(actor, runner, 'its Team access')
          else
            yield* requireWorkspaceAdmin(actor, runner.workspaceId).pipe(
              Effect.catchIf(
                error => error instanceof ForbiddenError,
                () => Effect.fail(new ForbiddenError(`Only a Workspace admin can change who owns ${runner.name}.`))
              )
            )
          yield* validateOwnership(runner.workspaceId, input.ownership)
          const now = yield* currentDate

          const scope = runnerScopeColumns(input.ownership)

          const reachChanges =
            scope.scopeKind !== runner.scopeKind ||
            scope.scopeTeamId !== runner.scopeTeamId ||
            scope.ownerUserId !== runner.ownerUserId ||
            scope.teamAccessMode !== runner.teamAccessMode

          // Attachments and logins are the owner's, so they end when the Runner changes hands or stops being personal.
          const keepsAttachments = sameOwner
          const keepsLogins = sameOwner

          const { row: updated, detachedWorkspaceIds } = yield* liveEvents.withTransaction(
            ({ db: transactionDb, append }) =>
              Effect.gen(function* () {
                if (!keepsAttachments) yield* lockReplicas(transactionDb, runnerId)

                const [row] = yield* transactionDb
                  .update(runners)
                  .set({ ...scope, ...(reachChanges ? { reachChangedAt: now } : undefined), updatedAt: now })
                  .where(and(eq(runners.id, runnerId), eq(runners.workspaceId, runner.workspaceId)))
                  .returning()

                if (row === undefined) return yield* new NotFoundError('Runner not found')

                if (!servesSelectedTeams(input.ownership)) {
                  yield* transactionDb
                    .delete(runnerTeamGrants)
                    .where(
                      and(eq(runnerTeamGrants.runnerId, runnerId), eq(runnerTeamGrants.workspaceId, runner.workspaceId))
                    )
                    .returning({ id: runnerTeamGrants.id })
                }

                const detached = keepsAttachments
                  ? []
                  : yield* transactionDb
                      .delete(runnerWorkspaceAttachments)
                      .where(eq(runnerWorkspaceAttachments.runnerId, runnerId))
                      .returning({ workspaceId: runnerWorkspaceAttachments.workspaceId })

                if (reachChanges)
                  yield* recordRunnerReachChange(
                    transactionDb,
                    [runner.workspaceId, ...detached.map(({ workspaceId }) => workspaceId)],
                    now
                  )

                if (detached.length > 0)
                  yield* reconcileWorkspaceEmbedderSpaces(
                    transactionDb,
                    detached.map(row => row.workspaceId)
                  )

                const forgotten = keepsLogins
                  ? []
                  : yield* transactionDb
                      .delete(runnerLogins)
                      .where(eq(runnerLogins.runnerId, runnerId))
                      .returning({ harness: runnerLogins.harness })

                for (const { harness } of forgotten)
                  yield* recordAuditEvent(transactionDb, {
                    actor: auditActor(actor),
                    workspaceId: runner.workspaceId,
                    action: 'runner_login_removed',
                    entityType: 'runner',
                    entityId: runnerId,
                    metadata: { harness }
                  })

                for (const { workspaceId: attachedWorkspaceId } of detached)
                  for (const audited of [runner.workspaceId, attachedWorkspaceId])
                    yield* recordAuditEvent(transactionDb, {
                      actor: auditActor(actor),
                      workspaceId: audited,
                      action: 'runner_workspace_detached',
                      entityType: 'runner',
                      entityId: runnerId,
                      metadata: { runnerId, attachedWorkspaceId }
                    })

                yield* recordAuditEvent(transactionDb, {
                  actor: auditActor(actor),
                  workspaceId: runner.workspaceId,
                  action: 'runner_rescoped',
                  entityType: 'runner',
                  entityId: runnerId,
                  metadata: { ownership: auditedOwnership(input.ownership) }
                })
                yield* append(
                  runnerLiveEvent({
                    time: yield* currentDate,
                    actor,
                    type: LiveEventTypes.RunnerUpdated,
                    workspaceId: row.workspaceId,
                    runnerId: row.id,
                    status: row.status,
                    ownership: input.ownership,
                    entityVersion: row.updatedAt.toISOString()
                  })
                )

                return { row, detachedWorkspaceIds: detached.map(({ workspaceId }) => workspaceId) }
              })
          )

          if (detachedWorkspaceIds.length > 0) {
            yield* signalAttachments(updated)

            if (programs !== undefined) yield* Effect.ignore(programs.reofferExpiredLeases())
          }

          return yield* projectedRunnerView(db, updated, yield* teamGrantIdsForRunner(runnerId, updated.workspaceId))
        }),
      get: (actor, runnerId) =>
        Effect.gen(function* () {
          const runner = yield* findRunner(runnerId)
          yield* requireOperatorOrRunner(actor, runner)

          return yield* projectedRunnerView(db, runner, yield* teamGrantIdsForRunner(runner.id, runner.workspaceId))
        }),
      unclaimedEnvironments: (actor, runnerId) =>
        Effect.gen(function* () {
          const runner = yield* findRunner(runnerId)
          yield* requireOperatorOrRunner(actor, runner)

          return yield* unclaimedEnvironmentsOf(db, {
            runnerId,
            workspaceIds: yield* servedWorkspacesReadBy(actor, runner)
          })
        }),
      requestUpdate: (actor, runnerId) =>
        Effect.gen(function* () {
          const row = yield* findRunner(runnerId)
          yield* requireRunnerManager(actor, row, 'it')
          const runner = yield* runnerView(db, row)

          if (runner.updateDrain !== undefined && !runner.container) {
            yield* signalUpdate(runner, runner.updateDrain.version, { now: true })

            return { version: runner.updateDrain.version, switchingNow: true }
          }

          const update = runnerUpdate(runner)

          if (update === undefined)
            return yield* new ConflictError(
              `This control plane serves no release on the ${runner.releaseChannel ?? DefaultReleaseChannel} channel newer than the kitman ${runner.name} runs.`
            )

          if (update.how === 'container')
            return yield* new ConflictError(
              `${runner.name} runs in a container and does not update itself; run it from an image with kitman ${update.version}.`
            )

          // It already waits for a moment when no Step runs, so asking again means switch now.
          if (update.how === 'automatic') {
            yield* signalUpdate(runner, update.version, { now: true })

            return { version: update.version, switchingNow: true }
          }

          yield* signalUpdate(runner, update.version, { requested: true })

          return { version: update.version }
        }),
      drain: (actor, runnerId) =>
        Effect.gen(function* () {
          const row = yield* findRunner(runnerId)
          yield* requireRunnerManager(actor, row, 'it')
          const runner = yield* runnerView(db, row)

          if (!runner.container)
            return yield* new ConflictError(
              `${runner.name} does not run in a container. Use \`kitman runner restart\` or "Update now" instead.`
            )

          if (runner.updateDrain !== undefined) return { version: runner.updateDrain.version }

          const version = runnerUpdate(runner)?.version ?? runner.latestVersion ?? runner.version

          if (version === undefined)
            return yield* new ConflictError(
              `${runner.name} has no reported version and this control plane serves none.`
            )

          yield* signalUpdate(runner, version, { requested: true })

          return { version }
        }),
      offerChannelUpdates: workspaceId =>
        Effect.gen(function* () {
          const rows = yield* db.select().from(runners).where(eq(runners.workspaceId, workspaceId))

          for (const runner of yield* viewRunners(toRunner, db, rows)) {
            const update = runnerUpdate(runner)

            // As a reconnecting replica is offered it: a container Runner reports update_required for it.
            if (update !== undefined && update.how !== 'manual') yield* signalUpdate(runner, update.version)
          }
        }),
      update: (actor, runnerId, candidate) =>
        Effect.gen(function* () {
          const input = yield* parseInput(parseRunnerUpdate, candidate)
          const runner = yield* findRunner(runnerId)
          yield* requireRunnerManager(actor, runner, 'it')
          const name = input.name?.trim()

          if (name?.length === 0) return yield* new BadRequestError('Give the Runner a name.')

          const [row] = yield* db
            .update(runners)
            .set({
              ...(name === undefined ? undefined : { name }),
              ...(input.automaticUpdates === undefined ? undefined : { automaticUpdates: input.automaticUpdates }),
              updatedAt: yield* currentDate
            })
            .where(eq(runners.id, runnerId))
            .returning()

          if (row === undefined) return yield* new NotFoundError('Runner not found')
          const updated = yield* projectedRunnerView(db, row, yield* teamGrantIdsForRunner(row.id, row.workspaceId))
          const update = runnerUpdate(updated)

          if (!runner.automaticUpdates && update?.how === 'automatic') yield* signalUpdate(updated, update.version)

          return updated
        }),
      remove: (actor, runnerId) =>
        Effect.gen(function* () {
          const runner = yield* findRunner(runnerId)

          // A machine paired with a Pairing Code holds only the Runner's credential, and removes the Runner with it.
          if (actor.actorType === 'agent' && actor.runnerId === runner.id) yield* requireRunnerCredential(actor, runner)
          else yield* requireRunnerManager(actor, runner, 'it')

          yield* liveEvents.withTransaction(({ db: transactionDb, append }) =>
            Effect.gen(function* () {
              const now = yield* currentDate

              const attached = yield* transactionDb
                .select({ workspaceId: runnerWorkspaceAttachments.workspaceId })
                .from(runnerWorkspaceAttachments)
                .where(eq(runnerWorkspaceAttachments.runnerId, runnerId))

              yield* transactionDb.delete(runners).where(eq(runners.id, runnerId))
              yield* recordRunnerReachChange(
                transactionDb,
                [runner.workspaceId, ...attached.map(({ workspaceId }) => workspaceId)],
                now
              )

              yield* reconcileWorkspaceEmbedderSpaces(transactionDb, [
                runner.workspaceId,
                ...attached.map(row => row.workspaceId)
              ])
              yield* revokeRunnerIdentity(transactionDb, runner, now)

              // A Runner never provisioned has no machine to stop.
              if (runner.credentialProvisionedAt !== null)
                yield* notifyProblem(transactionDb, runner, {
                  code: 'runner_removed',
                  message: `${runner.name} was removed from Kitman, so its machine stopped it.`,
                  fix: 'Run `kitman pair` on that machine to set it up again, or `kitman runner remove` there to clean it up.',
                  startedAt: now.toISOString()
                })
              yield* recordAuditEvent(transactionDb, {
                actor: auditActor(actor),
                workspaceId: runner.workspaceId,
                action: 'runner_removed',
                entityType: 'runner',
                entityId: runnerId,
                metadata: { ownership: auditedOwnership(runnerOwnershipFromStorage(runner)) }
              })
              yield* append(
                runnerLiveEvent({
                  time: yield* currentDate,
                  actor,
                  type: LiveEventTypes.RunnerStatusChanged,
                  workspaceId: runner.workspaceId,
                  runnerId,
                  status: 'disabled',
                  entityVersion: (yield* currentDate).toISOString()
                })
              )
            })
          )

          return { removed: true }
        }),
      setDefaultHarness: (actor, runnerId, candidate) =>
        Effect.gen(function* () {
          const input = yield* parseInput(parseDefaultHarnessInput, candidate)
          const runner = yield* findRunner(runnerId)
          const ownership = runnerOwnershipFromStorage(runner)

          if (ownership.kind !== 'personal') yield* requireWorkspaceAdmin(actor, runner.workspaceId)
          else {
            const { userId } = yield* requireWorkspaceOperatorAccess(actor, runner.workspaceId)

            if (userId !== ownership.ownerUserId)
              return yield* new ForbiddenError("Only the Runner's owner chooses its default Harness")
          }

          const [row] = yield* db
            .update(runners)
            .set({ preferredHarness: input.harness, updatedAt: yield* currentDate })
            .where(eq(runners.id, runnerId))
            .returning()

          if (row === undefined) return yield* new NotFoundError('Runner not found')

          return yield* runnerView(db, row, yield* teamGrantIdsForRunner(row.id, row.workspaceId))
        }),
      updateSettings: (actor, runnerId, candidate) =>
        Effect.gen(function* () {
          const input = yield* parseInput(parseRunnerSettingsUpdate, candidate)
          const runner = yield* findRunner(runnerId)
          yield* requireRunnerManager(actor, runner, 'its settings')

          if ((input.sandbox === 'host' || input.checkSandbox === 'host') && runner.scopeKind !== 'personal')
            return yield* new BadRequestError(
              `${runner.name} is shared, and a shared Runner runs its agents and checks only in srt, docker or vm.`
            )

          const updated = yield* liveEvents.withTransaction(({ db: transactionDb, append }) =>
            Effect.gen(function* () {
              const [locked] = yield* transactionDb
                .select()
                .from(runners)
                .where(eq(runners.id, runnerId))
                .for('update')
                .limit(1)

              if (locked === undefined) return yield* new NotFoundError('Runner not found')

              const before = runnerSettingsOf(locked)
              const after = { ...before, ...input }

              const changes = runnerSettingChanges(before, after)
              // A setting a person chose, even its default, is never taken from the environment.
              const settingsJson = { ...locked.settingsJson, ...input }

              const alreadySet = RunnerSettingNames.every(
                setting => input[setting] === undefined || locked.settingsJson?.[setting] !== undefined
              )

              const optOutChanged =
                (input.disabledHarnesses !== undefined &&
                  (locked.settingsJson?.disabledHarnesses === undefined ||
                    !sameRunnerSetting(locked.settingsJson.disabledHarnesses, input.disabledHarnesses))) ||
                (input.disabledModels !== undefined &&
                  (locked.settingsJson?.disabledModels === undefined ||
                    !sameRunnerSetting(locked.settingsJson.disabledModels, input.disabledModels)))

              if (changes.length === 0 && alreadySet && !optOutChanged) return locked

              const [row] = yield* transactionDb
                .update(runners)
                .set({ settingsJson, updatedAt: yield* currentDate })
                .where(eq(runners.id, runnerId))
                .returning()

              if (row === undefined) return yield* new NotFoundError('Runner not found')

              yield* recordSettingChanges(transactionDb, actor, row, changes, 'person')
              yield* append(
                runnerLiveEvent({
                  time: yield* currentDate,
                  actor,
                  type: LiveEventTypes.RunnerUpdated,
                  workspaceId: row.workspaceId,
                  runnerId: row.id,
                  status: row.status,
                  entityVersion: row.updatedAt.toISOString()
                })
              )

              return row
            })
          )

          return yield* projectedRunnerView(db, updated, yield* teamGrantIdsForRunner(updated.id, updated.workspaceId))
        }),
      settingsHistory: (actor, runnerId) =>
        Effect.gen(function* () {
          const runner = yield* findRunner(runnerId)
          yield* requireOperatorOrRunner(actor, runner)

          const rows = yield* db
            .select()
            .from(auditEvents)
            .where(
              and(
                eq(auditEvents.entityType, 'runner'),
                eq(auditEvents.entityId, runnerId),
                eq(auditEvents.workspaceId, runner.workspaceId),
                eq(auditEvents.action, RunnerSettingChangeAction)
              )
            )
            .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
            .limit(200)

          return { items: rows.flatMap(toRunnerSettingChange) }
        }),
      sizes: (actor, runnerId) =>
        Effect.gen(function* () {
          const runner = yield* findRunner(runnerId)
          yield* requireOperatorOrRunner(actor, runner)

          return yield* sizesOf(db, { runnerId, workspaceIds: yield* servedWorkspacesReadBy(actor, runner) })
        }),
      environments: (actor, runnerId, query) =>
        Effect.gen(function* () {
          yield* requireOperatorOrRunner(actor, yield* findRunner(runnerId))

          return yield* environmentsOf(db, { runnerId, ...query })
        }),
      room: (actor, runnerId, query) =>
        Effect.gen(function* () {
          const runner = yield* findRunner(runnerId)
          yield* requireOperatorOrRunner(actor, runner)

          return yield* runnerRoomOf(db, {
            runnerId,
            workspaceIds: yield* servedWorkspacesReadBy(actor, runner),
            days: query.days
          })
        }),
      addTeamGrant: (actor, runnerId, candidate) =>
        Effect.gen(function* () {
          const input = yield* parseInput(parseTeamGrantCreate, candidate)
          const runner = yield* findRunner(runnerId)
          const createdByUserId = yield* requireRunnerManager(actor, runner, 'its Team access')
          const ownership = runnerOwnershipFromStorage(runner)
          yield* requireSelectedTeams(runner)
          yield* findTeamInWorkspace(runner.workspaceId, input.teamId)

          const now = yield* currentDate

          const inserted = yield* liveEvents.withTransaction(({ db: transactionDb, append }) =>
            Effect.gen(function* () {
              const [row] = yield* transactionDb
                .insert(runnerTeamGrants)
                .values({
                  id: createId(),
                  runnerId,
                  workspaceId: runner.workspaceId,
                  teamId: input.teamId,
                  createdByUserId,
                  createdAt: now,
                  updatedAt: now
                })
                .onConflictDoNothing({
                  target: [runnerTeamGrants.runnerId, runnerTeamGrants.teamId]
                })
                .returning()

              if (row === undefined) {
                const [existing] = yield* transactionDb
                  .select()
                  .from(runnerTeamGrants)
                  .where(
                    and(
                      eq(runnerTeamGrants.runnerId, runnerId),
                      eq(runnerTeamGrants.workspaceId, runner.workspaceId),
                      eq(runnerTeamGrants.teamId, input.teamId)
                    )
                  )
                  .limit(1)

                if (existing === undefined)
                  return yield* new InternalError({ message: 'Runner Team grant insert failed' })

                return existing
              }

              yield* recordAuditEvent(transactionDb, {
                actor: auditActor(actor),
                workspaceId: runner.workspaceId,
                action: 'runner_team_grant_added',
                entityType: 'runner_team_grant',
                entityId: row.id,
                metadata: { runnerId, teamId: input.teamId }
              })
              yield* append(
                runnerLiveEvent({
                  time: yield* currentDate,
                  actor,
                  type: LiveEventTypes.RunnerUpdated,
                  workspaceId: runner.workspaceId,
                  runnerId,
                  ownership,
                  entityVersion: row.updatedAt.toISOString()
                })
              )

              return row
            })
          )

          return toRunnerTeamGrant(inserted)
        }),
      listHarnessHolds: (actor, runnerId) =>
        Effect.gen(function* () {
          const runner = yield* findRunner(runnerId)
          yield* requireOperatorOrRunner(actor, runner)
          const now = yield* currentDate

          const rows = yield* db
            .select()
            .from(runnerHarnessHolds)
            .where(
              and(
                eq(runnerHarnessHolds.runnerId, runnerId),
                eq(runnerHarnessHolds.workspaceId, runner.workspaceId),
                gt(runnerHarnessHolds.until, now)
              )
            )
            .orderBy(asc(runnerHarnessHolds.harness), asc(runnerHarnessHolds.model))

          const usage = yield* liveHarnessUsage(db, [runnerId], now)

          return {
            items: rows.map(row => ({
              harness: row.harness,
              model: row.model,
              ...(row.wayIn === null ? undefined : { wayIn: row.wayIn }),
              reason: row.reason,
              until: row.until.toISOString(),
              ...(row.quotaResetsAt === null ? undefined : { quotaResetsAt: row.quotaResetsAt.toISOString() }),
              since: row.createdAt.toISOString()
            })),
            usage: usage.map(({ runnerId: _runnerId, ...entry }) => entry)
          } satisfies RunnerHarnessHoldList
        }),
      listEmbedders: (actor, runnerId) =>
        Effect.gen(function* () {
          const runner = yield* findRunner(runnerId)
          yield* requireOperatorOrRunner(actor, runner)
          const now = yield* currentDate

          const replicas = yield* db
            .select()
            .from(runnerReplicas)
            .where(and(eq(runnerReplicas.runnerId, runnerId), eq(runnerReplicas.workspaceId, runner.workspaceId)))
            .orderBy(desc(runnerReplicas.updatedAt), desc(runnerReplicas.id))

          const reports =
            replicas.length === 0
              ? []
              : yield* db
                  .select()
                  .from(runnerEmbedderReports)
                  .where(
                    and(
                      inArray(
                        runnerEmbedderReports.replicaId,
                        replicas.map(replica => replica.id)
                      ),
                      eq(runnerEmbedderReports.workspaceId, runner.workspaceId)
                    )
                  )
                  .orderBy(asc(runnerEmbedderReports.model), asc(runnerEmbedderReports.revision))

          const byReplica = new Map<string, typeof reports>()

          for (const report of reports) {
            const list = byReplica.get(report.replicaId)

            if (list === undefined) byReplica.set(report.replicaId, [report])
            else list.push(report)
          }

          return {
            runnerId: runner.id,
            replicas: replicas.map(replica => ({
              replicaId: replica.id,
              replicaName: replica.name,
              online: heartbeatLive(replica.lastHeartbeatAt, now),
              ...(replica.lastHeartbeatAt === null
                ? undefined
                : { lastHeartbeatAt: replica.lastHeartbeatAt.toISOString() }),
              embedders: (byReplica.get(replica.id) ?? []).map(report => ({
                spaceKey: report.spaceKey,
                model: report.model,
                revision: report.revision,
                dimensions: report.dimensions,
                maxInputs: report.maxInputs,
                route: { kind: report.routeKind, host: report.routeHost },
                status: report.status,
                ...(report.reason === null ? undefined : { reason: report.reason }),
                reportedAt: report.reportedAt.toISOString()
              }))
            }))
          } satisfies RunnerEmbedderStatusList
        }),
      clearHarnessHold: (actor, runnerId, harness) =>
        Effect.gen(function* () {
          const runner = yield* findRunner(runnerId)
          yield* requireRunnerManager(actor, runner, 'its Harness holds')
          const ownership = runnerOwnershipFromStorage(runner)
          const now = yield* currentDate

          return yield* liveEvents.withTransaction(({ db: transactionDb, append }) =>
            Effect.gen(function* () {
              const cleared = yield* transactionDb
                .delete(runnerHarnessHolds)
                .where(
                  and(
                    eq(runnerHarnessHolds.runnerId, runnerId),
                    eq(runnerHarnessHolds.workspaceId, runner.workspaceId),
                    eq(runnerHarnessHolds.harness, harness)
                  )
                )
                .returning({ model: runnerHarnessHolds.model })

              if (cleared.length > 0) {
                yield* recordAuditEvent(transactionDb, {
                  actor: auditActor(actor),
                  workspaceId: runner.workspaceId,
                  action: 'runner_harness_hold_cleared',
                  entityType: 'runner',
                  entityId: runnerId,
                  metadata: { harness, models: cleared.map(hold => hold.model) }
                })
                yield* append(
                  runnerLiveEvent({
                    time: yield* currentDate,
                    actor,
                    type: LiveEventTypes.RunnerUpdated,
                    workspaceId: runner.workspaceId,
                    runnerId,
                    ownership,
                    entityVersion: now.toISOString()
                  })
                )
                // A hold ending changes no Work Unit, so only this wakes idle slots to claim the Steps it held back.
                yield* transactionDb.execute(
                  sql`SELECT pg_notify('kitman_work_signal_fanout', ${encodeJsonStringSync({ workspaceId: runner.workspaceId })})`
                )
              }

              return { cleared: cleared.length } satisfies RunnerHarnessHoldClearResult
            })
          )
        }),
      listLogins: (actor, runnerId) =>
        Effect.gen(function* () {
          yield* requireOperatorOrRunner(actor, yield* findRunner(runnerId))

          const rows = yield* db
            .select()
            .from(runnerLogins)
            .where(eq(runnerLogins.runnerId, runnerId))
            .orderBy(asc(runnerLogins.harness))

          return { items: rows.map(toRunnerLogin) }
        }),
      setLogin: (actor, runnerId, named, candidate) =>
        Effect.gen(function* () {
          const harness = yield* parseInput(parseLoginHarness, named)
          const { kind } = yield* parseInput(parseLoginInput, candidate)
          const runner = yield* findRunner(runnerId)
          yield* requireWorkspaceOperatorAccess(actor, runner.workspaceId)
          yield* requireLoginOwner(actor, runner)
          const now = yield* currentDate

          return yield* liveEvents.withTransaction(({ db: transactionDb, append }) =>
            Effect.gen(function* () {
              // Shares the row rescope updates, so a change of owner either lands first and refuses this, or waits and ends it.
              const [locked] = yield* transactionDb
                .select({ name: runners.name, scopeKind: runners.scopeKind, ownerUserId: runners.ownerUserId })
                .from(runners)
                .where(eq(runners.id, runnerId))
                .for('share')

              if (locked === undefined) return yield* new NotFoundError('Runner not found')
              yield* requireLoginOwner(actor, locked)

              const [row] = yield* transactionDb
                .insert(runnerLogins)
                .values({ runnerId, harness, kind, acceptedAt: now })
                .onConflictDoUpdate({
                  target: [runnerLogins.runnerId, runnerLogins.harness],
                  set: { kind, acceptedAt: now }
                })
                .returning()

              if (row === undefined) return yield* new InternalError({ message: 'Runner login insert failed' })

              yield* recordAuditEvent(transactionDb, {
                actor: auditActor(actor),
                workspaceId: runner.workspaceId,
                action: 'runner_login_added',
                entityType: 'runner',
                entityId: runnerId,
                metadata: { harness, kind }
              })
              yield* append(
                runnerLiveEvent({
                  time: now,
                  actor,
                  type: LiveEventTypes.RunnerUpdated,
                  workspaceId: runner.workspaceId,
                  runnerId,
                  ownership: runnerOwnershipFromStorage(runner),
                  entityVersion: now.toISOString()
                })
              )

              return toRunnerLogin(row)
            })
          )
        }),
      removeLogin: (actor, runnerId, named) =>
        Effect.gen(function* () {
          const harness = yield* parseInput(parseLoginHarness, named)
          const runner = yield* findRunner(runnerId)
          yield* requireWorkspaceOperatorAccess(actor, runner.workspaceId)
          yield* requireLoginOwner(actor, runner)
          const now = yield* currentDate

          return yield* liveEvents.withTransaction(({ db: transactionDb, append }) =>
            Effect.gen(function* () {
              const deleted = yield* transactionDb
                .delete(runnerLogins)
                .where(and(eq(runnerLogins.runnerId, runnerId), eq(runnerLogins.harness, harness)))
                .returning({ harness: runnerLogins.harness })

              if (deleted.length > 0) {
                yield* recordAuditEvent(transactionDb, {
                  actor: auditActor(actor),
                  workspaceId: runner.workspaceId,
                  action: 'runner_login_removed',
                  entityType: 'runner',
                  entityId: runnerId,
                  metadata: { harness }
                })
                yield* append(
                  runnerLiveEvent({
                    time: now,
                    actor,
                    type: LiveEventTypes.RunnerUpdated,
                    workspaceId: runner.workspaceId,
                    runnerId,
                    ownership: runnerOwnershipFromStorage(runner),
                    entityVersion: now.toISOString()
                  })
                )
              }

              return { removed: deleted.length > 0 }
            })
          )
        }),
      authorizeTerminal: (actor, runnerId, workspaceId) =>
        Effect.gen(function* () {
          const runner = yield* findRunner(runnerId)

          if (actor.actorType !== 'human' || actor.userId === undefined || actor.converse !== undefined)
            return yield* new ForbiddenError(`Only a person may open a terminal on ${runner.name}.`)

          if (!(yield* servesWorkspace(runner, workspaceId)))
            return yield* new ForbiddenError(`Runner ${runner.name} does not serve this Workspace.`)

          const ownership = runnerOwnershipFromStorage(runner)

          if (ownership.kind === 'personal') {
            if (actor.userId !== ownership.ownerUserId)
              return yield* new ForbiddenError(`Only ${runner.name}'s owner may open a terminal on it.`)

            return { runnerId: runner.id, userId: actor.userId }
          }

          const { userId, snapshot } = yield* requireWorkspaceOperatorAccess(actor, runner.workspaceId)

          if (!isWorkspaceOwnerOrAdminRole(snapshot.workspaceRole))
            return yield* new ForbiddenError(
              `Only a Workspace owner or admin may open a terminal on shared Runner ${runner.name}.`
            )

          return { runnerId: runner.id, userId }
        }),
      authorizePorts: (actor, runnerId, workspaceId) =>
        Effect.gen(function* () {
          const runner = yield* findRunner(runnerId)

          if (actor.actorType !== 'human' || actor.userId === undefined || actor.converse !== undefined)
            return yield* new ForbiddenError(`Only a person may access ports on ${runner.name}.`)

          if (!(yield* servesWorkspace(runner, workspaceId)))
            return yield* new ForbiddenError(`Runner ${runner.name} does not serve this Workspace.`)

          const ownership = runnerOwnershipFromStorage(runner)

          if (ownership.kind === 'personal') {
            if (actor.userId !== ownership.ownerUserId)
              return yield* new ForbiddenError(`Only ${runner.name}'s owner may access ports on it.`)

            return { runnerId: runner.id, userId: actor.userId }
          }

          const { userId, snapshot } = yield* requireWorkspaceOperatorAccess(actor, runner.workspaceId)

          if (!isWorkspaceOwnerOrAdminRole(snapshot.workspaceRole))
            return yield* new ForbiddenError(
              `Only a Workspace owner or admin may access ports on shared Runner ${runner.name}.`
            )

          return { runnerId: runner.id, userId }
        }),
      listTeamGrants: (actor, runnerId) =>
        Effect.gen(function* () {
          const runner = yield* findRunner(runnerId)
          yield* requireRunnerManager(actor, runner, 'its Team access')

          const rows = yield* db
            .select()
            .from(runnerTeamGrants)
            .where(and(eq(runnerTeamGrants.runnerId, runnerId), eq(runnerTeamGrants.workspaceId, runner.workspaceId)))
            .orderBy(asc(runnerTeamGrants.createdAt), asc(runnerTeamGrants.id))

          return { items: rows.map(toRunnerTeamGrant) }
        }),
      removeTeamGrant: (actor, runnerId, teamId) =>
        Effect.gen(function* () {
          const runner = yield* findRunner(runnerId)
          yield* requireRunnerManager(actor, runner, 'its Team access')
          const ownership = runnerOwnershipFromStorage(runner)
          yield* requireSelectedTeams(runner)
          yield* findTeamInWorkspace(runner.workspaceId, teamId)
          const now = yield* currentDate

          const result = yield* liveEvents.withTransaction(({ db: transactionDb, append }) =>
            Effect.gen(function* () {
              const deleted = yield* transactionDb
                .delete(runnerTeamGrants)
                .where(
                  and(
                    eq(runnerTeamGrants.runnerId, runnerId),
                    eq(runnerTeamGrants.workspaceId, runner.workspaceId),
                    eq(runnerTeamGrants.teamId, teamId)
                  )
                )
                .returning({ id: runnerTeamGrants.id })

              if (deleted.length > 0) {
                const deletedGrant = deleted[0]

                if (deletedGrant === undefined)
                  return yield* new InternalError({ message: 'Runner team grant deletion returned no grant' })
                yield* recordRunnerReachChange(transactionDb, [runner.workspaceId], now)
                yield* recordAuditEvent(transactionDb, {
                  actor: auditActor(actor),
                  workspaceId: runner.workspaceId,
                  action: 'runner_team_grant_removed',
                  entityType: 'runner_team_grant',
                  entityId: deletedGrant.id,
                  metadata: { runnerId, teamId }
                })
                yield* append(
                  runnerLiveEvent({
                    time: yield* currentDate,
                    actor,
                    type: LiveEventTypes.RunnerUpdated,
                    workspaceId: runner.workspaceId,
                    runnerId,
                    ownership,
                    entityVersion: now.toISOString()
                  })
                )
              }

              return { removed: deleted.length > 0 } satisfies RunnerTeamGrantDeleteResult
            })
          )

          return result
        }),
      attachWorkspace: (actor, runnerId, candidate) =>
        Effect.gen(function* () {
          const input = yield* parseInput(parseWorkspaceAttachmentCreate, candidate)
          const runner = yield* findRunner(runnerId)
          const ownership = runnerOwnershipFromStorage(runner)
          const { userId } = yield* requireWorkspaceOperatorAccess(actor, runner.workspaceId)

          if (ownership.kind !== 'personal')
            return yield* new ConflictError('Only a personal Runner can be attached to another Workspace.')

          if (userId !== ownership.ownerUserId)
            return yield* new ForbiddenError(`Only ${runner.name}'s owner can attach it to another Workspace.`)

          if (input.workspaceId === runner.workspaceId)
            return yield* new ConflictError(`${runner.name} already works in its own Workspace.`)

          // The owner attaches it only where they are a member; anywhere else is not there.
          yield* workspaceAccess.requireWorkspaceMember(actor, input.workspaceId).pipe(
            Effect.catchIf(
              error => error instanceof ForbiddenError,
              () => Effect.fail(new NotFoundError('Workspace not found'))
            )
          )

          const now = yield* currentDate

          const attachment = yield* liveEvents.withTransaction(({ db: transactionDb, append }) =>
            Effect.gen(function* () {
              // Shares the row rescope updates, so a change of owner either lands first and refuses this, or waits and ends it.
              const [locked] = yield* transactionDb
                .select({ scopeKind: runners.scopeKind, ownerUserId: runners.ownerUserId })
                .from(runners)
                .where(eq(runners.id, runnerId))
                .for('share')

              if (locked === undefined) return yield* new NotFoundError('Runner not found')

              if (locked.scopeKind !== 'personal' || locked.ownerUserId !== userId)
                return yield* new ForbiddenError(`Only ${runner.name}'s owner can attach it to another Workspace.`)

              const [inserted] = yield* transactionDb
                .insert(runnerWorkspaceAttachments)
                .values({ runnerId, workspaceId: input.workspaceId, attachedByUserId: userId, createdAt: now })
                .onConflictDoNothing()
                .returning()

              if (inserted === undefined) {
                const [existing] = yield* transactionDb
                  .select()
                  .from(runnerWorkspaceAttachments)
                  .where(
                    and(
                      eq(runnerWorkspaceAttachments.runnerId, runnerId),
                      eq(runnerWorkspaceAttachments.workspaceId, input.workspaceId)
                    )
                  )
                  .limit(1)

                if (existing === undefined)
                  return yield* new InternalError({ message: 'Runner Workspace attachment insert failed' })

                return existing
              }

              for (const workspaceId of [runner.workspaceId, input.workspaceId])
                yield* recordAuditEvent(transactionDb, {
                  actor: auditActor(actor),
                  workspaceId,
                  action: 'runner_workspace_attached',
                  entityType: 'runner',
                  entityId: runnerId,
                  metadata: { runnerId, attachedWorkspaceId: input.workspaceId }
                })

              const existingReports = yield* transactionDb
                .select({
                  spaceKey: runnerEmbedderReports.spaceKey,
                  model: runnerEmbedderReports.model,
                  revision: runnerEmbedderReports.revision,
                  dimensions: runnerEmbedderReports.dimensions
                })
                .from(runnerEmbedderReports)
                .innerJoin(runnerReplicas, eq(runnerEmbedderReports.replicaId, runnerReplicas.id))
                .where(eq(runnerReplicas.runnerId, runnerId))

              yield* upsertWorkspaceEmbedderSpaces(transactionDb, [input.workspaceId], existingReports, now)
              yield* append(
                runnerLiveEvent({
                  time: now,
                  actor,
                  type: LiveEventTypes.RunnerUpdated,
                  workspaceId: runner.workspaceId,
                  runnerId,
                  ownership,
                  entityVersion: now.toISOString()
                })
              )

              return inserted
            })
          )

          yield* signalAttachments(runner)

          return toRunnerWorkspaceAttachment(attachment)
        }),
      listWorkspaceAttachments: (actor, runnerId) =>
        Effect.gen(function* () {
          const runner = yield* findRunner(runnerId)
          yield* requireRunnerManager(actor, runner, 'it')

          const rows = yield* db
            .select()
            .from(runnerWorkspaceAttachments)
            .where(eq(runnerWorkspaceAttachments.runnerId, runnerId))
            .orderBy(asc(runnerWorkspaceAttachments.createdAt), asc(runnerWorkspaceAttachments.workspaceId))

          return { items: rows.map(toRunnerWorkspaceAttachment) }
        }),
      detachWorkspace: (actor, runnerId, workspaceId) =>
        Effect.gen(function* () {
          const runner = yield* findRunner(runnerId)
          yield* requireRunnerManager(actor, runner, 'it')
          const ownership = runnerOwnershipFromStorage(runner)
          const now = yield* currentDate

          const removed = yield* liveEvents.withTransaction(({ db: transactionDb, append }) =>
            Effect.gen(function* () {
              yield* lockReplicas(transactionDb, runnerId)

              const deleted = yield* transactionDb
                .delete(runnerWorkspaceAttachments)
                .where(
                  and(
                    eq(runnerWorkspaceAttachments.runnerId, runnerId),
                    eq(runnerWorkspaceAttachments.workspaceId, workspaceId)
                  )
                )
                .returning({ workspaceId: runnerWorkspaceAttachments.workspaceId })

              if (deleted.length === 0) return false
              yield* recordRunnerReachChange(transactionDb, [workspaceId], now)

              yield* reconcileWorkspaceEmbedderSpaces(transactionDb, [workspaceId])

              for (const audited of [runner.workspaceId, workspaceId])
                yield* recordAuditEvent(transactionDb, {
                  actor: auditActor(actor),
                  workspaceId: audited,
                  action: 'runner_workspace_detached',
                  entityType: 'runner',
                  entityId: runnerId,
                  metadata: { runnerId, attachedWorkspaceId: workspaceId }
                })
              yield* append(
                runnerLiveEvent({
                  time: now,
                  actor,
                  type: LiveEventTypes.RunnerUpdated,
                  workspaceId: runner.workspaceId,
                  runnerId,
                  ownership,
                  entityVersion: now.toISOString()
                })
              )

              return true
            })
          )

          if (removed) {
            yield* signalAttachments(runner)

            // Takes back its leases there now, rather than on the worker's next sweep.
            if (programs !== undefined) yield* Effect.ignore(programs.reofferExpiredLeases())
          }

          return { removed } satisfies RunnerWorkspaceAttachmentDeleteResult
        }),
      provisionCredential: (actor, runnerId, candidate) =>
        Effect.gen(function* () {
          const input = yield* parseInput(parseCredentialProvisionInput, candidate)
          assertRunnerCredentialPublicKey(input.publicKey)
          const runner = yield* findRunner(runnerId)
          const { userId, snapshot } = yield* requireWorkspaceOperatorAccess(actor, runner.workspaceId)

          if (
            !isWorkspaceOwnerOrAdminRole(snapshot.workspaceRole) &&
            (runner.createdByUserId === null || runner.createdByUserId !== userId)
          )
            return yield* new ForbiddenError('Runner credential owner or Workspace owner/admin required')

          const [host] =
            runner.credentialHostId === null
              ? []
              : yield* db.select().from(agentHosts).where(eq(agentHosts.id, runner.credentialHostId)).limit(1)

          const [agentIdentity] = yield* db
            .select()
            .from(betterAuthAgents)
            .where(eq(betterAuthAgents.id, runner.agentIdentityId))
            .limit(1)

          if (agentIdentity === undefined) return yield* new NotFoundError('Runner credential identity not found')

          const key = {
            publicKey: encodeJsonStringSync(input.publicKey),
            kid: RuntimeType.isString(input.publicKey.kid) ? input.publicKey.kid : null
          }

          const heldByAnotherKey = [host?.publicKey ?? null, agentIdentity.publicKey].some(
            held =>
              held !== null && held !== '' && held !== 'pending-public-key' && !publicKeysEqual(held, input.publicKey)
          )

          // Re-keying gives the Runner a fresh identity and host, so the old key stops resolving at once.
          const keyedHost = heldByAnotherKey ? undefined : host

          if (keyedHost === undefined) {
            yield* requireRunnerManager(actor, runner, 'it')

            if (runner.status === 'disabled') return yield* new BadRequestError('Runner is disabled')
          } else {
            if (agentIdentity.hostId !== keyedHost.id)
              return yield* new BadRequestError('Runner credential identity is not bound to its host')

            if (keyedHost.status !== 'active' || agentIdentity.status !== 'active')
              return yield* new BadRequestError('Runner credential identity is inactive')

            const [provisionedElsewhere] = yield* db
              .select({ id: runners.id })
              .from(runners)
              .where(
                and(
                  eq(runners.agentIdentityId, agentIdentity.id),
                  ne(runners.id, runnerId),
                  isNotNull(runners.credentialProvisionedAt)
                )
              )
              .limit(1)

            if (provisionedElsewhere !== undefined)
              return yield* new ForbiddenError('Agent identity is already bound to another runner')
          }

          const now = yield* currentDate

          const result = yield* liveEvents.withTransaction(({ db: transactionDb, append }) =>
            Effect.gen(function* () {
              const credential =
                keyedHost === undefined
                  ? yield* insertRunnerIdentity(transactionDb, {
                      name: runner.name,
                      userId: runner.ownerUserId ?? userId,
                      key,
                      now
                    }).pipe(Effect.tap(() => revokeRunnerIdentity(transactionDb, runner, now)))
                  : { id: agentIdentity.id, hostId: keyedHost.id }

              if (keyedHost !== undefined) {
                const [updatedHost] = yield* transactionDb
                  .update(agentHosts)
                  .set({ ...key, activatedAt: keyedHost.activatedAt ?? now, updatedAt: now })
                  .where(eq(agentHosts.id, keyedHost.id))
                  .returning()

                if (updatedHost === undefined) return yield* new InternalError({ message: 'Runner host update failed' })

                const [updatedAgent] = yield* transactionDb
                  .update(betterAuthAgents)
                  .set({ ...key, activatedAt: agentIdentity.activatedAt ?? now, updatedAt: now })
                  .where(eq(betterAuthAgents.id, agentIdentity.id))
                  .returning()

                if (updatedAgent === undefined)
                  return yield* new InternalError({ message: 'Runner identity update failed' })
              }

              const [updatedRunner] = yield* transactionDb
                .update(runners)
                .set({
                  agentIdentityId: credential.id,
                  credentialHostId: credential.hostId,
                  credentialProvisionedAt: keyedHost === undefined ? now : (runner.credentialProvisionedAt ?? now),
                  updatedAt: now
                })
                .where(eq(runners.id, runnerId))
                .returning()

              if (updatedRunner === undefined) return yield* new NotFoundError('Runner not found')

              yield* append(
                runnerLiveEvent({
                  time: yield* currentDate,
                  actor,
                  type: LiveEventTypes.RunnerUpdated,
                  workspaceId: updatedRunner.workspaceId,
                  runnerId: updatedRunner.id,
                  status: updatedRunner.status,
                  entityVersion: updatedRunner.updatedAt.toISOString()
                })
              )

              return yield* runnerView(
                transactionDb,
                updatedRunner,
                yield* teamGrantIdsForRunner(updatedRunner.id, updatedRunner.workspaceId)
              )
            })
          )

          return result
        }),
      getFlightDeck: (actor, workspaceId, candidate = {}) =>
        Effect.gen(function* () {
          const input = yield* parseInput(parseFlightDeckInput, candidate)
          yield* requireWorkspaceAdmin(actor, workspaceId)
          const now = yield* currentDate

          const runnerRows = yield* db
            .select()
            .from(runners)
            .where(eq(runners.workspaceId, workspaceId))
            .orderBy(desc(runners.updatedAt), desc(runners.id))
            .limit(MaxRunnerListLimit + 1)

          const hasMoreRunners = runnerRows.length > MaxRunnerListLimit
          const visibleRunnerRows = runnerRows.slice(0, MaxRunnerListLimit)

          const runnerValues = yield* toRunnersWithGrants(workspaceId, visibleRunnerRows)

          const replicaRows =
            visibleRunnerRows.length === 0
              ? []
              : yield* db
                  .select()
                  .from(runnerReplicas)
                  .where(
                    and(
                      eq(runnerReplicas.workspaceId, workspaceId),
                      inArray(
                        runnerReplicas.runnerId,
                        visibleRunnerRows.map(runner => runner.id)
                      )
                    )
                  )
                  .orderBy(desc(runnerReplicas.updatedAt), desc(runnerReplicas.id))

          // Runs read from the Workspace need no check that they are in it; Runs the caller names do.
          const runIds =
            input.runIds === undefined
              ? (yield* db
                  .select({ id: runRecords.id })
                  .from(runRecords)
                  .where(
                    and(eq(runRecords.workspaceId, workspaceId), inArray(runRecords.status, ['running', 'blocked']))
                  )
                  .orderBy(desc(runRecords.updatedAt), desc(runRecords.id))
                  .limit(MaxRunnerListLimit)).map(run => run.id)
              : yield* db
                  .select({ id: runRecords.id })
                  .from(runRecords)
                  .where(and(eq(runRecords.workspaceId, workspaceId), inArray(runRecords.id, input.runIds)))
                  .pipe(
                    Effect.filterOrFail(
                      found => found.length === new Set(input.runIds).size,
                      () => new NotFoundError('Run not found')
                    ),
                    Effect.as(input.runIds)
                  )

          const limit = input.limitPerRunnerRun ?? 20
          const runnerIds = visibleRunnerRows.map(runner => runner.id)

          // One read for every Run, in place of one a Run; each Run keeps its newest Step Attempts first.
          const attemptRows =
            runnerIds.length === 0 || runIds.length === 0
              ? []
              : yield* db
                  .select(stepAttemptSummaryColumns)
                  .from(stepAttempts)
                  .leftJoin(workUnits, eq(workUnits.id, stepAttempts.id))
                  .where(inArray(stepAttempts.runId, runIds))
                  .orderBy(desc(stepAttempts.sequence), desc(stepAttempts.attempt))

          const attemptsByRun = new Map<string, (typeof attemptRows)[number][]>()

          for (const row of attemptRows) {
            const group = attemptsByRun.get(row.runId)

            if (group === undefined) attemptsByRun.set(row.runId, [row])
            else group.push(row)
          }

          const diagnostics: readonly RunnerStepAttemptDiagnostic[] = runIds.flatMap(runId =>
            (attemptsByRun.get(runId) ?? [])
              .slice(0, limit * runnerIds.length)
              .map(row => runnerStepAttemptDiagnostic(stepAttemptFromRow(row)))
          )

          return buildRunnerFlightDeck({
            runners: runnerValues,
            replicas: replicaRows.map(toRunnerReplica),
            workUnits: diagnostics,
            matchReasons: {},
            now,
            runnerLimit: MaxRunnerListLimit,
            hasMoreRunners,
            ...(input.staleAfterSeconds === undefined ? undefined : { staleAfterSeconds: input.staleAfterSeconds })
          })
        }),
      credentialRefused: (runnerId, token) =>
        liveEvents.withTransaction(({ db: transactionDb }) =>
          Effect.gen(function* () {
            const [found] = yield* transactionDb
              .select({ runner: runners, publicKey: betterAuthAgents.publicKey })
              .from(runners)
              .innerJoin(betterAuthAgents, eq(betterAuthAgents.id, runners.agentIdentityId))
              .where(eq(runners.id, runnerId))
              .for('update', { of: runners })
              .limit(1)

            if (found === undefined) return
            const { runner, publicKey } = found

            const claims = yield* decodeRunnerPublicKey(publicKey).pipe(
              Effect.flatMap(key => Effect.tryPromise(() => importJWK(key, 'EdDSA'))),
              Effect.flatMap(key => Effect.tryPromise(() => compactVerify(token, key))),
              Effect.flatMap(() => Effect.try(() => decodeJwt(token))),
              Effect.option
            )

            if (Option.isNone(claims) || claims.value.sub !== runner.agentIdentityId) return
            const now = yield* currentDate
            const problem = refusalProblem(claims.value, now)

            if (problem === undefined || runner.problemsJson.some(open => open.code === problem.code)) return

            const [updated] = yield* transactionDb
              .update(runners)
              .set({
                problemsJson: [...runner.problemsJson, { ...problem, startedAt: now.toISOString() }],
                updatedAt: now
              })
              .where(eq(runners.id, runnerId))
              .returning()

            if (updated !== undefined) yield* notifyOpenedProblems(transactionDb, updated, runner.problemsJson)
          })
        ),
      clientProtocolOutdated: (runnerId, sent) =>
        Effect.gen(function* () {
          // A container Runner's own update_required, for a newer release on its protocol, is replaced by this one.
          const open = (problems: readonly RunnerProblem[]) =>
            problems.some(
              ({ code, message }) => code === 'update_required' && message.endsWith(protocolRefusal(latestVersion))
            )

          // A refused Runner calls again every few seconds: one read settles all but the first.
          const [seen] = yield* db
            .select({ problems: runners.problemsJson })
            .from(runners)
            .where(eq(runners.id, runnerId))
            .limit(1)

          if (seen === undefined || open(seen.problems)) return

          yield* liveEvents.withTransaction(({ db: transactionDb }) =>
            Effect.gen(function* () {
              const [runner] = yield* transactionDb
                .select()
                .from(runners)
                .where(eq(runners.id, runnerId))
                .for('update')
                .limit(1)

              if (runner === undefined || open(runner.problemsJson)) return
              const now = yield* currentDate
              const replaced = runner.problemsJson.find(({ code }) => code === 'update_required')
              const problem = updateRequiredProblem(runner, sent, latestVersion)
              const openedAt = now.toISOString()

              const [updated] = yield* transactionDb
                .update(runners)
                .set({
                  problemsJson: [
                    ...runner.problemsJson.filter(({ code }) => code !== 'update_required'),
                    { ...problem, startedAt: replaced?.startedAt ?? openedAt }
                  ],
                  updatedAt: now
                })
                .where(eq(runners.id, runnerId))
                .returning()

              // Told as of now, since a replaced Problem's own start was already notified.
              if (updated !== undefined)
                yield* notifyProblem(transactionDb, updated, { ...problem, startedAt: openedAt })
            })
          )
        }),
      heartbeat: (actor, runnerId, candidate, options) =>
        Effect.gen(function* () {
          const input = yield* parseInput(parseHeartbeatInput, candidate)

          if (input.capabilities !== undefined) assertSafeCapabilities(input.capabilities)
          const runner = yield* findRunner(runnerId)
          yield* requireRunnerCredential(actor, runner)

          let updatedForRoom: RunnerRow | undefined

          const result = yield* liveEvents.withTransaction(({ db: transactionDb, append }) =>
            Effect.gen(function* () {
              const now = yield* currentDate

              const [lockedRunner] = yield* transactionDb
                .select()
                .from(runners)
                .where(eq(runners.id, runnerId))
                .for('update')
                .limit(1)

              if (lockedRunner === undefined) return yield* new NotFoundError('Runner not found')
              yield* requireRunnerCredential(actor, lockedRunner)

              const kept =
                options?.protocolOutdated === true
                  ? lockedRunner.problemsJson.filter(({ code }) => code === 'update_required')
                  : []

              const liveReplicaIds =
                input.problems === undefined ||
                !lockedRunner.problemsJson.some(open => open.runnerReplicaId !== undefined)
                  ? new Set<string>()
                  : new Set(
                      (yield* transactionDb
                        .select({ id: runnerReplicas.id })
                        .from(runnerReplicas)
                        .where(
                          and(
                            eq(runnerReplicas.runnerId, runnerId),
                            inArray(runnerReplicas.status, ['active', 'draining']),
                            gt(runnerReplicas.lastHeartbeatAt, toDate(now.getTime() - ReplicaProblemsLiveFor))
                          )
                        )).map(replica => replica.id)
                    )

              const problems =
                input.problems === undefined
                  ? lockedRunner.problemsJson
                  : reportedProblems(lockedRunner.problemsJson, [...input.problems, ...kept], now, {
                      ...(input.runnerReplicaId === undefined ? undefined : { runnerReplicaId: input.runnerReplicaId }),
                      liveReplicaIds
                    })

              const adopted =
                input.environmentSettings === undefined
                  ? undefined
                  : adoptedEnvironmentSettings(lockedRunner, input.environmentSettings)

              const appliedSettings =
                input.appliedSettings === undefined
                  ? undefined
                  : yield* withReplicaContainerReports(transactionDb, lockedRunner, input.appliedSettings, now)

              const [updated] = yield* transactionDb
                .update(runners)
                .set({
                  problemsJson: problems,
                  ...(input.version === undefined ? undefined : { reportedVersion: input.version }),
                  ...(input.container === undefined ? undefined : { inContainer: input.container }),
                  ...(input.capabilities === undefined ? undefined : { capabilitiesJson: input.capabilities }),
                  ...(input.labels === undefined ? undefined : { labels: input.labels }),
                  ...(adopted === undefined ? undefined : { settingsJson: adopted.settingsJson }),
                  ...(appliedSettings === undefined ? undefined : { appliedSettingsJson: appliedSettings }),
                  updateDrainJson: input.updateDrain ?? null,
                  ...heartbeatTransitions(lockedRunner, problems, now),
                  servicesUpdateJson: input.servicesUpdate ?? null,
                  lastHeartbeatAt: now,
                  updatedAt: now
                })
                .where(eq(runners.id, runnerId))
                .returning()

              if (!updated) return yield* new NotFoundError('Runner not found')
              updatedForRoom = updated

              if (input.runnerReplicaId !== undefined && input.capabilities?.embedders !== undefined)
                yield* replaceReplicaEmbedderReports(
                  transactionDb,
                  updated,
                  input.runnerReplicaId,
                  input.capabilities.embedders,
                  now
                )

              yield* notifyOpenedProblems(transactionDb, updated, lockedRunner.problemsJson)

              if (adopted !== undefined)
                yield* recordSettingChanges(transactionDb, actor, updated, adopted.changes, 'environment')

              const current = yield* runnerView(
                transactionDb,
                updated,
                yield* teamGrantIdsForRunner(updated.id, updated.workspaceId)
              )

              const withDisk =
                options?.beforeEnvironmentDisk === true ? runnerBeforeSetting(current, 'environmentDiskGib') : current

              const withHarnesses =
                options?.beforePreviousHarnesses === true
                  ? runnerBeforeSetting(withDisk, 'previousHarnesses')
                  : withDisk

              const withRoom = options?.beforeRoom === true ? runnerBeforeRoom(withHarnesses) : withHarnesses
              const view = options?.beforeVm === true ? runnerBeforeVm(withRoom) : withRoom

              // A Runner on an older protocol cannot read these settings, and keeps those it runs with until it updates.
              const { settings, explicitSettings, appliedSettings: applied, ...rest } = view

              const result =
                options?.protocolOutdated === true
                  ? rest
                  : {
                      ...rest,
                      ...(settings === undefined ? undefined : { settings }),
                      ...(explicitSettings === undefined ? undefined : { explicitSettings }),
                      ...(applied === undefined ? undefined : { appliedSettings: applied })
                    }

              if (
                heartbeatShows(
                  differs(input.problems === undefined ? undefined : problems, lockedRunner.problemsJson) ||
                    differs(input.version, lockedRunner.reportedVersion) ||
                    differs(input.capabilities, lockedRunner.capabilitiesJson) ||
                    differs(input.labels, lockedRunner.labels) ||
                    appliedSettingsDiffer(appliedSettings, lockedRunner.appliedSettingsJson) ||
                    differs(input.updateDrain ?? null, lockedRunner.updateDrainJson) ||
                    differs(input.servicesUpdate ?? null, lockedRunner.servicesUpdateJson) ||
                    adopted !== undefined,
                  lockedRunner.lastHeartbeatAt,
                  now
                )
              )
                yield* append(
                  runnerLiveEvent({
                    time: yield* currentDate,
                    actor,
                    type: LiveEventTypes.RunnerHeartbeatRecorded,
                    workspaceId: result.workspaceId,
                    runnerId: result.id,
                    entityVersion: result.updatedAt
                  })
                )

              return result
            })
          )

          if (updatedForRoom !== undefined) {
            const roomRow = updatedForRoom

            if (
              runsRoomComparison({
                settings: runnerSettingsOf(roomRow),
                appliedSettings: roomRow.appliedSettingsJson ?? undefined
              })
            )
              yield* observeRoom(
                Effect.gen(function* () {
                  const hooks = yield* RunnerRoomHooks
                  const roomClaimant = yield* roomClaimantOf(roomRow)

                  return yield* recordRoomPlan(db, roomClaimant, { plan: hooks.plan })
                }).pipe(Effect.provideService(TeamReader, undefined))
              )
          }

          return result
        }),
      updateCapabilities: (actor, runnerId, candidate) =>
        Effect.gen(function* () {
          const input = yield* parseInput(parseCapabilitiesUpdate, candidate)
          assertSafeCapabilities(input.capabilities)
          const runner = yield* findRunner(runnerId)
          yield* requireRunnerCredential(actor, runner)

          const updated = yield* liveEvents.withTransaction(({ db: transactionDb, append }) =>
            Effect.gen(function* () {
              const [lockedRunner] = yield* transactionDb
                .select()
                .from(runners)
                .where(eq(runners.id, runnerId))
                .for('update')
                .limit(1)

              if (lockedRunner === undefined) return yield* new NotFoundError('Runner not found')
              yield* requireRunnerCredential(actor, lockedRunner)

              const [row] = yield* transactionDb
                .update(runners)
                .set({
                  capabilitiesJson: input.capabilities,
                  ...(input.labels === undefined ? undefined : { labels: input.labels }),
                  updatedAt: yield* currentDate
                })
                .where(eq(runners.id, runnerId))
                .returning()

              if (!row) return yield* new NotFoundError('Runner not found')
              yield* append(
                runnerLiveEvent({
                  time: yield* currentDate,
                  actor,
                  type: LiveEventTypes.RunnerUpdated,
                  workspaceId: row.workspaceId,
                  runnerId: row.id,
                  status: row.status,
                  entityVersion: row.updatedAt.toISOString()
                })
              )

              return row
            })
          )

          return yield* runnerView(db, updated, yield* teamGrantIdsForRunner(updated.id, updated.workspaceId))
        }),
      listReplicas: (actor, runnerId) =>
        Effect.gen(function* () {
          const runner = yield* findRunner(runnerId)
          yield* requireOperatorOrRunner(actor, runner)

          const rows = yield* db
            .select()
            .from(runnerReplicas)
            .where(and(eq(runnerReplicas.runnerId, runnerId), eq(runnerReplicas.workspaceId, runner.workspaceId)))
            .orderBy(desc(runnerReplicas.updatedAt), desc(runnerReplicas.id))

          return { items: rows.map(toRunnerReplica) }
        }),
      registerReplica: (actor, runnerId, candidate) =>
        Effect.gen(function* () {
          const input = yield* parseInput(parseReplicaCreate, candidate)
          const runner = yield* findRunner(runnerId)
          yield* requireRunnerCredential(actor, runner)

          return yield* liveEvents.withTransaction(({ db: transactionDb, append }) =>
            Effect.gen(function* () {
              const now = yield* currentDate

              const [inserted] = yield* transactionDb
                .insert(runnerReplicas)
                .values({
                  id: createId(),
                  workspaceId: runner.workspaceId,
                  runnerId,
                  name: input.name,
                  status: 'active',
                  healthStatus: 'unknown',
                  drainState: 'accepting',
                  capacityJson: input.capacity ?? {},
                  cacheHintsJson: input.cacheHints ?? [],
                  placementJson: input.placement ?? null,
                  telemetryJson: input.telemetry ?? {},
                  createdAt: now,
                  updatedAt: now
                })
                .returning()

              if (!inserted) return yield* new InternalError({ message: 'RunnerReplica insert did not return a row' })

              const result = toRunnerReplica(inserted)
              yield* append(
                runnerLiveEvent({
                  time: yield* currentDate,
                  actor,
                  type: LiveEventTypes.RunnerReplicaCreated,
                  workspaceId: result.workspaceId,
                  runnerId: result.runnerId,
                  runnerReplicaId: result.id,
                  status: result.status,
                  entityVersion: result.updatedAt
                })
              )

              return result
            })
          )
        }),
      heartbeatReplica: (actor, runnerId, replicaId, candidate) =>
        Effect.gen(function* () {
          const input = yield* parseInput(parseReplicaHeartbeatInput, candidate)
          const runner = yield* findRunner(runnerId)
          yield* requireRunnerCredential(actor, runner)

          const [replica] = yield* db
            .select()
            .from(runnerReplicas)
            .where(
              and(
                eq(runnerReplicas.id, replicaId),
                eq(runnerReplicas.runnerId, runnerId),
                eq(runnerReplicas.workspaceId, runner.workspaceId)
              )
            )
            .limit(1)

          if (!replica) {
            return yield* new NotFoundError('RunnerReplica not found')
          }

          return yield* liveEvents
            .withTransaction(({ db: transactionDb, append }) =>
              Effect.gen(function* () {
                const now = yield* currentDate

                const [updated] = yield* transactionDb
                  .update(runnerReplicas)
                  .set({
                    ...(input.healthStatus === undefined ? undefined : { healthStatus: input.healthStatus }),
                    ...(input.drainState === undefined ? undefined : { drainState: input.drainState }),
                    ...(input.capacity === undefined ? undefined : { capacityJson: input.capacity }),
                    ...(input.cacheHints === undefined ? undefined : { cacheHintsJson: input.cacheHints }),
                    ...(input.placement === undefined ? undefined : { placementJson: input.placement }),
                    ...(input.telemetry === undefined ? undefined : { telemetryJson: input.telemetry }),
                    ...replicaHeartbeat(input.healthStatus, now),
                    lastHeartbeatAt: now,
                    updatedAt: now
                  })
                  .where(
                    and(
                      eq(runnerReplicas.id, replicaId),
                      eq(runnerReplicas.runnerId, runnerId),
                      eq(runnerReplicas.workspaceId, runner.workspaceId)
                    )
                  )
                  .returning()

                if (!updated) return yield* new NotFoundError('RunnerReplica not found')

                const result = toRunnerReplica(updated)

                if (
                  heartbeatShows(
                    differs(input.healthStatus, replica.healthStatus) ||
                      differs(input.drainState, replica.drainState) ||
                      differs(input.capacity, replica.capacityJson) ||
                      differs(input.cacheHints, replica.cacheHintsJson) ||
                      differs(input.placement, replica.placementJson) ||
                      differs(input.telemetry, replica.telemetryJson),
                    replica.lastHeartbeatAt,
                    now
                  )
                )
                  yield* append(
                    runnerLiveEvent({
                      time: yield* currentDate,
                      actor,
                      type: LiveEventTypes.RunnerReplicaHeartbeatRecorded,
                      workspaceId: result.workspaceId,
                      runnerId: result.runnerId,
                      runnerReplicaId: result.id,
                      health: result.healthStatus,
                      entityVersion: result.updatedAt
                    })
                  )

                return result
              })
            )
            .pipe(Effect.tap(() => noticeWorkWaiting(runner)))
        }),
      stopReplica: (actor, runnerId, replicaId) =>
        Effect.gen(function* () {
          const runner = yield* findRunner(runnerId)
          yield* requireRunnerCredential(actor, runner)

          return yield* liveEvents.withTransaction(({ db: transactionDb, append }) =>
            Effect.gen(function* () {
              const now = yield* currentDate

              const [updated] = yield* transactionDb
                .update(runnerReplicas)
                .set({
                  status: 'stopped',
                  drainState: 'drained',
                  healthStatus: 'unknown',
                  ...replicaEnded(now),
                  updatedAt: now
                })
                .where(
                  and(
                    eq(runnerReplicas.id, replicaId),
                    eq(runnerReplicas.runnerId, runnerId),
                    eq(runnerReplicas.workspaceId, runner.workspaceId)
                  )
                )
                .returning()

              if (!updated) return yield* new NotFoundError('RunnerReplica not found')
              // After the replica, the order rescoping and erasure lock them in.
              yield* dropReplicaContainerReport(transactionDb, runner.id, replicaId)

              // Lock the Runner row before checking remaining live replicas so concurrent stops serialize
              // under READ COMMITTED (following the replica→runner lock order above, independent of
              // dropReplicaContainerReport internals).
              const [lockedRunner] = yield* transactionDb
                .select({ id: runners.id, updateDrainJson: runners.updateDrainJson })
                .from(runners)
                .where(eq(runners.id, runnerId))
                .for('update')
                .limit(1)

              if (lockedRunner?.updateDrainJson != null) {
                const [otherLive] = yield* transactionDb
                  .select({ id: runnerReplicas.id })
                  .from(runnerReplicas)
                  .where(
                    and(
                      eq(runnerReplicas.runnerId, runnerId),
                      eq(runnerReplicas.workspaceId, runner.workspaceId),
                      inArray(runnerReplicas.status, ['active', 'draining'])
                    )
                  )
                  .limit(1)

                if (otherLive === undefined)
                  yield* transactionDb
                    .update(runners)
                    .set({ updateDrainJson: null, updatedAt: now })
                    .where(and(eq(runners.id, runnerId), isNotNull(runners.updateDrainJson)))
              }

              const result = toRunnerReplica(updated)
              yield* append(
                runnerLiveEvent({
                  time: yield* currentDate,
                  actor,
                  type: LiveEventTypes.RunnerReplicaStatusChanged,
                  workspaceId: result.workspaceId,
                  runnerId: result.runnerId,
                  runnerReplicaId: result.id,
                  status: result.status,
                  entityVersion: result.updatedAt
                })
              )

              return result
            })
          )
        }),
      matchEnvironment: (actor, candidate) =>
        Effect.gen(function* () {
          const input = yield* parseInput(parseEnvironmentMatchInput, candidate)
          const runner = yield* findRunner(input.runnerId)
          yield* requireOperatorOrRunner(actor, runner)

          return matchRunnerToAgentEnvironment({
            runner: yield* runnerView(db, runner),
            agentEnvironment: input.agentEnvironment,
            now: input.now === undefined ? yield* currentDate : toDate(input.now),
            ...(input.staleAfterSeconds === undefined ? undefined : { staleAfterSeconds: input.staleAfterSeconds })
          })
        }),
      claimWorkUnit: (actor, runnerId, candidate) =>
        Effect.gen(function* () {
          const input = parseWorkUnitClaimInput(candidate)
          const runnerRow = yield* findRunner(runnerId)
          yield* requireRunnerCredential(actor, runnerRow)
          const deployOnly = input.deployOnly === true
          const replicaRow = yield* requireClaimableReplica(runnerRow, input.runnerReplicaId, deployOnly)

          // A degraded replica is under host pressure: it takes io work, never compute.
          const heldOnly =
            input.heldOnly === true || (replicaRow.healthStatus === 'degraded' && input.pool === 'compute')

          const {
            runner,
            reach,
            capabilities,
            measures,
            resolves: canResolve,
            slotsResolve,
            deploys,
            deploysBesideSlots,
            deploysToNamedTargets,
            readsVersions,
            compares,
            readsProfileChanges: canReadProfileChanges,
            slotsReadProfileChanges,
            readsReleaseBuilds: canReadReleaseBuilds,
            slotsReadReleaseBuilds,
            runsCommands,
            readsProfiles,
            environments
          } = yield* claimantOf(runnerRow, input.teamId)

          const resolveOnly = input.resolveOnly === true

          // An older Runner would run the base branch's script, or run it without the target's Secrets.
          if (deployOnly && !deploysToNamedTargets) return {}

          const unnamedDeployOnly = input.unnamedDeployOnly === true

          // Counted against slots it did not take, its deploy would hold back other work.
          if (unnamedDeployOnly && !deploysBesideSlots) return {}

          const resolves = resolveOnly ? canResolve : slotsResolve
          const readsProfileChanges = resolveOnly ? canReadProfileChanges : slotsReadProfileChanges
          const readsReleaseBuilds = resolveOnly ? canReadReleaseBuilds : slotsReadReleaseBuilds

          if (programs !== undefined) {
            const claimant = {
              ...reach,
              runnerId: runnerRow.id,
              runnerReplicaId: input.runnerReplicaId,
              pool: input.pool,
              capacitySlot: input.capacitySlot,
              idempotencyKey: input.idempotencyKey,
              ...(heldOnly ? { heldOnly: true } : undefined),
              ...(resolveOnly ? { resolveOnly } : undefined),
              ...(deployOnly ? { deployOnly } : undefined),
              ...(unnamedDeployOnly ? { unnamedDeployOnly } : undefined),
              ...(input.withoutChecks === true ? { withoutChecks: true } : undefined),
              ...(input.withoutPrograms === true ? { withoutPrograms: true } : undefined),
              ...(input.withoutAgents === true ? { withoutAgents: true } : undefined),
              ...(input.withoutVmRuns === true ? { withoutVmRuns: true } : undefined),
              ...(input.carriesOn === undefined ? undefined : { carriesOn: input.carriesOn }),
              ...environments,
              ...(input.freeMemoryMib === undefined ? undefined : { freeMemoryMib: input.freeMemoryMib }),
              ...(input.leaseDurationSeconds === undefined
                ? undefined
                : { leaseDurationSeconds: input.leaseDurationSeconds })
            }

            const claimOrchestration = Effect.fnUntraced(function* (pass: ClaimPass) {
              const orchestration = yield* programs.claimOrchestration({
                ...claimant,
                ...pass,
                sandboxBackends: capabilities.sandboxBackends
              })

              if (orchestration === undefined) return undefined
              const { kitLoop, workspaceId, expected, ...work } = orchestration

              // A program declares its own hosts, so what is allowed adds none; what is blocked still holds it.
              const { blockedHosts } = yield* networkHostsOf({
                workspaceId,
                teamId: work.teamId ?? null,
                runId: work.runId
              })

              const credential = mintProgramCredential(yield* stepCredentialSecret, {
                workUnitId: work.id,
                leaseId: work.lease.leaseId,
                fencingToken: work.lease.fencingToken
              })

              return {
                workUnit: {
                  ...work,
                  ...(blockedHosts === undefined ? undefined : { blockedHosts }),
                  program: { loopId: kitLoop, credential }
                },
                ...(expected === undefined ? undefined : { expected })
              }
            })

            const answered = <Claimed extends { readonly expected?: WorkSize }>(
              claimed: Claimed | undefined,
              workUnitOf: (claimed: Claimed) => Effect.Effect<WorkUnit | undefined, Error>
            ) =>
              claimed === undefined
                ? Effect.undefined
                : Effect.map(workUnitOf(claimed), workUnit =>
                    workUnit === undefined
                      ? undefined
                      : { workUnit, ...(claimed.expected === undefined ? undefined : { expected: claimed.expected }) }
                  )

            const claimAgentStep = Effect.fnUntraced(function* (pass: ClaimPass) {
              const step = yield* programs.claimAgentStep({
                ...claimant,
                ...capabilities,
                readsProfiles,
                deferExperimentSideEnqueue: true,
                ...pass
              })

              return yield* answered(step, claimed => agentStepWorkUnit(programs, claimed))
            })

            const claimFinishedJudgement = Effect.fnUntraced(function* ({ withoutEnvironments }: ClaimPass) {
              const step = yield* programs.claimAgentStep({
                ...claimant,
                ...capabilities,
                readsProfiles,
                withoutEnvironments,
                finishedJudgement: true
              })

              return yield* answered(step, claimed => agentStepWorkUnit(programs, claimed))
            })

            const claimCapture = Effect.fnUntraced(function* ({ turn }: ClaimPass) {
              const capture = yield* programs.claimCapture({
                ...claimant,
                turn,
                takesCaptures: capabilities.takesCaptures
              })

              return capture === undefined ? undefined : { workUnit: yield* captureWorkUnit(capture) }
            })

            const claimExperimentSideAttempt = Effect.fnUntraced(function* ({ withoutEnvironments }: ClaimPass) {
              const step = yield* programs.claimAgentStep({
                ...claimant,
                ...capabilities,
                readsProfiles,
                withoutEnvironments,
                experimentSideAttempt: true
              })

              return yield* answered(step, claimed => agentStepWorkUnit(programs, claimed))
            })

            const claimVerification = Effect.fnUntraced(function* (pass: ClaimPass) {
              const verification = yield* programs.claimVerification({
                ...claimant,
                ...pass,
                ...(capabilities.runSandboxes === undefined ? undefined : { runSandboxes: capabilities.runSandboxes }),
                isolates: capabilities.isolates,
                bringsUpSurfaces: capabilities.bringsUpSurfaces,
                pushesFinishedWork: capabilities.pushesFinishedWork,
                projectPlatforms: capabilities.projectPlatforms,
                ...(capabilities.buildArchitecture === undefined
                  ? undefined
                  : { buildArchitecture: capabilities.buildArchitecture }),
                measures,
                resolves,
                deploys,
                deploysBesideSlots,
                readsVersions,
                compares,
                readsProfileChanges,
                readsReleaseBuilds,
                runsCommands,
                readsProfiles
              })

              return yield* answered(verification, verificationWorkUnit)
            })

            const claims = {
              orchestration: claimOrchestration,
              agent_step: claimAgentStep,
              finished_judgement: claimFinishedJudgement,
              capture: claimCapture,
              experiment_side_attempt: claimExperimentSideAttempt,
              verification: claimVerification
            }

            const asking = {
              ...claimant,
              ...capabilities,
              measures,
              resolves,
              deploys,
              deploysBesideSlots,
              readsVersions,
              compares,
              readsProfileChanges,
              readsReleaseBuilds,
              runsCommands,
              readsProfiles
            }

            const claimKind = (
              kind: ClaimKind,
              pass: ClaimPass
            ): Effect.Effect<Pick<WorkUnitClaimResult, 'workUnit' | 'expected'> | undefined, Error> =>
              (kind === 'agent_step' || kind === 'finished_judgement' || kind === 'experiment_side_attempt') &&
              !runnerTakesAgentSteps(runner.capabilities)
                ? Effect.undefined
                : claims[kind](pass)

            if (deployOnly && !heldOnly) yield* programs.readDeployFiles({ runnerId: runnerRow.id })

            const roomSnapshot =
              !heldOnly &&
              !resolveOnly &&
              !deployOnly &&
              !unnamedDeployOnly &&
              runsRoomComparison({
                settings: runnerSettingsOf(runnerRow),
                appliedSettings: runnerRow.appliedSettingsJson ?? undefined
              })
                ? yield* observeRoom(
                    Effect.gen(function* () {
                      const hooks = yield* RunnerRoomHooks

                      const roomClaimant = yield* roomClaimantOf(runnerRow, input.teamId, {
                        runnerReplicaId: input.runnerReplicaId,
                        pool: input.pool
                      })

                      return yield* recordRoomPlan(db, roomClaimant, { plan: hooks.plan })
                    }).pipe(Effect.provideService(TeamReader, undefined))
                  )
                : undefined

            const { kinds, work, heldBack } = yield* claimInOrder(
              pass => programs.claimOrder({ ...asking, ...pass }),
              claimKind
            )

            const held = heldBack === undefined ? undefined : { heldBack }

            if (work !== undefined) {
              const workUnitId = work.workUnit?.id

              if (workUnitId !== undefined && roomSnapshot !== undefined)
                yield* observeRoom(
                  recordRoomClaimStarted(db, { runnerId: runnerRow.id, snapshot: roomSnapshot, workUnitId })
                )

              return { ...work, ...held }
            }

            if (kinds.length > 0 && !heldOnly) {
              // An overlapping request of this claim may have leased work of a kind this one had already passed.
              const { work: heldMeanwhile } = yield* claimInOrder(
                () => programs.claimOrder({ ...asking, heldOnly: true }),
                claimKind
              )

              if (heldMeanwhile !== undefined) return { ...heldMeanwhile, ...held }

              if (
                !resolveOnly &&
                !deployOnly &&
                !unnamedDeployOnly &&
                (yield* programs.replicaFull(input.runnerReplicaId, input.pool))
              )
                return { replicaFull: true as const, ...held }

              // A row another transaction held may have been skipped; ask again unless held back for lack of memory.
              if (heldBack === undefined) (yield* ClaimMissed)?.()
            }

            return { ...held }
          }

          return {}
        }),
      heartbeatWorkUnit: (actor, runnerId, candidate) =>
        Effect.gen(function* () {
          const input = parseWorkUnitHeartbeatInput(candidate)

          const { runner, replica, unit } = yield* leaseRows(runnerId, {
            runnerReplicaId: input.lease.runnerReplicaId,
            workUnitId: input.workUnitId
          })

          yield* requireRunnerCredential(actor, runner)
          yield* requireLiveReplica(runner, replica)

          if (unit === undefined || programs === undefined) return yield* new NotFoundError('Work Unit not found')
          yield* requireRunnerRunOf(runner, unit)
          const lease = { ...input.lease, workUnitId: input.workUnitId, leaseOwnerId: runner.id }

          /** The lease is renewed by now, so hosts that cannot be read leave out their revision and fail nothing. */
          const withNetworkRevision = <State extends { readonly settled: boolean }>(state: State) =>
            state.settled
              ? Effect.succeed(state)
              : currentNetworkHosts(unit).pipe(
                  Effect.map(({ revision }) => ({ ...state, networkRevision: revision })),
                  Effect.catch(error =>
                    Effect.as(Effect.logWarning('network_revision_unread', loggedFailure(error)), state)
                  )
                )

          switch (unit.kind) {
            case 'embedding':
              return yield* new BadRequestError('An embedding Work Unit uses the embedding endpoints')
            case 'orchestration':
              return yield* withNetworkRevision(yield* programs.heartbeat(lease, input.leaseDurationSeconds))
            case 'agent_step': {
              const claimant = Effect.map(
                claimantOf(runner, undefined),
                ({
                  reach,
                  capabilities,
                  measures,
                  slotsResolve,
                  deploys,
                  deploysBesideSlots,
                  readsVersions,
                  compares,
                  slotsReadProfileChanges,
                  slotsReadReleaseBuilds,
                  runsCommands,
                  readsProfiles
                }) => ({
                  ...reach,
                  ...capabilities,
                  measures,
                  resolves: slotsResolve,
                  deploys,
                  deploysBesideSlots,
                  readsVersions,
                  compares,
                  readsProfileChanges: slotsReadProfileChanges,
                  readsReleaseBuilds: slotsReadReleaseBuilds,
                  runsCommands,
                  readsProfiles,
                  runnerId: runner.id
                })
              )

              if (yield* programs.yieldFinishedJudgement(lease, claimant))
                return { settled: true, outputSubmitted: false, outputMerged: false, questionOpen: false }

              if (yield* programs.yieldExperimentSideAttempt(lease, claimant))
                return { settled: true, outputSubmitted: false, outputMerged: false, questionOpen: false }

              const state = yield* withNetworkRevision(
                yield* programs.heartbeatAgentStep(
                  lease,
                  input.leaseDurationSeconds,
                  input.harnessStarted === true
                    ? {
                        ...(input.ranIn === undefined ? undefined : { ranIn: input.ranIn }),
                        ...(input.wayIn === undefined ? undefined : { wayIn: input.wayIn })
                      }
                    : undefined,
                  input.usageReading
                )
              )

              if (
                state.settled ||
                input.secrets === undefined ||
                input.secrets.length === 0 ||
                secretStore === undefined
              )
                return state

              const revokedSecrets = yield* secretStore.revoked({ runId: unit.runId, held: input.secrets })

              return revokedSecrets.length === 0 ? state : { ...state, revokedSecrets }
            }

            case 'verification': {
              const state = yield* withNetworkRevision(
                yield* programs.heartbeatVerification(lease, input.leaseDurationSeconds, input.ranIn)
              )

              // A command holds Secret references, which stop working once revoked, as an agent Step's do.
              if (
                state.settled ||
                input.secrets === undefined ||
                input.secrets.length === 0 ||
                secretStore === undefined
              )
                return state

              const revokedSecrets = yield* secretStore.revoked({ runId: unit.runId, held: input.secrets })

              return revokedSecrets.length === 0 ? state : { ...state, revokedSecrets }
            }
          }
        }),
      subscribeWorkSignals: (actor, runnerId, handler) =>
        Effect.gen(function* () {
          const runner = yield* findRunner(runnerId)
          yield* requireRunnerCredential(actor, runner)

          if (Option.isNone(fanout) || fanout.value.subscribeWorkSignal === undefined)
            return { dispose: () => Effect.void }

          let workspaceIds = new Set([runner.workspaceId, ...(yield* attachedWorkspaceIdsOf(runner))])

          // Attaching or detaching signals the Runner itself, which then reads its owner and Workspaces again.
          const reread = findRunner(runner.id).pipe(
            Effect.flatMap(attachedWorkspaceIdsOf),
            Effect.map(attached => {
              workspaceIds = new Set([runner.workspaceId, ...attached])
            })
          )

          return yield* fanout.value.subscribeWorkSignal(notification =>
            notification.runnerId === runner.id && notification.updateVersion === undefined
              ? Effect.andThen(reread, handler(notification))
              : notification.workspaceId === runner.workspaceId
                ? handler(notification)
                : workspaceIds.has(notification.workspaceId)
                  ? Effect.flatMap(attachedSignal(runner.id, notification), heard =>
                      heard === undefined ? Effect.void : handler(heard)
                    )
                  : Effect.void
          )
        }),
      networkHosts: (actor, runnerId, lease) =>
        Effect.gen(function* () {
          const { runner, replica, unit } = yield* leaseRows(runnerId, lease)
          yield* requireRunnerCredential(actor, runner)
          yield* requireLiveReplica(runner, replica)

          if (unit === undefined) return yield* new NotFoundError('Work Unit not found')
          yield* requireRunnerRunOf(runner, unit)

          if (
            unit.status !== 'active' ||
            !unit.holderServes ||
            unit.leaseOwnerId !== runner.id ||
            unit.leaseId !== lease.leaseId
          )
            return yield* new ApplicationError('stale_lease', 'The Work Unit is no longer held by this lease')

          return yield* currentNetworkHosts(unit)
        }),
      heldUnderNetworkHosts: (runnerId, runnerReplicaId, { workspaceId, teamId, runId }) =>
        db
          .select({ id: workUnits.id })
          .from(workUnits)
          .innerJoin(runRecords, eq(runRecords.id, workUnits.runId))
          .where(
            and(
              // The status is a literal so a cached plan still reads the partial lease index, not every row.
              sql`${workUnits.status} = 'active'`,
              isNotNull(workUnits.leaseId),
              eq(workUnits.leaseOwnerId, runnerId),
              eq(workUnits.leaseRunnerReplicaId, runnerReplicaId),
              eq(runRecords.workspaceId, workspaceId),
              teamId === undefined ? undefined : eq(runRecords.teamId, teamId),
              runId === undefined ? undefined : or(eq(runRecords.id, runId), inRunsBelow([runId], undefined))
            )
          )
          .pipe(Effect.map(held => held.map(unit => unit.id))),
      workUnitLeaseState: (actor, runnerId, input) =>
        Effect.gen(function* () {
          const runner = yield* findRunner(runnerId)
          yield* requireRunnerCredential(actor, runner)
          const unit = yield* workUnitOf(input.workUnitId)

          if (unit === undefined) return yield* new NotFoundError('Work Unit not found')
          const holds = unit.leaseOwnerId === runner.id && unit.leaseId === input.leaseId

          // Its holder already knows the Work Unit, and learns it lost the lease when it no longer serves it.
          if (!holds) yield* requireServedRunOf(runner, unit)

          if (unit.status !== 'active') return 'settled' as const

          return holds && unit.holderServes ? ('held' as const) : ('revoked' as const)
        }),
      completeWorkUnit: (actor, runnerId, candidate) =>
        Effect.gen(function* () {
          const input = parseWorkUnitCompletion(candidate)

          const { runner, replica, unit } = yield* leaseRows(runnerId, {
            runnerReplicaId: input.lease.runnerReplicaId,
            workUnitId: input.workUnitId
          })

          yield* requireRunnerCredential(actor, runner)
          yield* requireLiveReplica(runner, replica)

          if (unit === undefined || programs === undefined) return yield* new NotFoundError('Work Unit not found')
          yield* requireRunnerRunOf(runner, unit)
          const lease = { ...input.lease, workUnitId: input.workUnitId, leaseOwnerId: runner.id }

          switch (unit.kind) {
            case 'embedding':
              return yield* new BadRequestError('An embedding Work Unit uses the embedding endpoints')
            case 'orchestration':
              if (unit.status !== 'active') return

              if (input.outcome.status === 'completed')
                return yield* new BadRequestError('A program reports its output through its journal')

              return yield* programs.finish(lease, {
                status: input.outcome.status === 'canceled' ? 'canceled' : 'failed',
                failureSummary: input.outcome.failureSummary ?? `Program ${input.outcome.status}`,
                // A canceled program ended; one that failed here stopped without ending, as a crash does.
                ...(input.outcome.status === 'failed' ? { died: true as const } : undefined),
                ...(input.outcome.status === 'failed' && input.outcome.hostCause !== undefined
                  ? { hostCause: input.outcome.hostCause }
                  : undefined)
              })
            case 'agent_step':
              if (input.outcome.status === 'completed' && input.outcome.capture !== undefined)
                return yield* programs.completeCapture(lease, input.outcome.capture)

              return yield* programs.completeAgentStep(
                lease,
                input.outcome.status === 'completed'
                  ? {
                      ...(input.outcome.tokens === undefined ? undefined : { tokens: input.outcome.tokens }),
                      ...(input.outcome.ranModel === undefined ? undefined : { ranModel: input.outcome.ranModel }),
                      ...(input.outcome.usageReading === undefined
                        ? undefined
                        : { usageReading: input.outcome.usageReading }),
                      status: 'completed',
                      ...(input.outcome.revision === undefined ? undefined : { revision: input.outcome.revision }),
                      ...(input.outcome.boundary === undefined ? undefined : { boundary: input.outcome.boundary }),
                      ...(input.outcome.catchUp === undefined ? undefined : { catchUp: input.outcome.catchUp }),
                      ...(input.outcome.syncedTarget === undefined
                        ? undefined
                        : { syncedTarget: input.outcome.syncedTarget }),
                      ...(input.outcome.cleanSync === undefined ? undefined : { cleanSync: input.outcome.cleanSync }),
                      ...(input.outcome.unsettledSync === undefined
                        ? undefined
                        : { unsettledSync: input.outcome.unsettledSync }),
                      ...(input.outcome.appliedChange === undefined
                        ? undefined
                        : { appliedChange: input.outcome.appliedChange })
                    }
                  : {
                      status: input.outcome.status === 'canceled' ? 'canceled' : 'failed',
                      failureSummary: input.outcome.failureSummary ?? `Agent Step ${input.outcome.status}`,
                      ...(input.outcome.tokens === undefined ? undefined : { tokens: input.outcome.tokens }),
                      ...(input.outcome.ranModel === undefined ? undefined : { ranModel: input.outcome.ranModel }),
                      ...(input.outcome.usageReading === undefined
                        ? undefined
                        : { usageReading: input.outcome.usageReading }),
                      ...(input.outcome.status === 'failed' && input.outcome.harnessHold !== undefined
                        ? { harnessHold: input.outcome.harnessHold }
                        : undefined),
                      ...(input.outcome.status === 'failed' && input.outcome.failureClass !== undefined
                        ? { failureClass: input.outcome.failureClass }
                        : undefined),
                      ...(input.outcome.status === 'failed' && input.outcome.harnessStarted === false
                        ? { harnessStarted: false as const }
                        : undefined),
                      ...(input.outcome.status === 'failed' && input.outcome.restart !== undefined
                        ? { restart: input.outcome.restart }
                        : undefined),
                      ...(input.outcome.status === 'failed' && input.outcome.hostCause !== undefined
                        ? { hostCause: input.outcome.hostCause }
                        : undefined)
                    }
              )
            case 'verification':
              if (input.outcome.status === 'completed' && input.outcome.evidence === undefined)
                return yield* new BadRequestError('A completed verification reports its evidence')

              return yield* programs.completeVerification(
                lease,
                input.outcome.status === 'completed' && input.outcome.evidence !== undefined
                  ? { status: 'completed', evidence: input.outcome.evidence }
                  : {
                      status: input.outcome.status === 'canceled' ? 'canceled' : 'failed',
                      failureSummary: input.outcome.failureSummary ?? `Verification ${input.outcome.status}`,
                      ...(input.outcome.status === 'failed' && input.outcome.outOfMemory !== undefined
                        ? { outOfMemory: input.outcome.outOfMemory }
                        : undefined),
                      ...(input.outcome.status === 'failed' && input.outcome.hostCause !== undefined
                        ? { hostCause: input.outcome.hostCause }
                        : undefined),
                      ...(input.outcome.status === 'failed' && input.outcome.failureClass !== undefined
                        ? { failureClass: input.outcome.failureClass }
                        : undefined)
                    }
              )
          }
        }),
      releaseWorkUnit: (actor, runnerId, candidate) =>
        Effect.gen(function* () {
          const input = parseWorkUnitReleaseInput(candidate)

          const { runner, replica, unit } = yield* leaseRows(runnerId, {
            runnerReplicaId: input.lease.runnerReplicaId,
            workUnitId: input.workUnitId
          })

          yield* requireRunnerCredential(actor, runner)
          yield* requireLiveReplica(runner, replica)

          if (unit === undefined || programs === undefined) return yield* new NotFoundError('Work Unit not found')
          yield* requireRunnerRunOf(runner, unit)
          const lease = { ...input.lease, workUnitId: input.workUnitId, leaseOwnerId: runner.id }

          const staleIgnored = (release: Effect.Effect<void, Error>) =>
            release.pipe(
              Effect.catchIf(
                error => error instanceof ApplicationError && error.code === 'stale_lease',
                () => Effect.void
              )
            )

          if (input.unstarted === true)
            return yield* programs.releaseUnstarted(lease, unit.kind, input.crashed).pipe(staleIgnored)

          if (input.left === true && unit.kind === 'agent_step')
            return yield* programs.leaveAgentStep(lease).pipe(staleIgnored)

          if (unit.kind === 'orchestration') {
            if (unit.status !== 'active') return
            const { failureSummary } = yield* programs.release(lease, input.crashed)

            // Kitman refused its program, or it crashed every time it ran: the Run fails, and its Delivery Owner is told.
            if (failureSummary !== undefined)
              yield* programs.finish(lease, {
                status: 'failed',
                failureSummary,
                died: true,
                ...(input.crashed?.hostCause === undefined ? undefined : { hostCause: input.crashed.hostCause })
              })

            return
          }

          return yield* (
            unit.kind === 'agent_step'
              ? programs.releaseAgentStep(lease, input.tokens, input.ranModel, input.crashed)
              : programs.releaseVerification(lease, input.crashed)
          ).pipe(staleIgnored)
        }),
      claimEmbedding: (actor, runnerId, candidate) =>
        Effect.gen(function* () {
          const input = yield* Schema.decodeEffect(EmbeddingClaimInput)(candidate)
          const runnerRow = yield* findRunner(runnerId)
          yield* requireRunnerCredential(actor, runnerRow)
          yield* requireClaimableReplica(runnerRow, input.runnerReplicaId, false)

          if (input.spaceKeys.length === 0 || programs === undefined) return {}

          // A Runner reporting no available spaces (including older Runners) is never offered an embedding unit.
          const reported = yield* db
            .select({
              spaceKey: runnerEmbedderReports.spaceKey,
              maxInputs: runnerEmbedderReports.maxInputs
            })
            .from(runnerEmbedderReports)
            .where(
              and(
                eq(runnerEmbedderReports.replicaId, input.runnerReplicaId),
                eq(runnerEmbedderReports.workspaceId, runnerRow.workspaceId),
                eq(runnerEmbedderReports.status, 'available'),
                gte(runnerEmbedderReports.dimensions, 1),
                lte(runnerEmbedderReports.dimensions, MaxEmbedderDimensions),
                gte(runnerEmbedderReports.maxInputs, 1),
                inArray(runnerEmbedderReports.spaceKey, [...input.spaceKeys])
              )
            )

          const availableSpaceKeys = [...new Set(reported.map(row => row.spaceKey))]

          if (availableSpaceKeys.length === 0) return {}

          const reportedMaxInputs = Math.min(...reported.map(row => row.maxInputs))
          const maxInputs = Math.min(input.maxInputs, reportedMaxInputs)

          if (maxInputs < 1) return {}

          const { reach } = yield* claimantOf(runnerRow, undefined)

          return yield* programs.claimEmbedding({
            ...reach,
            runnerId: runnerRow.id,
            runnerReplicaId: input.runnerReplicaId,
            spaceKeys: availableSpaceKeys,
            maxInputs,
            ...(input.leaseDurationSeconds === undefined
              ? undefined
              : { leaseDurationSeconds: input.leaseDurationSeconds })
          })
        }),
      completeEmbedding: (actor, runnerId, candidate) =>
        Effect.gen(function* () {
          const input = yield* Schema.decodeEffect(EmbeddingCompleteInput)(candidate)
          const runnerRow = yield* findRunner(runnerId)
          yield* requireRunnerCredential(actor, runnerRow)

          if (programs === undefined) return yield* new NotFoundError('Embedding completion is not available')

          return yield* programs.completeEmbedding({
            ...input,
            runnerId: runnerRow.id
          })
        }),
      pendingSteers: (actor, runnerId, workUnitId) =>
        Effect.gen(function* () {
          yield* heldAgentStep(actor, runnerId, workUnitId)

          return programs === undefined ? [] : yield* programs.pendingSteers(workUnitId)
        }),
      reportSteer: (actor, runnerId, report) =>
        Effect.gen(function* () {
          yield* heldAgentStep(actor, runnerId, report.workUnitId)

          if (programs !== undefined)
            yield* programs.recordSteerDelivery({ stepAttemptId: report.workUnitId, ...report })
        }),
      appendTranscript: (actor, runnerId, input) =>
        Effect.gen(function* () {
          yield* heldAgentStep(actor, runnerId, input.workUnitId)

          if (transcripts !== undefined)
            yield* transcripts.append({ stepAttemptId: input.workUnitId, entries: input.entries })
        }),
      reportSizes: (actor, runnerId, sizes) =>
        Effect.gen(function* () {
          const runner = yield* findRunner(runnerId)
          yield* requireRunnerCredential(actor, runner)
          yield* recordSizes(db, { runnerId, workspaceIds: yield* workspaceIdsOf(runner), sizes })
          yield* observeRoom(syncRoomEnvironmentSizes(db, { runnerId, sizes }))
        }),
      expectedSize: (actor, runnerId, { repoBindingId, work }) =>
        Effect.gen(function* () {
          yield* requireRunnerCredential(actor, yield* findRunner(runnerId))

          return yield* expectedSize(db, { runnerId, repoBindingId, work })
        }),
      reportEnvironments: (actor, runnerId, ends) =>
        Effect.gen(function* () {
          const runner = yield* findRunner(runnerId)
          yield* requireRunnerCredential(actor, runner)
          yield* recordEnvironmentEnds(db, { runnerId, workspaceIds: yield* workspaceIdsOf(runner), ends })
        }),
      reportUnclaimedEnvironment: (actor, runnerId, reported) =>
        Effect.gen(function* () {
          const runner = yield* findRunner(runnerId)
          yield* requireRunnerCredential(actor, runner)
          yield* recordUnclaimedEnvironment(db, { runnerId, workspaceIds: yield* workspaceIdsOf(runner), reported })

          if (
            runsRoomComparison({
              settings: runnerSettingsOf(runner),
              appliedSettings: runner.appliedSettingsJson ?? undefined
            })
          )
            yield* observeRoom(
              Effect.gen(function* () {
                const hooks = yield* RunnerRoomHooks
                const roomClaimant = yield* roomClaimantOf(runner)

                return yield* recordRoomUnclaimedTransition(db, roomClaimant, {
                  id: reported.id,
                  state: reported.state,
                  at: toDate(reported.at),
                  ...(reported.state === 'started' ? { environment: reported.environment } : undefined),
                  plan: hooks.plan
                })
              }).pipe(Effect.provideService(TeamReader, undefined))
            )
        }),
      saveCheckpoint: (actor, runnerId, { lease, checkpoint }) =>
        Effect.gen(function* () {
          const { programs, runner } = yield* checkpointRunner(actor, runnerId)
          yield* requireLiveReplicaForLease(runner, lease.runnerReplicaId)

          yield* programs.recordCheckpoint({ ...lease, leaseOwnerId: runner.id }, checkpoint)
        }),
      askAboutRefusedPush: (actor, runnerId, { lease, ...refused }) =>
        Effect.gen(function* () {
          const { programs, runner } = yield* checkpointRunner(actor, runnerId)
          yield* requireLiveReplicaForLease(runner, lease.runnerReplicaId)

          yield* programs.askAboutRefusedPush({ ...lease, leaseOwnerId: runner.id }, refused)
        }),
      holdRefusedPush: (actor, runnerId, { lease, ...held }) =>
        Effect.gen(function* () {
          const { programs, runner } = yield* authorizedVerificationLease(actor, runnerId, lease)

          yield* programs.holdRefusedPush({ ...lease, leaseOwnerId: runner.id }, held)
        }),
      resumeCheckpoint: (actor, runnerId, lease) =>
        Effect.gen(function* () {
          const { programs, runner } = yield* checkpointRunner(actor, runnerId)
          yield* requireLiveReplicaForLease(runner, lease.runnerReplicaId)

          return yield* programs.resumePoint({ ...lease, leaseOwnerId: runner.id })
        }),
      checkpointFiles: (actor, runnerId, lease) =>
        Effect.gen(function* () {
          if (runFileStore === undefined) return yield* new BadRequestError('Run Files are not available')
          const runner = yield* findRunner(runnerId)
          yield* requireRunnerCredential(actor, runner)
          yield* requireLiveReplicaForLease(runner, lease.runnerReplicaId)
          const step = yield* workUnitOf(lease.workUnitId)

          if (step?.kind !== 'agent_step') return yield* new NotFoundError('Agent Step not found')
          yield* requireRunnerRunOf(runner, step)

          return {
            store: runFileStore,
            scope: {
              workspaceId: step.runWorkspaceId,
              runId: step.runId,
              checkpoint: { ...lease, leaseOwnerId: runner.id }
            }
          }
        }),
      gitCredential: (actor, runnerId, repoBindingId) =>
        Effect.gen(function* () {
          const runner = yield* findRunner(runnerId)
          yield* requireRunnerCredential(actor, runner)

          const { repoBinding } = yield* requireServedRepository(runner, repoBindingId)

          return yield* bindingCredential(repoBinding, { runnerId: runner.id })
        }),
      repositoryFetchAccess: (actor, runnerId, repoBindingId) =>
        auditedForgeAccess(actor, runnerId, { subject: { repoBindingId }, purpose: 'fetch' }, runner =>
          Effect.gen(function* () {
            const { repoBinding, hasSettledCheckpointRef } = yield* requireServedRepository(runner, repoBindingId)

            // A Runner deletes checkpoint refs from a clone, so it may still read a removed repository that has some.
            if (repoBinding.status !== 'active' && !hasSettledCheckpointRef)
              return yield* new NotFoundError('RepoBinding not found')

            return repoBinding
          })
        ),
      checkpointCleanupAccess: (actor, runnerId, repoBindingId) =>
        auditedForgeAccess(actor, runnerId, { subject: { repoBindingId }, purpose: 'push' }, runner =>
          Effect.gen(function* () {
            const { repoBinding, hasSettledCheckpointRef } = yield* requireServedRepository(runner, repoBindingId)

            if (!hasSettledCheckpointRef)
              return yield* new ApplicationError(
                'capability_denied',
                'This repository has no settled checkpoint for the Runner to delete'
              )

            return repoBinding
          })
        ),
      forgeAccess: (actor, runnerId, { lease, purpose, repository }) =>
        Effect.gen(function* () {
          if (programs === undefined) return yield* new BadRequestError('Program Runs are not available')

          return yield* auditedForgeAccess(
            actor,
            runnerId,
            { subject: { workUnitId: lease.workUnitId, leaseId: lease.leaseId }, purpose, repository },
            runner =>
              Effect.gen(function* () {
                // PostgreSQL text holds no NUL, so such a lease is held by no Runner.
                if (Object.values(lease).some(value => RuntimeType.isString(value) && value.includes('\u0000')))
                  return yield* new ApplicationError('stale_lease', 'The Runner does not hold this Work Unit')
                yield* requireLiveReplicaForLease(runner, lease.runnerReplicaId)

                return yield* programs.leasedRepository({ ...lease, leaseOwnerId: runner.id }, purpose, repository)
              })
          )
        }),
      commandRepositories: (actor, runnerId, { lease, repositories }) =>
        Effect.gen(function* () {
          const { programs, runner } = yield* authorizedVerificationLease(actor, runnerId, lease)

          return yield* programs.commandRepositories({ ...lease, leaseOwnerId: runner.id }, repositories, binding =>
            Effect.map(bindingForgeConnection(db, binding), connection => connection !== undefined)
          )
        }),
      registryPushAccess: (actor, runnerId, { lease, connection }) =>
        Effect.gen(function* () {
          const runner = yield* findRunner(runnerId)

          return yield* Effect.gen(function* () {
            const { programs, runId, workspaceId } = yield* authorizedVerificationLease(actor, runnerId, lease)
            const scope = yield* programs.imageBuild({ ...lease, leaseOwnerId: runner.id })

            if (registryConnections === undefined)
              return yield* new BadRequestError('Registry Connections are not available')

            const { token, expiresAt, ...pushes } = yield* registryConnections.pushToken({ ...scope, name: connection })

            yield* recordAuditEvent(db, {
              actor: auditActor(actor),
              workspaceId,
              action: 'registry_push_issued',
              entityType: 'run',
              entityId: runId,
              metadata: { runnerId: runner.id, workUnitId: lease.workUnitId, connection, ...pushes }
            })

            return { ...pushes, token: Redacted.value(token), expiresAt: expiresAt.toISOString() }
          }).pipe(
            Effect.tapError(refusal =>
              errorStatus(refusal) >= 500
                ? Effect.void
                : auditAccessRefusal(actor, runner, {
                    action: 'registry_push_refused',
                    subject: { workUnitId: lease.workUnitId, leaseId: lease.leaseId },
                    asked: { connection: auditableId(connection) },
                    refusal
                  })
            )
          )
        }),
      settledCheckpoints: (actor, runnerId) =>
        Effect.gen(function* () {
          const { programs, runner } = yield* checkpointRunner(actor, runnerId)

          return (yield* programs.settledCheckpoints(runner.id)).map(row => ({
            stepAttemptId: row.stepAttemptId,
            ...(row.ref === null ? undefined : { ref: row.ref }),
            ...(row.repoBinding === null ? undefined : { repoBinding: workUnitRepoBinding(row.repoBinding) })
          }))
        }),
      forgetCheckpoints: (actor, runnerId, stepAttemptIds) =>
        Effect.gen(function* () {
          const { programs, runner } = yield* checkpointRunner(actor, runnerId)

          yield* programs.forgetCheckpoints(runner.id, stepAttemptIds)
        }),
      settledRuns: (actor, runnerId, runIds) =>
        Effect.gen(function* () {
          if (programs === undefined) return []
          const runner = yield* findRunner(runnerId)
          yield* requireRunnerCredential(actor, runner)

          const inWorkspace =
            runIds.length === 0
              ? []
              : yield* db
                  .select({ id: runRecords.id })
                  .from(runRecords)
                  .where(and(inArray(runRecords.id, [...runIds]), servedRun(runner)))

          return yield* programs.settledRuns(inWorkspace.map(run => run.id))
        }),
      settledRunStates: (actor, runnerId, runIds) =>
        Effect.gen(function* () {
          if (programs === undefined) return []
          const runner = yield* findRunner(runnerId)
          yield* requireRunnerCredential(actor, runner)

          const inWorkspace =
            runIds.length === 0
              ? []
              : yield* db
                  .select({ id: runRecords.id })
                  .from(runRecords)
                  .where(and(inArray(runRecords.id, [...runIds]), servedRun(runner)))

          return yield* programs.settledRunStates(inWorkspace.map(run => run.id))
        }),
      workUnitHolds: (actor, runnerId, workUnitIds) =>
        Effect.gen(function* () {
          if (programs === undefined) return []
          const runner = yield* findRunner(runnerId)
          yield* requireRunnerCredential(actor, runner)

          const served =
            workUnitIds.length === 0
              ? []
              : yield* db
                  .select({ id: workUnits.id })
                  .from(workUnits)
                  .innerJoin(runRecords, eq(runRecords.id, workUnits.runId))
                  .where(and(inArray(workUnits.id, [...workUnitIds]), servedRun(runner)))

          return yield* programs.workUnitHolds(
            runner.id,
            served.map(unit => unit.id)
          )
        }),
      authorizeProgramLease,
      ...(checkpoints?.publicOrigin === undefined ? undefined : { storageOrigin: checkpoints.publicOrigin }),
      runFiles: (caller, runnerId, lease) =>
        Effect.gen(function* () {
          if (runFileStore === undefined) return yield* new BadRequestError('Run Files are not available')

          const unit = yield* workUnitOf(lease.workUnitId)

          if (unit?.kind === 'agent_step') {
            if (!('actor' in caller))
              return yield* new ForbiddenError('Only the Runner keeps files under a capture’s lease')
            const runner = yield* findRunner(runnerId)
            yield* requireRunnerCredential(caller.actor, runner)
            yield* requireLiveReplicaForLease(runner, lease.runnerReplicaId)
            yield* requireRunnerRunOf(runner, unit)

            return {
              store: runFileStore,
              scope: {
                workspaceId: unit.runWorkspaceId,
                runId: unit.runId,
                hostStep: { ...lease, leaseOwnerId: runner.id }
              }
            }
          }

          if (unit?.kind === 'verification') {
            if (!('actor' in caller))
              return yield* new ForbiddenError('Only the Runner keeps files under a verification’s lease')
            const { runId, workspaceId } = yield* authorizedVerificationLease(caller.actor, runnerId, lease)

            return {
              store: runFileStore,
              scope: { workspaceId, runId, verification: lease }
            }
          }

          const { program } = yield* authorizedProgramLease(caller, runnerId, lease)

          return {
            store: runFileStore,
            scope: { workspaceId: program.runWorkspaceId, runId: program.runId, lease }
          }
        }),
      loopBundle: (actor, runnerId, digest) =>
        Effect.gen(function* () {
          const runner = yield* findRunner(runnerId)
          yield* requireRunnerCredential(actor, runner)

          if (programs === undefined) return yield* new NotFoundError('Loop bundles are not available')

          const own = yield* programs.bundle({ workspaceId: runner.workspaceId, digest })

          if (own !== undefined) return own

          if (runner.ownerUserId !== null)
            for (const workspaceId of yield* attachedWorkspaceIdsOf(runner)) {
              const bundle = yield* programs.bundle({
                workspaceId,
                digest,
                attachedFor: { runnerId: runner.id, ownerUserId: runner.ownerUserId }
              })

              if (bundle !== undefined) return bundle
            }

          return yield* new NotFoundError('Loop bundle not found')
        }),
      performHostEffect: (caller, runnerId, lease, request) =>
        Effect.gen(function* () {
          if (hostEffects === undefined) return yield* new BadRequestError('Host effects are not available')
          yield* authorizeProgramLease(caller, runnerId, lease)

          return yield* hostEffects.perform(lease, request)
        }),
      programSecrets: (caller, runnerId, lease) =>
        Effect.gen(function* () {
          if ('actor' in caller)
            return yield* new ForbiddenError("Only the lease's program process reads its Loop's Secrets")
          const programs = yield* authorizeProgramLease(caller, runnerId, lease)
          const { runId } = yield* programs.liveLease(lease)

          return yield* deliverSecrets({ runId, runnerId, recipient: 'program' })
        }),
      readTranscripts: (caller, runnerId, lease, request) =>
        Effect.gen(function* () {
          if (proposing === undefined) return yield* new BadRequestError('Transcript reads are not available')
          const programs = yield* authorizeProgramLease(caller, runnerId, lease)

          return yield* programs.readTranscripts(lease, request, proposing.readableAs)
        }),
      readRunTelemetry: (caller, runnerId, lease, request) =>
        Effect.gen(function* () {
          if (proposing === undefined) return yield* new BadRequestError('Transcript reads are not available')
          const programs = yield* authorizeProgramLease(caller, runnerId, lease)

          return yield* programs.readRunTelemetry(lease, request, proposing.readableAs)
        }),
      selectComparisonTasks: (caller, runnerId, lease, request) =>
        Effect.gen(function* () {
          if (proposing === undefined) return yield* new BadRequestError('Transcript reads are not available')
          const programs = yield* authorizeProgramLease(caller, runnerId, lease)

          return yield* programs.selectComparisonTasks(lease, request, proposing.readableAs)
        }),
      propose: (caller, runnerId, lease, request) =>
        Effect.gen(function* () {
          if (proposing === undefined) return yield* new BadRequestError('Proposals are not available')
          const programs = yield* authorizeProgramLease(caller, runnerId, lease)

          return yield* programs.propose(
            lease,
            {
              step: request.step,
              citations: request.proposal.citations,
              ...(request.proposal.kind === 'task' && request.proposal.key !== undefined
                ? { key: request.proposal.key }
                : undefined),
              ...(request.proposal.kind === 'task' && request.proposal.teamId !== undefined
                ? { teamId: request.proposal.teamId }
                : undefined)
            },
            proposing.make(request.proposal),
            proposing.readableAs
          )
        }),
      proposeLesson: (caller, runnerId, lease, lesson) =>
        Effect.gen(function* () {
          if (proposing === undefined) return yield* new BadRequestError('Lessons are not available')
          const programs = yield* authorizeProgramLease(caller, runnerId, lease)

          return yield* programs.proposeLesson(lease, lesson, proposing.proposeLesson)
        }),
      applyDecisionWriteBacks: (caller, runnerId, lease, request) =>
        Effect.gen(function* () {
          if (proposing === undefined) return yield* new BadRequestError('Decision write-backs are not available')
          const programs = yield* authorizeProgramLease(caller, runnerId, lease)

          return yield* programs.applyDecisionWriteBacks(lease, request, proposing.proposeTasteMemory)
        }),
      readProject: (caller, runnerId, lease, projectId) =>
        Effect.gen(function* () {
          if (proposing === undefined) return yield* new BadRequestError('Project reads are not available')
          const programs = yield* authorizeProgramLease(caller, runnerId, lease)

          return yield* programs.readMission(lease, { projectId }, proposing.readableAs)
        }),
      draftUpdate: (caller, runnerId, lease, request) =>
        Effect.gen(function* () {
          if (projectCommands === undefined) return yield* new BadRequestError('Project drafts are not available')
          const programs = yield* authorizeProgramLease(caller, runnerId, lease)
          const note = request.note.trim().slice(0, 10_000)

          if (note === '') return yield* new BadRequestError('A draft Update needs a note')

          const { step, draftKey } = request
          const keyed = { missionId: request.projectId, step, ...(draftKey === undefined ? undefined : { draftKey }) }

          return yield* programs.draftUpdate(lease, keyed, run =>
            Effect.map(
              projectCommands.draftUpdate({
                workspaceId: run.workspaceId,
                projectId: MissionId.make(request.projectId),
                actor: { type: 'agent', id: `run:${run.id}` },
                agent: run.loopId,
                deliveryOwnerId: UserId.make(run.actsFor),
                draftKey: run.draftKey,
                health: request.health,
                note,
                writtenFrom: request.writtenFrom,
                runId: run.id
              }),
              draft => ({ id: draft.id })
            )
          )
        }),
      moveTargetDate: (caller, runnerId, lease, request) =>
        Effect.gen(function* () {
          if (projectCommands === undefined) return yield* new BadRequestError('Mission changes are not available')
          const programs = yield* authorizeProgramLease(caller, runnerId, lease)

          return yield* programs.moveTargetDate(lease, request, change =>
            projectCommands
              .update({
                workspaceId: change.workspaceId,
                projectId: MissionId.make(change.missionId),
                targetDate: change.targetDate,
                targetDateAsked: change.targetDateAsked,
                actor: { type: 'agent', id: `run:${change.runId}`, onBehalfOf: change.actsFor }
              })
              .pipe(
                Effect.retry({ while: Predicate.isTagged('ProjectChanged'), times: 3 }),
                Effect.as(undefined),
                Effect.catch(refused => Effect.succeed(refused.message)),
                Effect.provideService(TeamReader, { person: change.actsFor })
              )
          )
        }),
      recordMeasure: (caller, runnerId, lease, request) =>
        Effect.gen(function* () {
          if (visionMeasures === undefined) return yield* new BadRequestError('Measures are not available')
          const programs = yield* authorizeProgramLease(caller, runnerId, lease)

          return yield* programs.recordMeasure(lease, run =>
            visionMeasures
              .record({
                workspaceId: run.workspaceId,
                visionId: VisionId.make(request.visionId),
                measureId: MeasureId.make(request.measureId),
                actor: { type: 'agent', id: `run:${run.id}` },
                value: request.value,
                ...(request.at === undefined ? undefined : { at: request.at }),
                valueId: `run:${run.id}:${request.step}`
              })
              .pipe(
                Effect.map(({ recorded }) => ({ at: recorded.at, recordedAt: recorded.recordedAt })),
                Effect.provideService(TeamReader, { person: run.actsFor })
              )
          )
        }),
      programHostEffects: (caller, runnerId, lease) =>
        Effect.gen(function* () {
          if (hostEffects === undefined) return yield* new BadRequestError('Host effects are not available')
          yield* authorizeProgramLease(caller, runnerId, lease)

          return hostEffects
        }),
      knownVerificationEvidence: (actor, runnerId, lease, { trees, targetHead, sameTree = [] }) =>
        Effect.gen(function* () {
          const { programs } = yield* authorizedVerificationLease(actor, runnerId, lease)
          const heard = sameTree.length === 0 ? [] : yield* programs.greenCommits(lease)

          const green = yield* (
            hostEffects?.greenRevision(
              lease,
              heard.filter(commit => sameTree.includes(commit))
            ) ?? Effect.undefined
          )

          return yield* programs.knownEvidence(lease, trees, { targetHead, green })
        }),
      resolveVerificationChecks: (actor, runnerId, lease, profile, changedFiles) =>
        Effect.gen(function* () {
          const authorized = yield* authorizedVerificationLease(actor, runnerId, lease)
          const selected = yield* authorized.programs.resolveChecks(lease, profile, changedFiles)

          if ('refused' in selected) return selected

          const checkFiles = yield* checkFileRoom(
            { workspaceId: authorized.workspaceId, runId: authorized.runId },
            selected.checks.length
          )

          const greenCommits = yield* authorized.programs.greenCommits(lease)

          const resolved = {
            checks: selected.checks,
            ...(greenCommits.length === 0 ? undefined : { greenCommits }),
            ...(checkFiles === undefined ? undefined : { checkFiles }),
            ...(selected.skipped === undefined ? undefined : { skipped: selected.skipped })
          }

          const names = [...new Set(selected.checks.flatMap(check => check.secrets ?? []))]

          if (names.length === 0) return resolved

          const [verification] = yield* db
            .select({ step: runVerifications.step })
            .from(runVerifications)
            .where(eq(runVerifications.id, lease.workUnitId))
            .limit(1)

          if (verification === undefined) return yield* new NotFoundError('Verification not found')

          const delivered = yield* deliverStepSecrets({
            runId: authorized.runId,
            names,
            runnerId,
            recipient: verification.step
          }).pipe(
            Effect.catch(error =>
              Effect.gen(function* () {
                if (errorStatus(error) === 500)
                  yield* Effect.logError('check_secrets_failed', lease.workUnitId, loggedFailure(error))

                // Its Runner fails the verification with this reason.
                return {
                  refused: isDeliberate(error) ? error.message : 'Kitman could not deliver the Secrets of these checks'
                }
              })
            )
          )

          if ('refused' in delivered) return delivered

          return {
            ...resolved,
            secretValues: delivered.secrets,
            secretDestinations: delivered.secretDestinations
          }
        }),
      holdProfileConstraints: (actor, runnerId, lease, profile) =>
        Effect.gen(function* () {
          const runner = yield* findRunner(runnerId)
          yield* requireRunnerCredential(actor, runner)
          yield* requireLiveReplicaForLease(runner, lease.runnerReplicaId)
          const unit = yield* workUnitOf(lease.workUnitId)

          if (unit === undefined || (unit.kind !== 'agent_step' && unit.kind !== 'verification'))
            return yield* new NotFoundError('Work Unit not found')

          if (lease.leaseOwnerId !== runner.id || unit.leaseId !== lease.leaseId)
            return yield* new ForbiddenError('The lease belongs to another Runner')
          yield* requireRunnerRunOf(runner, unit)

          const [verification] = yield* db
            .select({ requestJson: runVerifications.requestJson })
            .from(runVerifications)
            .where(eq(runVerifications.id, lease.workUnitId))
            .limit(1)

          const onlyReadsProfile = verification?.requestJson?.profileOf !== undefined

          const held = unit.kind === 'agent_step' ? stepAttempts : runVerifications

          const [work] = yield* db
            .select({ repoBindingId: held.repoBindingId })
            .from(held)
            .where(eq(held.id, lease.workUnitId))
            .limit(1)

          if (work !== undefined && work.repoBindingId !== null) {
            yield* recordProjectPlatform(db, {
              runId: onlyReadsProfile ? undefined : unit.runId,
              repoBindingId: work.repoBindingId,
              platform: profile.platform,
              branch: profile.branch
            })
            yield* recordDeployNeedsSshAgent(db, {
              repoBindingId: work.repoBindingId,
              needed: profile.deployNeedsSshAgent === true,
              branch: profile.branch
            })
            yield* recordSubscriptionsBlocked(db, {
              runId: onlyReadsProfile ? undefined : unit.runId,
              repoBindingId: work.repoBindingId,
              blocked: profile.subscriptionsBlocked,
              branch: profile.branch
            })
          }

          // It may read another branch than the Run's base, whose platform and constraints are not the Run's.
          if (onlyReadsProfile || profile.constraints.length === 0) return { added: [] }

          const added = yield* holdConfigConstraintsIn(db, {
            runId: unit.runId,
            file: profile.file,
            constraints: profile.constraints,
            author: { actorType: 'runner', actorId: runner.id }
          }).pipe(
            Effect.mapError(error =>
              Predicate.isTagged(error, 'ConstraintSpellingInvalid')
                ? new BadRequestError(`${profile.file}: ${error.message}`)
                : error
            )
          )

          return { added: added.map(constraint => constraint.text) }
        }),
      approvedSurface: approvedStepSurface,
      checkBaseline: (actor, runnerId, lease) =>
        Effect.flatMap(surfaceJudge(actor, runnerId, lease), judge => judge.hostEffects.checkBaseline(lease)),
      approveBaseline: (actor, runnerId, lease, definition) =>
        Effect.gen(function* () {
          const judge = yield* surfaceJudge(actor, runnerId, lease)

          yield* judge.hostEffects.approveBaseline(lease, definition)

          const names = definition?.secrets ?? []

          if (names.length === 0) return { secretVersions: {} }

          if (secretStore === undefined) return yield* new BadRequestError('Secrets are not available')

          return { secretVersions: yield* secretStore.versions({ runId: judge.runId, names }) }
        }),
      surfacePrepareSecrets: (actor, runnerId, lease, ref, names) =>
        Effect.gen(function* () {
          if (programs === undefined || secretStore === undefined)
            return yield* new BadRequestError('Secrets are not available')

          const approved = new Set((yield* approvedStepSurface(actor, runnerId, lease, ref)).secrets)
          // The forge was read meanwhile, so the lease is checked again right before the values go out.
          const recipient = yield* programs.surfaceSecretRecipient(lease)

          const { values, missing, withoutHosts } = yield* secretStore.deliverEach({
            runId: recipient.runId,
            names: names.filter(name => approved.has(name)),
            runnerId,
            recipient: recipient.step
          })

          const refused = (
            code: SurfacePrepareSecrets['refused'][number]['code'],
            message: (name: string) => string,
            refusedNames: readonly string[]
          ) => refusedNames.map(name => ({ name, code, message: message(name) }))

          return {
            values: Object.fromEntries([...values].map(([name, value]) => [name, Redacted.value(value)])),
            refused: [
              ...refused(
                'SurfaceSecretNotApproved',
                name =>
                  `surfaces.${ref.name}.prepare does not name the Secret ${name} at ${ref.baseCommit}, the approved commit of the target branch`,
                names.filter(name => !approved.has(name))
              ),
              ...refused('secret_missing', name => secretsMissing([name]), missing),
              ...refused('secret_hosts_missing', name => secretHostsMissing([name]), withoutHosts)
            ]
          }
        }),
      askFromStep: (stepAttemptId, credential, question) =>
        Effect.gen(function* () {
          if (runs.askFromStep === undefined)
            return yield* new InternalError({ message: 'Questions are not available' })

          return yield* runs.askFromStep({
            attemptId: stepAttemptId,
            credential,
            secret: yield* stepCredentialSecret,
            ...question
          })
        }),
      askerReply: (stepAttemptId, credential, questionId, reply) =>
        Effect.gen(function* () {
          if (runs.askerReply === undefined) return yield* new InternalError({ message: 'Questions are not available' })

          return yield* runs.askerReply({
            attemptId: stepAttemptId,
            credential,
            secret: yield* stepCredentialSecret,
            questionId,
            reply
          })
        }),
      requestNetworkHostFromStep: (stepAttemptId, credential, request) =>
        Effect.gen(function* () {
          if (runs.requestNetworkHost === undefined)
            return yield* new InternalError({ message: 'Network hosts are not available' })

          return yield* runs.requestNetworkHost({
            attemptId: stepAttemptId,
            credential,
            secret: yield* stepCredentialSecret,
            ...request
          })
        }),
      recordStepRefusal: (stepAttemptId, credential, operation) =>
        Effect.gen(function* () {
          if (runs.recordStepRefusal === undefined) return

          yield* runs.recordStepRefusal({
            attemptId: stepAttemptId,
            credential,
            secret: yield* stepCredentialSecret,
            operation
          })
        }),
      stepQuestion: (stepAttemptId, credential, questionId, wait) =>
        Effect.gen(function* () {
          const read = runs.stepQuestion

          if (read === undefined) return yield* new InternalError({ message: 'Questions are not available' })
          const input = { attemptId: stepAttemptId, credential, secret: yield* stepCredentialSecret, questionId }

          if (wait === undefined || Option.isNone(fanout) || fanout.value.subscribeWorkSignal === undefined)
            return yield* read(input)

          // Listening before the read, so a Question that closes in between still ends the wait.
          const closed = yield* Deferred.make<void>()

          const subscription = yield* fanout.value.subscribeWorkSignal(signal =>
            signal.questionId === questionId ? Deferred.succeed(closed, undefined) : Effect.void
          )

          return yield* Effect.gen(function* () {
            const question = yield* read(input)

            if (question.status !== 'open') return question
            yield* Effect.timeoutOption(Deferred.await(closed), wait)

            return yield* read(input)
          }).pipe(Effect.ensuring(Effect.ignore(subscription.dispose())))
        }),
      withdrawStepQuestion: (stepAttemptId, credential, questionId) =>
        Effect.gen(function* () {
          if (runs.withdrawStepQuestion === undefined)
            return yield* new InternalError({ message: 'Questions are not available' })

          return yield* runs.withdrawStepQuestion({
            attemptId: stepAttemptId,
            credential,
            secret: yield* stepCredentialSecret,
            questionId
          })
        }),
      recordStepSessionUpdate: (stepAttemptId, credential, update) =>
        Effect.gen(function* () {
          if (runs.recordStepSessionUpdate === undefined)
            return yield* new InternalError({ message: 'SessionUpdates are not available' })

          return yield* runs.recordStepSessionUpdate({
            attemptId: stepAttemptId,
            credential,
            secret: yield* stepCredentialSecret,
            ...update
          })
        }),
      stepRunFiles: (stepAttemptId, credential, options) =>
        Effect.gen(function* () {
          if (runFileStore === undefined || runs.stepFileScope === undefined)
            return yield* new InternalError({ message: 'Run Files are not available' })

          const { step, teamId, ...scope } = yield* runs.stepFileScope({
            attemptId: stepAttemptId,
            credential,
            secret: yield* stepCredentialSecret,
            ...(options?.write === true ? { write: true } : undefined)
          })

          return { store: runFileStore, scope, step, ...(teamId === undefined ? undefined : { teamId }) }
        }),
      stepVisionRecord: (stepAttemptId, credential, query) =>
        Effect.gen(function* () {
          if (runs.stepVisionRecord === undefined || proposing === undefined)
            return yield* new InternalError({ message: "A Vision's record is not available" })

          return yield* runs.stepVisionRecord({
            attemptId: stepAttemptId,
            credential,
            secret: yield* stepCredentialSecret,
            query,
            readableAs: proposing.readableAs
          })
        }),
      stepFailedChecks: (stepAttemptId, credential) =>
        Effect.gen(function* () {
          if (runs.stepFailedChecks === undefined)
            return yield* new InternalError({ message: 'Checks are not available' })

          return yield* runs.stepFailedChecks({
            attemptId: stepAttemptId,
            credential,
            secret: yield* stepCredentialSecret
          })
        }),
      stepCheckOutput: (stepAttemptId, credential, evidenceId) =>
        Effect.gen(function* () {
          if (runFileStore === undefined || runs.stepFailedCheck === undefined)
            return yield* new InternalError({ message: 'Checks are not available' })

          const { log, workspaceId, ...output } = yield* runs.stepFailedCheck({
            attemptId: stepAttemptId,
            credential,
            secret: yield* stepCredentialSecret,
            evidenceId
          })

          if (log === undefined) return output

          const presigned = yield* issueStepFileUrl(runFileStore, stepAttemptId, {
            workspaceId,
            runId: log.runId,
            fileId: log.id
          })

          if (presigned === undefined) return { ...output, logMissing: 'Its log was removed.' }

          return {
            ...output,
            log: { url: presigned.url, byteSize: log.byteSize, expiresAt: presigned.expiresAt.toISOString() }
          }
        }),
      stepRunFile: (stepAttemptId, credential, fileId) =>
        Effect.gen(function* () {
          if (runFileStore === undefined || runs.stepFileScope === undefined)
            return yield* new InternalError({ message: 'Run Files are not available' })

          const scope = yield* runs.stepFileScope({
            attemptId: stepAttemptId,
            credential,
            secret: yield* stepCredentialSecret
          })

          yield* runFileStore.requireLive(scope)
          const file = yield* runFileStore.underRoot(scope, fileId)

          const presigned = yield* issueStepFileUrl(runFileStore, stepAttemptId, {
            workspaceId: scope.workspaceId,
            runId: file.runId,
            fileId: file.id
          })

          if (presigned === undefined) return yield* new NotFoundError('Run File not found')

          return { file, url: presigned.url, expiresAt: presigned.expiresAt.toISOString() }
        }),
      stepBrief: (stepAttemptId, credential) =>
        Effect.gen(function* () {
          if (runs.stepBrief === undefined)
            return yield* new InternalError({ message: 'Step briefs are not available' })

          return yield* runs.stepBrief({ attemptId: stepAttemptId, credential, secret: yield* stepCredentialSecret })
        }),
      submitStepOutput: (stepAttemptId, credential, output) =>
        Effect.gen(function* () {
          if (runs.submitStepOutput === undefined)
            return yield* new InternalError({ message: 'Output submission is not available' })
          const attempt = yield* runs.getStepAttempt(stepAttemptId)

          const result = yield* runs.submitStepOutput({
            attemptId: stepAttemptId,
            credential,
            secret: yield* stepCredentialSecret,
            output
          })

          const runner = attempt.lease === undefined ? undefined : yield* findRunner(attempt.lease.ownerId)

          if (runner !== undefined)
            yield* recordAuditEvent(db, {
              actor: { actorType: 'agent', actorId: runner.agentIdentityId },
              workspaceId: attempt.workspaceId,
              action: 'step_output_submitted',
              entityType: 'step_attempt',
              entityId: stepAttemptId,
              metadata: { status: result.status, runnerId: runner.id }
            })

          return result
        }),
      listControlCommands: (actor, runnerId, candidate) =>
        Effect.gen(function* () {
          const input = yield* parseInput(parseControlCommandListInput, candidate)
          const runner = yield* findRunner(runnerId)
          yield* requireRunnerCredential(actor, runner)
          const targetKind = 'runId' in input ? 'run' : 'task'
          const targetId = 'runId' in input ? input.runId : input.taskId

          const attached = targetKind === 'run' ? [] : yield* attachedWorkspaceIdsOf(runner)

          const inServedWorkspace =
            targetKind === 'run'
              ? eq(controlCommands.workspaceId, (yield* requireRunnerRun(runner, targetId)).workspaceId)
              : or(
                  eq(controlCommands.workspaceId, runner.workspaceId),
                  attached.length === 0
                    ? sql`false`
                    : and(
                        inArray(controlCommands.workspaceId, [...attached]),
                        readableTeam(controlCommands.teamId, { person: runner.ownerUserId ?? '' })
                      )
                )

          const rows = yield* db
            .select()
            .from(controlCommands)
            .where(
              and(
                inServedWorkspace,
                sql`${controlCommands.targetJson}->>'kind' = ${targetKind}`,
                sql`${controlCommands.targetJson}->>'id' = ${targetId}`
              )
            )
            .orderBy(asc(controlCommands.createdAt), asc(controlCommands.id))
            .limit(50)

          const items = rows.filter(row => {
            if (!('stepKey' in input) || input.stepKey === undefined) return true
            // SAFETY: this jsonb column is only written from a validated value of this shape.
            const payload = row.payloadJson as { readonly data?: { readonly stepKey?: unknown } }

            return payload.data?.stepKey === input.stepKey
          })

          return { items: items.map(controlCommandFromRow) }
        })
    })
  })
)

function workUnitRepoBinding(repoBinding: typeof repoBindings.$inferSelect) {
  return {
    id: repoBinding.id,
    provider: repoBinding.provider,
    host: repoBinding.host,
    owner: repoBinding.owner,
    name: repoBinding.name,
    ...(repoBinding.repositoryUrl === null ? undefined : { repositoryUrl: repoBinding.repositoryUrl }),
    ...(repoBinding.pathPrefix === null ? undefined : { pathPrefix: repoBinding.pathPrefix }),
    defaultTargetBranch: repoBinding.defaultTargetBranch,
    ...(repoBinding.expectedBranch === null ? undefined : { expectedBranch: repoBinding.expectedBranch }),
    ...(repoBinding.expectedCommitSha === null ? undefined : { expectedCommitSha: repoBinding.expectedCommitSha })
  }
}

/** The sections that are set, as one; undefined when none is. */
const joinedSections = (sections: readonly (string | undefined)[]) => {
  const set = sections.filter(section => section !== undefined)

  return set.length === 0 ? undefined : set.join('\n\n')
}
