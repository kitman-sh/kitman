import {
  AnswerSchemaJson,
  ApprovedCheck,
  CallableLoop,
  CheckEvidence,
  Deploy,
  DeployRef,
  DeploySpec,
  DeployStatus,
  DeployTargetName,
  DeployTargetRunning,
  DecisionDeclaration,
  UnusableSshAgent,
  ForgeAccessPurpose,
  FurtherRepositories,
  FurtherRepositoryName,
  HeldRepository,
  MeasurePlan,
  QuestionEvidence,
  RegistryConnectionName,
  RegistryPushAccess,
  ReportedEnvironmentEnd,
  reportedEnvironmentEndsMax,
  ReportedUnclaimedEnvironment,
  ReportedSize,
  reportedSizesMax,
  ProfileSpec,
  ReleaseBuildSpec,
  ResolveSpec,
  ResourceName,
  RunFilePartUrl,
  RunFileEncodings,
  RunFileRecord,
  RunFileRefused,
  RunFileUpload,
  UploadedRunFilePart,
  VersionsSpec,
  VerifyTier,
  CompareSpec,
  ApprovedBaseline,
  CaptureRequest,
  ProfileChangeSpec,
  SurfaceDefinition,
  SurfacePrepareSecrets,
  SurfaceRef,
  SurfaceSecretNames,
  SurfaceRefs,
  SurfacesSpec,
  TrainSpec,
  CommandSpec,
  ProfileChecks,
  ProfileConstraints,
  HeldConstraints,
  ResolvedChecks,
  ChangedFiles,
  VerifyRequest,
  TranscriptAppendEntry,
  WorkDomain,
  RunSandbox,
  HeldVerification,
  RefusedPush,
  WorkUnitClaimInput,
  WorkUnitClaimResult,
  WorkUnitCompletion,
  WorkUnitHeartbeatInput,
  WorkUnitHeartbeatResult,
  WorkUnitNetworkHosts,
  WorkUnitReleaseInput,
  WorkUnitRepoBinding,
  WorkUnitHold,
  WorkSize,
  WorkToExpect
} from '@kitman/core'
import { ResourceClass } from '@kitman/core/resource-class'
import * as Schema from 'effect/Schema'
import { Rpc, RpcGroup, RpcMiddleware } from 'effect/rpc'

/**
 * The Runner a connection acts for and the protocol version it speaks; the bearer travels as `authorization`.
 * `sandboxes` names the sandboxes the Runner reads, comma-separated; one from before `vm` sends none. `settings` names
 * the settings it reads the same way; one from before `memoryGib` and `cpuCores` sends none,
 * and one from before `previousHarnesses` or `environmentDiskGib` leaves that out.
 */
export const RunnerHeaders = {
  runnerId: 'x-kitman-runner-id',
  protocolVersion: 'x-kitman-rpc-protocol',
  sandboxes: 'x-kitman-runner-sandboxes',
  settings: 'x-kitman-runner-settings'
} as const

/** The Runner RPC protocol version this client speaks; a bundle records the version it was built with. */
export const RunnerRpcProtocolVersion = 7

/**
 * The older client protocols whose Runner may still finish the Work it holds: this release reads every replica-group
 * call but Claim on them, which it refuses, and the HTTP runner heartbeat, replica heartbeat and replica stop
 * (`heldWorkRoute` in apps/api/src/plugins/actor.ts). Whoever raises the protocol sets it after checking the schemas
 * of all of those.
 * 5 reads all of them: protocol 6 split a Runner's slots into pools, which only Claim and a Runner's settings carry, and
 * the heartbeat leaves those settings out for it. So does 6: protocol 7 added only the program procedure
 * PutDecisionQuestion. Not 4: protocol 5 changed WorkUnitHeartbeatInput's `secrets`.
 */
export const HeldWorkProtocolVersions: readonly number[] = [5, 6]

/** A refused Runner call, with the HTTP status the same call would have returned. */
export class RunnerRpcError extends Schema.TaggedError<RunnerRpcError>()('RunnerRpcError', {
  code: Schema.String,
  message: Schema.String,
  status: Schema.Finite
}) {}

export class RunnerAuthentication extends RpcMiddleware.Service<RunnerAuthentication>()('RunnerAuthentication', {
  error: RunnerRpcError
}) {}

const EventFilterValue = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null])

/** Work may be claimable: a hint, since the claim stays authoritative. */
export const WorkAvailable = Schema.TaggedStruct('WorkAvailable', {})

/**
 * The Work Unit, and the lease of it the signal is about, as the replica may hold the Work Unit again under a newer one
 * when the signal arrives. An older API leaves the lease out.
 */
const heldWork = { workUnitId: Schema.String, leaseId: Schema.optionalKey(Schema.String) }

/** The replica no longer holds this Work Unit's lease; stop it and report nothing. */
export const LeaseRevoked = Schema.TaggedStruct('LeaseRevoked', heldWork)

/** The Work Unit's outcome is already recorded; stop it and report nothing. */
export const Settled = Schema.TaggedStruct('Settled', heldWork)

/** A cancellation was accepted for this Work Unit; stop it and report it canceled. */
export const Canceled = Schema.TaggedStruct('Canceled', heldWork)

/** The Run settled; drop its checkouts. */
export const RunSettled = Schema.TaggedStruct('RunSettled', { runId: Schema.String })

/** A person's note for the live agent Session of this StepAttempt; report it with ReportSteer. */
export const Steer = Schema.TaggedStruct('Steer', {
  workUnitId: Schema.String,
  messageId: Schema.String,
  text: Schema.String
})

/** The agent of this StepAttempt recorded a SessionUpdate: a moment to checkpoint. */
export const SessionUpdated = Schema.TaggedStruct('SessionUpdated', { workUnitId: Schema.String })

/** The network hosts of this Work Unit may have changed: read them again. */
export const NetworkHostsChanged = Schema.TaggedStruct('NetworkHostsChanged', { workUnitId: Schema.String })

/**
 * The control plane serves another `kitman` version; update to it at a moment when no Step runs, or, with `requested`,
 * which a person asked for on a Runner without automatic updates, drain for it at once. With `now`, switch without
 * waiting for the work in flight.
 */
export const UpdateAvailable = Schema.TaggedStruct('UpdateAvailable', {
  version: Schema.String,
  now: Schema.optionalKey(Schema.Boolean),
  requested: Schema.optionalKey(Schema.Boolean)
})

/** What the control plane pushes to a replica through its Signals stream. */
export const RunnerSignal = Schema.Union([
  WorkAvailable,
  LeaseRevoked,
  Settled,
  Canceled,
  RunSettled,
  Steer,
  SessionUpdated,
  NetworkHostsChanged,
  UpdateAvailable
])

export type RunnerSignal = typeof RunnerSignal.Type

/** The orchestration lease every journal write presents; a write under a lease that was fenced out is refused. */
export const ProgramLease = Schema.Struct({
  workUnitId: Schema.String,
  leaseOwnerId: Schema.String,
  runnerReplicaId: Schema.String,
  leaseId: Schema.String,
  attempt: Schema.Int,
  fencingToken: Schema.String,
  capacitySlot: Schema.String
})

export type ProgramLease = typeof ProgramLease.Type

/** A Harness session file, as it sits in the Harness's session location, kept gzipped as the attempt's checkpoint file. */
export const CheckpointSession = Schema.Struct({
  harness: Schema.String,
  id: Schema.String,
  name: Schema.String,
  fileId: Schema.String
})

