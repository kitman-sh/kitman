import type { JsonValue } from '@kitman/core/runtime-type'
import type { RunKitPin } from '@kitman/core/kit-setup'
import type { LoopRole } from '@kitman/core/kit-declarations'
import type { AnswerSchema, AnswerSchemaJson } from '@kitman/core/question-answer'
import type {
  DecisionOption,
  DecisionRecommendation,
  DraftedOption,
  PmQuestionKind,
  QuestionBlock,
  QuestionContract,
  UnansweredRule
} from '@kitman/core/decision-question'
import type { DecisionRef } from '@kitman/core/decision-ref'
import type { PmAnswerKind, PmLevel, QuestionOverturns } from '@kitman/core/decision'
import type { ResourceClass } from '@kitman/core/resource-class'
import type { ClaimTurn } from '@kitman/core/run-queue'
import { sql } from 'drizzle-orm'
import {
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  type AnyPgColumn
} from 'drizzle-orm/pg-core'
import type {
  InputSource,
  PushEvent,
  BaseBranchLayer,
  RecordedCapture,
  AgentChoice,
  AgentCapability,
  AgentEffort,
  ChoiceRecord,
  ChoiceRecordArm,
  ClassifierWaitOutcome,
  FactSnapshot,
  ActorType,
  AgentLaunchSnapshotContent,
  AgentModelPreference,
  BuildDigests,
  BuildPlatform,
  ChangeRequestProviderMetadata,
  ChangeRequestReviewOutcome,
  ChangeRequestReviewProviderActionRef,
  ChangeRequestStatus,
  ContextPackBudget,
  ContextPackIndexEntry,
  EmbedderState,
  ContextPackLaunchBrief,
  ContextPackRelevanceSummary,
  ContextPackRetrievalRef,
  ContextRelevanceFeedbackKind,
  DecisionChoice,
  DecisionChosenBy,
  DecisionKind,
  DecisionScopeType,
  DecisionStatus,
  MissionScope,
  Precedent,
  WriteBack,
  DeployFiles,
  EffectEvidenceGrade,
  EffectIntentKind,
  EffectIntentPublicationStatus,
  EffectLookupMode,
  EffectObservationClassification,
  EffectObservationKind,
  EffectOwnerKind,
  EffectReservationPhase,
  EmbeddingSourceStatus,
  EmbeddingUsagePurpose,
  EnvironmentLoss,
  ExternalEffect,
  ExternalEffectLookupIdentity,
  ExternalEffectOutcome,
  ExternalEffectProviderTargetIdentity,
  ForgeAccessPurpose,
  LoopStepOutput,
  PolicyLevel,
  PolicyValue,
  ProjectPlatform,
  ProposalApplicationAction,
  ProposalApprovalPolicy,
  ProposalCheckKind,
  ProposalCheckStatus,
  ProposalCommentAnchor,
  ProposalPayload,
  ProposalRenderedDiff,
  ProposalRiskLevel,
  ProposalRiskSummary,
  ProposalSafeMetadata,
  ProposalStatus,
  ProposalTargetType,
  ProviderAuthRef,
  Question,
  QuestionClosedReason,
  RepoBindingCredentialRef,
  RepoBindingProvider,
  NetworkHostProposal,
  NotificationKind,
  NotificationPayload,
  PairingProgress,
  PairingTarget,
  Run,
  RunContext,
  RunActorRef,
  RunAlignment,
  RunClosure,
  RunDisplayState,
  RunState,
  RunSandbox,
  RunStatus,
  StoredRunnerAppliedSettings,
  RunnerServicesUpdateReport,
  RunnerUpdateDrainReport,
  RunnerCapabilities,
  RunnerExecutionBackend,
  RunnerSettingsUpdate,
  RunnerProblem,
  RunnerRole,
  RunnerReplicaCacheHint,
  RunnerReplicaPlacement,
  RunnerReplicaTelemetry,
  SizedWork,
  StepAttempt,
  StepBrief,
  StepAttemptInputManifest,
  StepAttemptStatus,
  TaskMemberCapability,
  TaskMemberRole,
  QuestionEvidence,
  QuestionSplit,
  ReportedEnvironmentEnd,
  RoomBackend,
  RoomReason,
  RunnerRoomItemKind,
  UnclaimedEnvironmentKind,
  DeployFilesQuestion,
  AgentSandboxNetwork,
  LoopLayer,
  SkippedChoice,
  HarnessHoldReason,
  HarnessUsageWindow,
  HarnessWayIn,
  RunnerLoginHarness,
  RunnerEmbedderRoute,
  RunnerEmbedderStatus,
  RunnerLoginKind,
  PassOverReason,
  StepRoutingProvenance,
  SurfaceRef,
  TaskOutcome,
  WorkDomain
} from '@kitman/core'
import { agentHosts, agents as betterAuthAgents, organizations, teams, users } from './better-auth'
import { kitBundles } from './kit'
import { taskTeams, workflowStates } from './tasks'

/** The forge webhook Kitman made for a RepoBinding, through the connection that made it. */
export interface RepoBindingWebhook {
  readonly connectionId: string
  readonly status: 'active' | 'missing' | 'unavailable'
  readonly hookId?: string
  readonly message?: string
  /** The forge's own events the hook sends, where Kitman recorded them; hooks made before it did lack Release events. */
  readonly nativeEvents?: readonly string[]
}

export interface EncryptedCredentialPayload {
  readonly version: number
  readonly algorithm: string
  readonly iv: string
  readonly ciphertext: string
}

type PersistedJsonObject = { readonly [key: string]: JsonValue }

/** A program's agent Step as launched; the brief is built from it on whichever Runner claims the Step. */
export type ProgramStepLaunch = {
  readonly role: string
  /** The Step may ask nobody: each Question it asks is refused with NeedsDecision before it is stored. */
  readonly questions?: 'refuse'
  /** The class of each attempt's Work Unit; `io` on a Step launched before resource classes. */
  readonly resourceClass?: ResourceClass
  /** The Loop's round number for this Step (positive integer), when declared; unchanged across retries and send-back rounds. */
  readonly loopRound?: number
  /** Platform Facts snapshot frozen when the Step started (with `step.attempt` reflecting this attempt). */
  readonly facts?: FactSnapshot
  readonly agentId: string
  /** What the attempt launched once claimed; until then its first choice. */
  readonly harness?: string
  readonly model?: string
  readonly network?: AgentSandboxNetwork
  readonly sandbox?: 'docker'
  /** The Agent switches its own web search off. */
  readonly webSearch?: PolicyValue
  /** The Agent runs with no tools other than Kitman's, no package cache writes, and Kitman + provider hosts only. */
  readonly toolless?: boolean
  /** The Agent's tool capabilities beyond the base tools. */
  readonly tools?: readonly AgentCapability[]
  /** The skills the Agent lists. */
  readonly skills?: readonly string[]
  /** Rule-patched Agent instructions frozen on round 1 so subsequent rounds preserve them. */
  readonly instructions?: string
  /** The names of the Secrets put into the Step's sandbox. */
  readonly secrets?: readonly string[]
  readonly effort?: AgentEffort
  /** The harness has no effort control, so the Step ran without it. */
  readonly effortIgnored?: true
  /** The Harness is not the default of the Runner it was launched on. */
  readonly offDefault?: true
  /** The Agent's choices in order; absent on a Step launched before Agents had fallbacks. */
  readonly choices?: readonly AgentChoice[]
  /** The choices the claim passed over. */
  readonly skipped?: readonly SkippedChoice[]
  /** Which of the Agent's choices the claim launched; absent on a Step claimed before Kitman recorded it. */
  readonly launchedChoice?: number
  /** The Agent's first choice and why the claim passed it over, when it launched a later one. */
  readonly firstPassedOver?: SkippedChoice
  /** The model the Harness ran, as its session named it. */
  readonly ranModel?: string
  /** A lease of this attempt started its Harness: its Runner reported what it spent, or its agent submitted an Output. */
  readonly harnessRan?: true
  /** What its Runner said the Harness ran in; absent from one that does not say. */
  readonly ranIn?: RunnerExecutionBackend
  /**
   * The leases its Runner held before it claimed again an agent still at work, whose credentials hold too until that
   * Runner says it follows the agent: the agent uses one of them until then.
   */
  readonly earlierLeases?: readonly { readonly leaseId: string; readonly fencingToken: string }[]
  /** What signed its Harness in to `vm`: as the claim chose, or as its Runner said once the Harness started. */
  readonly wayIn?: HarnessWayIn
  /** The level that blocked subscription logins when it was claimed, which a block set since does not change. */
  readonly subscriptionsBlockedBy?: PolicyLevel
  /** What earlier attempts failed to start on for this Step's own reason; `model` is `''` for the Harness's own. */
  readonly failedToStart?: readonly {
    readonly harness: string
    readonly model: string
    /** It was only ever launched off its Runner's default, so not as a choice that names no Harness. */
    readonly offDefault?: true
  }[]
  /** What earlier attempts of this Step found its provider would not serve, and why; `model` is `''` for the Harness's own. */
  readonly cannotServe?: readonly {
    readonly harness: string
    readonly model: string
    readonly reason: Exclude<PassOverReason, 'failed_to_start'>
    /** When its quota is known to reset, from which the choice can be tried again; without it, never in this Step. */
    readonly until?: string
    /** As in `failedToStart`. */
    readonly offDefault?: true
  }[]
  /** How often earlier attempts of this Step started again because their Harness lost its login. */
  readonly loginRestarts?: number
  /** How often earlier attempts of this Step started again because their Harness stopped at a setup prompt. */
  readonly setupPromptRestarts?: number
  /** How often earlier attempts of this Step started again because their Runner could not fetch from the forge. */
  readonly forgeRestarts?: number
  /**
   * The choices whose Harness stopped in its error state in an earlier attempt, so they had their one fresh start;
   * `model` is `''` for the Harness's own.
   */
  readonly harnessErrorRestarted?: readonly { readonly harness: string; readonly model: string }[]
  /** How often earlier attempts of this Step started again because their Harness was slow to start. */
  readonly slowStarts?: number
  readonly prompt: string
  /** The ContextPack id captured for the Step, used by Replay Experiments to rebuild the brief. */
  readonly contextPackId?: string
  /** The skill the Step runs. */
  readonly skill?: string
  readonly outputSchema: JsonValue
  /** The Step's time budget, which starts when a Runner first claims it. */
  readonly timeoutMillis?: number
  /** What was left of the budget when its clock last stopped; the claim after that starts it with this. */
  readonly remainingMillis?: number
  /** What answers added to the budget, beyond `timeoutMillis`. */
  readonly grantedMillis?: number
  /** When a resume gave the Step a whole new budget; what it waited on before then came out of an earlier one. */
  readonly budgetSince?: string
  /** The branch whose head the Runner merges into the checkout before the agent starts. */
  readonly mergeTarget?: string
  /** The Runner drops a merge an agent would have to settle, and starts none. */
  readonly leavesConflicts?: true
  /** The merged ChangeRequest's change the Runner applies to the checkout, or reverts, before any agent starts. */
  readonly applyChange?: { readonly revision: string; readonly head?: string; readonly revert?: boolean }
  /** The Surfaces the Runner brings up before the agent starts. */
  readonly surfaces?: readonly SurfaceRef[]
  /** The agent's work is finished and held at the attempt's checkpoint, as the forge refused its push: no agent runs again. */
  readonly finishedWork?: true
  /** The Step is handed no steers: they wait for the Run's next agent Step that takes them. */
  readonly steers?: 'leave'
  /** A Judgement's evidence: the brief puts it last, after the Output schema, as untrusted. */
  readonly untrustedEvidence?: string
  /** Dynamic model routing provenance recorded when the Step launched. */
  readonly routing?: StepRoutingProvenance
  /** Experiment arm treatment recorded on matched live attempts. */
  readonly arm?: ChoiceRecordArm
  /** Metadata for an isolated Experiment side attempt (KIT-837). */
  readonly experimentSide?: {
    readonly experimentId: string
    readonly arm: string
    readonly pairElementId: string
    readonly pinnedCommitSha: string
    readonly checkout: 'read' | 'write'
    readonly attemptNumber: number
  }
  /** Resolved work domain for this Step. */
  readonly domain?: WorkDomain
  /** Paths changed by this attempt's boundary, persisted on completion for downstream domain inference. */
  readonly changedPaths?: readonly string[]
  /** State saved while this Step waits for model-stage classification before its first claim. */
  readonly classificationWait?: {
    readonly startedAt: string
    readonly rawPrompt: string
    readonly hasRunOverride?: boolean
    readonly classifiers: readonly {
      readonly classifierId: string
      readonly classifierName: string
      readonly classifierRevision: number
      readonly inputHash?: string
      readonly baseInputHash?: string
      readonly headSha?: string
      readonly usesDiffExcerpt?: boolean
      readonly exampleIds?: readonly string[]
      readonly classificationStepAttemptId?: string
      readonly waitOutcome?: ClassifierWaitOutcome
      readonly arm?: ChoiceRecordArm
    }[]
  }
}

const timestamps = {
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at')
    .defaultNow()
    .$onUpdate(() => sql`now()`)
    .notNull()
}

export const userAgentPreferences = pgTable(
  'user_agent_preferences',
  {
    userId: text('user_id').primaryKey(),
    defaultHarness: text('default_harness'),
    modelPreferencesJson: jsonb('model_preferences_json')
      .$type<readonly AgentModelPreference[]>()
      .default([])
      .notNull(),
    providerAuthRefsJson: jsonb('provider_auth_refs_json').$type<readonly ProviderAuthRef[]>().default([]).notNull(),
    uiJson: jsonb('ui_json').$type<PersistedJsonObject>().default({}).notNull(),
    /** Seconds to hold an undoable Inbox answer before it settles; 0 settles at once. */
    undoWindowSeconds: integer('undo_window_seconds').default(5).notNull(),
    ...timestamps
  },
  table => [
    check(
      'user_agent_preferences_undo_window_check',
      sql`${table.undoWindowSeconds} >= 0 AND ${table.undoWindowSeconds} <= 300`
    )
  ]
)

export const repoBindings = pgTable(
  'repo_bindings',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    /** The owning Team; the Workspace owns it when null. */
    teamId: text('team_id').references(() => teams.id, { onDelete: 'set null' }),
    provider: text('provider').$type<RepoBindingProvider>().notNull(),
    host: text('host').notNull(),
    owner: text('owner').notNull(),
    name: text('name').notNull(),
    repositoryUrl: text('repository_url'),
    pathPrefix: text('path_prefix'),
    defaultTargetBranch: text('default_target_branch').notNull(),
    expectedBranch: text('expected_branch'),
    expectedCommitSha: text('expected_commit_sha'),
    credentialRefsJson: jsonb('credential_refs_json')
      .$type<readonly RepoBindingCredentialRef[]>()
      .default([])
      .notNull(),
    status: text('status').default('active').notNull(),
    webhookJson: jsonb('webhook_json').$type<RepoBindingWebhook>(),
    encryptedWebhookSecretJson: jsonb('encrypted_webhook_secret_json').$type<EncryptedCredentialPayload>(),
    /** When its GitLab last refused to make a Runner's token of each purpose for it; null once it made one. */
    runnerFetchTokenRefusedAt: timestamp('runner_fetch_token_refused_at'),
    runnerPushTokenRefusedAt: timestamp('runner_push_token_refused_at'),
    /** Its Deploy Targets in order, for views and promotion; a Deploy may name any other. */
    deployTargetsJson: jsonb('deploy_targets_json').$type<readonly string[]>().default([]).notNull(),
    /** The ids of the Runners each Deploy Target names, for those that name any; a removed Runner stays named. */
    deployTargetRunnersJson: jsonb('deploy_target_runners_json')
      .$type<Readonly<Record<string, readonly string[]>>>()
      .default({})
      .notNull(),
    /** The platform of the Repository Profile last read at the default target branch's head; null until one is. */
    projectPlatform: text('project_platform').$type<ProjectPlatform>(),
    /** Its `deploy` command needs its Runner's SSH agent, as last read there too. */
    deployNeedsSshAgent: boolean('deploy_needs_ssh_agent').default(false).notNull(),
    /** It blocks subscription logins, as last read there too; null until a Runner that says so reads it. */
    subscriptionsBlocked: boolean('subscriptions_blocked'),
    ...timestamps
  },
  table => [
    index('repo_bindings_workspace_id_idx').on(table.workspaceId),
    index('repo_bindings_team_idx').on(table.teamId),
    uniqueIndex('repo_bindings_workspace_provider_host_owner_name_uidx')
      .on(table.workspaceId, table.provider, table.host, table.owner, table.name)
      .where(sql`${table.status} = 'active'`)
  ]
)

export const teamDeliverySettings = pgTable(
  'team_delivery_settings',
  {
    teamId: text('team_id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    defaultRepoBindingId: text('default_repo_binding_id').references(() => repoBindings.id, { onDelete: 'set null' }),
    standardBranchTemplate: text('standard_branch_template').default('feature/{taskKey}').notNull(),
    epicBranchTemplate: text('epic_branch_template').default('feature/{epicTaskKey}').notNull(),
    isolatedChildBranchTemplate: text('isolated_child_branch_template')
      .default('feature/{epicTaskKey}-{taskKey}')
      .notNull(),
    delivery: text('delivery').$type<'gated' | 'auto'>().default('gated').notNull(),
    /** `TeamDeliverySettings.hoursPerPriorityLevel`; the claim reads `DefaultHoursPerPriorityLevel` for a Team without a row. */
    hoursPerPriorityLevel: integer('hours_per_priority_level').default(1).notNull(),
    agentsStateScope: boolean('agents_state_scope').default(false).notNull(),
    /** When Release runs for the Team; null inherits the Workspace's. */
    releaseTrigger: text('release_trigger').$type<ReleaseTriggerColumn>(),
    /** How long a merge waits at most under this row's `drain`; null waits the default. */
    drainMaxWaitMinutes: integer('drain_max_wait_minutes'),
    /** Where the Team's delivery lands; null inherits the Workspace's. */
    deliveryTarget: text('delivery_target').$type<DeliveryTargetColumn>(),
    revision: integer('revision').default(1).notNull(),
    ...timestamps
  },
  table => [
    index('team_delivery_settings_workspace_idx').on(table.workspaceId, table.teamId),
    foreignKey({
      name: 'team_delivery_settings_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade'),
    check('team_delivery_settings_delivery_check', sql`${table.delivery} IN ('gated', 'auto')`),
    check(
      'team_delivery_settings_hours_per_priority_level_check',
      sql`${table.hoursPerPriorityLevel} BETWEEN 1 AND 168`
    ),
    check('team_delivery_settings_drain_max_wait_check', sql`${table.drainMaxWaitMinutes} BETWEEN 1 AND 10080`),
    check(
      'team_delivery_settings_release_trigger_check',
      sql`${table.releaseTrigger} IN ('merge', 'milestone', 'mission', 'drain', 'manual')`
    ),
    check(
      'team_delivery_settings_delivery_target_check',
      sql`${table.deliveryTarget} IN ('default_branch', 'epic_branch')`
    )
  ]
)

export type DeliveryTargetColumn = 'default_branch' | 'epic_branch'

/** Where delivery lands in a Workspace whose Teams and Projects set no target of their own; the default branch without a row. */
export const workspaceDeliverySettings = pgTable(
  'workspace_delivery_settings',
  {
    workspaceId: text('workspace_id')
      .primaryKey()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    deliveryTarget: text('delivery_target').$type<DeliveryTargetColumn>().notNull(),
    ...timestamps
  },
  table => [
    check(
      'workspace_delivery_settings_delivery_target_check',
      sql`${table.deliveryTarget} IN ('default_branch', 'epic_branch')`
    )
  ]
)

export type ReleaseTriggerColumn = 'merge' | 'milestone' | 'mission' | 'drain' | 'manual'

/** When Release runs in a Workspace whose Teams and Projects set no trigger of their own; on each merge without a row. */
export const workspaceReleaseSettings = pgTable(
  'workspace_release_settings',
  {
    workspaceId: text('workspace_id')
      .primaryKey()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    releaseTrigger: text('release_trigger').$type<ReleaseTriggerColumn>().notNull(),
    /** How long a merge waits at most under this row's `drain`; null waits the default. */
    drainMaxWaitMinutes: integer('drain_max_wait_minutes'),
    ...timestamps
  },
  table => [
    check('workspace_release_settings_drain_max_wait_check', sql`${table.drainMaxWaitMinutes} BETWEEN 1 AND 10080`),
    check(
      'workspace_release_settings_release_trigger_check',
      sql`${table.releaseTrigger} IN ('merge', 'milestone', 'mission', 'drain', 'manual')`
    )
  ]
)

export type AgentFeedbackBugsColumn = 'on' | 'off'

/** An owner's or admin's choice whether the Workspace's agents send Kitman Feedback bugs; unset without a row. */
export const workspaceFeedbackSettings = pgTable(
  'workspace_feedback_settings',
  {
    workspaceId: text('workspace_id')
      .primaryKey()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    agentFeedbackBugs: text('agent_feedback_bugs').$type<AgentFeedbackBugsColumn>().notNull(),
    ...timestamps
  },
  table => [
    check('workspace_feedback_settings_agent_feedback_bugs_check', sql`${table.agentFeedbackBugs} IN ('on', 'off')`)
  ]
)

/** An agent's idea for Kitman, kept in its Workspace until a person who may read its drafting Run sends it as their own. */
export const feedbackDrafts = pgTable(
  'feedback_drafts',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    /** An agent drafts ideas; it prepares bugs, which only a person sends through their Question. */
    kind: text('kind').$type<'idea' | 'bug'>().default('idea').notNull(),
    /** Empty for a bug: an agent never writes a bug's text. */
    text: text('text').notNull(),
    /** A prepared bug's exact payload, as a person's send of it carries it. */
    payload: jsonb('payload').$type<JsonValue>(),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    sentFeedbackId: text('sent_feedback_id'),
    /** A person answered Don't send to its Question. */
    declinedAt: timestamp('declined_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  table => [
    index('feedback_drafts_workspace_idx').on(table.workspaceId, table.createdAt),
    index('feedback_drafts_run_idx').on(table.runId)
  ]
)

/** Kitman Feedback the control plane received, and the Task it filed it as in Kitman's own Workspace. */
export const kitmanFeedback = pgTable(
  'kitman_feedback',
  {
    id: text('id').primaryKey(),
    submissionId: text('submission_id').notNull(),
    kind: text('kind').$type<'bug' | 'idea'>().notNull(),
    payload: jsonb('payload').$type<JsonValue>().notNull(),
    // No reference: Kitman keeps its Feedback when the sending Workspace is deleted. None for one from the public intake.
    senderWorkspaceId: text('sender_workspace_id'),
    /** The intake's sender, as reported and never verified: one per sending Workspace of a self-hosted control plane. */
    senderKey: text('sender_key'),
    senderType: text('sender_type').$type<'person' | 'agent'>().notNull(),
    senderId: text('sender_id').notNull(),
    senderRunId: text('sender_run_id'),
    taskId: text('task_id'),
    status: text('status').$type<'received'>().notNull(),
    /** Published by a triager for every Feedback filed as one Task; senders never see the Task's thread. */
    resolution: text('resolution'),
    fixReleaseTag: text('fix_release_tag'),
    /** Set only on a control plane that forwards its Feedback to the public intake. */
    forwardState: text('forward_state').$type<'pending' | 'forwarded' | 'failed'>(),
    forwardAttempts: integer('forward_attempts').default(0).notNull(),
    forwardAfter: timestamp('forward_after', { withTimezone: true }),
    forwardError: text('forward_error'),
    intakeReceiptId: text('intake_receipt_id'),
    intakeStatusToken: text('intake_status_token'),
    intakeStatus: text('intake_status'),
    intakeStatusVersion: text('intake_status_version'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  table => [
    uniqueIndex('kitman_feedback_submission_id_unique').on(table.submissionId),
    index('kitman_feedback_sender_workspace_idx').on(table.senderWorkspaceId, table.createdAt),
    index('kitman_feedback_task_idx').on(table.taskId),
    index('kitman_feedback_forward_idx').on(table.forwardState, table.forwardAfter),
    check(
      'kitman_feedback_forward_state_check',
      sql`${table.forwardState} IS NULL OR ${table.forwardState} IN ('pending', 'forwarded', 'failed')`
    ),
    check('kitman_feedback_kind_check', sql`${table.kind} IN ('bug', 'idea')`),
    check('kitman_feedback_sender_type_check', sql`${table.senderType} IN ('person', 'agent')`),
    check('kitman_feedback_status_check', sql`${table.status} IN ('received')`)
  ]
)

/**
 * A Task that waits on a Kitman Feedback, or on an idea draft until it is sent, blocking its Mission; fixedAt is set as
 * feedback.fixed is recorded for it.
 */
export const feedbackBlockers = pgTable(
  'feedback_blockers',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    feedbackId: text('feedback_id').references(() => kitmanFeedback.id, { onDelete: 'cascade' }),
    draftId: text('draft_id').references(() => feedbackDrafts.id, { onDelete: 'cascade' }),
    missionId: text('mission_id')
      .notNull()
      .references(() => missions.id, { onDelete: 'cascade' }),
    blockerTaskId: text('blocker_task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    linkedBy: text('linked_by').notNull(),
    fixedAt: timestamp('fixed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  table => [
    uniqueIndex('feedback_blockers_feedback_task_unique').on(table.feedbackId, table.blockerTaskId),
    uniqueIndex('feedback_blockers_draft_task_unique').on(table.draftId, table.blockerTaskId),
    index('feedback_blockers_workspace_idx').on(table.workspaceId),
    index('feedback_blockers_mission_idx').on(table.missionId),
    index('feedback_blockers_task_idx').on(table.blockerTaskId),
    check('feedback_blockers_one_target_check', sql`(${table.feedbackId} IS NULL) <> (${table.draftId} IS NULL)`)
  ]
)

/** The random key a forwarding control plane reports as each Workspace's sender; never derived from the Workspace. */
export const feedbackSenderKeys = pgTable('feedback_sender_keys', {
  // No reference: Feedback still pending when its Workspace is deleted is forwarded under the same key.
  workspaceId: text('workspace_id').primaryKey(),
  senderKey: text('sender_key').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
})

/** The Bug Task Kitman Feedback bugs with one fingerprint fold into now; locked to find or make it. */
export const feedbackFingerprints = pgTable('feedback_fingerprints', {
  fingerprint: text('fingerprint').primaryKey(),
  // No reference: a fingerprint outlives its Task's deletion and gets a new Task.
  currentTaskId: text('current_task_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
})

export type StateCategoryColumn =
  | 'triage'
  | 'backlog'
  | 'unstarted'
  | 'started'
  | 'completed'
  | 'canceled'
  | 'duplicate'

/** A tagged JSON value, such as a Task's origin or why it changed. */
export type TaggedJson = { readonly kind: string; readonly [field: string]: JsonValue }

/** A piece of work in a Team. */
export const tasks = pgTable(
  'tasks',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id')
      .notNull()
      .references(() => taskTeams.teamId, { onDelete: 'cascade' }),
    number: integer('number').notNull(),
    /** The current key, kept beside `task_keys` for list reads. */
    taskKey: text('task_key').notNull(),
    /** The repository the Task's work is in, if it names one. */
    repoBindingId: text('repo_binding_id').references(() => repoBindings.id, { onDelete: 'set null' }),
    title: text('title').notNull(),
    description: text('description'),
    acceptanceCriteriaJson: jsonb('acceptance_criteria_json').$type<readonly string[]>().default([]).notNull(),
    promise: text('promise'),
    outOfScopeJson: jsonb('out_of_scope_json').$type<readonly string[]>().default([]).notNull(),
    /** Literal repository-relative file paths the ticket that filed this Task planned to change. */
    plannedPathsJson: jsonb('planned_paths_json').$type<readonly string[]>().default([]).notNull(),
    /** Primary work domain for dynamic model selection. */
    domain: text('domain').$type<WorkDomain>(),
    typeId: text('type_id')
      .notNull()
      .references(() => taskTypes.id),
    stateId: text('state_id').notNull(),
    stateCategory: text('state_category').$type<StateCategoryColumn>().notNull(),
    /** When the Task entered `stateCategory`; null when no state change recorded it. */
    categorySince: timestamp('category_since'),
    priority: integer('priority').default(0).notNull(),
    assigneeId: text('assignee_id').references(() => users.id, { onDelete: 'set null' }),
    creatorActorType: text('creator_actor_type').$type<'human' | 'agent' | 'system'>().notNull(),
    creatorActorId: text('creator_actor_id').notNull(),
    /** The person who last moved the Task into a pickup state, or whom its mover acted for; owns the Run its release starts. */
    pickupMoverId: text('pickup_mover_id').references(() => users.id, { onDelete: 'set null' }),
    originJson: jsonb('origin_json').$type<TaggedJson>().notNull(),
    parentId: text('parent_id'),
    missionId: text('mission_id').references(() => missions.id, { onDelete: 'set null' }),
    milestoneId: text('milestone_id').references(() => milestones.id, { onDelete: 'set null' }),
    /** The branch the Task's work merges into, over its Milestone's and Project's; null takes theirs. */
    targetBranch: text('target_branch'),
    sortKey: text('sort_key').notNull(),
    startedAt: timestamp('started_at'),
    completedAt: timestamp('completed_at'),
    canceledAt: timestamp('canceled_at'),
    triagedAt: timestamp('triaged_at'),
    triageReason: text('triage_reason').$type<'non_member' | 'event' | 'unattended_run' | 'from_triage'>(),
    snoozedUntil: timestamp('snoozed_until'),
    snoozedBy: text('snoozed_by'),
    revision: integer('revision').default(1).notNull(),
    search: customType<{ data: string }>({ dataType: () => 'tsvector' })('search')
      .notNull()
      .generatedAlwaysAs(
        (): ReturnType<typeof sql> =>
          sql`setweight(to_tsvector('english', ${tasks.title} || ' ' || coalesce(${tasks.promise}, '')), 'A') || setweight(to_tsvector('english', coalesce(${tasks.description}, '')), 'B') || setweight(jsonb_to_tsvector('english', ${tasks.acceptanceCriteriaJson}, '["string"]'::jsonb), 'B')`
      ),
    ...timestamps
  },
  table => [
    // A Team's Task list, latest change first: read backward, in the list's millisecond order.
    index('tasks_team_updated_idx').on(table.teamId, sql`date_trunc('milliseconds', ${table.updatedAt})`, table.id),
    index('tasks_team_category_sort_idx').on(table.teamId, table.stateCategory, table.sortKey),
    // A Team's Tasks by state: its per-state counts, and the Tasks a deleted state moves.
    index('tasks_team_state_idx').on(table.teamId, table.stateId),
    index('tasks_assignee_category_idx').on(table.assigneeId, table.stateCategory),
    // My Tasks' Created tab: a person's Tasks in the Workspace, latest change first.
    index('tasks_workspace_creator_updated_idx').on(
      table.workspaceId,
      table.creatorActorId,
      table.updatedAt.desc().nullsFirst(),
      table.id.desc().nullsFirst()
    ),
    index('tasks_parent_idx').on(table.parentId),
    // The Task picker's title match, ILIKE '%text%', as one bitmap instead of a scan of the Workspace's Tasks.
    index('tasks_title_trgm_idx').using('gin', table.title.asc().op('gin_trgm_ops')),
    // Global search's description match, ILIKE '%text%'.
    index('tasks_description_trgm_idx').using('gin', table.description.asc().op('gin_trgm_ops')),
    // Full-text search for similar() over the Task's title, Promise, description, and acceptance criteria.
    index('tasks_search_idx').using('gin', table.search),
    index('tasks_mission_milestone_idx').on(table.missionId, table.milestoneId),
    index('tasks_type_idx').on(table.typeId),
    index('tasks_triage_idx')
      .on(table.teamId, table.createdAt)
      .where(sql`${table.stateCategory} = 'triage'`),
    // The Tasks a plan Run made from its tickets; only those Tasks are indexed.
    index('tasks_plan_ticket_run_idx')
      .on(sql`(${table.originJson} ->> 'runId')`)
      .where(sql`${table.originJson} ->> 'kind' = 'plan_ticket'`),
    index('tasks_follow_up_idx')
      .on(sql`(${table.originJson} ->> 'sourceTaskId')`, sql`(${table.originJson} ->> 'digest')`)
      .where(sql`${table.originJson} ->> 'kind' = 'follow_up'`),
    uniqueIndex('tasks_team_number_uidx').on(table.teamId, table.number),
    uniqueIndex('tasks_id_workspace_id_uidx').on(table.id, table.workspaceId),
    uniqueIndex('tasks_workspace_task_key_uidx').on(table.workspaceId, table.taskKey),
    uniqueIndex('tasks_id_team_id_uidx').on(table.id, table.teamId),
    check('tasks_number_check', sql`${table.number} > 0`),
    check('tasks_priority_check', sql`${table.priority} BETWEEN 0 AND 4`),
    check(
      'tasks_state_category_check',
      sql`${table.stateCategory} IN ('triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled', 'duplicate')`
    ),
    check('tasks_title_check', sql`char_length(${table.title}) BETWEEN 1 AND 240`),
    check(
      'tasks_triage_reason_check',
      sql`${table.triageReason} IN ('non_member', 'event', 'unattended_run', 'from_triage')`
    ),
    check(
      'tasks_domain_check',
      sql`${table.domain} IN ('frontend', 'design', 'backend', 'devops', 'performance', 'general')`
    ),
    foreignKey({
      name: 'tasks_state_team_fkey',
      columns: [table.stateId, table.teamId],
      foreignColumns: [workflowStates.id, workflowStates.teamId]
    }),
    foreignKey({
      name: 'tasks_parent_fkey',
      columns: [table.parentId],
      foreignColumns: [table.id]
    }).onDelete('set null'),
    foreignKey({
      name: 'tasks_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade')
  ]
)

export type TaskOutcomeColumn = TaskOutcome

/** A Workspace's kind of work: its Tasks' Outcome and the Loop "Start run" starts; one is the default. */
export const taskTypes = pgTable(
  'task_types',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    color: text('color').notNull(),
    outcome: text('outcome').$type<TaskOutcomeColumn>(),
    /** A Loop id, resolved when a Run starts. */
    defaultLoop: text('default_loop'),
    position: integer('position').notNull(),
    isDefault: boolean('is_default').default(false).notNull(),
    ...timestamps
  },
  table => [
    uniqueIndex('task_types_workspace_name_uidx').on(table.workspaceId, sql`lower(${table.name})`),
    uniqueIndex('task_types_workspace_default_uidx')
      .on(table.workspaceId)
      .where(sql`${table.isDefault}`),
    check('task_types_name_check', sql`char_length(${table.name}) BETWEEN 1 AND 60`),
    check(
      'task_types_outcome_check',
      sql`${table.outcome} IN ('feature', 'bug', 'refactor', 'investigation', 'docs', 'migration', 'performance')`
    )
  ]
)

/** What New Task fills in; Tasks copy its fields, so editing or deleting it changes none. */
export const taskTemplates = pgTable(
  'task_templates',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    typeId: text('type_id').references(() => taskTypes.id, { onDelete: 'set null' }),
    /** A Loop id, checked as deployed when the template is saved. */
    loop: text('loop'),
    body: text('body').default('').notNull(),
    acceptanceCriteriaJson: jsonb('acceptance_criteria_json').$type<readonly string[]>().default([]).notNull(),
    labelIdsJson: jsonb('label_ids_json').$type<readonly string[]>().default([]).notNull(),
    ...timestamps
  },
  table => [
    index('task_templates_workspace_idx').on(table.workspaceId),
    check('task_templates_name_check', sql`char_length(${table.name}) BETWEEN 1 AND 80`)
  ]
)

/** A selected Task's Task Type name and Outcome. */
export const taskTypeOfTask = sql<{
  readonly name: string
  readonly outcome: TaskOutcomeColumn | null
}>`(SELECT jsonb_build_object('name', ${taskTypes.name}, 'outcome', ${taskTypes.outcome}) FROM ${taskTypes} WHERE ${taskTypes.id} = ${tasks.typeId})`

/** Cross-Team work toward one deliverable. */
export const missions = pgTable(
  'missions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    leadId: text('lead_id').references(() => users.id, { onDelete: 'set null' }),
    status: text('status').$type<'planned' | 'active' | 'paused' | 'completed' | 'canceled'>().notNull(),
    /** When the Mission entered `status`; null when no change recorded it. */
    statusSince: timestamp('status_since').defaultNow(),
    /** Whether it held no Task, its done-when held, or neither, as a change to its Tasks last left it; null when unknown. */
    workKind: text('work_kind').$type<'empty' | 'open' | 'done'>().default('empty'),
    /** When its work entered `workKind`; null when unknown. */
    workSince: timestamp('work_since').defaultNow(),
    targetDate: date('target_date', { mode: 'string' }),
    visibility: text('visibility').$type<'workspace' | 'private'>().default('workspace').notNull(),
    /** When Release runs for the Project's Tasks; null inherits the Team's. */
    releaseTrigger: text('release_trigger').$type<ReleaseTriggerColumn>(),
    /** How long a merge waits at most under this row's `drain`; null waits the default. */
    drainMaxWaitMinutes: integer('drain_max_wait_minutes'),
    /** Where the Project's Tasks deliver; null inherits the Team's. */
    deliveryTarget: text('delivery_target').$type<DeliveryTargetColumn>(),
    /** The branch the Project's work merges into, in each repository; null merges into the default branch. */
    targetBranch: text('target_branch'),
    /** The full semver version its Releases cut, read by the mission-version Version Scheme; null cuts none. */
    plannedVersion: text('planned_version'),
    visionId: text('vision_id').references((): AnyPgColumn => visions.id, { onDelete: 'set null' }),
    promise: text('promise'),
    /** Explicit Mission scope written back from a person's Decision; when null, readers fall back to the accepted proposal revision. */
    scopeJson: jsonb('scope_json').$type<MissionScope>(),
    gateTaskId: text('gate_task_id').references((): AnyPgColumn => tasks.id, { onDelete: 'set null' }),
    /** The gate Task last recorded ready, so mission.gate_ready is recorded once per transition; null while not ready. */
    gateReadyTaskId: text('gate_ready_task_id'),
    /** The PM Loop Run of a standalone Mission; a Mission in a Vision is driven by its Vision's. */
    pmRunId: text('pm_run_id').references((): AnyPgColumn => runs.id, { onDelete: 'set null' }),
    /** The PM's Child Run driving the Mission now; set and cleared only through claimMissionPm and releaseMissionPm. */
    pmChildRunId: text('pm_child_run_id').references((): AnyPgColumn => runs.id, { onDelete: 'set null' }),
    /** The mission Proposal whose accepted revision holds its scope, rationale and Team. */
    proposalId: text('proposal_id').references((): AnyPgColumn => proposals.id, { onDelete: 'set null' }),
    proposalRevision: integer('proposal_revision'),
    revision: integer('revision').default(1).notNull(),
    ...timestamps
  },
  table => [
    index('missions_workspace_idx').on(table.workspaceId),
    // Partial, so clearing a gate is no key update and waits on no Task's foreign key check.
    uniqueIndex('missions_gate_task_uidx')
      .on(table.gateTaskId)
      .where(sql`${table.gateTaskId} IS NOT NULL`),
    index('missions_vision_idx').on(table.visionId),
    // Partial, as most Missions have no PM: a settling Run looks up what it held by them.
    index('missions_pm_run_idx')
      .on(table.pmRunId)
      .where(sql`${table.pmRunId} IS NOT NULL`),
    index('missions_pm_child_run_idx')
      .on(table.pmChildRunId)
      .where(sql`${table.pmChildRunId} IS NOT NULL`),
    uniqueIndex('missions_proposal_uidx')
      .on(table.proposalId)
      .where(sql`${table.proposalId} IS NOT NULL`),
    check('missions_name_check', sql`char_length(${table.name}) BETWEEN 1 AND 120`),
    check('missions_status_check', sql`${table.status} IN ('planned', 'active', 'paused', 'completed', 'canceled')`),
    check('missions_work_kind_check', sql`${table.workKind} IN ('empty', 'open', 'done')`),
    check('missions_drain_max_wait_check', sql`${table.drainMaxWaitMinutes} BETWEEN 1 AND 10080`),
    check(
      'missions_release_trigger_check',
      sql`${table.releaseTrigger} IN ('merge', 'milestone', 'mission', 'drain', 'manual')`
    ),
    check('missions_delivery_target_check', sql`${table.deliveryTarget} IN ('default_branch', 'epic_branch')`)
  ]
)

/** Who a private Project shows to. */
export const missionMembers = pgTable(
  'mission_members',
  {
    missionId: text('mission_id')
      .notNull()
      .references(() => missions.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  table => [
    primaryKey({ columns: [table.missionId, table.userId] }),
    index('mission_members_user_idx').on(table.userId)
  ]
)

/** A stage of a Project, in position order. */
export const milestones = pgTable(
  'milestones',
  {
    id: text('id').primaryKey(),
    missionId: text('mission_id')
      .notNull()
      .references(() => missions.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    position: integer('position').notNull(),
    targetDate: date('target_date', { mode: 'string' }),
    /** The branch the Milestone's work merges into, made from and delivering to its Project's; null takes the Project's. */
    targetBranch: text('target_branch'),
    ...timestamps
  },
  table => [
    index('milestones_mission_position_idx').on(table.missionId, table.position),
    check('milestones_name_check', sql`char_length(${table.name}) BETWEEN 1 AND 120`)
  ]
)

/** A person's word on how a Project is going; the latest is the Project's health. */
export const missionUpdates = pgTable(
  'mission_updates',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    missionId: text('mission_id')
      .notNull()
      .references(() => missions.id, { onDelete: 'cascade' }),
    authorId: text('author_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    health: text('health').$type<'on_track' | 'at_risk' | 'off_track'>().notNull(),
    note: text('note').notNull(),
    /** Unset while it is a draft, which only its author sees. */
    postedAt: timestamp('posted_at'),
    draftedAt: timestamp('drafted_at'),
    /** The Run that drafted it; its newer draft replaces its unposted one. */
    draftedByRunId: text('drafted_by_run_id').references(() => runs.id, { onDelete: 'set null' }),
    /** The person who drafted it; unset when an agent did. */
    draftedByUserId: text('drafted_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    /** The agent that drafted it; unset when a person did. */
    draftedByAgent: text('drafted_by_agent'),
    approvedByUserId: text('approved_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    /** The drafter's replay key, unique per Mission. */
    draftKey: text('draft_key'),
    /** Who may approve, edit or discard it while it is a draft. */
    addresseeUserId: text('addressee_user_id').references(() => users.id, { onDelete: 'set null' }),
    /** The grant it was posted under, without approval, when the Mission's PM drafted it. */
    autoPostGrantId: text('auto_post_grant_id').references((): AnyPgColumn => missionPmPostGrants.id, {
      onDelete: 'set null'
    }),
    writtenFromJson: jsonb('written_from_json').$type<{
      readonly runs: number
      readonly taskChanges: number
      readonly since?: string
    }>()
  },
  table => [
    index('mission_updates_mission_posted_idx').on(table.missionId, table.postedAt),
    uniqueIndex('mission_updates_draft_key_uidx').on(table.missionId, table.draftKey),
    index('mission_updates_drafted_by_run_idx').on(table.draftedByRunId),
    check(
      'mission_updates_posted_or_drafted_check',
      sql`${table.postedAt} IS NOT NULL OR ${table.draftedAt} IS NOT NULL`
    ),
    index('mission_updates_workspace_idx').on(table.workspaceId),
    check('mission_updates_health_check', sql`${table.health} IN ('on_track', 'at_risk', 'off_track')`),
    check('mission_updates_note_check', sql`char_length(${table.note}) BETWEEN 1 AND 10000`)
  ]
)

/** A goal that groups Projects. */
export const visions = pgTable(
  'visions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    ownerId: text('owner_id').references(() => users.id, { onDelete: 'set null' }),
    status: text('status').$type<'planned' | 'active' | 'paused' | 'completed' | 'canceled'>().notNull(),
    targetDate: date('target_date', { mode: 'string' }),
    visibility: text('visibility').$type<'workspace' | 'private'>().default('workspace').notNull(),
    /** When the Vision first became active; its measures are charted from then. */
    activatedAt: timestamp('activated_at', { withTimezone: true }),
    /** When the Vision last became active; a catalog measure's auto window starts then. */
    lastActivatedAt: timestamp('last_activated_at', { withTimezone: true }),
    /** The PM Loop Run that drives the Vision's Missions. */
    pmRunId: text('pm_run_id').references((): AnyPgColumn => runs.id, { onDelete: 'set null' }),
    /** When its PM last started shaping it; the next shape reads Runs and Builds since then. */
    pmProposedAt: timestamp('pm_proposed_at', { withTimezone: true }),
    revision: integer('revision').default(1).notNull(),
    ...timestamps
  },
  table => [
    index('visions_workspace_idx').on(table.workspaceId),
    index('visions_pm_run_idx')
      .on(table.pmRunId)
      .where(sql`${table.pmRunId} IS NOT NULL`),
    check('visions_name_check', sql`char_length(${table.name}) BETWEEN 1 AND 120`),
    check('visions_status_check', sql`${table.status} IN ('planned', 'active', 'paused', 'completed', 'canceled')`)
  ]
)

/** Every PM Run a Vision or a standalone Mission has had, for its history and spend. */
export const pmRuns = pgTable(
  'pm_runs',
  {
    runId: text('run_id')
      .primaryKey()
      .references(() => runs.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    visionId: text('vision_id').references(() => visions.id, { onDelete: 'set null' }),
    missionId: text('mission_id').references((): AnyPgColumn => missions.id, { onDelete: 'set null' }),
    /** The person who turned it on, and the key their turn on of this subject gave, which a retry finds it by. */
    startedBy: text('started_by').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).defaultNow().notNull(),
    /** When the Run settled; null while it drives. */
    endedAt: timestamp('ended_at', { withTimezone: true })
  },
  table => [
    index('pm_runs_vision_idx').on(table.visionId),
    index('pm_runs_mission_idx').on(table.missionId),
    unique('pm_runs_start_unique')
      .on(table.workspaceId, table.startedBy, table.idempotencyKey, table.visionId, table.missionId)
      .nullsNotDistinct()
  ]
)

/** A person's leave for a Mission's PM to post its Updates without approval; at most one active per Mission. */
export const missionPmPostGrants = pgTable(
  'mission_pm_post_grants',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    missionId: text('mission_id')
      .notNull()
      .references((): AnyPgColumn => missions.id, { onDelete: 'cascade' }),
    grantedByUserId: text('granted_by_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    grantedAt: timestamp('granted_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    /** Null on a revoked grant when Kitman revoked it, as when the Mission's lead changed. */
    revokedByUserId: text('revoked_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    revokedReason: text('revoked_reason')
  },
  table => [
    index('mission_pm_post_grants_mission_idx').on(table.missionId),
    uniqueIndex('mission_pm_post_grants_active_uidx')
      .on(table.missionId)
      .where(sql`${table.revokedAt} IS NULL`)
  ]
)

/** What a person lets a Mission's PM deliver without asking, up to `ceiling`; at most one unrevoked per Mission. */
export const missionDeliveryGrants = pgTable(
  'mission_delivery_grants',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    missionId: text('mission_id')
      .notNull()
      .references((): AnyPgColumn => missions.id, { onDelete: 'cascade' }),
    ceiling: text('ceiling').$type<'merge' | 'tag' | 'deploy'>().notNull(),
    /** The Deploy targets it covers; empty unless `ceiling` is `deploy`. */
    deployTargetsJson: jsonb('deploy_targets_json').$type<readonly string[]>().default([]).notNull(),
    grantedByUserId: text('granted_by_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    grantedAt: timestamp('granted_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    /** Null on a revoked grant when Kitman revoked it, as when the Mission ended. */
    revokedByUserId: text('revoked_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    revokedReason: text('revoked_reason')
  },
  table => [
    index('mission_delivery_grants_mission_idx').on(table.missionId),
    uniqueIndex('mission_delivery_grants_active_uidx')
      .on(table.missionId)
      .where(sql`${table.revokedAt} IS NULL`),
    check('mission_delivery_grants_ceiling_check', sql`${table.ceiling} IN ('merge', 'tag', 'deploy')`),
    check(
      'mission_delivery_grants_deploy_targets_check',
      sql`(${table.ceiling} = 'deploy') = (jsonb_array_length(${table.deployTargetsJson}) > 0)`
    )
  ]
)

/** A merge, tag or deploy a Mission's PM started under its delivery grant, or was refused, and how it ended. */
export const missionDeliveryGrantActs = pgTable(
  'mission_delivery_grant_acts',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    missionId: text('mission_id')
      .notNull()
      .references((): AnyPgColumn => missions.id, { onDelete: 'cascade' }),
    /** The grant that allowed it or fell short of it; null when it was refused with no live grant. */
    grantId: text('grant_id').references(() => missionDeliveryGrants.id, { onDelete: 'set null' }),
    runId: text('run_id').references((): AnyPgColumn => runs.id, { onDelete: 'set null' }),
    stepKey: text('step_key').notNull(),
    act: text('act').$type<'merge' | 'tag' | 'deploy'>().notNull(),
    outcome: text('outcome')
      .$type<
        | 'started'
        | 'merged'
        | 'enqueued'
        | 'evicted'
        | 'tagged'
        | 'deployed'
        | 'published'
        | 'rolled_back'
        | 'failed'
        | 'rollback_failed'
        | 'export_failed'
        | 'timed_out'
        | 'refused'
      >()
      .notNull(),
    repoBindingId: text('repo_binding_id').references((): AnyPgColumn => repoBindings.id, { onDelete: 'set null' }),
    changeRequestId: text('change_request_id'),
    tag: text('tag'),
    deployTarget: text('deploy_target'),
    revision: text('revision'),
    detail: text('detail'),
    actedAt: timestamp('acted_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull()
  },
  table => [
    uniqueIndex('mission_delivery_grant_acts_step_uidx')
      .on(table.runId, table.stepKey, table.act)
      .where(sql`${table.runId} IS NOT NULL`),
    index('mission_delivery_grant_acts_mission_idx').on(
      table.missionId,
      table.actedAt.desc().nullsFirst(),
      table.id.desc().nullsFirst()
    ),
    check('mission_delivery_grant_acts_act_check', sql`${table.act} IN ('merge', 'tag', 'deploy')`),
    check(
      'mission_delivery_grant_acts_outcome_check',
      sql`${table.outcome} IN ('started', 'merged', 'enqueued', 'evicted', 'tagged', 'deployed', 'published', 'rolled_back', 'failed', 'rollback_failed', 'export_failed', 'timed_out', 'refused')`
    )
  ]
)

/** Who a private Vision shows to. */
export const visionMembers = pgTable(
  'vision_members',
  {
    visionId: text('vision_id')
      .notNull()
      .references(() => visions.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
  },
  table => [primaryKey({ columns: [table.visionId, table.userId] }), index('vision_members_user_idx').on(table.userId)]
)

/** A Vision a Project served before it could serve only one; shown only to readers who can see both. */
export const removedVisionLinks = pgTable(
  'removed_vision_links',
  {
    missionId: text('mission_id')
      .notNull()
      .references(() => missions.id, { onDelete: 'cascade' }),
    visionId: text('vision_id')
      .notNull()
      .references(() => visions.id, { onDelete: 'cascade' }),
    linkedAt: timestamp('linked_at', { withTimezone: true }).notNull(),
    removedAt: timestamp('removed_at', { withTimezone: true }).notNull()
  },
  table => [
    primaryKey({ columns: [table.missionId, table.visionId] }),
    index('removed_vision_links_vision_idx').on(table.visionId)
  ]
)

/** A number a Vision tracks toward a target: recorded by people and agents, or by Kitman from its catalog. */
export const visionMeasures = pgTable(
  'vision_measures',
  {
    id: text('id').primaryKey(),
    visionId: text('vision_id')
      .notNull()
      .references(() => visions.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    unit: text('unit').notNull(),
    direction: text('direction').$type<'up' | 'down'>().notNull(),
    target: doublePrecision('target').notNull(),
    baseline: doublePrecision('baseline'),
    source: text('source').notNull(),
    /** A catalog measure's window before each value's time; null counts from when its Vision last became active. */
    windowSeconds: integer('window_seconds'),
    /** The Schedule on which Kitman records a catalog measure; null records when its data or population changes. */
    recordScheduleId: text('record_schedule_id'),
    /** Values recorded so far; the next value's `sequence` is one more, taken under this row's lock. */
    valueCount: integer('value_count').default(0).notNull(),
    ...timestamps
  },
  table => [
    uniqueIndex('vision_measures_vision_name_uidx').on(table.visionId, table.name),
    check('vision_measures_name_check', sql`char_length(${table.name}) BETWEEN 1 AND 120`),
    check('vision_measures_direction_check', sql`${table.direction} IN ('up', 'down')`),
    check('vision_measures_window_check', sql`${table.windowSeconds} > 0`),
    uniqueIndex('vision_measures_record_schedule_uidx').on(table.recordScheduleId),
    check(
      'vision_measures_source_check',
      sql`${table.source} IN ('recorded', 'build_finish_rate', 'task_lead_time', 'open_bugs', 'released_tasks')`
    )
  ]
)

/** A measure's value as at `at`, kept with when and by whom it was recorded. */
export const visionMeasureValues = pgTable(
  'vision_measure_values',
  {
    id: text('id').primaryKey(),
    measureId: text('measure_id')
      .notNull()
      .references(() => visionMeasures.id, { onDelete: 'cascade' }),
    value: doublePrecision('value').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(),
    /** The order values were recorded in, which breaks a tie on `at` and `recorded_at`. */
    sequence: integer('sequence').notNull(),
    recorderType: text('recorder_type').$type<'human' | 'agent' | 'system'>().notNull(),
    recorderId: text('recorder_id').notNull(),
    /**
     * The Missions and Teams a catalog value was computed from, and whether each was private then. The value is shown only
     * while every reader of its Vision can still see each of them.
     */
    sources: jsonb('sources').$type<readonly CatalogValueSource[]>()
  },
  table => [
    index('vision_measure_values_measure_at_idx').on(table.measureId, table.at, table.recordedAt, table.sequence),
    uniqueIndex('vision_measure_values_measure_sequence_uidx').on(table.measureId, table.sequence)
  ]
)

export type CatalogValueSource = { readonly kind: 'mission' | 'team'; readonly id: string; readonly private: boolean }

/** A fact or Schedule fire a catalog measure was recomputed for, whether or not it recorded a value. */
export const visionMeasureTriggers = pgTable(
  'vision_measure_triggers',
  {
    measureId: text('measure_id')
      .notNull()
      .references(() => visionMeasures.id, { onDelete: 'cascade' }),
    triggerKey: text('trigger_key').notNull(),
    handledAt: timestamp('handled_at', { withTimezone: true }).notNull()
  },
  table => [primaryKey({ columns: [table.measureId, table.triggerKey] })]
)

/** A Workspace-wide name and colour any Team's Tasks may carry; names are unique ignoring case. */
export const labels = pgTable(
  'labels',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    color: text('color').notNull(),
    description: text('description'),
    ...timestamps
  },
  table => [
    uniqueIndex('labels_workspace_name_uidx').on(table.workspaceId, sql`lower(${table.name})`),
    check('labels_name_check', sql`char_length(${table.name}) BETWEEN 1 AND 60`)
  ]
)

export const taskLabels = pgTable(
  'task_labels',
  {
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    labelId: text('label_id')
      .notNull()
      .references(() => labels.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [primaryKey({ columns: [table.taskId, table.labelId] }), index('task_labels_label_idx').on(table.labelId)]
)

/** The names of a selected Task's Labels, as a JSON array in name order. */
export const taskLabelNames = sql<
  readonly string[]
>`coalesce((SELECT jsonb_agg(${labels.name} ORDER BY lower(${labels.name})) FROM ${taskLabels} JOIN ${labels} ON ${labels.id} = ${taskLabels.labelId} WHERE ${taskLabels.taskId} = ${tasks.id}), '[]'::jsonb)`

/** Every key a Task has had in its Workspace; one is current. */
export const taskKeys = pgTable(
  'task_keys',
  {
    workspaceId: text('workspace_id').notNull(),
    key: text('key').notNull(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    current: boolean('current').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    primaryKey({ columns: [table.workspaceId, table.key] }),
    index('task_keys_task_idx').on(table.taskId),
    uniqueIndex('task_keys_task_current_uidx')
      .on(table.taskId)
      .where(sql`${table.current}`),
    // The Task picker's key match, ILIKE 'text%', which a btree cannot serve case-insensitively.
    index('task_keys_key_trgm_idx').using('gin', table.key.asc().op('gin_trgm_ops'))
  ]
)

/** Every key and ID of a deleted Task, kept so it reads as deleted, not unknown; a private Team's go with the Team. */
export const deletedTaskKeys = pgTable(
  'deleted_task_keys',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    taskId: text('task_id').notNull(),
    teamId: text('team_id').notNull(),
    deletedAt: timestamp('deleted_at').defaultNow().notNull()
  },
  table => [
    primaryKey({ columns: [table.workspaceId, table.key, table.taskId] }),
    index('deleted_task_keys_task_idx').on(table.taskId),
    index('deleted_task_keys_team_idx').on(table.teamId)
  ]
)

/** A Task's domain events, one typed entry each, in order. */
export const taskHistory = pgTable(
  'task_history',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    sequence: integer('sequence').notNull(),
    event: text('event').notNull(),
    payloadJson: jsonb('payload_json').$type<JsonValue>().notNull(),
    actorType: text('actor_type').$type<'human' | 'agent' | 'system'>().notNull(),
    actorId: text('actor_id').notNull(),
    causeJson: jsonb('cause_json').$type<TaggedJson>().notNull(),
    occurredAt: timestamp('occurred_at').notNull()
  },
  table => [uniqueIndex('task_history_task_sequence_uidx').on(table.taskId, table.sequence)]
)

/** Each milestone a Run, ChangeRequest or Release gave a Task, so it applies once. */
export const appliedTaskMilestones = pgTable(
  'applied_task_milestones',
  {
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    sourceKind: text('source_kind').$type<'run' | 'change_request' | 'release'>().notNull(),
    sourceId: text('source_id').notNull(),
    milestone: text('milestone').notNull(),
    appliedAt: timestamp('applied_at').defaultNow().notNull()
  },
  table => [
    primaryKey({ columns: [table.taskId, table.sourceKind, table.sourceId, table.milestone] }),
    check('applied_task_milestones_source_kind_check', sql`${table.sourceKind} IN ('run', 'change_request', 'release')`)
  ]
)

/** Human participation is independent of an Agent's Loop-step persona. */
export const taskMembers = pgTable(
  'task_members',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').$type<TaskMemberRole>().notNull(),
    capabilitiesJson: jsonb('capabilities_json').$type<readonly TaskMemberCapability[]>().notNull(),
    createdByActorType: text('created_by_actor_type').$type<ActorType>().notNull(),
    createdByActorId: text('created_by_actor_id').notNull(),
    ...timestamps
  },
  table => [
    index('task_members_workspace_user_idx').on(table.workspaceId, table.userId),
    uniqueIndex('task_members_task_user_uidx').on(table.taskId, table.userId),
    foreignKey({
      name: 'task_members_task_workspace_fkey',
      columns: [table.taskId, table.workspaceId],
      foreignColumns: [tasks.id, tasks.workspaceId]
    }).onDelete('cascade'),
    check('task_members_role_check', sql`${table.role} IN ('participant', 'watcher', 'decision_maker')`),
    check(
      'task_members_capabilities_check',
      sql`jsonb_typeof(${table.capabilitiesJson}) = 'array' AND jsonb_array_length(${table.capabilitiesJson}) BETWEEN 1 AND 5`
    )
  ]
)

export const taskRelations = pgTable(
  'task_relations',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    kind: text('kind').$type<'blocks' | 'related' | 'duplicate'>().notNull(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    relatedTaskId: text('related_task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    createdByActorType: text('created_by_actor_type').$type<'human' | 'agent' | 'system'>().notNull(),
    createdByActorId: text('created_by_actor_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull()
  },
  table => [
    index('task_relations_related_task_idx').on(table.relatedTaskId),
    uniqueIndex('task_relations_edge_uidx').on(table.taskId, table.relatedTaskId, table.kind),
    check('task_relations_kind_check', sql`${table.kind} IN ('blocks', 'related', 'duplicate')`),
    check('task_relations_not_self_check', sql`${table.taskId} <> ${table.relatedTaskId}`)
  ]
)

export const integrations = pgTable(
  'integrations',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    provider: text('provider').notNull(),
    connectionKey: text('connection_key').default('default').notNull(),
    status: text('status').default('connected').notNull(),
    encryptedCredentialsJson: jsonb('encrypted_credentials_json').$type<EncryptedCredentialPayload>(),
    settingsJson: jsonb('settings_json').$type<PersistedJsonObject>().default({}).notNull(),
    connectedAt: timestamp('connected_at'),
    disconnectedAt: timestamp('disconnected_at'),
    /** Whether Kitman makes a GitLab connection's Runners their tokens, by the version last read; null until then. */
    makesRunnerTokens: boolean('makes_runner_tokens'),
    /** The people are still to be told that its Runners stop getting the connection's own token. */
    runnerTokenNoticeDue: boolean('runner_token_notice_due').default(false).notNull(),
    /** Until when Runners may still get the connection's own token; null when they never may. */
    runnerTokenGraceEndsAt: timestamp('runner_token_grace_ends_at'),
    ...timestamps
  },
  table => [
    uniqueIndex('integrations_workspace_provider_key_uidx').on(table.workspaceId, table.provider, table.connectionKey)
  ]
)

/** Each fine-grained token Kitman made at a forge for a Runner, until it expired or the forge has revoked it. */
export const forgeTokens = pgTable(
  'forge_tokens',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    connectionId: text('connection_id')
      .notNull()
      .references(() => integrations.id, { onDelete: 'cascade' }),
    repoBindingId: text('repo_binding_id').notNull(),
    runnerId: text('runner_id').notNull(),
    // Only on tokens made before Kitman shared them between a Runner's Work Units; nothing writes these two now.
    workUnitId: text('work_unit_id'),
    leaseId: text('lease_id'),
    /** `any` covers each purpose, for a Runner that does not say which. */
    purpose: text('purpose').$type<ForgeAccessPurpose | 'any'>().notNull(),
    /** The forge's id for it, which it is revoked by. */
    externalId: text('external_id').notNull(),
    encryptedTokenJson: jsonb('encrypted_token_json').$type<EncryptedCredentialPayload>().notNull(),
    expiresAt: timestamp('expires_at').notNull(),
    /** When the forge refused to check it or Kitman last failed to revoke it; once set, it is never given out again. */
    revokeTriedAt: timestamp('revoke_tried_at'),
    createdAt: timestamp('created_at').notNull()
  },
  table => [
    index('forge_tokens_work_unit_idx').on(table.workUnitId),
    index('forge_tokens_runner_idx').on(table.runnerId, table.repoBindingId)
  ]
)

export const auditEvents = pgTable(
  'audit_events',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    actorType: text('actor_type').notNull(),
    actorId: text('actor_id').notNull(),
    delegatedByUserId: text('delegated_by_user_id'),
    action: text('action').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    metadataJson: jsonb('metadata_json').$type<PersistedJsonObject>().default({}).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    index('audit_events_workspace_id_created_at_idx').on(table.workspaceId, table.createdAt),
    // An entity's history newest first, as the Task page reads it; without the time, a busy Workspace's index was walked back to it.
    index('audit_events_entity_created_idx').on(table.entityType, table.entityId, table.createdAt, table.id)
  ]
)

/** A person's Notification about a subject; one per recipient, subject, kind and cause. */
export const notifications = pgTable(
  'notifications',
  {
    id: text('id').primaryKey(),
    recipientUserId: text('recipient_user_id').notNull(),
    workspaceId: text('workspace_id').notNull(),
    kind: text('kind').$type<NotificationKind>().notNull(),
    subjectKind: text('subject_kind')
      .$type<
        | 'task'
        | 'run'
        | 'proposal'
        | 'memory'
        | 'mcp_approval'
        | 'mission_update'
        | 'runner'
        | 'mission'
        | 'forge_connection'
        | 'agent_rule'
      >()
      .notNull(),
    subjectId: text('subject_id').notNull(),
    actorId: text('actor_id'),
    cause: text('cause').notNull(),
    payloadJson: jsonb('payload_json').$type<NotificationPayload>().notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    readAt: timestamp('read_at'),
    doneAt: timestamp('done_at'),
    snoozedUntil: timestamp('snoozed_until'),
    resolvedAt: timestamp('resolved_at')
  },
  table => [
    uniqueIndex('notifications_cause_uidx').on(
      table.recipientUserId,
      table.subjectKind,
      table.subjectId,
      table.kind,
      table.cause
    ),
    // Every read is of a recipient's unresolved notifications; resolved ones only accumulate.
    index('notifications_unresolved_recipient_idx')
      .on(table.recipientUserId, table.workspaceId, table.createdAt, table.id)
      .where(sql`${table.resolvedAt} IS NULL`),
    index('notifications_subject_idx').on(table.subjectKind, table.subjectId),
    // The pickup retry reads the open Start Notifications every minute.
    index('notifications_open_start_blocked_idx')
      .on(table.subjectId)
      .where(sql`${table.kind} = 'start_blocked' AND ${table.resolvedAt} IS NULL`)
  ]
)

/** A device a person gets push notifications on: a browser's Web Push subscription. */
export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    endpoint: text('endpoint').notNull(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    label: text('label').notNull(),
    enabled: boolean('enabled').default(true).notNull(),
    decisions: boolean('decisions').default(true).notNull(),
    events: text('events').$type<PushEvent>().array().notNull(),
    lastPushedAt: timestamp('last_pushed_at'),
    ...timestamps
  },
  table => [
    uniqueIndex('push_subscriptions_endpoint_uidx').on(table.endpoint),
    index('push_subscriptions_user_idx').on(table.userId)
  ]
)

/** A decision queued to push to one device; deduped per (device, decision). */
export const decisionPushOutbox = pgTable(
  'decision_push_outbox',
  {
    deviceId: text('device_id')
      .notNull()
      .references(() => pushSubscriptions.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    recipientUserId: text('recipient_user_id').notNull(),
    decisionRef: text('decision_ref').$type<DecisionRef['ref']>().notNull(),
    decisionId: text('decision_id').notNull(),
    dueAt: timestamp('due_at').defaultNow().notNull(),
    sentAt: timestamp('sent_at'),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    primaryKey({ columns: [table.deviceId, table.decisionRef, table.decisionId] }),
    index('decision_push_outbox_due_idx')
      .on(table.dueAt)
      .where(sql`${table.sentAt} IS NULL`),
    index('decision_push_outbox_decision_idx').on(table.decisionRef, table.decisionId)
  ]
)

/** A Notification still to push to its recipient's devices; written only while they have a device on. */
export const pushOutbox = pgTable(
  'push_outbox',
  {
    notificationId: text('notification_id')
      .primaryKey()
      .references(() => notifications.id, { onDelete: 'cascade' }),
    recipientUserId: text('recipient_user_id').notNull(),
    kind: text('kind').$type<NotificationKind>().notNull(),
    subjectKind: text('subject_kind').notNull(),
    subjectId: text('subject_id').notNull(),
    dueAt: timestamp('due_at').notNull(),
    sentAt: timestamp('sent_at'),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    index('push_outbox_due_idx')
      .on(table.dueAt)
      .where(sql`${table.sentAt} IS NULL`),
    // When a recipient last heard about a subject, for batching.
    index('push_outbox_sent_idx').on(
      table.recipientUserId,
      table.subjectKind,
      table.subjectId,
      table.kind,
      table.sentAt
    )
  ]
)

/** The advisory lock every writer of `live_events` holds until commit, so cursors commit in order. */
export const liveEventsCommitLock = 'kitman.live_events.commit_order'

/** The channel a committed live event's id is announced on, for every API instance to deliver it. */
export const liveEventFanoutChannel = 'kitman_live_event_fanout'

export const liveEvents = pgTable(
  'live_events',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id'),
    taskId: text('task_id'),
    sessionId: text('session_id'),
    stepAttemptId: text('step_attempt_id'),
    agentIdentityId: text('agent_identity_id'),
    memoryId: text('memory_id'),
    contextPackId: text('context_pack_id'),
    /** Set on a person's own events, which only their `user` scope delivers. */
    recipientUserId: text('recipient_user_id'),
    /** Set on a decision's own events, which only its `decision` scope delivers. */
    decisionRef: text('decision_ref').$type<DecisionRef['ref']>(),
    decisionId: text('decision_id'),
    type: text('type').notNull(),
    source: text('source').notNull(),
    subject: text('subject'),
    dataJson: jsonb('data_json').$type<PersistedJsonObject>().default({}).notNull(),
    invalidationKeys: jsonb('invalidation_keys').$type<readonly string[]>(),
    actorType: text('actor_type'),
    actorId: text('actor_id'),
    commitPosition: bigint('commit_position', { mode: 'bigint' })
      .default(sql`nextval('live_events_commit_position_seq')`)
      .notNull(),
    committedAt: timestamp('committed_at')
      .default(sql`clock_timestamp()`)
      .notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    uniqueIndex('live_events_commit_position_uidx').on(table.commitPosition),
    index('live_events_workspace_commit_position_idx').on(table.workspaceId, table.commitPosition),
    index('live_events_workspace_created_idx').on(table.workspaceId, table.createdAt, table.id),
    // Scope lookups are by equality, so an event without the column has no entry to keep up on every append.
    index('live_events_team_created_idx')
      .on(table.teamId, table.createdAt, table.id)
      .where(sql`${table.teamId} IS NOT NULL`),
    index('live_events_session_created_idx')
      .on(table.sessionId, table.createdAt, table.id)
      .where(sql`${table.sessionId} IS NOT NULL`),
    index('live_events_recipient_created_idx')
      .on(table.recipientUserId, table.createdAt, table.id)
      .where(sql`${table.recipientUserId} IS NOT NULL`),
    index('live_events_decision_created_idx')
      .on(table.decisionId, table.createdAt, table.id)
      .where(sql`${table.decisionId} IS NOT NULL`)
  ]
)

export const runners = pgTable(
  'runners',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    agentIdentityId: text('agent_identity_id')
      .notNull()
      .references(() => betterAuthAgents.id, { onDelete: 'cascade' }),
    scopeKind: text('scope_kind').default('workspace').notNull(),
    scopeTeamId: text('scope_team_id'),
    ownerUserId: text('owner_user_id').references(() => users.id, { onDelete: 'restrict' }),
    teamAccessMode: text('team_access_mode'),
    credentialHostId: text('credential_host_id').references(() => agentHosts.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    /** What it was registered for; null takes any work. */
    role: text('role').$type<RunnerRole>(),
    status: text('status').default('active').notNull(),
    problemsJson: jsonb('problems_json').$type<readonly RunnerProblem[]>().default([]).notNull(),
    capabilitiesJson: jsonb('capabilities_json').$type<RunnerCapabilities>().notNull(),
    /** The owner's default Harness, used while the Runner offers it. */
    preferredHarness: text('preferred_harness'),
    labels: jsonb('labels_json').$type<readonly string[]>().default([]).notNull(),
    reportedVersion: text('reported_version'),
    inContainer: boolean('in_container').default(false).notNull(),
    automaticUpdates: boolean('automatic_updates').default(true).notNull(),
    /** Only the settings someone set or the Runner adopted from its environment variables; the rest are defaults. */
    settingsJson: jsonb('settings_json').$type<RunnerSettingsUpdate>(),
    appliedSettingsJson: jsonb('applied_settings_json').$type<StoredRunnerAppliedSettings>(),
    /** Its drain for an update, as its last heartbeat reported it; null while it takes work. */
    updateDrainJson: jsonb('update_drain_json').$type<RunnerUpdateDrainReport>(),
    /** The update of its Engine or Egress that waits for its Environments, as its last heartbeat reported it. */
    servicesUpdateJson: jsonb('services_update_json').$type<RunnerServicesUpdateReport>(),
    lastHeartbeatAt: timestamp('last_heartbeat_at'),
    /** The heartbeat that last brought it online; null until one does, as Kitman then cannot tell. */
    onlineSince: timestamp('online_since'),
    problemResolvedAt: timestamp('problem_resolved_at'),
    /** When one of its Problems other than host pressure was last resolved. */
    personFixableProblemResolvedAt: timestamp('person_fixable_problem_resolved_at'),
    createdByUserId: text('created_by_user_id'),
    /** When its Team access or owner last changed. */
    reachChangedAt: timestamp('reach_changed_at'),
    /** When Kitman provisioned the identity's credential for this Runner, which gives it the Runner's authority. */
    credentialProvisionedAt: timestamp('credential_provisioned_at'),
    ...timestamps
  },
  table => [
    index('runners_agent_identity_id_idx').on(table.agentIdentityId),
    uniqueIndex('runners_provisioned_agent_identity_uidx')
      .on(table.agentIdentityId)
      .where(sql`${table.credentialProvisionedAt} IS NOT NULL`),
    uniqueIndex('runners_id_workspace_id_uidx').on(table.id, table.workspaceId),
    index('runners_credential_host_id_idx').on(table.credentialHostId),
    index('runners_scope_idx').on(table.workspaceId, table.scopeKind, table.scopeTeamId, table.ownerUserId),
    check(
      'runners_scope_shape_check',
      sql`(
        (${table.scopeKind} = 'workspace' AND ${table.scopeTeamId} IS NULL AND ${table.ownerUserId} IS NULL AND ${table.teamAccessMode} IN ('all', 'selected')) OR
        (${table.scopeKind} = 'team' AND ${table.scopeTeamId} IS NOT NULL AND ${table.ownerUserId} IS NULL AND ${table.teamAccessMode} IS NULL) OR
        (${table.scopeKind} = 'personal' AND ${table.scopeTeamId} IS NULL AND ${table.ownerUserId} IS NOT NULL AND ${table.teamAccessMode} IS NOT NULL AND ${table.teamAccessMode} IN ('all', 'selected'))
      )`
    ),
    check('runners_role_check', sql`${table.role} IN ('deploy')`),
    foreignKey({
      name: 'runners_scope_team_workspace_fkey',
      columns: [table.scopeTeamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    })
  ]
)

/** A Pairing Code: only its hash is kept, and it is spent once (ADR-0065). */
export const pairingCodes = pgTable(
  'pairing_codes',
  {
    id: text('id').primaryKey(),
    codeHash: text('code_hash').notNull(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** The Runner the code pairs; none signs its person in. */
    target: jsonb('target').$type<PairingTarget>(),
    expiresAt: timestamp('expires_at').notNull(),
    redeemedAt: timestamp('redeemed_at'),
    progressJson: jsonb('progress_json').$type<PairingProgress>(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    uniqueIndex('pairing_codes_code_hash_uidx').on(table.codeHash),
    index('pairing_codes_workspace_user_idx').on(table.workspaceId, table.userId)
  ]
)

/**
 * Stable onboarding pointer. Names and slugs are intentionally not used as
 * identity keys because people can edit them after initial setup.
 */
export const personalAgentIdentityDefaults = pgTable(
  'personal_agent_identity_defaults',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    purpose: text('purpose').notNull(),
    agentIdentityId: text('agent_identity_id').notNull(),
    ...timestamps
  },
  table => [
    uniqueIndex('personal_agent_identity_defaults_workspace_user_purpose_uidx').on(
      table.workspaceId,
      table.userId,
      table.purpose
    ),
    index('personal_agent_identity_defaults_agent_identity_idx').on(table.agentIdentityId),
    foreignKey({
      name: 'personal_agent_identity_defaults_agent_identity_fkey',
      columns: [table.agentIdentityId],
      foreignColumns: [betterAuthAgents.id]
    }).onDelete('restrict')
  ]
)

export const runnerTeamGrants = pgTable(
  'runner_team_grants',
  {
    id: text('id').primaryKey(),
    runnerId: text('runner_id').notNull(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').notNull(),
    createdByUserId: text('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    ...timestamps
  },
  table => [
    uniqueIndex('runner_team_grants_runner_team_uidx').on(table.runnerId, table.teamId),
    index('runner_team_grants_workspace_team_idx').on(table.workspaceId, table.teamId),
    foreignKey({
      name: 'runner_team_grants_runner_workspace_fkey',
      columns: [table.runnerId, table.workspaceId],
      foreignColumns: [runners.id, runners.workspaceId]
    }).onDelete('cascade'),
    foreignKey({
      name: 'runner_team_grants_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade')
  ]
)

/** Another Workspace a personal Runner's owner attached it to; it serves only while the owner is a member there. */
export const runnerWorkspaceAttachments = pgTable(
  'runner_workspace_attachments',
  {
    runnerId: text('runner_id')
      .notNull()
      .references(() => runners.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    attachedByUserId: text('attached_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    primaryKey({ columns: [table.runnerId, table.workspaceId] }),
    index('runner_workspace_attachments_workspace_idx').on(table.workspaceId)
  ]
)

export const runnerReplicas = pgTable(
  'runner_replicas',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    runnerId: text('runner_id').notNull(),
    name: text('name').notNull(),
    status: text('status').default('active').notNull(),
    healthStatus: text('health_status').default('unknown').notNull(),
    drainState: text('drain_state').default('accepting').notNull(),
    capacityJson: jsonb('capacity_json').$type<RunnerCapabilities['resourceLimits']>().default({}).notNull(),
    cacheHintsJson: jsonb('cache_hints_json').$type<readonly RunnerReplicaCacheHint[]>().default([]).notNull(),
    placementJson: jsonb('placement_json').$type<RunnerReplicaPlacement | null>().default(null),
    telemetryJson: jsonb('telemetry_json').$type<RunnerReplicaTelemetry>().default({}).notNull(),
    /** What the next claim of one of its io slots takes first, after shipping work. */
    claimTurn: text('claim_turn').$type<ClaimTurn>().default('overdue').notNull(),
    /** As `claimTurn`, for its compute slots: each pool's claims take turns of their own. */
    computeClaimTurn: text('compute_claim_turn').$type<ClaimTurn>().default('overdue').notNull(),
    lastHeartbeatAt: timestamp('last_heartbeat_at'),
    /** The heartbeat that last made it live; null until one does, as Kitman then cannot tell. */
    liveSince: timestamp('live_since'),
    /** When a write, such as a stop, ended its liveness; one that only falls silent has none. */
    liveEndedAt: timestamp('live_ended_at'),
    /** When the stretch before the one `liveSince` began ended, at the latest; when that one began is not kept. */
    liveBeforeUntil: timestamp('live_before_until'),
    ...timestamps
  },
  table => [
    index('runner_replicas_workspace_id_idx').on(table.workspaceId),
    uniqueIndex('runner_replicas_id_workspace_uidx').on(table.id, table.workspaceId),
    uniqueIndex('runner_replicas_runner_name_uidx').on(table.runnerId, table.name),
    foreignKey({
      name: 'runner_replicas_runner_workspace_fkey',
      columns: [table.runnerId, table.workspaceId],
      foreignColumns: [runners.id, runners.workspaceId]
    }).onDelete('cascade')
  ]
)

/** Embedders each RunnerReplica last reported; replaced on each heartbeat that carries `capabilities.embedders`. */
export const runnerEmbedderReports = pgTable(
  'runner_embedder_reports',
  {
    id: text('id').primaryKey(),
    replicaId: text('replica_id')
      .notNull()
      .references(() => runnerReplicas.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    spaceKey: text('space_key').notNull(),
    model: text('model').notNull(),
    revision: text('revision').notNull(),
    dimensions: integer('dimensions').notNull(),
    maxInputs: integer('max_inputs').notNull(),
    routeKind: text('route_kind').$type<RunnerEmbedderRoute['kind']>().notNull(),
    routeHost: text('route_host').notNull(),
    status: text('status').$type<RunnerEmbedderStatus>().notNull(),
    reason: text('reason'),
    reportedAt: timestamp('reported_at').notNull()
  },
  table => [
    index('runner_embedder_reports_replica_id_idx').on(table.replicaId),
    index('runner_embedder_reports_workspace_id_idx').on(table.workspaceId),
    index('runner_embedder_reports_space_key_idx').on(table.spaceKey)
  ]
)

/**
 * Catalogue of valid Embedder spaces any Runner attached to a Workspace has reported.
 * Kept while the Runner is offline; dropped when the last attached Runner that reported it is removed or detached.
 */
export const workspaceEmbedderSpaces = pgTable(
  'workspace_embedder_spaces',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    spaceKey: text('space_key').notNull(),
    model: text('model').notNull(),
    revision: text('revision').notNull(),
    dimensions: integer('dimensions').notNull(),
    firstSeenAt: timestamp('first_seen_at').notNull(),
    lastSeenAt: timestamp('last_seen_at').notNull()
  },
  table => [primaryKey({ columns: [table.workspaceId, table.spaceKey] })]
)

/**
 * One Embedder instance selected for a Workspace's vector space.
 * State transitions (`backfilling | active | retired`) are driven by activation; this table records rows and state.
 */
export const embedders = pgTable(
  'embedders',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    spaceKey: text('space_key').notNull(),
    model: text('model').notNull(),
    revision: text('revision').notNull(),
    dimensions: integer('dimensions').notNull(),
    state: text('state').$type<EmbedderState>().notNull(),
    createdBy: text('created_by').notNull(),
    ...timestamps
  },
  table => [
    index('embedders_workspace_id_idx').on(table.workspaceId),
    index('embedders_workspace_space_key_idx').on(table.workspaceId, table.spaceKey),
    check('embedders_state_check', sql`${table.state} IN ('backfilling', 'active', 'retired')`),
    check('embedders_dimensions_check', sql`${table.dimensions} BETWEEN 1 AND 4000`)
  ]
)

/**
 * The Embedder currently selected by a Workspace. No row or a null `embedder_id` means `none`.
 */
export const workspaceEmbedderSelection = pgTable('workspace_embedder_selection', {
  workspaceId: text('workspace_id')
    .primaryKey()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  embedderId: text('embedder_id').references(() => embedders.id, { onDelete: 'set null' }),
  savedBy: text('saved_by').notNull(),
  savedAt: timestamp('saved_at').notNull()
})

/** A (harness, model) a Runner cannot run until `until`; `model` is `''` for the Harness's own. */
export const runnerHarnessHolds = pgTable(
  'runner_harness_holds',
  {
    runnerId: text('runner_id').notNull(),
    workspaceId: text('workspace_id').notNull(),
    harness: text('harness').notNull(),
    model: text('model').notNull(),
    /** Which way in is held; null holds both, as holds from before this or without a known way in do. */
    wayIn: text('way_in').$type<HarnessWayIn>(),
    reason: text('reason').$type<HarnessHoldReason>().notNull(),
    until: timestamp('until').notNull(),
    /** The quota reset its provider reported, which neither a default nor another reason's end stands in for. */
    quotaResetsAt: timestamp('quota_resets_at'),
    ...timestamps
  },
  table => [
    primaryKey({ columns: [table.runnerId, table.harness, table.model] }),
    index('runner_harness_holds_until_idx').on(table.until),
    foreignKey({
      name: 'runner_harness_holds_runner_workspace_fkey',
      columns: [table.runnerId, table.workspaceId],
      foreignColumns: [runners.id, runners.workspaceId]
    }).onDelete('cascade')
  ]
)

/**
 * The latest rate-limit usage reading a Runner observed for a (harness, model, way_in).
 * Keeps only shares, window durations, and reset/read timestamps — never anything of a login.
 */
export const runnerHarnessUsage = pgTable(
  'runner_harness_usage',
  {
    runnerId: text('runner_id').notNull(),
    workspaceId: text('workspace_id').notNull(),
    harness: text('harness').notNull(),
    /** Empty for the Harness's own default model. */
    model: text('model').notNull(),
    wayIn: text('way_in').$type<HarnessWayIn>().notNull(),
    windowsJson: jsonb('windows_json').$type<readonly HarnessUsageWindow[]>().notNull(),
    /** When the Harness reported these windows. */
    readAt: timestamp('read_at').notNull(),
    ...timestamps
  },
  table => [
    primaryKey({ columns: [table.runnerId, table.harness, table.model, table.wayIn] }),
    foreignKey({
      name: 'runner_harness_usage_runner_workspace_fkey',
      columns: [table.runnerId, table.workspaceId],
      foreignColumns: [runners.id, runners.workspaceId]
    }).onDelete('cascade')
  ]
)

/** That a personal Runner's machine keeps its owner's subscription login, which never reaches Kitman itself. */
export const runnerLogins = pgTable(
  'runner_logins',
  {
    runnerId: text('runner_id')
      .notNull()
      .references(() => runners.id, { onDelete: 'cascade' }),
    harness: text('harness').$type<RunnerLoginHarness>().notNull(),
    kind: text('kind').$type<RunnerLoginKind>().notNull(),
    /** When the owner accepted what it risks. */
    acceptedAt: timestamp('accepted_at').notNull()
  },
  table => [primaryKey({ columns: [table.runnerId, table.harness] })]
)

/** Each lease a Runner lost: a Step's attempt or a verification it stopped responding in. */
export const runnerLosses = pgTable(
  'runner_losses',
  {
    id: text('id').primaryKey(),
    runnerId: text('runner_id').notNull(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    /** The Step's deferred, the same for each of its attempts. */
    deferredName: text('deferred_name').notNull(),
    workUnitId: text('work_unit_id').notNull(),
    lostAt: timestamp('lost_at').notNull()
  },
  table => [
    index('runner_losses_runner_idx').on(table.runnerId, table.lostAt),
    index('runner_losses_step_idx').on(table.runId, table.deferredName)
  ]
)

/** How each Environment of a Runner ended. */
export const runnerEnvironments = pgTable(
  'runner_environments',
  {
    runnerId: text('runner_id')
      .notNull()
      .references(() => runners.id, { onDelete: 'cascade' }),
    environment: text('environment').notNull(),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    /** No reference: a Work Unit is deleted 14 days after it settles, and the count needs its Environments for longer. */
    workUnitId: text('work_unit_id').notNull(),
    /** The SandboxBackend it ran in. */
    backend: text('backend').$type<ReportedEnvironmentEnd['backend']>().notNull(),
    /** Why its work lost it; null for one that was not lost. */
    loss: text('loss').$type<EnvironmentLoss>(),
    reportedAt: timestamp('reported_at').notNull()
  },
  table => [
    primaryKey({ columns: [table.runnerId, table.environment] }),
    index('runner_environments_runner_run_idx').on(table.runnerId, table.runId),
    index('runner_environments_run_idx').on(table.runId)
  ]
)

/** Each Environment a Runner made without a claim, by the id it gave it, and when it came to each state it reported. */
export const runnerUnclaimedEnvironments = pgTable(
  'runner_unclaimed_environments',
  {
    runnerId: text('runner_id')
      .notNull()
      .references(() => runners.id, { onDelete: 'cascade' }),
    id: text('id').notNull(),
    kind: text('kind').$type<UnclaimedEnvironmentKind>().notNull(),
    repoBindingId: text('repo_binding_id')
      .notNull()
      .references(() => repoBindings.id, { onDelete: 'cascade' }),
    /** No reference: it outlives its Work Unit. */
    workUnitId: text('work_unit_id'),
    /** The one `runner_sizes` names, once it started. */
    environment: text('environment'),
    wantedAt: timestamp('wanted_at'),
    startedAt: timestamp('started_at'),
    endedAt: timestamp('ended_at')
  },
  table => [
    primaryKey({ columns: [table.runnerId, table.id] }),
    index('runner_unclaimed_environments_repo_binding_idx').on(table.repoBindingId)
  ]
)

/** What each piece of work used in an Environment, by the id its Runner gave the size. */
export const runnerSizes = pgTable(
  'runner_sizes',
  {
    runnerId: text('runner_id')
      .notNull()
      .references(() => runners.id, { onDelete: 'cascade' }),
    id: text('id').notNull(),
    /** Null for work without a repository. */
    repoBindingId: text('repo_binding_id').references(() => repoBindings.id, { onDelete: 'cascade' }),
    /** No reference: a size outlives its Work Unit. */
    workUnitId: text('work_unit_id'),
    environment: text('environment').notNull(),
    kind: text('kind').$type<SizedWork['kind']>().notNull(),
    /** The check's name, for a check alone. */
    checkName: text('check_name'),
    peakMemoryMib: doublePrecision('peak_memory_mib').notNull(),
    cpuMillis: doublePrecision('cpu_millis').notNull(),
    durationMillis: doublePrecision('duration_millis').notNull(),
    partial: boolean('partial').notNull(),
    /** The memory its Environment had, when the work ran out of it. */
    outOfMemoryMib: doublePrecision('out_of_memory_mib'),
    endedAt: timestamp('ended_at').notNull()
  },
  table => [
    primaryKey({ columns: [table.runnerId, table.id] }),
    index('runner_sizes_key_idx').on(
      table.runnerId,
      table.repoBindingId,
      table.kind,
      table.checkName,
      table.endedAt,
      table.id
    ),
    index('runner_sizes_repo_binding_idx').on(table.repoBindingId),
    index('runner_sizes_ended_idx').on(table.endedAt),
    check('runner_sizes_check_name', sql`(${table.kind} = 'check') = (${table.checkName} IS NOT NULL)`)
  ]
)

/**
 * What `auto` (`roomPlan`) would have done for each Work Unit and unclaimed Environment on a Runner whose agents and
 * checks both run in `vm`, compared against when the set numbers started it. Kept for 30 days.
 */
export const runnerRoomEntries = pgTable(
  'runner_room_entries',
  {
    runnerId: text('runner_id')
      .notNull()
      .references(() => runners.id, { onDelete: 'cascade' }),
    /** `wu:<workUnitId>` or `unclaimed:<unclaimedId>`. */
    entryKey: text('entry_key').notNull(),
    /** No reference: outlives settled Work Units (14-day retention vs 30-day room comparison retention). */
    workUnitId: text('work_unit_id'),
    unclaimedId: text('unclaimed_id'),
    /** No reference: kept even if a Run is removed or invisible to a reader. */
    runId: text('run_id'),
    repoBindingId: text('repo_binding_id').references(() => repoBindings.id, { onDelete: 'cascade' }),
    step: text('step'),
    kind: text('kind').$type<RunnerRoomItemKind>().notNull(),
    backend: text('backend').$type<RoomBackend>().notNull(),
    expectedMemoryMib: doublePrecision('expected_memory_mib').notNull(),
    mayUseMemoryMib: doublePrecision('may_use_memory_mib'),
    autoStartedAt: timestamp('auto_started_at'),
    waitedFor: text('waited_for').$type<RoomReason>(),
    startedAt: timestamp('started_at'),
    /** Set when the set numbers started it and `auto` would have held it. */
    heldReason: text('held_reason').$type<RoomReason>(),
    firstSeenAt: timestamp('first_seen_at').notNull(),
    lastSeenAt: timestamp('last_seen_at').notNull()
  },
  table => [
    primaryKey({ columns: [table.runnerId, table.entryKey] }),
    index('runner_room_entries_runner_last_seen_idx').on(table.runnerId, table.lastSeenAt),
    index('runner_room_entries_runner_work_unit_idx').on(table.runnerId, table.workUnitId),
    index('runner_room_entries_last_seen_idx').on(table.lastSeenAt)
  ]
)

/**
 * Expected and real peak memory per Environment (or non-`vm` Work Unit execution) on a Runner whose agents and checks
 * both run in `vm`. Kept for 30 days.
 */
export const runnerRoomEnvironments = pgTable(
  'runner_room_environments',
  {
    runnerId: text('runner_id')
      .notNull()
      .references(() => runners.id, { onDelete: 'cascade' }),
    /** `wu:<workUnitId>`, `unclaimed:<unclaimedId>`, or `env:<environment>` for a retry's Environment. */
    envKey: text('env_key').notNull(),
    workUnitId: text('work_unit_id'),
    unclaimedId: text('unclaimed_id'),
    /** The Engine's Environment id once known from `runner_unclaimed_environments` or `runner_sizes`. */
    environment: text('environment'),
    kind: text('kind').$type<RunnerRoomItemKind>().notNull(),
    backend: text('backend').$type<RoomBackend>().notNull(),
    expectedMemoryMib: doublePrecision('expected_memory_mib').notNull(),
    peakMemoryMib: doublePrecision('peak_memory_mib'),
    mayUseMemoryMib: doublePrecision('may_use_memory_mib'),
    startedAt: timestamp('started_at').notNull(),
    endedAt: timestamp('ended_at')
  },
  table => [
    primaryKey({ columns: [table.runnerId, table.envKey] }),
    index('runner_room_environments_runner_started_idx').on(table.runnerId, table.startedAt),
    index('runner_room_environments_runner_env_idx').on(table.runnerId, table.environment),
    index('runner_room_environments_runner_work_unit_idx').on(table.runnerId, table.workUnitId),
    index('runner_room_environments_started_idx').on(table.startedAt)
  ]
)

/** Highest concurrent expected and real peak memory sums recorded per Runner beside what it might use. */
export const runnerRoomPeaks = pgTable('runner_room_peaks', {
  runnerId: text('runner_id')
    .primaryKey()
    .references(() => runners.id, { onDelete: 'cascade' }),
  highestExpectedMib: doublePrecision('highest_expected_mib').notNull().default(0),
  highestExpectedMayUseMib: doublePrecision('highest_expected_may_use_mib'),
  highestExpectedAt: timestamp('highest_expected_at'),
  highestRealMib: doublePrecision('highest_real_mib').notNull().default(0),
  highestRealMayUseMib: doublePrecision('highest_real_may_use_mib'),
  highestRealAt: timestamp('highest_real_at'),
  updatedAt: timestamp('updated_at').notNull()
})

export const agentLaunchSnapshots = pgTable(
  'agent_launch_snapshots',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    version: integer('version').notNull(),
    contentJson: jsonb('content_json').$type<AgentLaunchSnapshotContent>().notNull(),
    createdByActorType: text('created_by_actor_type').notNull(),
    createdByActorId: text('created_by_actor_id').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    index('agent_launch_snapshots_team_id_idx').on(table.teamId),
    index('agent_launch_snapshots_task_kind_created_idx').on(table.taskId, table.kind, table.createdAt, table.id)
  ]
)

export const externalEffects = pgTable(
  'external_effects',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id'),
    rootRunId: text('root_run_id').notNull(),
    runId: text('run_id').notNull(),
    workUnitId: text('work_unit_id').notNull(),
    stepKey: text('step_key'),
    participantKey: text('participant_key'),
    workUnitKind: text('work_unit_kind').notNull(),
    effectSlot: text('effect_slot').notNull(),
    operationFamily: text('operation_family').notNull(),
    snapshotDigest: text('snapshot_digest').notNull(),
    authorityDigest: text('authority_digest').notNull(),
    budgetDigest: text('budget_digest').notNull(),
    effectKeyDigest: text('effect_key_digest').notNull(),
    requestDigest: text('request_digest').notNull(),
    providerTargetJson: jsonb('provider_target_json').$type<ExternalEffectProviderTargetIdentity>().notNull(),
    providerTargetDigest: text('provider_target_digest').notNull(),
    lookupMode: text('lookup_mode').$type<EffectLookupMode>().notNull(),
    lookupIdentityJson: jsonb('lookup_identity_json').$type<ExternalEffectLookupIdentity>().notNull(),
    lookupIdentityDigest: text('lookup_identity_digest').notNull(),
    providerIdempotencyKey: text('provider_idempotency_key'),
    providerIdempotencyScope: text('provider_idempotency_scope'),
    providerIdempotencyRetentionSeconds: integer('provider_idempotency_retention_seconds'),
    state: text('state').$type<ExternalEffect['state']>().default('prepared').notNull(),
    resourceVersion: integer('resource_version').default(1).notNull(),
    lastReasonCode: text('last_reason_code'),
    currentReservationId: text('current_reservation_id'),
    attemptCount: integer('attempt_count').default(0).notNull(),
    reconciliationCount: integer('reconciliation_count').default(0).notNull(),
    availableAt: timestamp('available_at').notNull(),
    executeBy: timestamp('execute_by').notNull(),
    reservationExpiresAt: timestamp('reservation_expires_at'),
    reconcileBy: timestamp('reconcile_by').notNull(),
    manualBy: timestamp('manual_by').notNull(),
    outcomeJson: jsonb('outcome_json').$type<ExternalEffectOutcome | null>().default(null),
    ...timestamps
  },
  table => [
    index('external_effects_state_deadline_idx').on(table.state, table.executeBy, table.reconcileBy, table.id),
    index('external_effects_reservation_idx').on(table.currentReservationId),
    index('external_effects_work_unit_idx').on(table.workUnitId, table.id),
    uniqueIndex('external_effects_workspace_effect_key_uidx').on(table.workspaceId, table.effectKeyDigest),
    uniqueIndex('external_effects_id_workspace_uidx').on(table.id, table.workspaceId),
    foreignKey({
      name: 'external_effects_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('restrict'),
    check(
      'external_effects_state_check',
      sql`${table.state} IN ('prepared', 'executing', 'confirmed_applied', 'confirmed_absent', 'unknown', 'reconciling', 'manual')`
    ),
    check('external_effects_resource_version_check', sql`${table.resourceVersion} > 0`),
    check('external_effects_attempt_count_check', sql`${table.attemptCount} >= 0`),
    check('external_effects_reconciliation_count_check', sql`${table.reconciliationCount} >= 0`),
    check(
      'external_effects_digest_check',
      sql`${table.effectKeyDigest} ~ '^[a-f0-9]{64}$' AND ${table.requestDigest} ~ '^[a-f0-9]{64}$' AND ${table.providerTargetDigest} ~ '^[a-f0-9]{64}$' AND ${table.lookupIdentityDigest} ~ '^[a-f0-9]{64}$'`
    ),
    check(
      'external_effects_lookup_check',
      sql`${table.lookupMode} IN ('provider_resource', 'provider_idempotency_key', 'provider_query_fingerprint', 'none')`
    ),
    check(
      'external_effects_idempotency_retention_check',
      sql`${table.providerIdempotencyRetentionSeconds} IS NULL OR ${table.providerIdempotencyRetentionSeconds} >= 0`
    ),
    check(
      'external_effects_deadline_order_check',
      sql`${table.executeBy} >= ${table.availableAt} AND ${table.reconcileBy} >= ${table.executeBy} AND ${table.manualBy} >= ${table.reconcileBy}`
    )
  ]
)

export const effectIntents = pgTable(
  'effect_intents',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id'),
    kind: text('kind').$type<EffectIntentKind>().notNull(),
    intentKey: text('intent_key').notNull(),
    payloadDigest: text('payload_digest').notNull(),
    externalEffectId: text('external_effect_id').references(() => externalEffects.id, { onDelete: 'restrict' }),
    snapshotDigest: text('snapshot_digest'),
    targetRefJson: jsonb('target_ref_json').$type<PersistedJsonObject>().notNull(),
    payloadJson: jsonb('payload_json').$type<PersistedJsonObject>().default({}).notNull(),
    availableAt: timestamp('available_at').notNull(),
    executeBy: timestamp('execute_by').notNull(),
    reconcileBy: timestamp('reconcile_by').notNull(),
    publicationStatus: text('publication_status').$type<EffectIntentPublicationStatus>().default('pending').notNull(),
    resourceVersion: integer('resource_version').default(1).notNull(),
    attemptCount: integer('attempt_count').default(0).notNull(),
    currentReservationId: text('current_reservation_id'),
    lastReasonCode: text('last_reason_code'),
    ...timestamps
  },
  table => [
    index('effect_intents_pending_idx').on(table.publicationStatus, table.availableAt, table.executeBy, table.id),
    index('effect_intents_external_effect_idx').on(table.externalEffectId, table.createdAt, table.id),
    index('effect_intents_reservation_idx').on(table.currentReservationId),
    uniqueIndex('effect_intents_workspace_kind_key_uidx').on(table.workspaceId, table.kind, table.intentKey),
    uniqueIndex('effect_intents_id_workspace_uidx').on(table.id, table.workspaceId),
    foreignKey({
      name: 'effect_intents_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('restrict'),
    foreignKey({
      name: 'effect_intents_external_effect_workspace_fkey',
      columns: [table.externalEffectId, table.workspaceId],
      foreignColumns: [externalEffects.id, externalEffects.workspaceId]
    }).onDelete('restrict'),
    uniqueIndex('effect_intents_external_effect_key_uidx')
      .on(table.externalEffectId, table.intentKey)
      .where(sql`${table.externalEffectId} IS NOT NULL`),
    check(
      'effect_intents_publication_status_check',
      sql`${table.publicationStatus} IN ('pending', 'claimed', 'executing', 'applied', 'retryable', 'unknown', 'blocked')`
    ),
    check('effect_intents_resource_version_check', sql`${table.resourceVersion} > 0`),
    check('effect_intents_attempt_count_check', sql`${table.attemptCount} >= 0`),
    check('effect_intents_digest_check', sql`${table.payloadDigest} ~ '^[a-f0-9]{64}$'`),
    check(
      'effect_intents_deadline_order_check',
      sql`${table.executeBy} >= ${table.availableAt} AND ${table.reconcileBy} >= ${table.executeBy}`
    )
  ]
)

export const effectReservations = pgTable(
  'effect_reservations',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    externalEffectId: text('external_effect_id'),
    effectIntentId: text('effect_intent_id'),
    attempt: integer('attempt').notNull(),
    ownerKind: text('owner_kind').$type<EffectOwnerKind>().notNull(),
    ownerId: text('owner_id').notNull(),
    ownerReplicaId: text('owner_replica_id'),
    leaseId: text('lease_id'),
    fencingToken: text('fencing_token').notNull(),
    expectedResourceVersion: integer('expected_resource_version').notNull(),
    reservedAt: timestamp('reserved_at').notNull(),
    expiresAt: timestamp('expires_at').notNull(),
    releasedAt: timestamp('released_at'),
    phase: text('phase').$type<EffectReservationPhase>().notNull(),
    reasonCode: text('reason_code'),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    index('effect_reservations_expiry_idx').on(table.phase, table.expiresAt, table.id),
    index('effect_reservations_effect_idx').on(table.externalEffectId, table.attempt, table.id),
    index('effect_reservations_intent_idx').on(table.effectIntentId, table.attempt, table.id),
    index('effect_reservations_owner_idx').on(table.ownerId, table.ownerReplicaId, table.phase),
    uniqueIndex('effect_reservations_id_workspace_uidx').on(table.id, table.workspaceId),
    foreignKey({
      name: 'effect_reservations_external_effect_workspace_fkey',
      columns: [table.externalEffectId, table.workspaceId],
      foreignColumns: [externalEffects.id, externalEffects.workspaceId]
    }).onDelete('restrict'),
    foreignKey({
      name: 'effect_reservations_effect_intent_workspace_fkey',
      columns: [table.effectIntentId, table.workspaceId],
      foreignColumns: [effectIntents.id, effectIntents.workspaceId]
    }).onDelete('restrict'),
    uniqueIndex('effect_reservations_external_effect_active_uidx')
      .on(table.externalEffectId)
      .where(sql`${table.externalEffectId} IS NOT NULL AND ${table.phase} IN ('claimed', 'executing', 'reconciling')`),
    uniqueIndex('effect_reservations_effect_intent_active_uidx')
      .on(table.effectIntentId)
      .where(sql`${table.effectIntentId} IS NOT NULL AND ${table.phase} IN ('claimed', 'executing', 'reconciling')`),
    check(
      'effect_reservations_target_check',
      sql`(CASE WHEN ${table.externalEffectId} IS NULL THEN 0 ELSE 1 END) + (CASE WHEN ${table.effectIntentId} IS NULL THEN 0 ELSE 1 END) = 1`
    ),
    check(
      'effect_reservations_phase_check',
      sql`${table.phase} IN ('claimed', 'executing', 'reconciling', 'settled', 'fenced')`
    ),
    check('effect_reservations_attempt_check', sql`${table.attempt} > 0`),
    check('effect_reservations_resource_version_check', sql`${table.expectedResourceVersion} > 0`)
  ]
)

export const effectObservations = pgTable(
  'effect_observations',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    externalEffectId: text('external_effect_id'),
    effectIntentId: text('effect_intent_id'),
    reservationId: text('reservation_id'),
    kind: text('kind').$type<EffectObservationKind>().notNull(),
    providerPath: text('provider_path'),
    accountScopeDigest: text('account_scope_digest'),
    adapterVersion: text('adapter_version'),
    observedAt: timestamp('observed_at').notNull(),
    providerTimestamp: timestamp('provider_timestamp'),
    classification: text('classification').$type<EffectObservationClassification>(),
    requestDigest: text('request_digest'),
    responseDigest: text('response_digest'),
    lookupIdentityDigest: text('lookup_identity_digest'),
    evidenceGrade: text('evidence_grade').$type<EffectEvidenceGrade>().default('none').notNull(),
    safeDataJson: jsonb('safe_data_json').$type<PersistedJsonObject>().default({}).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    index('effect_observations_effect_created_idx').on(table.externalEffectId, table.createdAt, table.id),
    index('effect_observations_intent_created_idx').on(table.effectIntentId, table.createdAt, table.id),
    index('effect_observations_reservation_idx').on(table.reservationId, table.createdAt, table.id),
    uniqueIndex('effect_observations_id_workspace_uidx').on(table.id, table.workspaceId),
    foreignKey({
      name: 'effect_observations_external_effect_workspace_fkey',
      columns: [table.externalEffectId, table.workspaceId],
      foreignColumns: [externalEffects.id, externalEffects.workspaceId]
    }).onDelete('restrict'),
    foreignKey({
      name: 'effect_observations_effect_intent_workspace_fkey',
      columns: [table.effectIntentId, table.workspaceId],
      foreignColumns: [effectIntents.id, effectIntents.workspaceId]
    }).onDelete('restrict'),
    foreignKey({
      name: 'effect_observations_reservation_workspace_fkey',
      columns: [table.reservationId, table.workspaceId],
      foreignColumns: [effectReservations.id, effectReservations.workspaceId]
    }).onDelete('restrict'),
    check(
      'effect_observations_target_check',
      sql`(CASE WHEN ${table.externalEffectId} IS NULL THEN 0 ELSE 1 END) + (CASE WHEN ${table.effectIntentId} IS NULL THEN 0 ELSE 1 END) = 1`
    ),
    check(
      'effect_observations_kind_check',
      sql`${table.kind} IN ('provider_response', 'provider_lookup', 'local_not_started_proof', 'publisher_target_read', 'timeout', 'cancellation', 'lease_loss', 'cleanup', 'reservation_claimed')`
    ),
    check(
      'effect_observations_classification_check',
      sql`${table.classification} IS NULL OR ${table.classification} IN ('one_matching', 'none_authoritative', 'ambiguous', 'forbidden', 'unavailable', 'malformed', 'not_started')`
    ),
    check(
      'effect_observations_evidence_grade_check',
      sql`${table.evidenceGrade} IN ('authoritative', 'strong', 'supporting', 'none')`
    ),
    check(
      'effect_observations_digest_check',
      sql`${table.requestDigest} IS NULL OR ${table.requestDigest} ~ '^[a-f0-9]{64}$'`
    ),
    check(
      'effect_observations_response_digest_check',
      sql`${table.responseDigest} IS NULL OR ${table.responseDigest} ~ '^[a-f0-9]{64}$'`
    ),
    check(
      'effect_observations_lookup_digest_check',
      sql`${table.lookupIdentityDigest} IS NULL OR ${table.lookupIdentityDigest} ~ '^[a-f0-9]{64}$'`
    )
  ]
)

export const proposals = pgTable(
  'proposals',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').references(() => teams.id, {
      onDelete: 'cascade'
    }),
    taskId: text('task_id').references(() => tasks.id, {
      onDelete: 'set null'
    }),
    targetType: text('target_type').$type<ProposalTargetType>().notNull(),
    targetId: text('target_id'),
    title: text('title').notNull(),
    summary: text('summary').notNull(),
    status: text('status').$type<ProposalStatus>().default('proposed').notNull(),
    riskLevel: text('risk_level').$type<ProposalRiskLevel>().notNull(),
    approvalPolicyJson: jsonb('approval_policy_json').$type<ProposalApprovalPolicy>().notNull(),
    proposedByActorType: text('proposed_by_actor_type').notNull(),
    proposedByActorId: text('proposed_by_actor_id').notNull(),
    delegatedByUserId: text('delegated_by_user_id'),
    /** The Mission an applied mission Proposal created. */
    missionId: text('mission_id').references((): AnyPgColumn => missions.id, { onDelete: 'set null' }),
    /** The Vision whose PM filed it: its author is that Vision's PM, whichever PM Run filed it. */
    pmVisionId: text('pm_vision_id').references((): AnyPgColumn => visions.id, { onDelete: 'set null' }),
    /** The latest writing state of the PM that filed it. */
    askerWriting: boolean('asker_writing').default(false).notNull(),
    ...timestamps
  },
  table => [
    index('proposals_workspace_status_created_idx').on(table.workspaceId, table.status, table.createdAt, table.id),
    index('proposals_team_status_created_idx').on(table.teamId, table.status, table.createdAt, table.id),
    index('proposals_team_created_idx').on(table.teamId, table.createdAt, table.id),
    // The approval queue's order, created_at DESC, id ASC; drizzle's bare .desc() is NULLS LAST, which that order cannot use.
    index('proposals_team_workspace_created_idx').on(
      table.teamId,
      table.workspaceId,
      table.createdAt.desc().nullsFirst(),
      table.id.asc()
    ),
    index('proposals_task_created_idx').on(table.taskId, table.createdAt, table.id),
    index('proposals_target_status_idx').on(table.targetType, table.targetId, table.status),
    index('proposals_proposed_by_actor_idx').on(table.proposedByActorType, table.proposedByActorId),
    index('proposals_approval_search_trgm_idx').using(
      'gin',
      sql`(coalesce(${table.title}, '') || ' ' || coalesce(${table.summary}, '') || ' ' || coalesce(${table.targetType}, '') || ' ' || coalesce(${table.targetId}, '') || ' ' || coalesce(${table.proposedByActorType}, '') || ' ' || coalesce(${table.proposedByActorId}, '') || ' ' || coalesce(${table.delegatedByUserId}, '') || ' ' || coalesce(${table.approvalPolicyJson}->>'mode', '')) gin_trgm_ops`
    ),
    foreignKey({
      name: 'proposals_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade'),
    check(
      'proposals_status_check',
      sql`${table.status} IN ('proposed', 'in_review', 'approved', 'rejected', 'applied', 'reverted', 'superseded', 'canceled')`
    ),
    check('proposals_risk_level_check', sql`${table.riskLevel} IN ('low', 'medium', 'high')`)
  ]
)

export const proposalRevisions = pgTable(
  'proposal_revisions',
  {
    id: text('id').primaryKey(),
    proposalId: text('proposal_id')
      .notNull()
      .references(() => proposals.id, { onDelete: 'cascade' }),
    revisionNumber: integer('revision_number').notNull(),
    payloadJson: jsonb('payload_json').$type<ProposalPayload>().notNull(),
    renderedDiffJson: jsonb('rendered_diff_json').$type<ProposalRenderedDiff>().notNull(),
    riskSummaryJson: jsonb('risk_summary_json').$type<ProposalRiskSummary>().notNull(),
    createdByActorType: text('created_by_actor_type').notNull(),
    createdByActorId: text('created_by_actor_id').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    uniqueIndex('proposal_revisions_proposal_revision_uidx').on(table.proposalId, table.revisionNumber),
    index('proposal_revisions_proposal_created_idx').on(table.proposalId, table.createdAt, table.id)
  ]
)

export const proposalComments = pgTable(
  'proposal_comments',
  {
    id: text('id').primaryKey(),
    proposalId: text('proposal_id')
      .notNull()
      .references(() => proposals.id, { onDelete: 'cascade' }),
    revisionId: text('revision_id').references(() => proposalRevisions.id, {
      onDelete: 'set null'
    }),
    body: text('body').notNull(),
    anchorJson: jsonb('anchor_json').$type<ProposalCommentAnchor>(),
    actorType: text('actor_type').notNull(),
    actorId: text('actor_id').notNull(),
    delegatedByUserId: text('delegated_by_user_id'),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    index('proposal_comments_proposal_created_idx').on(table.proposalId, table.createdAt, table.id),
    index('proposal_comments_revision_created_idx').on(table.revisionId, table.createdAt, table.id)
  ]
)

export const proposalChecks = pgTable(
  'proposal_checks',
  {
    id: text('id').primaryKey(),
    proposalId: text('proposal_id')
      .notNull()
      .references(() => proposals.id, { onDelete: 'cascade' }),
    revisionId: text('revision_id').references(() => proposalRevisions.id, {
      onDelete: 'cascade'
    }),
    kind: text('kind').$type<ProposalCheckKind>().notNull(),
    status: text('status').$type<ProposalCheckStatus>().notNull(),
    summary: text('summary').notNull(),
    detailsJson: jsonb('details_json').$type<ProposalSafeMetadata>().default({}).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    index('proposal_checks_proposal_status_idx').on(table.proposalId, table.status),
    index('proposal_checks_revision_status_idx').on(table.revisionId, table.status),
    index('proposal_checks_kind_status_idx').on(table.kind, table.status)
  ]
)

export const proposalApplications = pgTable(
  'proposal_applications',
  {
    id: text('id').primaryKey(),
    proposalId: text('proposal_id')
      .notNull()
      .references(() => proposals.id, { onDelete: 'cascade' }),
    revisionId: text('revision_id')
      .notNull()
      .references(() => proposalRevisions.id, { onDelete: 'cascade' }),
    action: text('action').$type<ProposalApplicationAction>().notNull(),
    targetType: text('target_type').$type<ProposalTargetType>().notNull(),
    targetId: text('target_id'),
    targetVersionBefore: text('target_version_before'),
    targetVersionAfter: text('target_version_after'),
    revertOfApplicationId: text('revert_of_application_id'),
    reason: text('reason'),
    actorType: text('actor_type').notNull(),
    actorId: text('actor_id').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    index('proposal_applications_proposal_created_idx').on(table.proposalId, table.createdAt, table.id),
    index('proposal_applications_target_created_idx').on(table.targetType, table.targetId, table.createdAt, table.id),
    index('proposal_applications_revert_of_idx').on(table.revertOfApplicationId)
  ]
)

export const decisions = pgTable(
  'decisions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    scopeType: text('scope_type').$type<DecisionScopeType>().notNull(),
    scopeId: text('scope_id').notNull(),
    title: text('title').notNull(),
    status: text('status').$type<DecisionStatus>().default('active').notNull(),
    decision: text('decision').notNull(),
    rationale: text('rationale').notNull(),
    alternativesJson: jsonb('alternatives_json').$type<readonly string[]>().default([]).notNull(),
    consequencesJson: jsonb('consequences_json').$type<readonly string[]>().default([]).notNull(),
    sourceProposalId: text('source_proposal_id').references(() => proposals.id, { onDelete: 'set null' }),
    sourceTaskId: text('source_task_id').references(() => tasks.id, {
      onDelete: 'set null'
    }),
    supersedesDecisionId: text('supersedes_decision_id'),
    questionId: text('question_id'),
    choiceJson: jsonb('choice_json').$type<DecisionChoice>(),
    chosenByJson: jsonb('chosen_by_json').$type<DecisionChosenBy>(),
    kind: text('kind').$type<DecisionKind>(),
    precedentJson: jsonb('precedent_json').$type<Precedent>(),
    writeBacksJson: jsonb('write_backs_json').$type<readonly WriteBack[]>().default([]).notNull(),
    noPm: boolean('no_pm').default(false).notNull(),
    approvedByActorType: text('approved_by_actor_type').notNull(),
    approvedByActorId: text('approved_by_actor_id').notNull(),
    search: customType<{ data: string }>({ dataType: () => 'tsvector' })('search')
      .notNull()
      .generatedAlwaysAs(
        (): ReturnType<typeof sql> =>
          sql`setweight(to_tsvector('english', ${decisions.title}), 'A') || setweight(to_tsvector('english', ${decisions.decision} || ' ' || ${decisions.rationale}), 'B') || setweight(jsonb_to_tsvector('english', ${decisions.alternativesJson}, '["string"]'::jsonb), 'B') || setweight(jsonb_to_tsvector('english', ${decisions.consequencesJson}, '["string"]'::jsonb), 'B')`
      ),
    ...timestamps
  },
  table => [
    index('decisions_workspace_status_created_idx').on(table.workspaceId, table.status, table.createdAt, table.id),
    index('decisions_scope_status_idx').on(table.scopeType, table.scopeId, table.status),
    index('decisions_scope_created_idx').on(table.scopeType, table.scopeId, table.createdAt, table.id),
    index('decisions_question_id_idx').on(table.questionId),
    index('decisions_source_proposal_id_idx').on(table.sourceProposalId),
    index('decisions_source_task_id_idx').on(table.sourceTaskId),
    index('decisions_supersedes_decision_id_idx').on(table.supersedesDecisionId),
    index('decisions_search_idx').using('gin', table.search),
    foreignKey({
      name: 'decisions_supersedes_decision_id_fkey',
      columns: [table.supersedesDecisionId],
      foreignColumns: [table.id]
    }).onDelete('set null'),
    check(
      'decisions_mission_vision_question_check',
      sql`${table.scopeType} NOT IN ('mission', 'vision') OR ${table.questionId} IS NOT NULL`
    ),
    check('decisions_status_check', sql`${table.status} IN ('active', 'superseded', 'deprecated')`)
  ]
)

export const memories = pgTable(
  'memories',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    scopeType: text('scope_type').notNull(),
    scopeId: text('scope_id').notNull(),
    kind: text('kind').$type<'rule' | 'taste'>().default('rule').notNull(),
    content: text('content').notNull(),
    status: text('status').default('proposed').notNull(),
    confidence: text('confidence').default('medium').notNull(),
    sourceType: text('source_type'),
    sourceId: text('source_id'),
    createdByActorType: text('created_by_actor_type').notNull(),
    createdByActorId: text('created_by_actor_id').notNull(),
    approvedByUserId: text('approved_by_user_id'),
    search: customType<{ data: string }>({ dataType: () => 'tsvector' })('search')
      .notNull()
      .generatedAlwaysAs((): ReturnType<typeof sql> => sql`to_tsvector('english', ${memories.content})`),
    ...timestamps
  },
  table => [
    index('memories_scope_idx').on(table.scopeType, table.scopeId),
    index('memories_workspace_status_created_id_idx').on(table.workspaceId, table.status, table.createdAt, table.id),
    check('memories_kind_check', sql`${table.kind} IN ('rule','taste')`),
    index('memories_search_idx').using('gin', table.search)
  ]
)

/** A Memory or Proposal a Run made from Transcripts, with the points it cites and each cited Run's Team. */
export const citedProposals = pgTable(
  'cited_proposals',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    sourceRunId: text('source_run_id').notNull(),
    step: text('step').notNull(),
    subjectKind: text('subject_kind').$type<'memory' | 'proposal'>().notNull(),
    subjectId: text('subject_id').notNull(),
    citationsJson: jsonb('citations_json')
      .$type<
        readonly {
          readonly runId: string
          readonly stepAttemptId: string
          readonly sequence: number
          readonly teamId: string | null
        }[]
      >()
      .notNull(),
    createdAt: timestamp('created_at').notNull()
  },
  table => [
    uniqueIndex('cited_proposals_run_step_uidx').on(table.sourceRunId, table.step),
    uniqueIndex('cited_proposals_subject_uidx').on(table.subjectKind, table.subjectId),
    index('cited_proposals_workspace_idx').on(table.workspaceId),
    check('cited_proposals_subject_kind_check', sql`${table.subjectKind} IN ('memory','proposal')`)
  ]
)

export const workSessions = pgTable(
  'work_sessions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    actorType: text('actor_type').notNull(),
    actorId: text('actor_id').notNull(),
    actorName: text('actor_name'),
    delegatedByUserId: text('delegated_by_user_id'),
    agentName: text('agent_name'),
    agentIdentityId: text('agent_identity_id'),
    runtimeMetadataJson: jsonb('runtime_metadata_json').$type<PersistedJsonObject>().default({}).notNull(),
    modelMetadataJson: jsonb('model_metadata_json').$type<PersistedJsonObject>().default({}).notNull(),
    status: text('status').default('active').notNull(),
    summary: text('summary'),
    startedAt: timestamp('started_at').notNull(),
    endedAt: timestamp('ended_at'),
    ...timestamps
  },
  table => [
    index('work_sessions_workspace_id_idx').on(table.workspaceId),
    index('work_sessions_team_id_idx').on(table.teamId),
    index('work_sessions_task_id_idx').on(table.taskId),
    index('work_sessions_agent_identity_id_idx').on(table.agentIdentityId),
    uniqueIndex('work_sessions_id_task_id_uidx').on(table.id, table.taskId)
  ]
)

export const runs = pgTable(
  'runs',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'restrict' }),
    taskId: text('task_id').references(() => tasks.id, { onDelete: 'restrict' }),
    sessionId: text('session_id').references(() => workSessions.id, { onDelete: 'set null' }),
    /** The Loop's id in the Kit that declared it. */
    loopId: text('loop_id').notNull(),
    /** The role its manifest declared when the Run was admitted, whose powers the control plane gives it. */
    role: text('role').$type<LoopRole>(),
    resourceVersion: integer('resource_version').default(1).notNull(),
    status: text('status').$type<RunStatus>().default('pending').notNull(),
    triggerJson: jsonb('trigger_json').$type<Run['trigger']>().notNull(),
    stateJson: jsonb('state_json').$type<RunState>().notNull(),
    snapshotId: text('snapshot_id'),
    snapshotDigest: text('snapshot_digest'),
    closureId: text('closure_id'),
    closureDigest: text('closure_digest'),
    claimable: boolean('claimable').default(false).notNull(),
    /** The layer the Loop resolved from when the Run was admitted. */
    loopLayer: text('loop_layer').$type<LoopLayer>(),
    /** The semver the Loop declared when the Run was admitted. */
    loopVersion: text('loop_version'),
    /** A Run of a Kit's Loop: the version it was admitted with, kept after the Kit moves on or goes. */
    kitVersionId: text('kit_version_id'),
    /** That version's bundle, which every resume spawns. */
    kitBundleDigest: text('kit_bundle_digest').references(() => kitBundles.digest, {
      onDelete: 'restrict'
    }),
    /** The Owner chain's Kits in priority order as admitted, nearest layer first; a later deploy never changes them. */
    kitPinsJson: jsonb('kit_pins').$type<readonly RunKitPin[]>(),
    inputJson: jsonb('input_json').$type<JsonValue>(),
    /** What was true of the Run at admission, which its program reads as `runContext`; never written again. */
    contextJson: jsonb('context_json').$type<RunContext>(),
    /** Each Input field's layer, as Input Defaults resolved it at admission. */
    inputSourcesJson: jsonb('input_sources_json').$type<readonly InputSource[]>(),
    outputJson: jsonb('output_json').$type<JsonValue>(),
    failureSummary: text('failure_summary'),
    /** Why a migration left the Run unable to resume; runs.resume refuses it with this. */
    notResumableReason: text('not_resumable_reason'),
    /** The latest of the Run's `run_closures`. */
    latestClosureJson: jsonb('latest_closure_json').$type<RunClosure>(),
    /** A completed Run's Alignment, from Oversight. */
    alignmentJson: jsonb('alignment_json').$type<RunAlignment>(),
    /** While set, Runners are offered none of the Run's Work Units; resuming clears it. */
    pausedAt: timestamp('paused_at'),
    pausedByJson: jsonb('paused_by_json').$type<RunActorRef>(),
    /** A deferred resolved while an orchestration Work Unit held the Run; offer another once it is released. */
    resumeRequested: boolean('resume_requested').default(false).notNull(),
    /** When Kitman last recorded `run.idle` for the Run; cleared once something moves it again. */
    idleReportedAt: timestamp('idle_reported_at'),
    /** What the program may ask for: its declared capabilities as granted at admission. */
    grantedCapabilities: text('granted_capabilities').array(),
    /** Why the Run was launched, such as `pm:retry`; a resume keeps it. */
    purpose: text('purpose'),
    /** Where a person had its agents and checks run, which its Child Runs keep; null when a Runner's settings decide. */
    sandbox: text('sandbox').$type<RunSandbox>(),
    /** Which attempt the Run is on: 1 when admitted, one more each time a failed or stopped Run is resumed. */
    attempt: integer('attempt').default(1).notNull(),
    /** The Run whose `retryRun` started this attempt, and the reason it gave; null for any other attempt. */
    retriedByRunId: text('retried_by_run_id'),
    retryReason: text('retry_reason'),
    /** A Child Run's parent, and the deferred its result resolves there. */
    parentRunId: text('parent_run_id'),
    parentDeferredName: text('parent_deferred_name'),
    /** The Run whose program started this top-level Run with `startRun`. */
    startedByRunId: text('started_by_run_id'),
    /** What a repeated `startRun` finds this Run by: its Delivery Owner's idempotency key, or its starter's Step. */
    startKey: text('start_key'),
    repoBindingId: text('repo_binding_id'),
    /** The Run's TaskBranch, which its write Steps push to. */
    branch: text('branch'),
    /** The branch the Run starts from and its ChangeRequest targets; the repository's default branch when null. */
    baseBranch: text('base_branch'),
    /** Which layer `baseBranch` came from; null for a Run admitted before Kitman recorded it. */
    baseBranchLayer: text('base_branch_layer').$type<BaseBranchLayer>(),
    /** Its repository's `projectPlatform` when the Run started, then what its Runners read at its base; null while unknown. */
    projectPlatform: text('project_platform').$type<ProjectPlatform>(),
    /** Its repository's `subscriptionsBlocked` as read at a base other than the default branch; null to go by that. */
    subscriptionsBlocked: boolean('subscriptions_blocked'),
    /** The latest revision a Step pushed to the branch; the next Step starts from it. */
    headRevision: text('head_revision'),
    /** The earlier Run that opened the ChangeRequest this Run continues on its branch. */
    continuesRunId: text('continues_run_id'),
    /** The open ChangeRequest a fresh start replaces; closed, pointing at this Run's own, once that opens. */
    supersedesChangeRequestId: text('supersedes_change_request_id'),
    admittedAt: timestamp('admitted_at'),
    startedAt: timestamp('started_at'),
    completedAt: timestamp('completed_at'),
    /** When the Run entered `displaySinceKind`; null when Kitman does not know. `recordRunDisplays` writes both. */
    displaySince: timestamp('display_since'),
    /** The display kind of the Run's own state, without its Child Runs' Questions and whether a Runner is live. */
    displaySinceKind: text('display_since_kind').$type<RunDisplayState>(),
    /** When its program was last seen without a lease while a Child Run of it had not settled. */
    waitedOnChildrenAt: timestamp('waited_on_children_at'),
    ...timestamps
  },
  table => [
    index('runs_task_status_created_idx').on(table.taskId, table.status, table.createdAt, table.id),
    index('runs_workspace_status_created_idx').on(table.workspaceId, table.status, table.createdAt, table.id),
    index('runs_team_status_updated_idx').on(table.teamId, table.status, table.updatedAt, table.id),
    // A Team's top-level Runs newest first, the run list without a status; the index above reads every one to sort them.
    index('runs_team_created_idx')
      .on(table.teamId, table.createdAt, table.id)
      .where(sql`${table.parentRunId} IS NULL`),
    index('runs_workspace_created_idx')
      .on(table.workspaceId, table.createdAt, table.id)
      .where(sql`${table.parentRunId} IS NULL`),
    // A Loop's top-level Runs newest first; without it that read scans every Loop's Runs.
    index('runs_workspace_loop_created_idx')
      .on(table.workspaceId, table.loopId, table.createdAt, table.id)
      .where(sql`${table.parentRunId} IS NULL`),
    // My Teams' Runs in no Team; the workspace index above would read every Team's Runs to find them.
    index('runs_teamless_status_updated_idx')
      .on(table.workspaceId, table.status, table.updatedAt)
      .where(sql`${table.teamId} IS NULL`),
    uniqueIndex('runs_id_task_uidx').on(table.id, table.taskId),
    uniqueIndex('runs_id_workspace_uidx').on(table.id, table.workspaceId),
    uniqueIndex('runs_workspace_start_key_uidx')
      .on(table.workspaceId, table.startKey)
      .where(sql`${table.startKey} IS NOT NULL`),
    index('runs_parent_idx').on(table.parentRunId),
    // What a Kit's removal, the hourly bundle prune and the bundle foreign key ask: whether any Run still holds one.
    index('runs_kit_version_idx').on(table.kitVersionId),
    index('runs_kit_bundle_idx').on(table.kitBundleDigest),
    foreignKey({ name: 'runs_parent_run_fkey', columns: [table.parentRunId], foreignColumns: [table.id] }).onDelete(
      'restrict'
    ),
    foreignKey({
      name: 'runs_continues_run_fkey',
      columns: [table.continuesRunId],
      foreignColumns: [table.id]
    }).onDelete('set null'),
    index('runs_branch_idx').on(table.branch),
    uniqueIndex('runs_parent_deferred_uidx')
      .on(table.parentRunId, table.parentDeferredName)
      .where(sql`${table.parentRunId} IS NOT NULL`),
    check(
      'runs_status_check',
      sql`${table.status} IN ('pending', 'running', 'blocked', 'completed', 'failed', 'canceled', 'expired')`
    ),
    check('runs_resource_version_check', sql`${table.resourceVersion} > 0`),
    check(
      'runs_snapshot_digest_check',
      sql`${table.snapshotDigest} IS NULL OR ${table.snapshotDigest} ~ '^[a-f0-9]{64}$'`
    ),
    check(
      'runs_closure_digest_check',
      sql`${table.closureDigest} IS NULL OR ${table.closureDigest} ~ '^[a-f0-9]{64}$'`
    ),
    check(
      'runs_claimable_requires_closure_check',
      sql`NOT ${table.claimable} OR (${table.snapshotId} IS NOT NULL AND ${table.snapshotDigest} IS NOT NULL AND ${table.closureId} IS NOT NULL AND ${table.closureDigest} IS NOT NULL AND ${table.admittedAt} IS NOT NULL)`
    )
  ]
)

/**
 * The integration branch a Run made on a repository for its Child Runs to merge into, as a Plan does, and the base it
 * was made from. A Run builds only on its own, never on one another Run made under the same name.
 */
export const runIntegrationBranches = pgTable(
  'run_integration_branches',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    repoBindingId: text('repo_binding_id')
      .notNull()
      .references(() => repoBindings.id, { onDelete: 'cascade' }),
    branch: text('branch').notNull(),
    baseBranch: text('base_branch').notNull(),
    /** The base's head the branch was made from; null when the Run kept a branch it made before Kitman recorded it. */
    baseRevision: text('base_revision'),
    ...timestamps
  },
  table => [
    uniqueIndex('run_integration_branches_run_repo_uidx').on(table.runId, table.repoBindingId),
    index('run_integration_branches_repo_branch_idx').on(table.repoBindingId, table.branch)
  ]
)

/**
 * How a Mission's, Milestone's or epic's own branch on a repository keeps up with `baseBranch`, the branch it is made
 * from. Times are Kitman's; a revision is `baseBranch`'s head then.
 */
export const branchSyncs = pgTable(
  'branch_syncs',
  {
    repoBindingId: text('repo_binding_id')
      .notNull()
      .references(() => repoBindings.id, { onDelete: 'cascade' }),
    branch: text('branch').notNull(),
    workspaceId: text('workspace_id').notNull(),
    baseBranch: text('base_branch').notNull(),
    /** The epic it is of; a Mission's or Milestone's is told by its name, as several may name one branch. */
    epicTaskId: text('epic_task_id').references((): AnyPgColumn => tasks.id, { onDelete: 'set null' }),
    checkedAt: timestamp('checked_at', { withTimezone: true }),
    syncedAt: timestamp('synced_at', { withTimezone: true }),
    syncedRevision: text('synced_revision'),
    /** When the last sync read `baseBranch`, at the latest: what that took in later, the branch may lack. */
    baseReadAt: timestamp('base_read_at', { withTimezone: true }),
    requestedAt: timestamp('requested_at', { withTimezone: true }),
    requestedRevision: text('requested_revision'),
    /** The Run the last request started. */
    runId: text('run_id').references(() => runs.id, { onDelete: 'set null' }),
    /** Why the last request started no Run, or its Run synced nothing. */
    refusal: text('refusal'),
    /** The syncs that failed since the last that did not. */
    failures: integer('failures').default(0).notNull(),
    /** When a person was left it; nobody is asked about it again. */
    leftAt: timestamp('left_at', { withTimezone: true }),
    ...timestamps
  },
  table => [primaryKey({ columns: [table.repoBindingId, table.branch] }), index('branch_syncs_run_idx').on(table.runId)]
)

/**
 * Each `followUp` call of a Run by the SHA-256 hex digest of its Step name, with the result it returned, so a replay
 * files nothing again. The result's Task is kept as data, not a reference, so the record lasts as long as its Run.
 */
export const followUpCalls = pgTable(
  'follow_up_calls',
  {
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    stepDigest: text('step_digest').notNull(),
    /** Left out for a split-off Task Kitman may not name to the Run. */
    taskId: text('task_id'),
    taskKey: text('task_key'),
    created: boolean('created').notNull(),
    added: integer('added').notNull(),
    /** A `splitOff` call's result beyond the Task. */
    splitJson: jsonb('split_json').$type<{
      readonly pickup: boolean
      readonly criteria: readonly string[]
      readonly dropped: readonly string[]
    }>(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [primaryKey({ columns: [table.runId, table.stepDigest] })]
)

export const stepAttempts = pgTable(
  'step_attempts',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'restrict' }),
    taskId: text('task_id').references(() => tasks.id, { onDelete: 'restrict' }),
    sessionId: text('session_id').references(() => workSessions.id, { onDelete: 'restrict' }),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    /** Null for a program's agent Step, which has no interpreter snapshot. */
    stepKey: text('step_key').notNull(),
    sequence: integer('sequence').notNull(),
    required: boolean('required').default(true).notNull(),
    attempt: integer('attempt').notNull(),
    /** A program's agent Step: the deferred its Output resolves. */
    deferredName: text('deferred_name'),
    checkout: text('checkout').$type<'none' | 'read' | 'write'>(),
    repoBindingId: text('repo_binding_id'),
    branch: text('branch'),
    /** The revision the attempt starts from; a retry starts from the same one. */
    baseRevision: text('base_revision'),
    /** What a write checkout pushed to the branch at the attempt's end. */
    revision: text('revision'),
    /** A program's launch of the Step: agent, harness, prompt and the Output's JSON Schema. */
    launchJson: jsonb('launch_json').$type<ProgramStepLaunch>(),
    /** What a program's `capture` Step captures; such an attempt launches no agent, so it has no `launch_json`. */
    captureJson: jsonb('capture_json').$type<RecordedCapture>(),
    /** Immutable Choice Record receipt for how this attempt's Harness, model, and effort were chosen. */
    choiceRecordJson: jsonb('choice_record_json').$type<ChoiceRecord>(),
    /** The Output the agent submitted to a program's Step, before the Step settles. */
    submittedOutputJson: jsonb('submitted_output_json').$type<JsonValue>(),
    retryOfAttemptId: text('retry_of_attempt_id'),
    /** The classification StepAttempt this attempt waits for before becoming claimable. */
    waitingFor: text('waiting_for'),
    status: text('status').$type<StepAttemptStatus>().default('pending').notNull(),
    inputManifestJson: jsonb('input_manifest_json').$type<StepAttemptInputManifest>().notNull(),
    executionJson: jsonb('execution_json').$type<StepAttempt['execution']>().notNull(),
    outputJson: jsonb('output_json').$type<LoopStepOutput>().$type<StepAttempt['output']>(),
    briefJson: jsonb('brief_json').$type<StepBrief>(),
    outputRejections: integer('output_rejections').default(0).notNull(),
    failureSummary: text('failure_summary'),
    reviewEvidenceJson: jsonb('review_evidence_json').$type<StepAttempt['reviewEvidence']>().default([]).notNull(),
    terminalIdempotencyKey: text('terminal_idempotency_key'),
    startedAt: timestamp('started_at'),
    completedAt: timestamp('completed_at'),
    /**
     * When a program's agent Step runs out of its time budget, across every attempt; none before its first claim, nor
     * while the budget's clock stands still for a human-only Question.
     */
    deadlineAt: timestamp('deadline_at'),
    /** Whether the attempt's Harness reported the tokens below; null when no Runner reported on it. */
    tokensReported: boolean('tokens_reported'),
    /** Input tokens read fresh or written to cache, summed over the attempt's runs. */
    inputTokens: bigint('input_tokens', { mode: 'number' }),
    outputTokens: bigint('output_tokens', { mode: 'number' }),
    /** Input tokens read from cache. */
    cachedTokens: bigint('cached_tokens', { mode: 'number' }),
    /** The fencing token of the lease whose run last added its tokens: a report repeated under it adds nothing. */
    tokensLease: text('tokens_lease'),
    ...timestamps
  },
  table => [
    index('step_attempts_task_created_idx').on(table.taskId, table.createdAt, table.id),
    // A claim reads the waiting attempts of the Workspaces its Runner serves, not of every Workspace.
    index('step_attempts_workspace_waiting_idx')
      .on(table.workspaceId)
      .where(sql`${table.status} = 'waiting'`),
    index('step_attempts_waiting_deadline_idx')
      .on(table.deadlineAt)
      .where(sql`${table.deadlineAt} IS NOT NULL AND ${table.status} = 'waiting'`),
    index('step_attempts_waiting_for_idx')
      .on(table.waitingFor)
      .where(sql`${table.status} = 'waiting' AND ${table.waitingFor} IS NOT NULL`),
    index('step_attempts_waiting_for_fk_idx')
      .on(table.waitingFor)
      .where(sql`${table.waitingFor} IS NOT NULL`),
    index('step_attempts_retry_of_idx')
      .on(table.retryOfAttemptId)
      .where(sql`${table.retryOfAttemptId} IS NOT NULL`),
    index('step_attempts_session_idx')
      .on(table.sessionId)
      .where(sql`${table.sessionId} IS NOT NULL`),
    index('step_attempts_run_step_status_idx').on(table.runId, table.stepKey, table.status, table.attempt),
    uniqueIndex('step_attempts_run_step_attempt_uidx').on(table.runId, table.stepKey, table.attempt),
    uniqueIndex('step_attempts_id_team_id_uidx').on(table.id, table.teamId),
    uniqueIndex('step_attempts_id_task_id_uidx').on(table.id, table.taskId),
    foreignKey({
      name: 'step_attempts_retry_fkey',
      columns: [table.retryOfAttemptId],
      foreignColumns: [table.id]
    }).onDelete('restrict'),
    foreignKey({
      name: 'step_attempts_waiting_for_fkey',
      columns: [table.waitingFor],
      foreignColumns: [table.id]
    }).onDelete('set null'),
    check('step_attempts_attempt_check', sql`${table.attempt} > 0`),
    check(
      'step_attempts_status_check',
      sql`${table.status} IN ('pending', 'running', 'waiting', 'blocked', 'completed', 'failed', 'canceled')`
    ),
    check('step_attempts_input_manifest_object_check', sql`jsonb_typeof(${table.inputManifestJson}) = 'object'`),
    check('step_attempts_execution_object_check', sql`jsonb_typeof(${table.executionJson}) = 'object'`),
    check('step_attempts_review_evidence_array_check', sql`jsonb_typeof(${table.reviewEvidenceJson}) = 'array'`),
    check(
      'step_attempts_choice_record_object_check',
      sql`${table.choiceRecordJson} IS NULL OR jsonb_typeof(${table.choiceRecordJson}) = 'object'`
    ),
    check(
      'step_attempts_tokens_check',
      sql`(${table.tokensReported} IS TRUE) = (${table.inputTokens} IS NOT NULL AND ${table.outputTokens} IS NOT NULL AND ${table.cachedTokens} IS NOT NULL)`
    ),
    check(
      'step_attempts_checkout_check',
      sql`${table.checkout} IS NULL OR ${table.checkout} IN ('none', 'read', 'write')`
    ),
    check(
      'step_attempts_token_counts_non_negative_check',
      sql`(${table.inputTokens} IS NULL OR ${table.inputTokens} >= 0) AND (${table.outputTokens} IS NULL OR ${table.outputTokens} >= 0) AND (${table.cachedTokens} IS NULL OR ${table.cachedTokens} >= 0)`
    )
  ]
)

/** Each operation the Kitman API refused a StepAttempt as one only a person, or a wider grant, may take. */
export const stepAttemptRefusals = pgTable(
  'step_attempt_refusals',
  {
    stepAttemptId: text('step_attempt_id')
      .notNull()
      .references(() => stepAttempts.id, { onDelete: 'cascade' }),
    operation: text('operation').notNull(),
    refusedAt: timestamp('refused_at').defaultNow().notNull()
  },
  table => [primaryKey({ columns: [table.stepAttemptId, table.operation] })]
)

/** Immutable source payload retained when pre-cutover execution records become Loop attempts. */
const preCutoverExecutionHistoryKindSql = sql.raw("'agent" + "_run'")

export const stepAttemptHistory = pgTable(
  'step_attempt_history',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'restrict' }),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'restrict' }),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'restrict' }),
    stepAttemptId: text('step_attempt_id')
      .notNull()
      .references(() => stepAttempts.id, { onDelete: 'restrict' }),
    kind: text('kind').$type<`${'agent'}_${'run'}` | 'command'>().notNull(),
    sourceId: text('source_id').notNull(),
    payloadJson: jsonb('payload_json').$type<PersistedJsonObject>().notNull(),
    occurredAt: timestamp('occurred_at').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    uniqueIndex('step_attempt_history_kind_source_uidx').on(table.kind, table.sourceId),
    index('step_attempt_history_task_idx').on(table.taskId),
    index('step_attempt_history_run_idx').on(table.runId),
    index('step_attempt_history_attempt_occurred_idx').on(table.stepAttemptId, table.occurredAt),
    check('step_attempt_history_payload_object_check', sql`jsonb_typeof(${table.payloadJson}) = 'object'`),
    check('step_attempt_history_kind_check', sql`${table.kind} IN (${preCutoverExecutionHistoryKindSql}, 'command')`)
  ]
)