/** An agent StepAttempt's workspace on a hidden ref of the forge, and its Harness session. */
export const StepCheckpoint = Schema.Struct({
  ref: Schema.optionalKey(Schema.String),
  revision: Schema.optionalKey(Schema.String),
  session: Schema.optionalKey(CheckpointSession)
})

/** A checkpoint to resume, its session read from a presigned GET. */
export const ResumedCheckpoint = Schema.Struct({
  ref: Schema.optionalKey(Schema.String),
  revision: Schema.optionalKey(Schema.String),
  session: Schema.optionalKey(
    Schema.Struct({
      harness: Schema.String,
      id: Schema.String,
      name: Schema.String,
      url: Schema.String,
      headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
    })
  )
})

/** What a Loop built before ADR-0112 asked a person to approve; Kitman approves no verifications now. */
export const SuggestedVerification = Schema.Struct({
  name: Schema.String,
  command: Schema.String,
  workingDirectory: Schema.optional(Schema.String)
})

/** Basic credentials for git over HTTPS. */
const GitCredential = Schema.Struct({ username: Schema.String, password: Schema.String })

export const ProgramOutcome = Schema.Union([
  Schema.Struct({ status: Schema.Literal('completed'), output: Schema.Json }),
  Schema.Struct({ status: Schema.Literal('failed'), failureSummary: Schema.String })
])

/** The Runner process's procedures: Work Unit leases, signals, checkpoints and bundles. */
export class RunnerReplicaRpcs extends RpcGroup.make(
  Rpc.make('Claim', {
    payload: WorkUnitClaimInput,
    success: WorkUnitClaimResult,
    error: RunnerRpcError
  }),
  Rpc.make('Heartbeat', {
    payload: WorkUnitHeartbeatInput,
    success: WorkUnitHeartbeatResult,
    error: RunnerRpcError
  }),
  Rpc.make('Complete', {
    payload: WorkUnitCompletion,
    error: RunnerRpcError
  }),
  Rpc.make('Release', {
    payload: WorkUnitReleaseInput,
    error: RunnerRpcError
  }),
  Rpc.make('Signals', {
    payload: {
      runnerReplicaId: Schema.String,
      /** The replica reads `NetworkHostsChanged`, which one from before it cannot decode and so is never sent. */
      networkHosts: Schema.optionalKey(Schema.Literal(true))
    },
    success: RunnerSignal,
    error: RunnerRpcError,
    stream: true
  }),
  /** The network hosts of a Work Unit as Kitman holds them now, under its lease. */
  Rpc.make('NetworkHosts', {
    payload: { lease: ProgramLease },
    success: WorkUnitNetworkHosts,
    error: RunnerRpcError
  }),
  /** Whether a pushed steer reached its agent Session. */
  Rpc.make('ReportSteer', {
    payload: { workUnitId: Schema.String, messageId: Schema.String, delivered: Schema.Boolean },
    success: Schema.Void,
    error: RunnerRpcError
  }),
  /** Entries of an agent StepAttempt's Transcript; each is stored once, so resending one changes nothing. */
  Rpc.make('AppendTranscript', {
    payload: { workUnitId: Schema.String, entries: Schema.Array(TranscriptAppendEntry).check(Schema.isMaxLength(100)) },
    success: Schema.Void,
    error: RunnerRpcError
  }),
  /**
   * What finished work used in its Environments. Each size is stored once, by its id, so resending one changes nothing.
   * It names no lease: one can use several Environments, and a size may come after its lease ended.
   */
  Rpc.make('ReportSizes', {
    payload: { sizes: Schema.Array(ReportedSize).check(Schema.isMaxLength(reportedSizesMax)) },
    success: Schema.Void,
    error: RunnerRpcError
  }),
  /** What work the Runner starts in an Environment without a claim, or finds running there, is expected to need. */
  Rpc.make('ExpectedSize', {
    payload: { repoBindingId: Schema.optionalKey(Schema.String), work: WorkToExpect },
    success: WorkSize,
    error: RunnerRpcError
  }),
  /**
   * How Environments of this Runner ended. Each is stored once, so resending one changes nothing. It names no lease: the
   * Runner also deletes Environments whose Work Unit it no longer holds.
   */
  Rpc.make('ReportEnvironments', {
    payload: { ends: Schema.Array(ReportedEnvironmentEnd).check(Schema.isMaxLength(reportedEnvironmentEndsMax)) },
    success: Schema.Void,
    error: RunnerRpcError
  }),
  /**
   * A state an Environment came to that the Runner made without a claim. Each state is stored once by the id, so
   * resending one changes nothing.
   */
  Rpc.make('ReportUnclaimedEnvironment', {
    payload: ReportedUnclaimedEnvironment,
    success: Schema.Void,
    error: RunnerRpcError
  }),
  /** A slot to upload the StepAttempt's compressed Harness session as its checkpoint file, under its lease; gzip unless it says zstd. */
  Rpc.make('CreateCheckpointFile', {
    payload: {
      lease: ProgramLease,
      byteSize: Schema.Int,
      sha256: Schema.String,
      format: Schema.optional(Schema.Literals(['zstd', 'gzip']))
    },
    success: Schema.Struct({ file: RunFileRecord, upload: Schema.optional(RunFileUpload) }),
    error: Schema.Union([RunnerRpcError, RunFileRefused])
  }),
  Rpc.make('CheckpointFileParts', {
    payload: { lease: ProgramLease, fileId: Schema.String, partNumbers: Schema.Array(Schema.Int) },
    success: Schema.Struct({ parts: Schema.Array(RunFilePartUrl) }),
    error: RunnerRpcError
  }),
  Rpc.make('CompleteCheckpointFile', {
    payload: { lease: ProgramLease, fileId: Schema.String, parts: Schema.optional(Schema.Array(UploadedRunFilePart)) },
    success: RunFileRecord,
    error: RunnerRpcError
  }),
  /** Replaces the StepAttempt's checkpoint under its lease; its session names a completed checkpoint file. */
  Rpc.make('SaveCheckpoint', {
    payload: { lease: ProgramLease, checkpoint: StepCheckpoint },
    success: Schema.Void,
    error: RunnerRpcError
  }),
  /** The last checkpoint an earlier attempt of the Step left, for this attempt to continue from. */
  Rpc.make('ResumeCheckpoint', {
    payload: { lease: ProgramLease },
    success: Schema.UndefinedOr(ResumedCheckpoint),
    error: RunnerRpcError
  }),
  /** Asks a person about a push of the Step the forge refused; `commit` is its finished work, held at its checkpoint. */
  Rpc.make('AskAboutRefusedPush', {
    payload: {
      lease: ProgramLease,
      ...RefusedPush.fields,
      commit: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{40,64}$/)))
    },
    success: Schema.Void,
    error: RunnerRpcError
  }),
  /**
   * Keeps the commit of a finished `command` or train whose push the forge refused for a workflow file, and asks a person
   * about it: once released, the verification is offered again when the Question closes, to push that commit.
   */
  Rpc.make('HoldRefusedPush', {
    payload: {
      lease: ProgramLease,
      ...RefusedPush.fields,
      ...HeldVerification.fields,
      commit: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40,64}$/))
    },
    success: Schema.Void,
    error: RunnerRpcError
  }),
  /** Checkpoint refs of settled Runs still on their forges, for the replica to delete. */
  Rpc.make('SettledCheckpoints', {
    success: Schema.Array(
      Schema.Struct({
        stepAttemptId: Schema.String,
        ref: Schema.optionalKey(Schema.String),
        repoBinding: Schema.optionalKey(WorkUnitRepoBinding)
      })
    ),
    error: RunnerRpcError
  }),
  /** The replica deleted these checkpoints' refs; Kitman deletes their stored sessions and forgets them. */
  Rpc.make('ForgetCheckpoints', {
    payload: { stepAttemptIds: Schema.Array(Schema.String) },
    success: Schema.Void,
    error: RunnerRpcError
  }),
  /**
   * The further repositories the `command` or `deploy` Step the Runner holds may use: those the Repository Profile at
   * the head of the repository's default branch lists for that command. From then until the Step ends `ForgeAccess`
   * answers for them. Fails, naming it, when one is not bound in the Workspace, is a private Team's other than the
   * Run's, or no connection reaches it.
   */
  Rpc.make('CommandRepositories', {
    payload: { lease: ProgramLease, repositories: FurtherRepositories },
    success: Schema.Array(HeldRepository),
    error: RunnerRpcError
  }),
  /**
   * A short-lived token that pushes images to the one repository of the Registry Connection `connection`, which the
   * Repository Profile names, for the `build` command the Runner holds. Fails for every other command and Step.
   */
  Rpc.make('RegistryPushAccess', {
    payload: { lease: ProgramLease, connection: RegistryConnectionName },
    success: RegistryPushAccess,
    error: RunnerRpcError
  }),
  /**
   * A short-lived credential for git transfers of the repository of a Work Unit the Runner holds, with no more access
   * than `purpose` needs; none when no connection reaches the repository's host, and the Runner's own git auth is used.
   * For `agent`, only of an agent Step: a token that reads the repository and comments there, or a failure where the
   * forge can make none as narrow and no person entered one.
   * With `repository`, for that one of the command's `CommandRepositories`: a token for it alone, or a failure.
   */
  Rpc.make('ForgeAccess', {
    payload: {
      lease: ProgramLease,
      purpose: ForgeAccessPurpose,
      repository: Schema.optionalKey(FurtherRepositoryName)
    },
    success: Schema.UndefinedOr(GitCredential),
    error: RunnerRpcError
  }),
  /**
   * As `ForgeAccess` for `fetch`, for a RepoBinding the Runner may serve: for the transfers that belong to no Work
   * Unit, which are its probe of whether it reaches the repository and the clone it deletes checkpoint refs from.
   */
  Rpc.make('RepositoryFetchAccess', {
    payload: { repoBindingId: Schema.String },
    success: Schema.UndefinedOr(GitCredential),
    error: RunnerRpcError
  }),
  /**
   * As `ForgeAccess` for `push`, to delete checkpoint refs of settled Runs: only for a RepoBinding the Runner may
   * serve while `SettledCheckpoints` has a ref there for it.
   */
  Rpc.make('CheckpointCleanupAccess', {
    payload: { repoBindingId: Schema.String },
    success: Schema.UndefinedOr(GitCredential),
    error: RunnerRpcError
  }),
  /** For Runners older than the calls above: a credential to fetch and push, as narrow as the forge can make it. */
  Rpc.make('GitCredential', {
    payload: { repoBindingId: Schema.String },
    success: Schema.UndefinedOr(GitCredential),
    error: RunnerRpcError
  }),
  /** A Loop bundle by digest; the Runner checks its bytes hash to the digest before loading it. */
  Rpc.make('Bundle', {
    payload: { digest: Schema.String },
    success: Schema.Struct({ bundle: Schema.String }),
    error: RunnerRpcError
  }),
  /** Which of these Runs have settled, so the replica can drop their checkouts. */
  Rpc.make('SettledRuns', {
    payload: { runIds: Schema.Array(Schema.String) },
    success: Schema.Array(Schema.String),
    error: RunnerRpcError
  }),
  /** Which of these Runs have settled, with their terminal status and settlement time. */
  Rpc.make('SettledRunStates', {
    payload: { runIds: Schema.Array(Schema.String) },
    success: Schema.Array(
      Schema.Struct({
        runId: Schema.String,
        status: Schema.Literals(['completed', 'failed', 'canceled']),
        settledAt: Schema.String
      })
    ),
    error: RunnerRpcError
  }),
  /** Who holds each of these Work Units, less those the Runner does not serve or that are gone. */
  Rpc.make('WorkUnitHolds', {
    payload: { workUnitIds: Schema.Array(Schema.String) },
    success: Schema.Array(WorkUnitHold),
    error: RunnerRpcError
  }),
  /** Evidence Kitman already holds for these trees of a verification's repository; it need not run again. */
  Rpc.make('KnownEvidence', {
    payload: {
      lease: ProgramLease,
      /** The head's first, then the baseline's when it differs. */
      trees: Schema.Array(Schema.String),
      /** The target branch's head, which the checks that read the target will read. */
      targetHead: Schema.optionalKey(Schema.String),
      /** Those of `ResolveChecks`' `greenCommits` that have the head's tree. */
      sameTree: Schema.optionalKey(Schema.Array(Schema.String))
    },
    success: Schema.Array(
      Schema.Struct({
        tree: Schema.String,
        name: Schema.String,
        command: Schema.String,
        /** A digest of the setup it ran under; absent when that is not known. */
        setup: Schema.optionalKey(Schema.String),
        /** A failure no fresh service judged, so a check that uses one runs again at the head. */
        unjudgedFailure: Schema.optionalKey(Schema.Boolean),
        /** Stored skipped tests from a run with JUnit reports that ran tests; lets a head detect newly skipped tests. */
        skippedTests: Schema.optionalKey(Schema.Array(Schema.String)),
        /** The head's stored evidence passed. */
        passed: Schema.optionalKey(Schema.Boolean),
        /** Stored ran test digests from a run with JUnit reports that ran tests; lets a head tell dropped skips from new ones. */
        ranDigests: Schema.optionalKey(Schema.Array(Schema.String)),
        /** The head's stored evidence with JUnit reports, less its Run Files, so its skips can be run again. */
        evidence: Schema.optionalKey(CheckEvidence)
      })
    ),
    error: RunnerRpcError
  }),
  /**
   * The checks a verification runs, which Kitman selects from the Repository Profile the Runner read at the Run's base
   * branch head, or the Work Unit's own when `profile` is left out, with the values of the Secrets they name.
   */
  Rpc.make('ResolveChecks', {
    payload: {
      lease: ProgramLease,
      profile: Schema.optionalKey(ProfileChecks),
      /** The files changed since the verification's `changedSince`; every check runs without them. */
      changedFiles: Schema.optionalKey(ChangedFiles)
    },
    success: ResolvedChecks,
    error: RunnerRpcError
  }),
  /**
   * Holds the Run of an agent Step or verification to the standing constraints of the Repository Profile its Runner
   * read at the Run's base branch head, and names those it was not held to yet.
   */
  Rpc.make('HoldConstraints', {
    payload: { lease: ProgramLease, profile: ProfileConstraints },
    success: HeldConstraints,
    error: RunnerRpcError
  }),
  /**
   * The approved definition of a Surface an agent or `capture` Step was given, read at the reference's `baseCommit`; refused with a
   * `SurfaceRefusal` as the error's code when the reference does not stand.
   */
  Rpc.make('ApprovedSurface', {
    payload: { lease: ProgramLease, ref: SurfaceRef },
    success: SurfaceDefinition,
    error: RunnerRpcError
  }),
  /**
   * Has Kitman judge the commit a `captureBaseline` Step captures, before its Runner checks that commit out or reads its
   * config; refused with a `SurfaceRefusal` as the error's code.
   */
  Rpc.make('CheckBaseline', {
    payload: { lease: ProgramLease },
    error: RunnerRpcError
  }),
  /**
   * Has Kitman approve the baseline a `captureBaseline` Step captures, by the Surface's definition its Runner read at the
   * base commit, null when it declares none; refused with a `SurfaceRefusal` as the error's code. From then the Step's
   * Secrets are judged by that definition.
   */
  Rpc.make('ApproveBaseline', {
    payload: { lease: ProgramLease, definition: Schema.NullOr(SurfaceDefinition) },
    success: ApprovedBaseline,
    error: RunnerRpcError
  }),
  /**
   * The values of the Secrets `names`, for the prepare hook of a Surface a Step was given, each judged by the
   * approved definition alone. Refused whole as `ApprovedSurface` is, and without the `surfaces` capability.
   */
  Rpc.make('SurfacePrepareSecrets', {
    payload: { lease: ProgramLease, ref: SurfaceRef, names: SurfaceSecretNames },
    success: SurfacePrepareSecrets,
    error: RunnerRpcError
  })
).middleware(RunnerAuthentication) {}