export const questions = pgTable(
  'questions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'restrict' }),
    taskId: text('task_id').references(() => tasks.id, { onDelete: 'restrict' }),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    stepKey: text('step_key').notNull(),
    waitId: text('wait_id').notNull(),
    taskThreadEntryId: text('task_thread_entry_id'),
    prompt: text('prompt').notNull(),
    /** A program's `ask`: the deferred its answer resolves. */
    deferredName: text('deferred_name'),
    /** An agent's `ask` from its StepAttempt, which reads the answer back. */
    stepAttemptId: text('step_attempt_id').references(() => stepAttempts.id, { onDelete: 'cascade' }),
    options: text('options').array(),
    /** Answering `Split` approves this split of the Task it was checked against. */
    splitJson: jsonb('split_json').$type<QuestionSplit>(),
    freeText: boolean('free_text').default(false).notNull(),
    /** The JSON Schema a program's structured answer decodes against. */
    answerSchemaJson: jsonb('answer_schema_json').$type<AnswerSchema>(),
    optionDescriptionsJson: jsonb('option_descriptions_json').$type<Record<string, string>>(),
    recommended: text('recommended'),
    recommendationReason: text('recommendation_reason'),
    informationOnly: boolean('information_only').default(false).notNull(),
    /** Set by Kitman when it opens: only a person may answer it, and it is never lowered. */
    humanOnly: boolean('human_only').default(false).notNull(),
    /** The operation refused to its Step attempt that made it human-only. */
    refusedOperation: text('refused_operation'),
    /** What its answer relies on, such as the head to merge, whoever answers it. */
    evidenceJson: jsonb('evidence_json').$type<QuestionEvidence>(),
    /** What the Run takes when nobody answers by `default_at`. */
    defaultValue: text('default_value'),
    defaultAt: timestamp('default_at'),
    responderPolicyJson: jsonb('responder_policy_json').$type<Question['responderPolicy']>().notNull(),
    /** `openQuestion`'s: settling it records `question.settled` rather than resuming the Run. */
    settlesAsEvent: boolean('settles_as_event').default(false).notNull(),
    /** A PM's Question: its kind, recommendation and reason, the PM Run that asked it and the Mission it names. One its agent asked from a Step has only `asked_by_run_id`. */
    pmKind: text('pm_kind').$type<NonNullable<Question['pm']>['kind']>(),
    pmRecommendation: text('pm_recommendation'),
    pmReason: text('pm_reason'),
    askedByRunId: text('asked_by_run_id'),
    /** `open` while a Mission or Vision PM has the turn on it, held by `pmTurnRunId` at `pmTurnLevel`; `ended` once that turn ended. */
    pmTurn: text('pm_turn').$type<'open' | 'ended'>(),
    /** Which PM level (`mission` or `vision`) holds the open turn; null when ended or not set (legacy open rows mean `mission`). */
    pmTurnLevel: text('pm_turn_level').$type<PmLevel>(),
    /** The pm-mission Child Run or Vision PM Run whose turn it is or was. */
    pmTurnRunId: text('pm_turn_run_id'),
    /** When the PM first read its `run.question_asked`, which starts its turn's limit. */
    pmTurnReadAt: timestamp('pm_turn_read_at'),
    /** When the PM's turn passed its limit unanswered, ending it. */
    pmTurnLapsedAt: timestamp('pm_turn_lapsed_at'),
    /** When the PM's turn ended, for whatever reason. */
    pmTurnEndedAt: timestamp('pm_turn_ended_at'),
    /** The PM Run that answered it. */
    answeredByRunId: text('answered_by_run_id'),
    /** A PM's typed answer on this Question: who answered, why, its kind, and the precedent it cited. */
    pmAnswerJson: jsonb('pm_answer_json').$type<{
      readonly answeredByRunId: string
      readonly reason: string
      readonly kind: PmAnswerKind
      readonly precedent: Precedent
    }>(),
    /** The PM Run that last handed it on. */
    handedOnByRunId: text('handed_on_by_run_id'),
    /** Every PM hand-on on this Question, oldest first. */
    handedOnJson: jsonb('handed_on_json').$type<
      readonly {
        readonly level: PmLevel
        readonly kind: PmQuestionKind
        readonly recommendation: string
        readonly reason: string
        readonly runId: string
      }[]
    >(),
    /** The rating of a PM's Question by the person it was put to: whether it was theirs to decide. */
    pmRatedMine: boolean('pm_rated_mine'),
    /** Answering it approves, or requests changes on, this ChangeRequest as the person who answers. */
    approvesChangeRequestId: text('approves_change_request_id'),
    /** The head answering `Approve` approves; refused once the ChangeRequest has moved past it. */
    approvesHeadCommitSha: text('approves_head_commit_sha'),
    /** Set on an overturn Question: the PM Decision it reopens, and the PM's chosen option id (when offered). */
    overturnsJson: jsonb('overturns_json').$type<QuestionOverturns>(),
    /** Which contract it was asked in; a `decision` one fills the decision columns and none of the old contract's. */
    contract: text('contract').$type<QuestionContract>().default('legacy').notNull(),
    decisionOptionsJson: jsonb('decision_options_json').$type<readonly DecisionOption[]>(),
    decisionRecommendationJson: jsonb('decision_recommendation_json').$type<DecisionRecommendation>(),
    decisionBlocksJson: jsonb('decision_blocks_json').$type<readonly QuestionBlock[]>(),
    /** The asker's own kind for the decision. */
    decisionKind: text('decision_kind').$type<PmQuestionKind>(),
    /** The option id a full-auto Team settles on at once. */
    autoOption: text('auto_option'),
    /** The option id a full-auto Team settles on at once while nobody attends the Run. */
    unattendedAutoOption: text('unattended_auto_option'),
    unansweredJson: jsonb('unanswered_json').$type<UnansweredRule>(),
    /** When its unanswered rule applies its option; null for one that waits. */
    unansweredAt: timestamp('unanswered_at'),
    /** The Tasks its asker names as held until it settles. */
    holdsTaskIds: text('holds_task_ids').array(),
    draftsJson: jsonb('drafts_json').$type<{ readonly schema: AnswerSchemaJson }>(),
    replyAgent: text('reply_agent'),
    /** The options its asker drafted in the conversation, in either contract. */
    draftedOptionsJson: jsonb('drafted_options_json').$type<readonly DraftedOption[]>(),
    askerWriting: boolean('asker_writing').default(false).notNull(),
    /** The highest sequence among a person's replies that a reply turn on this Question has finished handling. */
    replyHandledSequence: integer('reply_handled_sequence').default(0).notNull(),
    /** The lease id of the active reply turn answering a person's reply on this Question, if one is running. */
    replyTurnLeaseId: text('reply_turn_lease_id'),
    /** The sequence of the person's reply the active reply turn is answering. */
    replyTurnSequence: integer('reply_turn_sequence'),
    /** Whether `reply_to_question` recorded an asker reply during the active reply turn. */
    replyTurnReplied: boolean('reply_turn_replied').default(false).notNull(),
    /** Answering `Send` sends this prepared bug draft, with exactly this payload, as the answering person's Feedback. */
    confirmsFeedbackDraftId: text('confirms_feedback_draft_id'),
    confirmsFeedbackPayload: jsonb('confirms_feedback_payload').$type<JsonValue>(),
    /** Answering `Approve` approves these deploy files for the target of this deploy, a verification; `Refuse` ends it. */
    approvesDeployId: text('approves_deploy_id'),
    approvesDeployFilesJson: jsonb('approves_deploy_files_json').$type<DeployFiles>(),
    /** What it shows of them, with the versions last approved, which its answer replaces; null for one asked before it was kept. */
    deployFilesQuestionJson: jsonb('deploy_files_question_json').$type<DeployFilesQuestion>(),
    /** Kitman's own Question about a push the forge refused for a workflow file, while the agent works or once the work is finished: only its answer grants the Run that permission. */
    refusedPush: text('refused_push').$type<'working' | 'finished'>(),
    /** The verification whose finished work waits for the answer to its `refused_push`. */
    heldVerificationId: text('held_verification_id'),
    /** The host an agent asked to reach, which the answer allows or refuses. */
    networkHost: text('network_host'),
    /** Why the agent asked for `network_host`, in its own words, which a ChangeRequest that adds it says. */
    networkHostReason: text('network_host_reason'),
    /** The attempts that asked for `network_host`, which work on meanwhile and are each told the answer. */
    networkHostStepAttemptIdsJson: jsonb('network_host_step_attempt_ids_json').$type<readonly string[]>(),
    /** What proposes `network_host` for the repository since its answer, which that answer started or found. */
    networkHostProposalJson: jsonb('network_host_proposal_json').$type<NetworkHostProposal>(),
    pmMissionId: text('pm_mission_id'),
    /** The target date of `pmMissionId` a PM's deadline Question is about; with `freeText` a later date answers it too. */
    pmTargetDate: date('pm_target_date', { mode: 'string' }),
    status: text('status').$type<Question['status']>().default('open').notNull(),
    closedBecause: text('closed_because').$type<QuestionClosedReason>(),
    /** Pending undoable answer held until `pending_answer_settles_at`; null when none is pending. */
    pendingAnswerJson: jsonb('pending_answer_json').$type<NonNullable<Question['pendingAnswer']>>(),
    pendingAnswerSettlesAt: timestamp('pending_answer_settles_at'),
    answerJson: jsonb('answer_json').$type<NonNullable<Question['answer']>>(),
    resolutionOutcome: text('resolution_outcome'),
    resolvedAt: timestamp('resolved_at'),
    /** When resuming its stopped Run opened it again. */
    reopenedAt: timestamp('reopened_at'),
    ...timestamps
  },
  table => [
    index('questions_open_default_at_idx')
      .on(table.defaultAt)
      .where(sql`${table.status} = 'open'`),
    index('questions_open_unanswered_at_idx')
      .on(table.unansweredAt)
      .where(sql`${table.status} = 'open'`),
    index('questions_open_pending_settles_at_idx')
      .on(table.pendingAnswerSettlesAt)
      .where(sql`${table.status} = 'open' AND ${table.pendingAnswerSettlesAt} IS NOT NULL`),
    index('questions_task_status_created_idx').on(table.taskId, table.status, table.createdAt, table.id),
    index('questions_run_status_created_idx').on(table.runId, table.status, table.createdAt),
    index('questions_step_attempt_idx')
      .on(table.stepAttemptId)
      .where(sql`${table.stepAttemptId} IS NOT NULL`),
    index('questions_team_status_updated_idx').on(table.teamId, table.status, table.updatedAt, table.id),
    // My Teams' open Questions in no Team; the index above would read every Workspace's to find them.
    index('questions_teamless_status_idx')
      .on(table.workspaceId, table.status)
      .where(sql`${table.teamId} IS NULL`),
    index('questions_open_pm_turn_idx')
      .on(table.pmTurnRunId)
      .where(sql`${table.pmTurn} = 'open'`),
    index('questions_pm_target_date_idx')
      .on(table.pmMissionId, table.pmTargetDate)
      .where(sql`${table.pmTargetDate} IS NOT NULL`),
    uniqueIndex('questions_wait_uidx').on(table.waitId),
    index('questions_open_approvals_idx')
      .on(table.approvesChangeRequestId)
      .where(sql`${table.status} = 'open' AND ${table.approvesChangeRequestId} IS NOT NULL`),
    uniqueIndex('questions_open_deploy_approval_uidx')
      .on(table.approvesDeployId)
      .where(sql`${table.status} = 'open' AND ${table.approvesDeployId} IS NOT NULL`),
    uniqueIndex('questions_open_network_host_uidx')
      .on(table.runId, table.networkHost)
      .where(sql`${table.status} = 'open' AND ${table.networkHost} IS NOT NULL`),
    uniqueIndex('questions_open_held_verification_uidx')
      .on(table.heldVerificationId)
      .where(sql`${table.status} = 'open' AND ${table.heldVerificationId} IS NOT NULL`),
    uniqueIndex('questions_open_overturns_decision_uidx')
      .on(sql`(${table.overturnsJson}->>'decisionId')`)
      .where(sql`${table.status} = 'open' AND ${table.overturnsJson} IS NOT NULL`),
    uniqueIndex('questions_run_deferred_uidx')
      .on(table.runId, table.deferredName)
      .where(sql`${table.deferredName} IS NOT NULL`),
    check(
      'questions_status_check',
      sql`${table.status} IN ('open', 'answered', 'resume_requested', 'resumed', 'resume_failed', 'expired', 'no_longer_needed')`
    ),
    check(
      'questions_closed_because_check',
      sql`(${table.status} = 'no_longer_needed' AND ${table.closedBecause} IS NOT NULL AND ${table.closedBecause} IN ('run_ended', 'run_replaced', 'withdrawn')) OR (${table.status} <> 'no_longer_needed' AND ${table.closedBecause} IS NULL)`
    ),
    // A Question is in one contract or the other, never mixed.
    check(
      'questions_contract_check',
      sql`(${table.contract} = 'legacy' AND ${table.decisionOptionsJson} IS NULL AND ${table.decisionRecommendationJson} IS NULL AND ${table.decisionBlocksJson} IS NULL AND ${table.decisionKind} IS NULL AND ${table.autoOption} IS NULL AND ${table.unattendedAutoOption} IS NULL AND ${table.unansweredJson} IS NULL AND ${table.holdsTaskIds} IS NULL AND ${table.draftsJson} IS NULL AND ${table.replyAgent} IS NULL) OR (${table.contract} = 'decision' AND ${table.decisionRecommendationJson} IS NOT NULL AND ${table.options} IS NULL AND ${table.optionDescriptionsJson} IS NULL AND ${table.recommended} IS NULL AND ${table.recommendationReason} IS NULL AND NOT ${table.informationOnly} AND NOT ${table.freeText} AND ${table.defaultValue} IS NULL AND ${table.defaultAt} IS NULL)`
    )
  ]
)

/** A Question's conversation: people's replies, and those of the Steps of the Run that asked. */
export const questionMessages = pgTable(
  'question_messages',
  {
    id: text('id').primaryKey(),
    questionId: text('question_id')
      .notNull()
      .references(() => questions.id, { onDelete: 'cascade' }),
    /** Its place in the conversation, from 1. */
    sequence: integer('sequence').notNull(),
    /** Set for a person's reply; the asker's has its Run and Step instead. */
    userId: text('user_id'),
    runId: text('run_id'),
    stepKey: text('step_key'),
    words: text('words').notNull(),
    draftedOptionId: text('drafted_option_id'),
    idempotencyKey: text('idempotency_key').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    uniqueIndex('question_messages_question_sequence_uidx').on(table.questionId, table.sequence),
    uniqueIndex('question_messages_idempotency_uidx').on(table.questionId, table.idempotencyKey),
    check('question_messages_sequence_check', sql`${table.sequence} > 0`),
    check(
      'question_messages_author_check',
      sql`(${table.userId} IS NOT NULL AND ${table.runId} IS NULL AND ${table.stepKey} IS NULL AND ${table.draftedOptionId} IS NULL) OR (${table.userId} IS NULL AND ${table.runId} IS NOT NULL AND ${table.stepKey} IS NOT NULL)`
    )
  ]
)