/** A program's journal: the writes Effect's `WorkflowEngine.Encoded` makes. */
export class RunnerJournalRpcs extends RpcGroup.make(
  Rpc.make('RecordActivity', {
    payload: { lease: ProgramLease, name: Schema.String, attempt: Schema.Int, exit: Schema.Json },
    error: RunnerRpcError
  }),
  Rpc.make('DeferredDone', {
    payload: { lease: ProgramLease, name: Schema.String, exit: Schema.Json },
    error: RunnerRpcError
  }),
  Rpc.make('ScheduleClock', {
    payload: { lease: ProgramLease, name: Schema.String, deferredName: Schema.String, durationMillis: Schema.Int },
    error: RunnerRpcError
  }),
  /** Every fiber of the program awaits something: report it and give the lease back. */
  Rpc.make('Suspend', { payload: { lease: ProgramLease }, error: RunnerRpcError }),
  Rpc.make('FinishProgram', { payload: { lease: ProgramLease, outcome: ProgramOutcome }, error: RunnerRpcError })
).middleware(RunnerAuthentication) {}

/**
 * Takes the host Step a Loop's SDK defines with `defineStep`, by its id: Kitman decodes `request` and encodes its result
 * with that definition's schemas.
 */
export const RunHostStep = Rpc.make('RunHostStep', {
  payload: { lease: ProgramLease, step: Schema.String, hostStep: Schema.String, request: Schema.Json },
  success: Schema.Json,
  error: RunnerRpcError
})