export const workSessionUpdates = pgTable(
  'work_session_updates',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').references(() => workSessions.id, { onDelete: 'cascade' }),
    taskId: text('task_id').references(() => tasks.id, { onDelete: 'cascade' }),
    /** A program agent Step records its SessionUpdates against its StepAttempt. */
    stepAttemptId: text('step_attempt_id').references(() => stepAttempts.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    content: text('content').notNull(),
    metadataJson: jsonb('metadata_json').$type<PersistedJsonObject>().default({}).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    index('work_session_updates_session_id_idx').on(table.sessionId),
    index('work_session_updates_task_id_idx').on(table.taskId),
    index('work_session_updates_step_attempt_idx').on(table.stepAttemptId, table.createdAt),
    check(
      'work_session_updates_owner_check',
      sql`(${table.sessionId} IS NOT NULL AND ${table.taskId} IS NOT NULL) OR ${table.stepAttemptId} IS NOT NULL`
    ),
    foreignKey({
      name: 'work_session_updates_session_task_fkey',
      columns: [table.sessionId, table.taskId],
      foreignColumns: [workSessions.id, workSessions.taskId]
    }).onDelete('cascade')
  ]
)

export const changeRequests = pgTable(
  'change_requests',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    stepAttemptId: text('step_attempt_id').references(() => stepAttempts.id),
    repoBindingId: text('repo_binding_id')
      .notNull()
      .references(() => repoBindings.id),
    provider: text('provider').$type<RepoBindingProvider>().notNull(),
    host: text('host').notNull(),
    owner: text('owner').notNull(),
    repositoryName: text('repository_name').notNull(),
    providerRepositoryId: text('provider_repository_id').notNull(),
    url: text('url').notNull(),
    externalId: text('external_id').notNull(),
    title: text('title').notNull(),
    sourceBranch: text('source_branch').notNull(),
    targetBranch: text('target_branch').notNull(),
    status: text('status').$type<ChangeRequestStatus>().notNull(),
    draft: boolean('draft').default(false).notNull(),
    providerMetadataJson: jsonb('provider_metadata_json').$type<ChangeRequestProviderMetadata>().default({}).notNull(),
    /** The commit its merge left on the target branch; null until it merges, or while the forge has not said. */
    mergeRevision: text('merge_revision'),
    /** When the merge revision is a merge commit: the target's commit it joined, and the head that merged. */
    mergedOnto: text('merged_onto'),
    mergedHead: text('merged_head'),
    /** The head Kitman last looked at for an approved revision; reconciliation stores a head without looking. */
    walkedHead: text('walked_head'),
    /** How often the forge, asked for a merge revision this still lacks, answered naming none. */
    mergeRevisionLookups: integer('merge_revision_lookups').default(0).notNull(),
    /** How often asking the forge for that revision failed, as when it was down or refused Kitman's credentials. */
    mergeRevisionFailures: integer('merge_revision_failures').default(0).notNull(),
    /** When reconciliation last asked the forge for that revision, answered or not. */
    mergeRevisionAskedAt: timestamp('merge_revision_asked_at'),
    /** When it merged: as its forge says, else when Kitman first saw it merged. A trigger keeps the earliest. */
    mergedAt: timestamp('merged_at'),
    /** When a Run first found it in, or put it in, its forge's merge queue; null once one found or took it out. */
    mergeQueuedAt: timestamp('merge_queued_at'),
    /** The last time a report said it had not merged; null where none did. */
    mergedAfter: timestamp('merged_after'),
    /** When a revert took the merged change out of its target branch; null while it is in. */
    revertedAt: timestamp('reverted_at'),
    /** The commit that reverted it, where known. */
    revertedByRevision: text('reverted_by_revision'),
    lastObservedAt: timestamp('last_observed_at').notNull(),
    createdByActorType: text('created_by_actor_type').$type<ActorType>().notNull(),
    createdByActorId: text('created_by_actor_id').notNull(),
    ...timestamps
  },
  table => [
    index('change_requests_provider_lookup_idx').on(
      table.workspaceId,
      table.provider,
      table.host,
      table.owner,
      table.repositoryName,
      table.externalId
    ),
    index('change_requests_team_status_updated_idx').on(table.teamId, table.status, table.updatedAt, table.id),
    // A Team's change requests in any status, as the inbox lists them; the index above reads every one to sort them.
    index('change_requests_team_updated_idx').on(table.teamId, table.updatedAt, table.id),
    index('change_requests_step_attempt_id_idx').on(table.stepAttemptId),
    // The merged ChangeRequests reconciliation still asks the forge for a merge revision.
    index('change_requests_merged_unrevised_idx')
      .on(table.mergeRevisionAskedAt.asc().nullsFirst(), table.lastObservedAt, table.id)
      .where(sql`${table.status} = 'merged' AND ${table.mergeRevision} IS NULL`),
    index('change_requests_open_observed_idx')
      .on(table.lastObservedAt, table.id)
      .where(sql`${table.status} = 'open'`),
    index('change_requests_reconciliation_required_idx')
      .on(table.lastObservedAt, table.id)
      .where(sql`(${table.providerMetadataJson}->>'reconciliationState') = 'required'`),
    // A Release's ChangeRequests, whose merge revision is one of its commits, and a repository's approved revisions a branch's head is walked through.
    index('change_requests_repo_merge_revision_idx')
      .on(table.repoBindingId, table.mergeRevision)
      .where(sql`${table.mergeRevision} IS NOT NULL`),
    index('change_requests_created_by_actor_idx').on(table.createdByActorType, table.createdByActorId),
    uniqueIndex('change_requests_provider_external_uidx').on(
      table.repoBindingId,
      table.provider,
      table.host,
      table.providerRepositoryId,
      table.externalId
    ),
    uniqueIndex('change_requests_id_team_id_uidx').on(table.id, table.teamId),
    foreignKey({
      name: 'change_requests_step_attempt_team_fkey',
      columns: [table.stepAttemptId, table.teamId],
      foreignColumns: [stepAttempts.id, stepAttempts.teamId]
    }),
    check('change_requests_status_check', sql`${table.status} IN ('draft', 'open', 'closed', 'merged')`),
    check(
      'change_requests_merge_revision_counters_check',
      sql`${table.mergeRevisionLookups} >= 0 AND ${table.mergeRevisionFailures} >= 0`
    )
  ]
)

/**
 * A Task a ChangeRequest delivers; a ChangeRequest relates to any number of Tasks and a Task to any number of
 * ChangeRequests. An unlinked row stays as that Task's suppression, so the same signal does not link it again.
 */
export const changeRequestTasks = pgTable(
  'change_request_tasks',
  {
    changeRequestId: text('change_request_id')
      .notNull()
      .references(() => changeRequests.id, { onDelete: 'cascade' }),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').notNull(),
    linkedByActorType: text('linked_by_actor_type').$type<ActorType>().notNull(),
    linkedByActorId: text('linked_by_actor_id').notNull(),
    unlinkedAt: timestamp('unlinked_at'),
    ...timestamps
  },
  table => [
    primaryKey({ columns: [table.changeRequestId, table.taskId] }),
    index('change_request_tasks_task_idx').on(table.taskId, table.changeRequestId)
  ]
)

/**
 * A Release: a tag published on a repository's forge, by a Run's `release` Step or outside Kitman. What it contains is
 * read from the forge as `release_commits`, never claimed.
 */
export const releases = pgTable(
  'releases',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    /** The Team of the Run that cut it, else the repository's; the Workspace's when null. */
    teamId: text('team_id').references(() => teams.id, { onDelete: 'set null' }),
    repoBindingId: text('repo_binding_id')
      .notNull()
      .references(() => repoBindings.id, { onDelete: 'cascade' }),
    tag: text('tag').notNull(),
    version: text('version').notNull(),
    prerelease: boolean('prerelease').notNull(),
    /** The commit tagged; null while the forge has not said. */
    revision: text('revision'),
    branch: text('branch'),
    /** The forge squashed the branch a Release landed to make `revision`, so the tags on that branch are not its ancestors. */
    squashed: boolean('squashed').default(false).notNull(),
    /** The previous full version's tag; null for none, or while `previousKnown` is false. */
    previousTag: text('previous_tag'),
    /** Whether `previousTag` is settled: from what the Run that cut it named, or read from the forge's tags. */
    previousKnown: boolean('previous_known').default(false).notNull(),
    title: text('title'),
    notes: text('notes').default('').notNull(),
    url: text('url'),
    runId: text('run_id').references(() => runs.id, { onDelete: 'set null' }),
    source: text('source').$type<'run' | 'forge'>().notNull(),
    /** Release's `adopt` Step recorded a tag already on the repository, which Kitman has no record of publishing. */
    adopted: boolean('adopted').default(false).notNull(),
    state: text('state').$type<'pending' | 'read' | 'unreadable'>().default('pending').notNull(),
    /** How often reading its contents from the forge failed. */
    readFailures: integer('read_failures').default(0).notNull(),
    readAskedAt: timestamp('read_asked_at'),
    /** When `release.published` was recorded for it; null until then. */
    announcedAt: timestamp('announced_at'),
    publishedAt: timestamp('published_at').notNull(),
    ...timestamps
  },
  table => [
    uniqueIndex('releases_repo_tag_uidx').on(table.repoBindingId, table.tag),
    index('releases_workspace_published_idx').on(table.workspaceId, table.publishedAt, table.id),
    index('releases_pending_idx')
      .on(table.readAskedAt.asc().nullsFirst(), table.id)
      .where(sql`${table.state} = 'pending'`),
    check('releases_source_check', sql`${table.source} IN ('run', 'forge')`),
    check('releases_state_check', sql`${table.state} IN ('pending', 'read', 'unreadable')`)
  ]
)