/** A program's domain calls. */
export class RunnerCapabilityRpcs extends RpcGroup.make(
  Rpc.make('PutQuestion', {
    payload: {
      lease: ProgramLease,
      step: Schema.String,
      prompt: Schema.String,
      options: Schema.optional(Schema.Array(Schema.String)),
      /** The schema a structured answer is checked against. */
      answerSchema: Schema.optional(AnswerSchemaJson),
      optionDescriptions: Schema.optional(Schema.Record(Schema.String, Schema.String)),
      recommended: Schema.optional(Schema.String),
      recommendationReason: Schema.optional(Schema.String),
      informationOnly: Schema.optional(Schema.Boolean),
      /** Sent by a Loop built before ADR-0112; it makes the Question human-only, and its answer approves nothing. */
      verification: Schema.optional(SuggestedVerification),
      /** Only a person may answer it. */
      humanOnly: Schema.optionalKey(Schema.Literal(true)),
      /** Taken when the Run is unattended, or when nobody answers within `timeoutMillis`. */
      default: Schema.optional(Schema.String),
      /** Taken at once when the Run's Team delivers in full auto. */
      auto: Schema.optional(Schema.String),
      /** Taken at once when the Run's Team delivers in full auto and nobody attends the Run. */
      unattendedAuto: Schema.optional(Schema.String),
      /** What a full-auto answer relies on, recorded with it when full auto takes it. */
      evidence: Schema.optional(QuestionEvidence),
      timeoutMillis: Schema.optional(Schema.Finite),
      deferredName: Schema.String,
      /** The Run may ask nobody: Kitman refuses the Question with NeedsDecision before storing it. */
      questions: Schema.optionalKey(Schema.Literal('refuse')),
      /** The one person it is addressed to, who must be able to see the Run. */
      to: Schema.optionalKey(Schema.String)
    },
    success: Schema.Struct({ questionId: Schema.String }),
    error: RunnerRpcError
  }),
  /** Asks in the decision schema; `PutQuestion` serves the bundles built before protocol 7. */
  Rpc.make('PutDecisionQuestion', {
    payload: {
      lease: ProgramLease,
      step: Schema.String,
      prompt: Schema.String,
      decision: DecisionDeclaration,
      /** The deferred its answer resolves; left out, its settling is recorded as `question.settled` instead. */
      deferredName: Schema.optionalKey(Schema.String),
      /** Only a person may answer it. */
      humanOnly: Schema.optionalKey(Schema.Literal(true)),
      /** The Run may ask nobody: Kitman refuses the Question with NeedsDecision before storing it. */
      questions: Schema.optionalKey(Schema.Literal('refuse')),
      /** The one person it is addressed to, who must be able to see the Run. */
      to: Schema.optionalKey(Schema.String)
    },
    success: Schema.Struct({ questionId: Schema.String, runId: Schema.String }),
    error: RunnerRpcError
  }),
  Rpc.make('StartAgentStep', {
    payload: {
      lease: ProgramLease,
      step: Schema.String,
      deferredName: Schema.String,
      role: Schema.String,
      agentId: Schema.String,
      prompt: Schema.String,
      /** The skill the Step runs. */
      skill: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
      outputSchema: Schema.Json,
      secrets: Schema.optionalKey(Schema.Array(Schema.String)),
      timeoutMillis: Schema.optionalKey(Schema.Int),
      /** The agent may ask nobody: its every Question is refused with NeedsDecision. */
      questions: Schema.optionalKey(Schema.Literal('refuse')),
      /** The agent is handed no steers: they wait for the Run's next agent Step that takes them. */
      steers: Schema.optionalKey(Schema.Literal('leave')),
      /** The branch whose head the Runner merges into the checkout before the agent starts. */
      mergeTarget: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
      /** The Runner drops a merge an agent would have to settle, and starts none. */
      leavesConflicts: Schema.optionalKey(Schema.Literal(true)),
      /** The merged ChangeRequest whose change the Runner applies to the checkout, or reverts, before any agent starts. */
      applyChange: Schema.optionalKey(
        Schema.Struct({ changeRequestId: Schema.String, revert: Schema.optionalKey(Schema.Boolean) })
      ),
      /** The Surfaces the Runner brings up for the Step before the agent starts. */
      surfaces: Schema.optionalKey(SurfaceRefs),
      /** Explicit work domain override for dynamic model routing. */
      domain: Schema.optionalKey(WorkDomain),
      /** What the Step mostly uses; `io` when left out. */
      resourceClass: Schema.optionalKey(ResourceClass)
    },
    success: Schema.Struct({ stepAttemptId: Schema.String }),
    error: RunnerRpcError
  }),
  /** Has a Runner bring a Surface up and capture it, with no agent; needs the `surfaces` capability. */
  Rpc.make('StartCapture', {
    payload: { lease: ProgramLease, step: Schema.String, deferredName: Schema.String, ...CaptureRequest.fields },
    success: Schema.Struct({ stepAttemptId: Schema.String }),
    error: RunnerRpcError
  }),
  Rpc.make('StartVerification', {
    payload: {
      lease: ProgramLease,
      step: Schema.String,
      deferredName: Schema.String,
      /** The Run's head when left out. */
      revision: Schema.optionalKey(Schema.String),
      /** Another repository of the Workspace to check the revision in; the Run's when left out. */
      repoBindingId: Schema.optionalKey(Schema.String),
      checks: Schema.optional(Schema.Array(Schema.String)),
      /** The tier to run when no checks are named; every check when left out. */
      tier: Schema.optionalKey(VerifyTier),
      /** Run, labelled as suggested, when the repository has no checks. */
      suggested: Schema.optionalKey(Schema.Array(ApprovedCheck)),
      /** Run besides the repository's checks, labelled as suggested. */
      extra: Schema.optionalKey(Schema.Array(ApprovedCheck)),
      /** Runs a check again whose evidence at the tree failed, rather than reusing that failure; passed evidence is still reused. */
      rerunFailed: Schema.optionalKey(Schema.Boolean),
      /** Takes a pipeline that passed on the tree lately as proof of its checks, save those that read the target. */
      reuseProof: Schema.optionalKey(Schema.Boolean),
      /** What the Step mostly uses; `compute` when left out, except work that only reads git, which is always `io`. */
      resourceClass: Schema.optionalKey(ResourceClass),
      /** How a bundle from before resource classes asks for `exclusive`. */
      isolated: Schema.optionalKey(Schema.Boolean),
      /** Runs only the checks whose `paths` match a file changed since this commit, those with none and those it names. */
      changedSince: VerifyRequest.fields.changedSince,
      /** A benchmark against `base` (the Run's base branch head when left out) in place of checks. */
      measure: Schema.optionalKey(
        Schema.Struct({
          base: Schema.optionalKey(Schema.String),
          plan: MeasurePlan,
          samples: Schema.Int,
          calibrate: Schema.Boolean
        })
      ),
      /** Only reads the Repository Profile at the head of a branch, in place of checks. */
      profile: Schema.optionalKey(ProfileSpec),
      /** Revisions to resolve to commits in place of checks. */
      resolve: Schema.optionalKey(ResolveSpec),
      /** A release tag to deploy with the repository's `deploy` command, in place of checks. */
      deploy: Schema.optionalKey(DeploySpec),
      /** Reads the repository's tags for the next version, in place of checks. */
      versions: Schema.optionalKey(VersionsSpec),
      /** Compares two revisions' histories, in place of checks. */
      compare: Schema.optionalKey(CompareSpec),
      /** Reads the repository's Surfaces, or which of them a change touches, in place of checks. */
      surfaces: Schema.optionalKey(SurfacesSpec),
      /** Reads how the Repository Profile differs between two revisions, in place of checks. */
      profileChange: Schema.optionalKey(ProfileChangeSpec),
      /** A release tag to read the platforms and commit of, in place of checks. */
      releaseBuild: Schema.optionalKey(ReleaseBuildSpec),
      /** Heads to merge onto the target and push as one train branch, in place of checks. */
      train: Schema.optionalKey(TrainSpec),
      /** One of the repository's commands to run, in place of checks. */
      command: Schema.optionalKey(CommandSpec)
    },
    success: Schema.Struct({ verificationId: Schema.String }),
    error: RunnerRpcError
  }),
  Rpc.make('AwaitEvent', {
    payload: {
      lease: ProgramLease,
      step: Schema.String,
      deferredName: Schema.String,
      event: Schema.String,
      /** Event payload paths and the value, or any of the values, each must hold. */
      filter: Schema.optional(
        Schema.Record(Schema.String, Schema.Union([EventFilterValue, Schema.Array(EventFilterValue)]))
      ),
      timeoutMillis: Schema.Int,
      /** An ISO time: a state Event received before it never settles the wait, as a newer read superseded it. */
      since: Schema.optionalKey(Schema.String),
      /** Other Events that settle the wait too, each with its own filter and `since`. */
      or: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            event: Schema.String,
            filter: Schema.optionalKey(
              Schema.Record(Schema.String, Schema.Union([EventFilterValue, Schema.Array(EventFilterValue)]))
            ),
            since: Schema.optionalKey(Schema.String)
          })
        )
      )
    },
    error: RunnerRpcError
  }),
  Rpc.make('ClaimResource', {
    payload: {
      lease: ProgramLease,
      step: Schema.String,
      deferredName: Schema.String,
      resource: ResourceName,
      action: Schema.Literals(['claim', 'take_over', 'let_go']),
      changeRequestId: Schema.optionalKey(Schema.String),
      /** What a claim shows the Run holding the resource. */
      offer: Schema.optionalKey(Schema.Json),
      /** What a let-go gives the Run granted the resource next. */
      hand: Schema.optionalKey(Schema.Json),
      /** The claim deferreds a let-go ends. */
      claims: Schema.optionalKey(Schema.Array(Schema.String))
    },
    error: RunnerRpcError
  }),
  Rpc.make('AdmitChild', {
    payload: {
      lease: ProgramLease,
      step: Schema.String,
      loop: Schema.String,
      input: Schema.Json,
      /** Constraints the Child Run's Intent starts with besides its parent's. */
      constraints: Schema.optional(Schema.Array(Schema.String)),
      deferredName: Schema.String,
      sandbox: Schema.optionalKey(RunSandbox)
    },
    success: Schema.Struct({ runId: Schema.String }),
    error: RunnerRpcError
  }),
  Rpc.make('AdmitChildById', {
    payload: {
      lease: ProgramLease,
      step: Schema.String,
      loop: Schema.String,
      input: Schema.Json,
      constraints: Schema.optional(Schema.Array(Schema.String)),
      deferredName: Schema.String,
      sandbox: Schema.optionalKey(RunSandbox)
    },
    success: Schema.Struct({ runId: Schema.String }),
    error: RunnerRpcError
  }),
  Rpc.make('CallableLoops', {
    payload: { lease: ProgramLease, step: Schema.String, taskId: Schema.optional(Schema.String) },
    success: Schema.Struct({ loops: Schema.Array(CallableLoop) }),
    error: RunnerRpcError
  }),
  Rpc.make('StopLaunches', {
    payload: {
      lease: ProgramLease,
      /** The `first` whose losing entries launched them. */
      step: Schema.String,
      /** The deferreds the launches would resolve; one already settled is left as it is. */
      deferredNames: Schema.Array(Schema.String)
    },
    error: RunnerRpcError
  }),
  Rpc.make('StoreArtifact', {
    payload: {
      lease: ProgramLease,
      step: Schema.String,
      kind: Schema.String,
      title: Schema.String,
      text: Schema.String,
      data: Schema.optional(Schema.Json),
      fileIds: Schema.optional(Schema.Array(Schema.String))
    },
    success: Schema.Struct({ artifactId: Schema.String }),
    error: RunnerRpcError
  }),
  Rpc.make('RecordNote', {
    payload: {
      lease: ProgramLease,
      step: Schema.String,
      text: Schema.String,
      artifactId: Schema.optional(Schema.String),
      /** A `blocker` records what the Task waits on; a note when left out. */
      kind: Schema.optional(Schema.Literals(['note', 'blocker']))
    },
    error: RunnerRpcError
  }),
  /** A write outside Kitman, made once per Run and Step through the external-effect ledger. */
  Rpc.make('PerformHostEffect', {
    payload: {
      lease: ProgramLease,
      step: Schema.String,
      /** Set by an engine that waits and asks again for an effect Kitman could not confirm; older ones fail the Step. */
      waitsWhenUnconfirmed: Schema.optionalKey(Schema.Boolean),
      effect: Schema.Union([
        Schema.Struct({
          kind: Schema.Literal('post_comment'),
          changeRequestId: Schema.String,
          body: Schema.String,
          threadId: Schema.optionalKey(Schema.String),
          summary: Schema.optionalKey(Schema.String),
          anchors: Schema.optionalKey(
            Schema.Array(Schema.Struct({ file: Schema.String, line: Schema.Int, body: Schema.String }))
          )
        }),
        Schema.Struct({
          kind: Schema.Literal('change_request'),
          title: Schema.String,
          body: Schema.String,
          integration: Schema.optionalKey(Schema.String)
        }),
        Schema.Struct({
          kind: Schema.Literal('write_back'),
          milestone: Schema.optionalKey(
            Schema.Literals(['started', 'change_request_opened', 'merged', 'failed', 'blocked'])
          ),
          changeRequestUrl: Schema.optionalKey(Schema.String)
        })
      ])
    },
    /** The Run's ChangeRequest, for a `change_request`. */
    success: Schema.UndefinedOr(Schema.Struct({ id: Schema.String, number: Schema.String, url: Schema.String })),
    error: RunnerRpcError
  }),
  /** Puts the Run on the Bug Task of an alert's fingerprint, made the first time, and folds a repeat into earlier work. */
  Rpc.make('AlertTask', {
    payload: {
      lease: ProgramLease,
      step: Schema.String,
      fingerprint: Schema.String,
      title: Schema.String,
      windowHours: Schema.Int,
      resolved: Schema.optionalKey(Schema.Boolean),
      priority: Schema.optionalKey(Schema.Literals(['urgent', 'high', 'medium', 'low']))
    },
    success: Schema.Struct({
      taskId: Schema.optionalKey(Schema.String),
      created: Schema.Boolean,
      resolved: Schema.optionalKey(Schema.Boolean),
      joined: Schema.optionalKey(Schema.Struct({ kind: Schema.Literals(['run', 'recent']), runId: Schema.String }))
    }),
    error: RunnerRpcError
  }),
  /**
   * The Workspace's settled Runs of the last `days`, of `teamId` and of `projectId`'s Tasks when given, as
   * Transcript digests, as far as the person the Run acts for may read them.
   */
  Rpc.make('ReadTranscripts', {
    payload: {
      lease: ProgramLease,
      step: Schema.String,
      days: Schema.Int,
      teamId: Schema.optionalKey(Schema.String),
      projectId: Schema.optionalKey(Schema.String),
      fileIntoProjectId: Schema.optionalKey(Schema.String)
    },
    success: Schema.Struct({
      runs: Schema.Array(
        Schema.Struct({
          runId: Schema.String,
          loopId: Schema.String,
          status: Schema.optionalKey(Schema.Literals(['completed', 'failed', 'canceled', 'expired'])),
          teamId: Schema.optionalKey(Schema.String),
          failure: Schema.optionalKey(Schema.String),
          retried: Schema.optionalKey(Schema.Boolean),
          entries: Schema.Array(
            Schema.Struct({
              stepAttemptId: Schema.String,
              sequence: Schema.Int,
              kind: Schema.String,
              text: Schema.String
            })
          ),
          rootRunId: Schema.optionalKey(Schema.String),
          omitted: Schema.optionalKey(Schema.Int)
        })
      ),
      artifactId: Schema.optionalKey(Schema.String),
      findings: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            key: Schema.String,
            title: Schema.String,
            taskId: Schema.optionalKey(Schema.String),
            taskKey: Schema.optionalKey(Schema.String)
          })
        )
      )
    }),
    error: RunnerRpcError
  }),
  /** The pipeline at a ChangeRequest's head in the Run's Team: the forge's, or else the latest reported one. */
  Rpc.make('PipelineStatus', {
    payload: {
      lease: ProgramLease,
      step: Schema.String,
      changeRequestId: Schema.String,
      behind: Schema.optionalKey(Schema.Literal(true)),
      forgeChecksRequired: Schema.optionalKey(Schema.Literal(true))
    },
    success: Schema.Struct({
      head: Schema.String,
      status: Schema.Literals(['none', 'running', 'success', 'failed', 'canceled']),
      source: Schema.Literals(['forge', 'reported']),
      jobs: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          status: Schema.Literals(['running', 'success', 'failed', 'skipped']),
          url: Schema.optionalKey(Schema.String),
          logTail: Schema.optionalKey(Schema.String)
        })
      ),
      readAt: Schema.optionalKey(Schema.String),
      runnerChecks: Schema.optionalKey(Schema.Array(Schema.String)),
      targetChecks: Schema.optionalKey(Schema.Array(Schema.String)),
      approved: Schema.optionalKey(Schema.String),
      reviewed: Schema.optionalKey(
        Schema.Struct({ review: Schema.String, notRun: Schema.optionalKey(Schema.Array(Schema.String)) })
      ),
      repository: Schema.optionalKey(Schema.String),
      sourceBranch: Schema.optionalKey(Schema.String),
      targetBranch: Schema.optionalKey(Schema.String),
      draft: Schema.optionalKey(Schema.Boolean),
      conflicts: Schema.optionalKey(Schema.Boolean),
      needsRebase: Schema.optionalKey(Schema.Boolean),
      behind: Schema.optionalKey(Schema.Boolean),
      forgeChecksRequired: Schema.optionalKey(Schema.Boolean),
      unrequired: Schema.optionalKey(
        Schema.Struct({
          checks: Schema.Array(Schema.String),
          status: Schema.Literals(['running', 'success', 'failed'])
        })
      ),
      missingSignOff: Schema.optionalKey(
        Schema.Struct({ checks: Schema.Array(Schema.String), commits: Schema.optionalKey(Schema.Array(Schema.String)) })
      ),
      target: Schema.optionalKey(
        Schema.Struct({
          branch: Schema.String,
          head: Schema.String,
          jobs: Schema.Array(
            Schema.Struct({
              name: Schema.String,
              status: Schema.Literals(['running', 'success', 'failed', 'skipped']),
              url: Schema.optionalKey(Schema.String),
              logTail: Schema.optionalKey(Schema.String)
            })
          )
        })
      )
    }),
    error: RunnerRpcError
  }),
  /** Reports the Run's completed `verify` Step as the pipeline of a ChangeRequest in its Team, at the commit it checked. */
  Rpc.make('ReportPipeline', {
    payload: { lease: ProgramLease, step: Schema.String, changeRequestId: Schema.String, verification: Schema.String },
    success: Schema.Struct({ head: Schema.String, status: Schema.Literals(['success', 'failed']) }),
    error: RunnerRpcError
  }),
  /** A ChangeRequest's unresolved review conversations, in the Run's Team. */
  Rpc.make('ReviewThreads', {
    payload: { lease: ProgramLease, step: Schema.String, changeRequestId: Schema.String },
    success: Schema.Struct({
      threads: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          path: Schema.optionalKey(Schema.String),
          line: Schema.optionalKey(Schema.Int),
          outdated: Schema.optionalKey(Schema.Boolean),
          comments: Schema.Array(Schema.Struct({ author: Schema.optionalKey(Schema.String), body: Schema.String }))
        })
      )
    }),
    error: RunnerRpcError
  }),
  /** The open ChangeRequests on the Run's repository that any of `authors` opened. */
  Rpc.make('OpenChangeRequests', {
    payload: { lease: ProgramLease, step: Schema.String, authors: Schema.NonEmptyArray(Schema.String) },
    success: Schema.Struct({
      changeRequests: Schema.Array(
        Schema.Struct({
          number: Schema.String,
          title: Schema.String,
          body: Schema.String,
          url: Schema.String,
          author: Schema.String,
          sourceBranch: Schema.String,
          head: Schema.String
        })
      )
    }),
    error: RunnerRpcError
  }),
  /** The open ChangeRequests Runs of this Run's Loop in its Team opened on its repository, newest first. */
  Rpc.make('OwnChangeRequests', {
    payload: { lease: ProgramLease, step: Schema.String },
    success: Schema.Struct({
      changeRequests: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          number: Schema.String,
          url: Schema.String,
          title: Schema.String,
          sourceBranch: Schema.String,
          body: Schema.String
        })
      )
    }),
    error: RunnerRpcError
  }),
  /** Proposes Memory or a Task citing Transcript points, once per Run and Step. */
  Rpc.make('Propose', {
    payload: {
      lease: ProgramLease,
      step: Schema.String,
      proposal: Schema.Union([
        Schema.Struct({
          kind: Schema.Literal('memory'),
          teamId: Schema.String,
          content: Schema.String,
          citations: Schema.NonEmptyArray(
            Schema.Struct({ runId: Schema.String, stepAttemptId: Schema.String, sequence: Schema.Int })
          )
        }),
        Schema.Struct({
          kind: Schema.Literal('task'),
          title: Schema.String,
          description: Schema.String,
          teamId: Schema.optionalKey(Schema.String),
          projectId: Schema.optionalKey(Schema.String),
          key: Schema.optionalKey(Schema.String),
          citations: Schema.NonEmptyArray(
            Schema.Struct({ runId: Schema.String, stepAttemptId: Schema.String, sequence: Schema.Int })
          )
        })
      ])
    },
    success: Schema.Struct({
      kind: Schema.Literals(['memory', 'task']),
      id: Schema.String,
      matched: Schema.optionalKey(Schema.Boolean),
      task: Schema.optionalKey(Schema.Struct({ id: Schema.String, active: Schema.Boolean }))
    }),
    error: RunnerRpcError
  }),
  /** A Project's Runs and Task changes since its latest Update, as far as the person the Run acts for may read them. */
  Rpc.make('ReadProject', {
    payload: { lease: ProgramLease, step: Schema.String, projectId: Schema.String },
    success: Schema.Struct({
      project: Schema.Struct({ id: Schema.String, name: Schema.String }),
      health: Schema.optionalKey(Schema.Literals(['on_track', 'at_risk', 'off_track'])),
      since: Schema.optionalKey(Schema.String),
      runs: Schema.Array(
        Schema.Struct({
          runId: Schema.String,
          loopId: Schema.String,
          status: Schema.String,
          taskKey: Schema.optionalKey(Schema.String),
          taskTitle: Schema.optionalKey(Schema.String),
          summary: Schema.optionalKey(Schema.String),
          entries: Schema.Array(
            Schema.Struct({
              stepAttemptId: Schema.String,
              sequence: Schema.Int,
              kind: Schema.String,
              text: Schema.String
            })
          )
        })
      ),
      taskChanges: Schema.Array(
        Schema.Struct({ taskKey: Schema.String, title: Schema.String, change: Schema.String, at: Schema.String })
      )
    }),
    error: RunnerRpcError
  }),
  /** Drafts a Mission Update for whom the addressee rule picks, once per Run and Step. */
  Rpc.make('DraftUpdate', {
    payload: {
      lease: ProgramLease,
      step: Schema.String,
      projectId: Schema.String,
      health: Schema.Literals(['on_track', 'at_risk', 'off_track']),
      note: Schema.String,
      writtenFrom: Schema.Struct({
        runs: Schema.Int,
        taskChanges: Schema.Int,
        since: Schema.optionalKey(Schema.String)
      })
    },
    success: Schema.Struct({ id: Schema.String }),
    error: RunnerRpcError
  }),
  /** Makes a Task per plan ticket, once per Run. */
  Rpc.make('CreatePlanTasks', {
    payload: {
      lease: ProgramLease,
      projectId: Schema.optionalKey(Schema.String),
      builds: Schema.optionalKey(Schema.Boolean),
      releases: Schema.optionalKey(Schema.Boolean),
      planReviewed: Schema.optionalKey(Schema.Boolean),
      tickets: Schema.Array(
        Schema.Struct({
          key: Schema.String,
          title: Schema.String,
          body: Schema.String,
          acceptanceCriteria: Schema.Array(Schema.String),
          promise: Schema.optionalKey(Schema.String),
          outOfScope: Schema.optionalKey(Schema.Array(Schema.String)),
          blockedBy: Schema.Array(Schema.String),
          outcome: Schema.optionalKey(
            Schema.Literals(['feature', 'bug', 'refactor', 'investigation', 'docs', 'migration', 'performance'])
          ),
          repoBindingId: Schema.optionalKey(Schema.String)
        })
      )
    },
    success: Schema.Array(Schema.Struct({ key: Schema.String, taskId: Schema.String })),
    error: RunnerRpcError
  }),
  /** The Run's integration branch on a repository and its head, made from the base branch the first time. */
  Rpc.make('IntegrationBranch', {
    payload: { lease: ProgramLease, repoBindingId: Schema.optionalKey(Schema.String) },
    success: Schema.Struct({ repoBindingId: Schema.String, branch: Schema.String, revision: Schema.String }),
    error: RunnerRpcError
  }),
  /** The Run's base branch, such as an epic branch, and its head, made from the default branch the first time. */
  Rpc.make('DeliveryBase', {
    payload: { lease: ProgramLease },
    success: Schema.Struct({ repoBindingId: Schema.String, branch: Schema.String, revision: Schema.String }),
    error: RunnerRpcError
  }),
  /**
   * A branch on a repository and its head, made from `from`, or the default branch, unless it exists. Without `branch`,
   * the Run's integration branch, or with `base` its base branch, as IntegrationBranch and DeliveryBase name them.
   */
  Rpc.make('Branch', {
    payload: {
      lease: ProgramLease,
      branch: Schema.optionalKey(Schema.String),
      from: Schema.optionalKey(Schema.String),
      repoBindingId: Schema.optionalKey(Schema.String),
      base: Schema.optionalKey(Schema.Boolean)
    },
    success: Schema.Struct({
      repoBindingId: Schema.String,
      branch: Schema.String,
      revision: Schema.String,
      /** This call made it. */
      created: Schema.Boolean
    }),
    error: RunnerRpcError
  }),
  /** The open ChangeRequest from `source` into `target`, opened through the external-effect ledger when there is none. */
  Rpc.make('BranchChangeRequest', {
    payload: {
      lease: ProgramLease,
      step: Schema.String,
      /** Set by an engine that waits and asks again for an effect Kitman could not confirm; older ones fail the Step. */
      waitsWhenUnconfirmed: Schema.optionalKey(Schema.Boolean),
      title: Schema.String,
      body: Schema.String,
      source: Schema.String,
      target: Schema.optionalKey(Schema.String),
      repoBindingId: Schema.optionalKey(Schema.String)
    },
    success: Schema.Union([
      Schema.Struct({
        status: Schema.Literal('open'),
        id: Schema.String,
        number: Schema.String,
        url: Schema.String,
        opened: Schema.Boolean
      }),
      Schema.Struct({ status: Schema.Literal('nothing') }),
      Schema.Struct({ status: Schema.Literal('elsewhere'), team: Schema.String })
    ]),
    error: RunnerRpcError
  }),
  /** Merges a ChangeRequest once per Run and Step through the external-effect ledger. */
  Rpc.make('MergeChangeRequest', {
    payload: {
      lease: ProgramLease,
      step: Schema.String,
      /** Set by an engine that waits and asks again for an effect Kitman could not confirm; older ones fail the Step. */
      waitsWhenUnconfirmed: Schema.optionalKey(Schema.Boolean),
      changeRequestId: Schema.String,
      head: Schema.optionalKey(Schema.String),
      rebase: Schema.optionalKey(Schema.Boolean)
    },
    success: Schema.Union([
      Schema.Struct({ status: Schema.Literal('merged'), revision: Schema.String }),
      Schema.Struct({
        status: Schema.Literal('conflict'),
        reason: Schema.optionalKey(Schema.Literals(['conflicts', 'behind', 'not_ready']))
      }),
      Schema.Struct({ status: Schema.Literal('moved'), head: Schema.String })
    ]),
    error: RunnerRpcError
  }),
  /** Records the approval of a ChangeRequest's head by the Run, its Review Child Run or a Review it reuses, unless that Run wrote it. */
  Rpc.make('ApproveChangeRequest', {
    payload: {
      lease: ProgramLease,
      step: Schema.String,
      changeRequestId: Schema.String,
      head: Schema.String,
      summary: Schema.String,
      review: Schema.optionalKey(Schema.String),
      carries: Schema.optionalKey(Schema.String),
      reuses: Schema.optionalKey(Schema.String)
    },
    success: Schema.Union([
      Schema.Struct({ approved: Schema.Literal(true), reviewId: Schema.String }),
      Schema.Struct({ approved: Schema.Literal(false), reason: Schema.String })
    ]),
    error: RunnerRpcError
  }),
  /** Notes once on an open ChangeRequest on the Run's repository why it is closed, and closes it. */
  Rpc.make('CloseChangeRequest', {
    payload: {
      lease: ProgramLease,
      step: Schema.String,
      number: Schema.String,
      head: Schema.String,
      note: Schema.String
    },
    success: Schema.Struct({ closed: Schema.Boolean, head: Schema.optionalKey(Schema.String) }),
    error: RunnerRpcError
  }),
  /** Runs the failed jobs of a ChangeRequest's head pipeline, or of a ref's newest pipeline, again. */
  Rpc.make('RerunPipeline', {
    payload: {
      lease: ProgramLease,
      step: Schema.String,
      changeRequestId: Schema.optionalKey(Schema.String),
      ref: Schema.optionalKey(Schema.String),
      all: Schema.optionalKey(Schema.Boolean)
    },
    success: Schema.Struct({ head: Schema.String, pipelines: Schema.Int }),
    error: RunnerRpcError
  }),
  /** Tags and publishes a release on the Run's repository once per Run and Step through the external-effect ledger. */
  Rpc.make('PublishRelease', {
    payload: {
      lease: ProgramLease,
      step: Schema.String,
      /** Set by an engine that waits and asks again for an effect Kitman could not confirm; older ones fail the Step. */
      waitsWhenUnconfirmed: Schema.optionalKey(Schema.Boolean),
      tag: Schema.String,
      revision: Schema.optionalKey(Schema.String),
      title: Schema.String,
      notes: Schema.String,
      /** Set by an engine that knows it; older ones leave the Release's prerelease flag to its tag. */
      prerelease: Schema.optionalKey(Schema.Boolean),
      /** The previous full version's tag, null for none; left out, Kitman reads it from the repository's tags. */
      previousTag: Schema.optionalKey(Schema.NullOr(Schema.String))
    },
    success: Schema.Struct({ tag: Schema.String, revision: Schema.String, url: Schema.String }),
    error: RunnerRpcError
  }),
  /** Records a Deploy of a tag to a Deploy Target on the Run's repository, once per Run and Step. */
  Rpc.make('RecordDeploy', {
    payload: {
      lease: ProgramLease,
      step: Schema.String,
      target: DeployTargetName,
      tag: DeployRef,
      revision: Schema.optionalKey(DeployRef),
      status: DeployStatus,
      detail: Schema.optionalKey(Schema.String)
    },
    success: Deploy,
    error: RunnerRpcError
  }),
  /** What a Deploy Target of the Run's repository runs, from its latest Deploy that left it running a tag. */
  Rpc.make('DeployTarget', {
    payload: { lease: ProgramLease, step: Schema.String, target: DeployTargetName },
    success: Schema.Struct({
      target: Schema.String,
      running: Schema.optionalKey(DeployTargetRunning),
      order: Schema.optionalKey(Schema.Array(Schema.String)),
      promotes: Schema.optionalKey(Schema.Literal(true)),
      unusableSshAgents: Schema.optionalKey(Schema.Array(UnusableSshAgent))
    }),
    error: RunnerRpcError
  }),
  RunHostStep,
  /** The values of the Secrets the program's Loop declares; only the lease's program credential reads them. */
  Rpc.make('ProgramSecrets', {
    payload: { lease: ProgramLease },
    success: Schema.Record(Schema.String, Schema.String),
    error: RunnerRpcError
  })
).middleware(RunnerAuthentication) {}