/**
 * When a Task became released, by the full Release that made it so, and the Mission and Vision it was in then. Leaving
 * released, by a revert or a change not yet released, marks the row; becoming released again records another.
 */
export const taskReleases = pgTable(
  'task_releases',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    missionId: text('mission_id').references(() => missions.id, { onDelete: 'set null' }),
    visionId: text('vision_id').references(() => visions.id, { onDelete: 'set null' }),
    releaseId: text('release_id').references(() => releases.id, { onDelete: 'set null' }),
    releaseRunId: text('release_run_id').references(() => runs.id, { onDelete: 'set null' }),
    releaseTag: text('release_tag').notNull(),
    /** The full Release's publish time. */
    releasedAt: timestamp('released_at').notNull(),
    revertedAt: timestamp('reverted_at'),
    /** Recorded by the migration for a Task already released then, with the Mission it was in at that time. */
    backfilled: boolean('backfilled').default(false).notNull(),
    createdAt: timestamp('created_at').notNull()
  },
  table => [
    index('task_releases_task_idx').on(table.taskId),
    index('task_releases_mission_idx')
      .on(table.missionId)
      .where(sql`${table.missionId} IS NOT NULL`),
    index('task_releases_vision_idx')
      .on(table.visionId)
      .where(sql`${table.visionId} IS NOT NULL`),
    index('task_releases_release_idx')
      .on(table.releaseId)
      .where(sql`${table.releaseId} IS NOT NULL`),
    index('task_releases_release_run_idx')
      .on(table.releaseRunId)
      .where(sql`${table.releaseRunId} IS NOT NULL`),
    uniqueIndex('task_releases_task_released_uidx')
      .on(table.taskId)
      .where(sql`${table.revertedAt} IS NULL`),
    index('task_releases_workspace_released_idx').on(table.workspaceId, table.releasedAt)
  ]
)

/** A deploy of a tag to a repository's Deploy Target, as a Loop or a `deploy` Event reported it. */
export const deploys = pgTable(
  'deploys',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    /** The Team of the Run or Event that recorded it, else the repository's; the Workspace's when null. */
    teamId: text('team_id').references(() => teams.id, { onDelete: 'set null' }),
    repoBindingId: text('repo_binding_id')
      .notNull()
      .references(() => repoBindings.id, { onDelete: 'cascade' }),
    target: text('target').notNull(),
    tag: text('tag').notNull(),
    revision: text('revision'),
    /** The released tag that supplied the deploy script, on a target that names Runners. */
    scriptTag: text('script_tag'),
    status: text('status').$type<'deployed' | 'failed' | 'rolled_back' | 'rollback_failed'>().notNull(),
    detail: text('detail'),
    source: text('source').$type<'run' | 'event'>().notNull(),
    runId: text('run_id').references(() => runs.id, { onDelete: 'set null' }),
    eventId: text('event_id'),
    /** `run:<runId>:<step>` or `event:<eventId>`, so a retried Step or Event records once. */
    sourceKey: text('source_key').notNull(),
    deployedAt: timestamp('deployed_at').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    uniqueIndex('deploys_source_key_uidx').on(table.workspaceId, table.sourceKey),
    index('deploys_target_idx').on(table.repoBindingId, table.target, table.deployedAt, table.id),
    index('deploys_workspace_deployed_idx').on(table.workspaceId, table.deployedAt, table.id),
    check('deploys_source_check', sql`${table.source} IN ('run', 'event')`),
    check('deploys_status_check', sql`${table.status} IN ('deployed', 'failed', 'rolled_back', 'rollback_failed')`)
  ]
)

/**
 * A merge into its repository's default branch that waits for a Release under the `drain` trigger. All of a
 * repository's go at once: when nothing lands there any more, or when the first of them is due.
 */
export const releaseDrainMerges = pgTable(
  'release_drain_merges',
  {
    changeRequestId: text('change_request_id')
      .primaryKey()
      .references(() => changeRequests.id, { onDelete: 'cascade' }),
    repoBindingId: text('repo_binding_id')
      .notNull()
      .references(() => repoBindings.id, { onDelete: 'cascade' }),
    /** When it has waited its longest, as the trigger said when it merged. */
    dueAt: timestamp('due_at').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [index('release_drain_merges_repository_idx').on(table.repoBindingId, table.dueAt)]
)

/** A commit a Release has that its previous full version lacks, as the forge listed them. */
export const releaseCommits = pgTable(
  'release_commits',
  {
    releaseId: text('release_id')
      .notNull()
      .references(() => releases.id, { onDelete: 'cascade' }),
    revision: text('revision').notNull()
  },
  table => [
    primaryKey({ columns: [table.releaseId, table.revision] }),
    index('release_commits_revision_idx').on(table.revision)
  ]
)

/**
 * The digests of the images a Release's tag was built as, one row for each platform. The first build for a platform keeps
 * them, and no later one replaces them.
 */
export const releaseBuildDigests = pgTable(
  'release_build_digests',
  {
    releaseId: text('release_id')
      .notNull()
      .references(() => releases.id, { onDelete: 'cascade' }),
    platform: text('platform').$type<BuildPlatform>().notNull(),
    /** Each image's digest, by the image's name. */
    digestsJson: jsonb('digests_json').$type<BuildDigests>().notNull(),
    /** The Run that built them. */
    runId: text('run_id').references(() => runs.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    primaryKey({ columns: [table.releaseId, table.platform] }),
    index('release_build_digests_run_idx').on(table.runId),
    check('release_build_digests_platform_check', sql`${table.platform} IN ('linux/amd64', 'linux/arm64')`)
  ]
)

export const changeRequestObservations = pgTable(
  'change_request_observations',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id'),
    changeRequestId: text('change_request_id').notNull(),
    status: text('status').$type<ChangeRequestStatus>().notNull(),
    draft: boolean('draft').notNull(),
    headSha: text('head_sha'),
    baseSha: text('base_sha'),
    providerObjectDigest: text('provider_object_digest'),
    safeEvidenceJson: jsonb('safe_evidence_json').$type<PersistedJsonObject>().default({}).notNull(),
    observedAt: timestamp('observed_at').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    check('change_request_observations_status_check', sql`${table.status} IN ('draft', 'open', 'closed', 'merged')`),
    check(
      'change_request_observations_sha_check',
      sql`(${table.headSha} IS NULL OR ${table.headSha} ~ '^[a-fA-F0-9]{7,64}$') AND (${table.baseSha} IS NULL OR ${table.baseSha} ~ '^[a-fA-F0-9]{7,64}$')`
    ),
    check(
      'change_request_observations_digest_check',
      sql`${table.providerObjectDigest} IS NULL OR ${table.providerObjectDigest} ~ '^[a-f0-9]{64}$'`
    ),
    foreignKey({
      name: 'change_request_observations_request_team_fkey',
      columns: [table.changeRequestId, table.teamId],
      foreignColumns: [changeRequests.id, changeRequests.teamId]
    }).onDelete('cascade'),
    foreignKey({
      name: 'change_request_observations_team_workspace_fkey',
      columns: [table.teamId, table.workspaceId],
      foreignColumns: [teams.id, teams.organizationId]
    }).onDelete('cascade')
  ]
)

export const changeRequestReviews = pgTable(
  'change_request_reviews',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    changeRequestId: text('change_request_id').notNull(),
    sessionId: text('session_id').references(() => workSessions.id, {
      onDelete: 'set null'
    }),
    stepAttemptId: text('step_attempt_id').references(() => stepAttempts.id, {
      onDelete: 'set null'
    }),
    reviewerActorType: text('reviewer_actor_type').$type<ActorType>(),
    reviewerActorId: text('reviewer_actor_id'),
    outcome: text('outcome').$type<ChangeRequestReviewOutcome>().notNull(),
    /** The head revision reviewed; an approval approves only this commit. */
    headCommitSha: text('head_commit_sha'),
    summary: text('summary').notNull(),
    providerActionRefsJson: jsonb('provider_action_refs_json')
      .$type<readonly ChangeRequestReviewProviderActionRef[]>()
      .default([])
      .notNull(),
    /** The Run a person's request for changes sent its note to, as steers: one per part. */
    deliveryRunId: text('delivery_run_id'),
    deliveryMessageIds: jsonb('delivery_message_ids').$type<readonly string[]>(),
    /** Why the note did not reach a Run. */
    deliveryError: text('delivery_error'),
    ...timestamps
  },
  table => [
    index('change_request_reviews_team_id_idx').on(table.teamId),
    index('change_request_reviews_change_request_created_idx').on(table.changeRequestId, table.createdAt, table.id),
    index('change_request_reviews_step_attempt_id_idx').on(table.stepAttemptId),
    index('change_request_reviews_session_id_idx').on(table.sessionId),
    index('change_request_reviews_outcome_idx').on(table.outcome),
    index('change_request_reviews_head_idx').on(table.headCommitSha),
    index('change_request_reviews_reviewer_actor_idx').on(table.reviewerActorType, table.reviewerActorId),
    foreignKey({
      name: 'change_request_reviews_change_request_team_fkey',
      columns: [table.changeRequestId, table.teamId],
      foreignColumns: [changeRequests.id, changeRequests.teamId]
    }).onDelete('cascade'),
    foreignKey({
      name: 'change_request_reviews_step_attempt_team_fkey',
      columns: [table.stepAttemptId, table.teamId],
      foreignColumns: [stepAttempts.id, stepAttempts.teamId]
    })
  ]
)

/** A comment a person anchored to lines of a ChangeRequest's diff, submitted with their review. */
export const changeRequestReviewComments = pgTable(
  'change_request_review_comments',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    changeRequestId: text('change_request_id')
      .notNull()
      .references(() => changeRequests.id, { onDelete: 'cascade' }),
    reviewId: text('review_id')
      .notNull()
      .references(() => changeRequestReviews.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    path: text('path').notNull(),
    side: text('side').$type<'base' | 'head'>().notNull(),
    startLine: integer('start_line').notNull(),
    endLine: integer('end_line').notNull(),
    headCommitSha: text('head_commit_sha').notNull(),
    linesDigest: text('lines_digest'),
    body: text('body').notNull(),
    authorActorType: text('author_actor_type').$type<ActorType>(),
    authorActorId: text('author_actor_id'),
    resolvedAt: timestamp('resolved_at'),
    resolvedByActorId: text('resolved_by_actor_id'),
    ...timestamps
  },
  table => [
    index('change_request_review_comments_change_request_idx').on(table.changeRequestId, table.createdAt),
    index('change_request_review_comments_review_idx').on(table.reviewId, table.position),
    check('change_request_review_comments_side_check', sql`${table.side} IN ('base', 'head')`),
    check(
      'change_request_review_comments_lines_check',
      sql`${table.startLine} >= 1 AND ${table.endLine} >= ${table.startLine}`
    ),
    check('change_request_review_comments_head_check', sql`${table.headCommitSha} ~ '^[a-fA-F0-9]{7,64}$'`)
  ]
)

export const taskThreadEntries = pgTable(
  'task_thread_entries',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').references(() => workSessions.id, {
      onDelete: 'set null'
    }),
    replyToEntryId: text('reply_to_entry_id'),
    kind: text('kind').notNull(),
    content: text('content').notNull(),
    metadataJson: jsonb('metadata_json').$type<PersistedJsonObject>().default({}).notNull(),
    actorType: text('actor_type').notNull(),
    actorId: text('actor_id').notNull(),
    delegatedByUserId: text('delegated_by_user_id'),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    index('task_thread_entries_task_created_idx').on(table.taskId, table.createdAt, table.id),
    index('task_thread_entries_session_id_idx').on(table.sessionId),
    index('task_thread_entries_reply_to_entry_id_idx').on(table.replyToEntryId)
  ]
)

/** One row per actor and reaction on a thread entry. */
export const taskThreadReactions = pgTable(
  'task_thread_reactions',
  {
    entryId: text('entry_id')
      .notNull()
      .references(() => taskThreadEntries.id, { onDelete: 'cascade' }),
    reaction: text('reaction').notNull(),
    actorType: text('actor_type').notNull(),
    actorId: text('actor_id').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [primaryKey({ columns: [table.entryId, table.reaction, table.actorType, table.actorId] })]
)

export const taskLinks = pgTable(
  'task_links',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    url: text('url').notNull(),
    title: text('title'),
    provider: text('provider'),
    externalId: text('external_id'),
    metadataJson: jsonb('metadata_json').$type<PersistedJsonObject>().default({}).notNull(),
    createdByActorType: text('created_by_actor_type').notNull(),
    createdByActorId: text('created_by_actor_id').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    index('task_links_task_id_idx').on(table.taskId),
    // A webhook's link lookup; a merge request's number repeats in every repository, so the Workspace leads.
    index('task_links_workspace_provider_external_idx').on(table.workspaceId, table.provider, table.externalId)
  ]
)

export const taskAssets = pgTable(
  'task_assets',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').references(() => workSessions.id, {
      onDelete: 'set null'
    }),
    storageProvider: text('storage_provider').default('s3').notNull(),
    bucket: text('bucket').notNull(),
    objectKey: text('object_key').notNull(),
    filename: text('filename').notNull(),
    contentType: text('content_type').notNull(),
    byteSize: integer('byte_size').notNull(),
    checksumSha256: text('checksum_sha256').notNull(),
    description: text('description'),
    status: text('status').default('pending').notNull(),
    createdByActorType: text('created_by_actor_type').notNull(),
    createdByActorId: text('created_by_actor_id').notNull(),
    delegatedByUserId: text('delegated_by_user_id'),
    /** Until then its upload URL can still put the object back, so disposal waits. */
    uploadExpiresAt: timestamp('upload_expires_at').notNull(),
    deletedAt: timestamp('deleted_at'),
    ...timestamps
  },
  table => [
    index('task_assets_task_status_created_idx').on(table.taskId, table.status, table.createdAt, table.id),
    index('task_assets_session_id_idx').on(table.sessionId),
    index('task_assets_workspace_status_idx').on(table.workspaceId, table.status),
    uniqueIndex('task_assets_bucket_object_key_uidx').on(table.bucket, table.objectKey)
  ]
)

/**
 * Canonical, append-only task timeline ledger. Payloads hold only validated
 * safe summaries and evidence references; source records remain authoritative
 * for any protected content.
 */
export const taskExecutionRecords = pgTable(
  'task_execution_records',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'restrict' }),
    sequence: bigserial('sequence', { mode: 'bigint' }).notNull(),
    occurredAt: timestamp('occurred_at').notNull(),
    kind: text('kind').notNull(),
    sourceKind: text('source_kind').notNull(),
    sourceId: text('source_id').notNull(),
    sessionId: text('session_id').references(() => workSessions.id, { onDelete: 'set null' }),
    runId: text('run_id').references(() => runs.id, { onDelete: 'set null' }),
    stepAttemptId: text('step_attempt_id').references(() => stepAttempts.id, { onDelete: 'set null' }),
    questionId: text('question_id').references(() => questions.id, { onDelete: 'set null' }),
    taskThreadEntryId: text('task_thread_entry_id').references(() => taskThreadEntries.id, { onDelete: 'set null' }),
    taskAssetId: text('task_asset_id').references(() => taskAssets.id, { onDelete: 'set null' }),
    auditEventId: text('audit_event_id').references(() => auditEvents.id, { onDelete: 'set null' }),
    summary: text('summary').notNull(),
    evidenceJson: jsonb('evidence_json').$type<PersistedJsonObject>().default({}).notNull(),
    redactionStatus: text('redaction_status').default('visible').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    uniqueIndex('task_execution_records_task_source_uidx').on(table.taskId, table.sourceKind, table.sourceId),
    uniqueIndex('task_execution_records_task_sequence_uidx').on(table.taskId, table.sequence),
    index('task_execution_records_task_occurred_idx').on(table.taskId, table.occurredAt, table.sequence),
    index('task_execution_records_run_idx').on(table.runId),
    check('task_execution_records_evidence_object_check', sql`jsonb_typeof(${table.evidenceJson}) = 'object'`),
    check(
      'task_execution_records_redaction_status_check',
      sql`${table.redactionStatus} IN ('visible', 'redacted', 'unavailable')`
    )
  ]
)

export const contextPacks = pgTable(
  'context_packs',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    mode: text('mode').notNull(),
    contentMarkdown: text('content_markdown').notNull(),
    launchBriefJson: jsonb('launch_brief_json')
      .$type<ContextPackLaunchBrief>()
      .default({
        mode: 'implementation',
        taskTitle: 'Unknown task',
        teamName: 'Unknown team',
        summary: 'No launch brief recorded.'
      })
      .notNull(),
    contextIndexJson: jsonb('context_index_json').$type<readonly ContextPackIndexEntry[]>().default([]).notNull(),
    retrievalRefsJson: jsonb('retrieval_refs_json').$type<readonly ContextPackRetrievalRef[]>().default([]).notNull(),
    relevanceSummaryJson: jsonb('relevance_summary_json')
      .$type<ContextPackRelevanceSummary>()
      .default({ included: [], omitted: [], notes: [] })
      .notNull(),
    budgetJson: jsonb('budget_json')
      .$type<ContextPackBudget>()
      .default({
        maxMarkdownChars: 100000,
        markdownChars: 0,
        indexedItemCount: 0,
        retrievalRefCount: 0
      })
      .notNull(),
    includedKitIdsJson: jsonb('included_kit_ids_json').$type<readonly string[]>().default([]).notNull(),
    includedMemoryIdsJson: jsonb('included_memory_ids_json').$type<readonly string[]>().default([]).notNull(),
    includedDecisionIdsJson: jsonb('included_decision_ids_json').$type<readonly string[]>().default([]).notNull(),
    includedProposalIdsJson: jsonb('included_proposal_ids_json').$type<readonly string[]>().default([]).notNull(),
    includedSessionIdsJson: jsonb('included_session_ids_json').$type<readonly string[]>().default([]).notNull(),
    createdByActorType: text('created_by_actor_type').notNull(),
    createdByActorId: text('created_by_actor_id').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    index('context_packs_task_mode_created_idx').on(table.taskId, table.mode, table.createdAt, table.id),
    index('context_packs_team_id_idx').on(table.teamId)
  ]
)

export const contextFeedback = pgTable(
  'context_feedback',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    contextPackId: text('context_pack_id')
      .notNull()
      .references(() => contextPacks.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').references(() => workSessions.id, {
      onDelete: 'set null'
    }),
    stepAttemptId: text('step_attempt_id').references(() => stepAttempts.id, {
      onDelete: 'set null'
    }),
    kind: text('kind').$type<ContextRelevanceFeedbackKind>().notNull(),
    retrievalRefKind: text('retrieval_ref_kind'),
    retrievalRefId: text('retrieval_ref_id'),
    content: text('content').notNull(),
    evidence: text('evidence'),
    generatedProposalId: text('generated_proposal_id').references(() => proposals.id, { onDelete: 'set null' }),
    createdByActorType: text('created_by_actor_type').$type<ActorType>().notNull(),
    createdByActorId: text('created_by_actor_id').notNull(),
    delegatedByUserId: text('delegated_by_user_id'),
    createdAt: timestamp('created_at').defaultNow().notNull()
  },
  table => [
    index('context_feedback_context_pack_created_idx').on(table.contextPackId, table.createdAt, table.id),
    index('context_feedback_task_created_idx').on(table.taskId, table.createdAt, table.id),
    index('context_feedback_session_id_idx').on(table.sessionId),
    index('context_feedback_step_attempt_id_idx').on(table.stepAttemptId),
    index('context_feedback_generated_proposal_idx').on(table.generatedProposalId)
  ]
)

const untypedHalfvec = customType<{ data: readonly number[]; driverData: string }>({
  dataType: () => 'halfvec',
  toDriver: value => JSON.stringify(value),
  // SAFETY: pgvector formats halfvec columns as JSON number arrays like `[1,0.5,-0.25]`.
  fromDriver: value => JSON.parse(value) as number[]
})

export const contextEmbeddings = pgTable(
  'context_embeddings',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    ownerTeamId: text('owner_team_id').references(() => teams.id, {
      onDelete: 'cascade'
    }),
    embedderId: text('embedder_id')
      .notNull()
      .references(() => embedders.id, { onDelete: 'cascade' }),
    sourceType: text('source_type').notNull(),
    sourceId: text('source_id').notNull(),
    parentType: text('parent_type').notNull(),
    parentId: text('parent_id').notNull(),
    sliceKind: text('slice_kind').notNull(),
    sliceId: text('slice_id').notNull(),
    contentHash: text('content_hash').notNull(),
    slicerVersion: text('slicer_version').notNull(),
    embedding: untypedHalfvec('embedding').notNull(),
    ...timestamps
  },
  table => [
    uniqueIndex('context_embeddings_embedder_source_slice_uidx').on(
      table.embedderId,
      table.sourceType,
      table.sourceId,
      table.sliceId
    ),
    index('context_embeddings_workspace_source_idx').on(table.workspaceId, table.sourceType, table.sourceId),
    index('context_embeddings_parent_idx').on(table.parentType, table.parentId)
  ]
)

/** Per-source embedding status and coalescing job for an Embedder space. */
export const embeddingSources = pgTable(
  'embedding_sources',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    embedderId: text('embedder_id')
      .notNull()
      .references(() => embedders.id, { onDelete: 'cascade' }),
    sourceType: text('source_type').notNull(),
    sourceId: text('source_id').notNull(),
    parentType: text('parent_type').notNull(),
    parentId: text('parent_id').notNull(),
    ownerTeamId: text('owner_team_id').references(() => teams.id, { onDelete: 'cascade' }),
    status: text('status').$type<EmbeddingSourceStatus>().notNull(),
    generation: bigint('generation', { mode: 'bigint' })
      .notNull()
      .default(sql`1`),
    contentHash: text('content_hash'),
    error: text('error'),
    enqueuedAt: timestamp('enqueued_at').defaultNow().notNull(),
    embeddedAt: timestamp('embedded_at'),
    leaseWorkUnitId: text('lease_work_unit_id')
  },
  table => [
    primaryKey({ columns: [table.embedderId, table.sourceType, table.sourceId] }),
    index('embedding_sources_workspace_source_idx').on(table.workspaceId, table.sourceType, table.sourceId),
    index('embedding_sources_parent_idx').on(table.parentType, table.parentId),
    index('embedding_sources_embedder_status_idx').on(table.embedderId, table.status, table.enqueuedAt),
    index('embedding_sources_lease_work_unit_idx')
      .on(table.leaseWorkUnitId)
      .where(sql`${table.leaseWorkUnitId} IS NOT NULL`),
    check('embedding_sources_status_check', sql`${table.status} IN ('pending', 'active', 'stale', 'failed')`)
  ]
)

/** Daily embedding request and token counts per Workspace, Embedder, and purpose. */
export const embeddingUsage = pgTable(
  'embedding_usage',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    embedderId: text('embedder_id')
      .notNull()
      .references(() => embedders.id, { onDelete: 'cascade' }),
    day: date('day', { mode: 'string' }).notNull(),
    purpose: text('purpose').$type<EmbeddingUsagePurpose>().notNull(),
    requests: bigint('requests', { mode: 'number' }).notNull().default(0),
    inputTokens: bigint('input_tokens', { mode: 'number' }).notNull().default(0),
    unreportedRequests: bigint('unreported_requests', { mode: 'number' }).notNull().default(0)
  },
  table => [
    primaryKey({ columns: [table.embedderId, table.day, table.purpose] }),
    index('embedding_usage_workspace_day_idx').on(table.workspaceId, table.day),
    check('embedding_usage_purpose_check', sql`${table.purpose} IN ('index', 'query')`)
  ]
)

/** Last time each Workspace had an embedding Work Unit claimed, for fair turn-taking. */
export const embeddingTurns = pgTable(
  'embedding_turns',
  {
    workspaceId: text('workspace_id')
      .primaryKey()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    lastClaimedAt: timestamp('last_claimed_at').notNull()
  },
  table => [index('embedding_turns_last_claimed_at_idx').on(table.lastClaimedAt)]
)

/** Per-(Embedder, source kind) enumeration cursor and completion marker for backfill and new-kind catch-up. */
export const embedderKindEnumerations = pgTable(
  'embedder_kind_enumerations',
  {
    embedderId: text('embedder_id')
      .notNull()
      .references(() => embedders.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    cursor: text('cursor'),
    completedAt: timestamp('completed_at')
  },
  table => [primaryKey({ columns: [table.embedderId, table.kind] })]
)