/** Run File uploads, under a program's orchestration lease, or the lease of a verification or `capture` its Runner holds. */
export class RunnerRunFileRpcs extends RpcGroup.make(
  /** A slot to upload one Run File straight to storage; an available file under the name answers with no upload. */
  Rpc.make('CreateRunFile', {
    payload: {
      lease: ProgramLease,
      step: Schema.String,
      name: Schema.String,
      caption: Schema.optional(Schema.String),
      contentType: Schema.String,
      byteSize: Schema.Int,
      sha256: Schema.String,
      encoding: Schema.optional(Schema.Literals(RunFileEncodings)),
      contentBytes: Schema.optional(Schema.Int)
    },
    success: Schema.Struct({ file: RunFileRecord, upload: Schema.optional(RunFileUpload) }),
    error: Schema.Union([RunnerRpcError, RunFileRefused])
  }),
  Rpc.make('RunFileParts', {
    payload: { lease: ProgramLease, fileId: Schema.String, partNumbers: Schema.Array(Schema.Int) },
    success: Schema.Struct({ parts: Schema.Array(RunFilePartUrl) }),
    error: RunnerRpcError
  }),
  /** Kitman checks the stored bytes; the file comes back `available` or `rejected`. */
  Rpc.make('CompleteRunFile', {
    payload: { lease: ProgramLease, fileId: Schema.String, parts: Schema.optional(Schema.Array(UploadedRunFilePart)) },
    success: RunFileRecord,
    error: RunnerRpcError
  })
).middleware(RunnerAuthentication) {}

/** What a program process may call; its bundle speaks the Runner RPC protocol version through these. */
export const ProgramRpcs = RunnerJournalRpcs.merge(RunnerCapabilityRpcs, RunnerRunFileRpcs)

/** Every group, served on the one Runner RPC endpoint; a request names its procedure by tag alone. */
export const RunnerRpcs = RunnerReplicaRpcs.merge(RunnerJournalRpcs, RunnerCapabilityRpcs, RunnerRunFileRpcs)
