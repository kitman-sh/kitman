import type {
  MeasureAdd as MeasureAddSchema,
  MeasureList as MeasureListSchema,
  MeasureRecord as MeasureRecordSchema,
  MeasureRecording as MeasureRecordingSchema,
  MeasureUpdate as MeasureUpdateSchema,
  MeasureView as MeasureViewSchema,
  VisionCreate as VisionCreateSchema,
  VisionList as VisionListSchema,
  VisionUpdate as VisionUpdateSchema,
  VisionView as VisionViewSchema,
  MissionCreate as ProjectCreateSchema,
  MissionEdit as ProjectEditSchema,
  MissionGateEnsure as MissionGateEnsureSchema,
  MissionList as ProjectListSchema,
  MissionProgressView as ProjectProgressSchema,
  MissionTaskList as ProjectTaskListSchema,
  MissionUpdateDraftList as ProjectUpdateDraftListSchema,
  MissionAutoPostView as MissionAutoPostViewSchema,
  MissionAutoPostSet as MissionAutoPostSetSchema,
  MissionDeliveryGrantActList as MissionDeliveryGrantActListSchema,
  MissionDeliveryGrantSet as MissionDeliveryGrantSetSchema,
  MissionDeliveryGrantView as MissionDeliveryGrantViewSchema,
  MissionUpdateList as ProjectUpdateListSchema,
  MissionUpdatePost as ProjectUpdatePostSchema,
  MissionUpdateView as ProjectUpdateViewSchema,
  MissionView as ProjectViewSchema,
  LabelCreate as LabelCreateSchema,
  LabelList as LabelListSchema,
  LabelUpdate as LabelUpdateSchema,
  LabelView as LabelViewSchema,
  MilestoneCreate as MilestoneCreateSchema,
  MilestoneOrder as MilestoneOrderSchema,
  MilestoneUpdate as MilestoneUpdateSchema,
  MovePreview as MovePreviewSchema,
  MyTaskList as MyTaskListSchema,
  TaskAssignment as TaskAssignmentSchema,
  TaskBatch as TaskBatchSchema,
  TaskCreate as TaskCreateSchema,
  TaskCreateForLoop as TaskCreateForLoopSchema,
  TaskTemplateCreate as TaskTemplateCreateSchema,
  TaskTemplateList as TaskTemplateListSchema,
  TaskTemplateUpdate as TaskTemplateUpdateSchema,
  TaskTemplateView as TaskTemplateViewSchema,
  TaskEdit as TaskEditSchema,
  TaskHistory as TaskHistorySchema,
  SubTaskList as SubTaskListSchema,
  TaskDuplicateMark as TaskDuplicateMarkSchema,
  TaskParentChange as TaskParentChangeSchema,
  TaskRelationAdd as TaskRelationAddSchema,
  TaskRelationList as TaskRelationListSchema,
  TaskSearchResults as TaskSearchResultsSchema,
  TriageAccept as TriageAcceptSchema,
  TriageDecline as TriageDeclineSchema,
  TriageList as TriageListSchema,
  TriageSnooze as TriageSnoozeSchema,
  TaskLabelsChange as TaskLabelsChangeSchema,
  TaskTypeChange as TaskTypeChangeSchema,
  TaskTypeCreate as TaskTypeCreateSchema,
  TaskTypeList as TaskTypeListSchema,
  TaskTypeRemoval as TaskTypeRemovalSchema,
  TaskTypeUpdate as TaskTypeUpdateSchema,
  TaskTypeView as TaskTypeViewSchema,
  TasksTypeChange as TasksTypeChangeSchema,
  TaskList as TaskListSchema,
  SavedViewCreate as SavedViewCreateSchema,
  SavedViewList as SavedViewListSchema,
  SavedViewUpdate as SavedViewUpdateSchema,
  SavedViewView as SavedViewViewSchema,
  TaskBoard as TaskBoardSchema,
  TaskPage as TaskPageSchema,
  TaskPlan as TaskPlanSchema,
  TaskPriorityChange as TaskPriorityChangeSchema,
  TaskRepositoryChange as TaskRepositoryChangeSchema,
  TaskReorder as TaskReorderSchema,
  TaskStateChange as TaskStateChangeSchema,
  TaskTeamMove as TaskTeamMoveSchema,
  TaskView as TaskViewSchema,
  TeamCreate as TeamCreateSchema,
  TeamDetail as TeamDetailSchema,
  TeamList as TeamListSchema,
  TeamUpdate as TeamUpdateSchema,
  TriageRuleList as TriageRuleListSchema,
  TriageRuleView as TriageRuleViewSchema,
  WorkflowStateAdd as WorkflowStateAddSchema,
  WorkflowStateOrder as WorkflowStateOrderSchema,
  WorkflowStateReplacement as WorkflowStateReplacementSchema,
  WorkflowStateUpdate as WorkflowStateUpdateSchema
} from '@kitman/tasks/application'
import type {
  TaskListTab,
  TaskQuery as TaskQuerySchema,
  TriageRuleDraft as TriageRuleDraftSchema
} from '@kitman/tasks/domain'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import type {
  MissionProposalDiff,
  FixFlowRecoveryPlan,
  FixFlowRecoveryRequest,
  FixFlowRecoveryResult,
  Runner,
  RunnerControlCommandListInput as CoreRunnerControlCommandListInput,
  ControlCommand as CoreControlCommand,
  ControlCommandList as CoreControlCommandList,
  RunnerCreate,
  RunnerCredentialProvisionInput as CoreRunnerCredentialProvisionInput,
  RunnerFlightDeck,
  RunnerFlightDeckInput,
  RunnerHeartbeatInput,
  RunnerList,
  ProjectedRun,
  ProjectedRunner,
  RunnerActivityList,
  RunnerSummary,
  RunnerModelsList,
  RunnerModelsQuery,
  ModelProfile,
  ModelProfileCreate,
  ModelProfileDeleted,
  ModelProfileHistory,
  ModelProfileList,
  ModelProfileQuery,
  ModelProfileRestore,
  ModelProfileSaved,
  ModelProfileUpdate,
  Classifier,
  ClassifierCreate,
  ClassifierDeleted,
  ClassifierHistory,
  ClassifierList,
  ClassifierQuery,
  ClassifierCorrectionRequest,
  ClassifierCorrectionResult,
  ClassifierRestore,
  TaskClassifierTagsResponse,
  ClassifierUpdate,
  AgentRule,
  AgentRuleCreate,
  AgentRuleDeleted,
  AgentRuleHistory,
  AgentRuleList,
  AgentRuleQuery,
  AgentRuleReorder,
  AgentRuleRestore,
  AgentRuleUpdate,
  Experiment,
  ExperimentActionInput,
  ExperimentProposeInput,
  ExperimentCreate,
  ExperimentDeleted,
  ExperimentHistory,
  ExperimentList,
  ExperimentQuery,
  ExperimentShow,
  ExperimentUpdate,
  RunnerReplica,
  RunnerReplicaCreate,
  RunnerReplicaHeartbeatInput,
  RunnerReplicaList,
  WorkUnitClaimInput,
  WorkUnitClaimResult,
  WorkUnitCompletion,
  WorkUnitHeartbeatInput,
  WorkUnitHeartbeatResult,
  WorkUnitReleaseInput,
  RunnerRegistrationResult,
  RunnerTeamGrant,
  RunnerTeamGrantCreate,
  RunnerTeamGrantDeleteResult,
  RunnerTeamGrantList,
  RunnerEmbedderStatusList,
  RunnerHarnessHoldClearResult,
  RunnerHarnessHoldList,
  RunnerLogin,
  RunnerLoginInput,
  RunnerLoginList,
  RunnerLoginRemoveResult,
  RunnerWorkspaceAttachment,
  RunnerWorkspaceAttachmentCreate,
  RunnerWorkspaceAttachmentDeleteResult,
  RunnerWorkspaceAttachmentList,
  RunnerDefaultHarnessInput,
  RunnerSettingsHistory,
  RunnerEnvironments,
  RunnerEnvironmentsQuery,
  RunnerRoom,
  RunnerRoomQuery,
  RunnerSizes,
  RunnerSettingsUpdate,
  RunnerRescope,
  RunnerUpdate,
  RunnerRemoveResult,
  RunnerUpdateRequested,
  Me,
  PushDevice,
  PushDeviceChange,
  PushDeviceInput,
  PushSettings,
  UserPreferences,
  UserPreferencesUpdate,
  ContextPackGenerate,
  ContextPackLatestQuery,
  ContextPackRetrievalRef,
  ContextPackRetrievedContext,
  ContextPackResult,
  ChangeRequest,
  ChangeRequestList,
  ChangeRequestReadiness,
  ChangeRequestReview,
  ChangeRequestReviewComment,
  ChangeRequestReviewCommentList,
  ChangeRequestReviewOutcome,
  ChangeRequestReviewSubmission,
  ChangeRequestReviewSubmitted,
  ReviewCommentResolve,
  ReviewDeliveryRetry,
  Follow,
  FollowCreate,
  FollowDelete,
  FollowList,
  FollowListQuery,
  Decision,
  DecisionScopeType,
  DecisionStatus,
  OwnerChange,
  OwnerMoved,
  RepoBinding,
  RepoBindingCreate,
  TeamDeliverySettings,
  TeamDeliverySettingsUpdate,
  RepoBindingList,
  RepositoryReadiness,
  RepoTokenList,
  RepoTokenPurpose,
  RepoTokenSet,
  RepoTokenSummary,
  Memory,
  MemoryEdit,
  MemoryListQuery,
  MemoryPropose,
  MemoryTransitionResult,
  MemoryWithdrawal,
  MemoryWritten,
  Proposal,
  ProposalCheck,
  ProposalComment,
  ProposalDecisionInput,
  ProposalDecisionResult,
  ProposalDecisionView,
  ProposalMessage,
  ProposalMessagePage,
  ProposalReplyCreate,
  ProposalRevision,
  ProposalStatus,
  ProposalTargetType,
  Session,
  SessionCreate,
  SessionEnd,
  SessionUpdate,
  SessionUpdateCreate,
  Task,
  RunArtifactSearch,
  RunArtifactSearchResult,
  RunActionList,
  RunChildList,
  TranscriptPage,
  TranscriptRetention,
  ReleaseTriggerSetting,
  ReleaseTriggerUpdate,
  TargetBranchSetting,
  TargetBranchUpdate,
  DeliveryTargetSetting,
  DeliveryTargetUpdate,
  TranscriptSearchResult,
  MarketplaceAdd,
  MarketplaceItem,
  MarketplaceItemKind,
  MarketplaceList,
  RunActionTake,
  RunActionTaken,
  RunAnswer,
  QuestionRating,
  RunCloseInput,
  RunDrift,
  RunDriftDismiss,
  RunFileList,
  ReviewFindingList,
  AgentReport,
  AgentReportDimension,
  SignalGroupDimension,
  SignalName,
  SignalQueryResult,
  RunFileRemoveRequest,
  CheckTestFailuresResult,
  RunFileSearchResult,
  TaskEvidence,
  RunFileText,
  RunFileTextRequest,
  RunFileUrls,
  RunFileUrlsRequest,
  RunFileView,
  RunIntent,
  RunIntentAmend,
  RunRecoverInput,
  RunConversation,
  RunConversationClaimInput,
  RunPortsInput,
  RunPortsResult,
  RunTerminalOpenInput,
  RunTerminalOpenResult,
  RunConversationCompleteInput,
  RunConversationEndInput,
  RunConversationLease,
  RunConversationLeaseInput,
  RunConversationSettled,
  RunRecovery,
  RunResumeInput,
  RunSteerInput,
  RunSteerSent,
  GraphlessRunList,
  RunList,
  MyTeams,
  ReviewQueue,
  DecisionInboxClosed,
  DecisionInboxClosedFilter,
  DecisionInboxCount,
  DecisionInboxDecision,
  DecisionInboxInProgress,
  DecisionInboxNeedsYou,
  DecisionInboxShipped,
  DecisionRef,
  LatestLoopRuns,
  LatestTaskRuns,
  TaskLoopAssignment,
  TaskRuns,
  InboxCounts,
  InboxFilter,
  InboxList,
  InboxSnooze,
  InboxSubjects,
  InboxUnsubscribe,
  RunShow,
  RunStart,
  RunStarted,
  RunStartPreview,
  ProgramLoopList,
  LoopDetail,
  ScheduleVersion,
  UnboundScheduleList,
  LoopInputDefaults,
  LoopInputDefaultUpdate,
  AutomaticStartList,
  ProgramAgentList,
  AgentResolveRequest,
  AgentResolveResponse,
  ResolvedProgramAgent,
  SecretDeployTarget,
  SecretList,
  NetworkHostList,
  NetworkHostSummary,
  PolicyBlockList,
  PolicyBlockSummary,
  PolicyName,
  PolicyScope,
  RegistryConnectionAdd,
  RegistryConnectionList,
  RegistryConnectionSummary,
  ResourceClaimList,
  ClaimRelease,
  ClaimHoldInput,
  MergeThrough,
  SecretSet,
  SecretSummary,
  KitBundleUpload,
  KitDeployRequest,
  KitDevRequest,
  KitDevVersion,
  KitDetail,
  KitList,
  KitPlanRequest,
  KitPlanResult,
  KitVersionSummary,
  KitAddRequest,
  KitInstall,
  KitInstallList,
  KitPreview,
  KitChain,
  OwnerKits,
  KitSetupDownload,
  DeployBinding,
  DeployBindingCreate,
  DeployBindingList,
  RunWaitResult,
  RunWaitUntil,
  TaskAssetCompleteResponse,
  TaskAssetCreate,
  TaskAssetDeleteResponse,
  TaskAssetDownloadUrlResponse,
  TaskAssetList,
  TaskAssetUploadResponse,
  TaskDependencyList,
  TaskExecutionRecord,
  TaskExecutionRecordQuery,
  TaskLink,
  TaskLinkCreate,
  TaskLinkList,
  TaskMember,
  TaskMemberCreate,
  TaskMemberDeleteResponse,
  TaskMemberList,
  TaskThreadEntry,
  TaskThreadEntryCreate,
  TaskThreadEntryList,
  TaskThreadReactionSet,
  Run,
  RunDisplayState,
  StepAttempt,
  ChoiceExplainResponse,
  Question,
  QuestionMessage,
  QuestionMessagePage,
  QuestionReplyCreate,
  ReadQuestion,
  QuestionAnswerCreate,
  PairingCode,
  PairingMint,
  PairingProgress,
  PairingRedeem,
  PairingRedemption,
  PairingReport,
  PairingStatus,
  ForgeConnection,
  ForgeTokenConnect,
  ForgeRepositoryBind,
  ForgeRepositoryBindResult,
  ForgeGroupList,
  ForgeRepositoryList,
  GithubConnectComplete,
  GithubConnectStart,
  GitlabConnectComplete,
  GitlabConnectStart,
  Workspace,
  WorkspaceModelRouting,
  WorkspaceModelRoutingQuery,
  WorkspaceSetup,
  WorkspaceStorageSaved,
  WorkspaceStorageSettings,
  WorkspaceStorageUpdate,
  WorkspaceCreate,
  WorkspaceUpdate,
  WorkspaceAgentFeedback,
  WorkspaceAgentFeedbackSet,
  TeamEmbedder,
  TeamEmbedderSet,
  WorkspaceEmbedder,
  WorkspaceEmbedderFailed,
  WorkspaceEmbedderRetryInput,
  WorkspaceEmbedderRetryResult,
  WorkspaceEmbedderSet,
  WorkspaceEmbedderStatus,
  SimilarClickInput,
  SimilarClickResult,
  SimilarInput,
  SimilarResult,
  RelationSuggestionAcceptInput,
  RelationSuggestionAcceptResult,
  RelationSuggestionDismissInput,
  RelationSuggestionList,
  RelationSuggestionRecord,
  WorkspaceEmbedderUsage,
  WorkspaceEmbedderUsageQuery,
  WorkspaceList,
  FeedbackBugSend,
  FeedbackPreview,
  FeedbackPreviewRequest,
  FeedbackReceipt,
  FeedbackSend,
  FeedbackResolve,
  FeedbackResolution,
  TaskFeedbackRef,
  FeedbackBlock,
  FeedbackBlocker,
  FeedbackDraft,
  FeedbackDraftDiscarded,
  FeedbackDraftEdit,
  FeedbackDraftIdea,
  FeedbackBugPrepare,
  FeedbackConfirmQuestion,
  FeedbackConfirmRequest,
  PreparedBug,
  FeedbackDraftList,
  FeedbackDraftListQuery,
  SentFeedback,
  SentFeedbackList,
  SentFeedbackListQuery,
  ReleaseComparison,
  ReleaseDetail,
  ReleaseList,
  RepositoryReleaseStatusList,
  UnreleasedBranches,
  DeployList,
  DeployTargets,
  DeployTargetsView,
  RepoReleaseCommand,
  MissionDelivery as ProjectDelivery,
  PersonsDecision,
  MissionReleaseRequest as ProjectReleaseRequest,
  MissionReleaseResult as ProjectReleaseResult,
  EntityRef,
  MissionActivity,
  ReadPmFact
} from '@kitman/core'

import {
  injectTraceContext,
  normalizeRequestId,
  parseTraceparent,
  safeOperation,
  statusClass
} from '@kitman/core/observability'
import type { Telemetry } from '@kitman/core/observability'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import * as Schedule from 'effect/Schedule'

export type {
  MissionProposalDiff,
  RepoBinding,
  RepoBindingCreate,
  RepoBindingList,
  RepositoryReadiness,
  RepoTokenList,
  RepoTokenPurpose,
  RepoTokenSet,
  RepoTokenSummary,
  Follow,
  FollowCreate,
  FollowDelete,
  FollowList,
  FollowListQuery,
  EntityRef,
  MissionActivity,
  ReadPmFact
} from '@kitman/core'

export type TeamList = (typeof TeamListSchema)['Encoded']

export type TeamDetail = (typeof TeamDetailSchema)['Encoded']

export type TeamCreate = (typeof TeamCreateSchema)['Encoded']

export type TeamUpdate = (typeof TeamUpdateSchema)['Encoded']

export type WorkflowStateAdd = (typeof WorkflowStateAddSchema)['Encoded']

export type WorkflowStateUpdate = (typeof WorkflowStateUpdateSchema)['Encoded']

export type WorkflowStateOrder = (typeof WorkflowStateOrderSchema)['Encoded']

export type WorkflowStateReplacement = (typeof WorkflowStateReplacementSchema)['Encoded']

export type MilestoneMapping = TeamDetail['milestoneMapping']

export type TeamTask = (typeof TaskViewSchema)['Encoded']

export type TeamTaskList = (typeof TaskListSchema)['Encoded']

export type TeamTaskQuery = (typeof TaskQuerySchema)['Encoded']

export type TeamTaskBoard = (typeof TaskBoardSchema)['Encoded']

export type TeamTaskPage = (typeof TaskPageSchema)['Encoded']

export type SavedView = (typeof SavedViewViewSchema)['Encoded']

export type TriageRule = (typeof TriageRuleViewSchema)['Encoded']

export type TriageRuleList = (typeof TriageRuleListSchema)['Encoded']

/** What a Triage Rule asks of a Task and does to it, as written. */
export type TriageRuleDraft = (typeof TriageRuleDraftSchema)['Encoded']

export type TriageCondition = TriageRuleDraft['conditions'][number]

export type TriageAction = TriageRuleDraft['actions'][number]

export type SavedViewList = (typeof SavedViewListSchema)['Encoded']

export type SavedViewCreate = (typeof SavedViewCreateSchema)['Encoded']

export type SavedViewUpdate = (typeof SavedViewUpdateSchema)['Encoded']

/** A Team view's tab, or a query of its own, which wins. */
export type TeamTaskQueryOptions = { readonly tab?: TaskListTab; readonly query?: TeamTaskQuery }

export type TeamTaskHistory = (typeof TaskHistorySchema)['Encoded']

export type TeamTaskRelations = (typeof TaskRelationListSchema)['Encoded']

export type TeamTaskRelationAdd = (typeof TaskRelationAddSchema)['Encoded']

export type TeamTaskDuplicateMark = (typeof TaskDuplicateMarkSchema)['Encoded']

export type TeamTaskParentChange = (typeof TaskParentChangeSchema)['Encoded']

export type TeamTaskSubTasks = (typeof SubTaskListSchema)['Encoded']

export type TeamTaskSearchResults = (typeof TaskSearchResultsSchema)['Encoded']

export type TriageList = (typeof TriageListSchema)['Encoded']

export type TriageAccept = (typeof TriageAcceptSchema)['Encoded']

export type TriageDecline = (typeof TriageDeclineSchema)['Encoded']

export type TriageSnooze = (typeof TriageSnoozeSchema)['Encoded']

/** My Teams' Triage when `teamId` is left out; snoozed Tasks only with `includeSnoozed`. */
export type TriageListOptions = { readonly teamId?: string; readonly includeSnoozed?: boolean }

export type TeamTaskCreate = (typeof TaskCreateSchema)['Encoded']

export type TeamTaskCreateForLoop = (typeof TaskCreateForLoopSchema)['Encoded']

/** The new Task, and the Run it started or why it could not start one. */
export type TeamTaskCreatedForLoop = {
  readonly task: TeamTask
  readonly started?: RunStarted
  readonly refused?: { readonly code: string; readonly reason: string }
}

export type TaskTemplate = (typeof TaskTemplateViewSchema)['Encoded']

export type TaskTemplateList = (typeof TaskTemplateListSchema)['Encoded']

export type TaskTemplateCreate = (typeof TaskTemplateCreateSchema)['Encoded']

export type TaskTemplateUpdate = (typeof TaskTemplateUpdateSchema)['Encoded']

/** The schema's check is lost in its Encoded type, so `expectedRevision` with a description or Acceptance Criteria is restated here. */
export type TeamTaskEdit = (typeof TaskEditSchema)['Encoded'] &
  ({ readonly description?: undefined } | { readonly expectedRevision: number }) &
  ({ readonly acceptanceCriteria?: undefined } | { readonly expectedRevision: number })

export type TeamTaskStateChange = (typeof TaskStateChangeSchema)['Encoded']

export type TeamTaskPriorityChange = (typeof TaskPriorityChangeSchema)['Encoded']

export type TeamTaskAssignment = (typeof TaskAssignmentSchema)['Encoded']

export type TeamTaskRepositoryChange = (typeof TaskRepositoryChangeSchema)['Encoded']

export type TeamTaskReorder = (typeof TaskReorderSchema)['Encoded']

export type TeamTaskLabelsChange = (typeof TaskLabelsChangeSchema)['Encoded']

export type TeamTaskTypeChange = (typeof TaskTypeChangeSchema)['Encoded']

export type TeamTasksTypeChange = (typeof TasksTypeChangeSchema)['Encoded']

export type TeamTaskTeamMove = (typeof TaskTeamMoveSchema)['Encoded']

export type TeamTaskMovePreview = (typeof MovePreviewSchema)['Encoded']

export type TeamTaskBatch = (typeof TaskBatchSchema)['Encoded']

export type TaskType = (typeof TaskTypeViewSchema)['Encoded']

export type TaskTypeList = (typeof TaskTypeListSchema)['Encoded']

export type TaskTypeCreate = (typeof TaskTypeCreateSchema)['Encoded']

export type TaskTypeUpdate = (typeof TaskTypeUpdateSchema)['Encoded']

export type TaskTypeRemoval = (typeof TaskTypeRemovalSchema)['Encoded']

export type Label = (typeof LabelViewSchema)['Encoded']

export type LabelList = (typeof LabelListSchema)['Encoded']

export type LabelCreate = (typeof LabelCreateSchema)['Encoded']

export type LabelUpdate = (typeof LabelUpdateSchema)['Encoded']

export type TeamTaskPlan = (typeof TaskPlanSchema)['Encoded']

export type Project = (typeof ProjectViewSchema)['Encoded']

/** A Project as its page shows it, with where its work is in each repository the reader may read. */
export type ProjectDetail = Project & ProjectDelivery

export type ProjectList = (typeof ProjectListSchema)['Encoded']

export type ProjectCreate = (typeof ProjectCreateSchema)['Encoded']

export type ProjectEdit = (typeof ProjectEditSchema)['Encoded']

export type MissionGateEnsure = (typeof MissionGateEnsureSchema)['Encoded']

export type ProjectUpdate = (typeof ProjectUpdateViewSchema)['Encoded']

export type ProjectUpdateList = (typeof ProjectUpdateListSchema)['Encoded']

export type ProjectUpdatePost = (typeof ProjectUpdatePostSchema)['Encoded']

export type ProjectUpdateDraftList = (typeof ProjectUpdateDraftListSchema)['Encoded']

/** Whether a Mission's PM posts its Updates without approval, and who allowed it. */
export type MissionAutoPost = (typeof MissionAutoPostViewSchema)['Encoded']

export type MissionAutoPostSet = (typeof MissionAutoPostSetSchema)['Encoded']

/** How far a Mission's PM may deliver its work without asking, and who allowed it. */
export type MissionDeliveryGrant = (typeof MissionDeliveryGrantViewSchema)['Encoded']

export type MissionDeliveryGrantSet = (typeof MissionDeliveryGrantSetSchema)['Encoded'] & PersonsDecision

export type MissionDeliveryGrantActList = (typeof MissionDeliveryGrantActListSchema)['Encoded']

export type MissionDeliveryGrantActsOptions = { readonly limit?: number; readonly cursor?: string }

export type ProjectProgress = (typeof ProjectProgressSchema)['Encoded']

export type ProjectTaskList = (typeof ProjectTaskListSchema)['Encoded']

export type Vision = (typeof VisionViewSchema)['Encoded']

export type VisionList = (typeof VisionListSchema)['Encoded']

export type VisionCreate = (typeof VisionCreateSchema)['Encoded']

export type VisionUpdate = (typeof VisionUpdateSchema)['Encoded']

/** Turning a PM on: a retry with the same `idempotencyKey` from the same person returns the Run the first started. */
export type PmStart = PersonsDecision & { readonly idempotencyKey?: string }

/** A Vision's or Mission's PM Run, as turning the PM on or off leaves it. */
export type PmRunStarted = { readonly runId: string; readonly status: string }

/** The `vision.shape_requested` Event an ask to shape recorded. */
export type ProposalsRequested = { readonly eventId: string }

/** A PM's journaled action, version 1, with the Run that took it. */
export type PmAction = {
  readonly v: number
  readonly at: string
  readonly kind: string
  readonly subject: { readonly type: string; readonly id: string }
  /** The PM agent's own words for it; empty when it gave none. */
  readonly reason: string
  /** What it did; `legacy` for an action from before facts. Absent from an older server, whose `reason` tells it. */
  readonly fact?: ReadPmFact
  /** What each id in it names, for narratePmFacts of `@kitman/core`; absent from an older server. */
  readonly refs?: readonly EntityRef[]
  /** The failure it acted on: the Child Run that failed it, and its failure summary in a sentence. */
  readonly failure?: { readonly runId?: string; readonly summary?: string }
  readonly runId: string
}

export type PmTokens = { readonly input: string; readonly output: string; readonly cached: string }

/** A Question whose PM turn passed its limit unanswered and went to people; `ageSeconds` is how long the turn waited. */
export type PmLapsedTurn = {
  readonly questionId: string
  readonly runId: string
  readonly askedAt: string
  readonly lapsedAt: string
  readonly ageSeconds: number
}

/** A Run of the PM on now and the Loop version it runs: `behind` when its Loop resolves to another now. */
export type PmRunVersion = {
  readonly runId: string
  readonly loop: string
  /** The Mission a Child Run drives. */
  readonly missionId?: string
  readonly version?: string
  readonly latestVersion?: string
  readonly behind: boolean
  /** Why one behind does not move at its next turn. */
  readonly heldBack?: string
}

/** A Vision's or Mission's PM as you may see it: its state, its actions newest first, and its token spend. */
export type PmShow = {
  readonly state: 'off' | 'running' | 'paused'
  readonly runId: string | null
  /** The PM Run and its Child Runs driving Missions you can see, while a PM is on; left out by an older server. */
  readonly runs?: readonly PmRunVersion[]
  /** The active Missions you can see that no Child Run drives, or only a paused one, while a PM is on, and since when; absent from an older server. */
  readonly undrivenMissions?: readonly { readonly missionId: string; readonly name: string; readonly since: string }[]
  readonly actions: { readonly items: readonly PmAction[]; readonly nextCursor?: string }
  /** Questions whose PM turn lapsed unanswered, newest first; absent from an older server. */
  readonly lapsedTurns?: readonly PmLapsedTurn[]
  readonly spend: {
    readonly tokens: PmTokens
    /** Agent Step attempts that ended with no token report; the spend is incomplete while any are. */
    readonly unreportedAttempts: number
    readonly releasedTasks: number
    readonly perTask: (PmTokens & { readonly incomplete: boolean }) | 'none yet'
  }
  /** Questions the PM asked or handed on to a person; `mine` of the `rated` ones its addressee rated theirs to decide. Absent from an older server. */
  readonly interruptions?: { readonly asked: number; readonly rated: number; readonly mine: number }
}

/** A page of a cursor-paged read: after `cursor`, at most `limit` items. */
export type PageOptions = { readonly cursor?: string; readonly limit?: number }

export type PmShowOptions = PageOptions

const pageQuery = (options: PageOptions) => {
  const search = new URLSearchParams()

  if (options.limit !== undefined) search.set('limit', String(options.limit))

  if (options.cursor !== undefined) search.set('cursor', options.cursor)

  return search.size === 0 ? '' : `?${search.toString()}`
}

export type Measure = (typeof MeasureViewSchema)['Encoded']

export type MeasureList = (typeof MeasureListSchema)['Encoded']

export type MeasureAdd = (typeof MeasureAddSchema)['Encoded'] & PersonsDecision

export type MeasureUpdate = (typeof MeasureUpdateSchema)['Encoded'] & PersonsDecision

export type MeasureRecord = (typeof MeasureRecordSchema)['Encoded']

export type MeasureRecording = (typeof MeasureRecordingSchema)['Encoded']

export type MilestoneCreate = (typeof MilestoneCreateSchema)['Encoded']

export type MilestoneUpdate = (typeof MilestoneUpdateSchema)['Encoded']

export type MilestoneOrder = (typeof MilestoneOrderSchema)['Encoded']

export type TeamTaskListOptions = TeamTaskQueryOptions & {
  /** One board column's Tasks, to page on from its `nextCursor`. */
  readonly stateId?: string
  readonly cursor?: string
  readonly limit?: number
}

/** A Saved View's run, with an edit of its query not yet saved. */
export type SavedViewRunOptions = Pick<TeamTaskListOptions, 'query' | 'cursor' | 'limit'>

export type MyTaskList = (typeof MyTaskListSchema)['Encoded']

export type MyTaskListOptions = { readonly cursor?: string; readonly limit?: number }

const segment = (value: string) => encodeURIComponent(value)

export type UseWorkspaceResult = { readonly ok: boolean }

/** A Team's Secrets; without one, the Workspace's. */
export type SecretScopeOptions = { readonly teamId?: string }

/** One of a scope's Secrets; one set for a Deploy Target is named with it. */
export type SecretRefOptions = SecretScopeOptions & { readonly deployTarget?: SecretDeployTarget }

/** The level a network host applies at, and whether it is allowed there, as when left out, or blocked; a Run only allows. */
export type NetworkHostScopeOptions =
  | { readonly level: 'workspace'; readonly effect?: 'allow' | 'block' }
  | { readonly teamId: string; readonly effect?: 'allow' | 'block' }
  | { readonly runId: string; readonly effect?: 'allow' }

/** Narrows a listing of network hosts to one level and one effect; a Run's are listed only by its `runId`. */
export type NetworkHostListOptions = {
  readonly level?: 'workspace'
  readonly teamId?: string
  readonly runId?: string
  readonly effect?: 'allow' | 'block'
}

/** A Team's layer; without one, the Workspace's. */
export type KitScopeOptions = { readonly teamId?: string }

/** A Team's installs, or with `me` the caller's own; without either, the Workspace's. */
export type KitOwnerOptions = { readonly teamId?: string; readonly me?: boolean }

export type ChangeRequestCreateInput = {
  readonly taskId: string
  readonly stepAttemptId: string
  readonly provider: ChangeRequest['provider']
  readonly host: string
  readonly owner: string
  readonly repositoryName: string
  readonly providerRepositoryId: string
  readonly url: string
  readonly externalId: string
  readonly title: string
  readonly sourceBranch: string
  readonly targetBranch: string
  readonly status: ChangeRequest['status']
  readonly repoBindingId?: string
  readonly draft?: boolean
  readonly providerMetadata?: ChangeRequest['providerMetadata']
  readonly lastObservedAt?: string
}

export type ChangeRequestUpdateInput = Partial<
  Pick<
    ChangeRequestCreateInput,
    | 'url'
    | 'externalId'
    | 'title'
    | 'sourceBranch'
    | 'targetBranch'
    | 'status'
    | 'draft'
    | 'providerMetadata'
    | 'lastObservedAt'
  >
>

/** A pipeline run outside the forge: the revision it ran on, its result and, optionally, its jobs. */
export type PipelineResultInput = {
  readonly head: string
  readonly status: 'success' | 'failed' | 'canceled'
  readonly jobs?: readonly { readonly name: string; readonly status: 'success' | 'failed' | 'skipped' }[]
}

/** A review of a ChangeRequest; an approval must name the head it approves in `headCommitSha`. */
export type ChangeRequestReviewInput = {
  readonly outcome: ChangeRequestReviewOutcome
  readonly summary: string
  readonly headCommitSha?: string
}

export type ChangeRequestListOptions = {
  readonly taskId?: string
  readonly status?: ChangeRequest['status']
  readonly limit?: number
}

export type RunnerControlCommandListInput = CoreRunnerControlCommandListInput

export type RunnerCredentialProvisionInput = CoreRunnerCredentialProvisionInput

export type ControlCommandList = CoreControlCommandList

export type ControlCommand = CoreControlCommand

export type FixFlowPlanOptions = { readonly stepKey?: string }

export type TaskFixFlowRecoveryRequest = FixFlowRecoveryRequest

export type TaskFixFlowRecoveryResult = FixFlowRecoveryResult

export type FollowListOptions = FollowListQuery

export type FixFlowPlan = FixFlowRecoveryPlan

export type FixFlowRecovery = FixFlowRecoveryResult

export type TaskListOptions = { readonly limit?: number; readonly cursor?: string }

export type TaskList = { readonly items: readonly Task[]; readonly nextCursor?: string }

export type TaskThreadEntryListOptions = { readonly limit?: number; readonly cursor?: string }

export type TaskExecutionRecordOptions = TaskExecutionRecordQuery

export type TaskAssetListOptions = { readonly limit?: number; readonly cursor?: string }

export type TaskQuestionMetadata = { readonly [field: string]: JsonValue }

export type TaskQuestionAnswerCreate = {
  readonly questionEntryId: string
  readonly content: string
  readonly metadata?: TaskQuestionMetadata
}

export type TaskLinkDeleteResult = { readonly deleted: true }

export type MemoryListOptions = MemoryListQuery

export type MemoryList = {
  readonly items: readonly Memory[]
  /** Lists the older Memory past this page; absent on the last page. */
  readonly nextCursor?: string
  /** Present when the list names a Vision or Mission. */
  readonly review?: { readonly reviewer: boolean; readonly hasReviewer: boolean }
}

export type SessionList = { readonly items: readonly Session[] }

export type SessionUpdateList = { readonly items: readonly SessionUpdate[] }

export type ContextPackCreateInput = ContextPackGenerate

export type ContextPackLatestOptions = ContextPackLatestQuery

export type ContextPackRetrievalRefInput = ContextPackRetrievalRef

export type ContextPackRetrievalRefResult = ContextPackRetrievedContext

export type Whoami = Me

export type LifecycleCapability = { readonly name: string; readonly status: 'supported' | 'unsupported' }

export type LifecycleCapabilities = {
  readonly contractVersion: 'run.v1'
  readonly capabilities: readonly LifecycleCapability[]
}

export type WorkspaceContextOptions = { readonly workspaceId?: string }

export type ProposalListOptions = {
  readonly status?: ProposalStatus
  readonly targetType?: ProposalTargetType
  readonly limit?: number
  readonly offset?: number
}

export type ProposalList = { readonly items: readonly Proposal[] }

export type ProposalDetail = {
  readonly proposal: Proposal
  readonly revisions: readonly ProposalRevision[]
  readonly comments: readonly ProposalComment[]
  readonly checks: readonly ProposalCheck[]
}

/** `revisionId` is the revision reviewed, refused once a newer one exists; a mission Proposal requires it. */
export type ProposalApproval = PersonsDecision & { readonly teamId?: string; readonly revisionId?: string }

/** With `revision`, the Proposal with only that revision. */
export type ProposalGetOptions = { readonly revision?: number }

export type MissionProposalList = {
  readonly items: readonly { readonly proposal: Proposal; readonly revision: ProposalRevision }[]
}

export type ProposalApplicationInput = PersonsDecision & {
  readonly revisionId: string
  readonly targetVersionBefore?: string
  readonly targetVersionAfter?: string
  readonly revertOfApplicationId?: string
  readonly reason?: string
}

export type ProposalApplicationResult = {
  readonly id: string
  readonly proposalId: string
  readonly revisionId: string
  readonly action: 'applied' | 'rejected' | 'reverted'
  readonly target: Proposal['target']
  readonly appliedByActorType: Proposal['proposedByActorType']
  readonly appliedByActorId: string
  readonly targetVersionBefore?: string
  readonly targetVersionAfter?: string
  readonly revertOfApplicationId?: string
  readonly reason?: string
  /** The Mission an applied mission Proposal created. */
  readonly missionId?: string
  readonly appliedAt: string
}

export type ProposalMessagesOptions = { readonly limit?: number; readonly cursor?: string }

export type DecisionListOptions = {
  readonly status?: DecisionStatus
  readonly limit?: number
  readonly offset?: number
  readonly cursor?: string
}

export type DecisionList = { readonly items: readonly Decision[]; readonly nextCursor?: string }

export type KitmanFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export interface KitmanClientOptions {
  readonly baseUrl: string
  readonly fetch?: KitmanFetch
  readonly headers?: HeadersInit
  readonly telemetry?: Telemetry
  readonly traceparent?: string
  readonly requestId?: string
}

/**
 * How a GET that got no answer is asked again: the API restarting for a deploy refuses or drops connections for about
 * a second, and a GET is safe to send twice. Five times, 7.75 s of backoff in all.
 */
const unansweredGetRetry = Schedule.exponential('250 millis')

/**
 * How long a GET waits for the API's answer to begin. Bun's fetch never gives up, so a request sent on a connection
 * that died quietly (a laptop that slept, a route dropped mid-deploy) would wait for TCP to give up, minutes later.
 * The longest GET, a Run wait, answers within 8 s.
 */
const getAnswerTimeout = '60 seconds'

/** The API refused the connection, as it does while it restarts: the request never reached it, so even a write may go again. */
const refusedConnection = (error: KitmanClientError) => {
  let cause = error.cause

  for (let depth = 0; depth < 3 && cause instanceof Error; depth += 1) {
    if ('code' in cause && cause.code === 'ECONNREFUSED') return true
    cause = cause.cause
  }

  return false
}

export class KitmanClientError extends Data.TaggedError('KitmanClientError')<{
  readonly operation: string
  readonly message: string
  readonly status?: number
  readonly code?: string
  readonly retryable?: boolean
  readonly requestId?: string
  readonly responseMessage?: string
  readonly details?: unknown
  readonly retryAfterSeconds?: number
  readonly currentResourceVersion?: number
  readonly cause?: unknown
}> {}

export class KitmanEffectClient {
  private readonly fetchImpl: KitmanFetch

  constructor(private readonly options: KitmanClientOptions) {
    this.fetchImpl = options.fetch ?? fetch
  }

  getLifecycleCapabilities(): Effect.Effect<LifecycleCapabilities, KitmanClientError> {
    return this.request('getLifecycleCapabilities', '/lifecycle-capabilities', { headers: this.headers() })
  }

  /**
   * Send a versioned JSON request for a public lifecycle route that has not yet
   * received a generated high-level SDK method. This is transport only: the
   * API remains the sole owner of validation, authorization, idempotency, and
   * state transitions.
   */
  requestJson<T>(
    operation: string,
    path: string,
    input: { readonly method?: string; readonly headers?: HeadersInit; readonly body?: unknown } = {}
  ): Effect.Effect<T, KitmanClientError> {
    const headers = this.headers()

    for (const [key, value] of new Headers(input.headers)) headers.set(key, value)
    let body: string | undefined

    if (RuntimeType.isString(input.body)) body = input.body
    else if (input.body !== undefined) body = JSON.stringify(input.body)

    if (body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json')

    return this.request(operation, path, {
      method: input.method ?? 'GET',
      headers,
      ...(body === undefined ? undefined : { body })
    })
  }

  whoami(options: WorkspaceContextOptions = {}): Effect.Effect<Whoami, KitmanClientError> {
    return this.request('whoami', `/me${workspaceQuery(options)}`, { headers: this.headers() })
  }

  getMyPreferences(): Effect.Effect<UserPreferences, KitmanClientError> {
    return this.request('getMyPreferences', '/me/preferences', { headers: this.headers() })
  }

  updateMyPreferences(input: UserPreferencesUpdate): Effect.Effect<UserPreferences, KitmanClientError> {
    return this.request('updateMyPreferences', '/me/preferences', {
      method: 'PATCH',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  getPushSettings(): Effect.Effect<PushSettings, KitmanClientError> {
    return this.request('getPushSettings', '/me/push', { headers: this.headers() })
  }

  registerPushDevice(input: PushDeviceInput): Effect.Effect<PushDevice, KitmanClientError> {
    return this.request('registerPushDevice', '/me/push/devices', {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  updatePushDevice(deviceId: string, input: PushDeviceChange): Effect.Effect<PushDevice, KitmanClientError> {
    return this.request('updatePushDevice', `/me/push/devices/${segment(deviceId)}`, {
      method: 'PATCH',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  removePushDevice(deviceId: string): Effect.Effect<{ readonly removed: boolean }, KitmanClientError> {
    return this.request('removePushDevice', `/me/push/devices/${segment(deviceId)}`, {
      method: 'DELETE',
      headers: this.headers()
    })
  }

  listWorkspaces(): Effect.Effect<WorkspaceList, KitmanClientError> {
    return this.request('listWorkspaces', '/workspaces', { headers: this.headers() })
  }

  createWorkspace(input: WorkspaceCreate): Effect.Effect<Workspace, KitmanClientError> {
    return this.request('createWorkspace', '/workspaces', {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  updateWorkspace(workspaceId: string, input: WorkspaceUpdate): Effect.Effect<Workspace, KitmanClientError> {
    return this.request('updateWorkspace', `/workspaces/${segment(workspaceId)}`, {
      method: 'PATCH',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  getAgentFeedback(workspaceId: string): Effect.Effect<WorkspaceAgentFeedback, KitmanClientError> {
    return this.request('getAgentFeedback', `/workspaces/${segment(workspaceId)}/feedback/agents`, {
      headers: this.headers()
    })
  }

  setAgentFeedback(
    workspaceId: string,
    input: WorkspaceAgentFeedbackSet
  ): Effect.Effect<WorkspaceAgentFeedback, KitmanClientError> {
    return this.request('setAgentFeedback', `/workspaces/${segment(workspaceId)}/feedback/agents`, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  getWorkspaceEmbedder(workspaceId: string): Effect.Effect<WorkspaceEmbedder, KitmanClientError> {
    return this.request('getWorkspaceEmbedder', `/workspaces/${segment(workspaceId)}/embedder`, {
      headers: this.headers()
    })
  }

  getWorkspaceEmbedderStatus(workspaceId: string): Effect.Effect<WorkspaceEmbedderStatus, KitmanClientError> {
    return this.request('getWorkspaceEmbedderStatus', `/workspaces/${segment(workspaceId)}/embedder/status`, {
      headers: this.headers()
    })
  }

  findSimilar(workspaceId: string, input: SimilarInput): Effect.Effect<SimilarResult, KitmanClientError> {
    return this.request('findSimilar', `/workspaces/${segment(workspaceId)}/similar`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  recordSimilarClick(
    workspaceId: string,
    input: SimilarClickInput
  ): Effect.Effect<SimilarClickResult, KitmanClientError> {
    return this.request('recordSimilarClick', `/workspaces/${segment(workspaceId)}/similar/clicks`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  getWorkspaceEmbedderUsage(
    workspaceId: string,
    options: WorkspaceEmbedderUsageQuery = {}
  ): Effect.Effect<WorkspaceEmbedderUsage, KitmanClientError> {
    const query = options.since === undefined ? '' : `?since=${encodeURIComponent(options.since)}`

    return this.request('getWorkspaceEmbedderUsage', `/workspaces/${segment(workspaceId)}/embedder/usage${query}`, {
      headers: this.headers()
    })
  }

  getWorkspaceEmbedderFailed(workspaceId: string): Effect.Effect<WorkspaceEmbedderFailed, KitmanClientError> {
    return this.request('getWorkspaceEmbedderFailed', `/workspaces/${segment(workspaceId)}/embedder/failed`, {
      headers: this.headers()
    })
  }

  retryWorkspaceEmbedder(
    workspaceId: string,
    input: WorkspaceEmbedderRetryInput = {}
  ): Effect.Effect<WorkspaceEmbedderRetryResult, KitmanClientError> {
    return this.request('retryWorkspaceEmbedder', `/workspaces/${segment(workspaceId)}/embedder/retry`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  setWorkspaceEmbedder(
    workspaceId: string,
    input: WorkspaceEmbedderSet
  ): Effect.Effect<WorkspaceEmbedder, KitmanClientError> {
    return this.request('setWorkspaceEmbedder', `/workspaces/${segment(workspaceId)}/embedder`, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  getTeamEmbedder(workspaceId: string, teamId: string): Effect.Effect<TeamEmbedder, KitmanClientError> {
    return this.request('getTeamEmbedder', `/workspaces/${segment(workspaceId)}/teams/${segment(teamId)}/embedder`, {
      headers: this.headers()
    })
  }

  setTeamEmbedder(
    workspaceId: string,
    teamId: string,
    input: TeamEmbedderSet
  ): Effect.Effect<TeamEmbedder, KitmanClientError> {
    return this.request('setTeamEmbedder', `/workspaces/${segment(workspaceId)}/teams/${segment(teamId)}/embedder`, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  previewFeedback(
    workspaceId: string,
    input: FeedbackPreviewRequest
  ): Effect.Effect<FeedbackPreview, KitmanClientError> {
    return this.request('previewFeedback', `/workspaces/${segment(workspaceId)}/feedback/preview`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  sendFeedback(workspaceId: string, input: FeedbackSend): Effect.Effect<FeedbackReceipt, KitmanClientError> {
    return this.request('sendFeedback', `/workspaces/${segment(workspaceId)}/feedback`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  sendFeedbackBug(workspaceId: string, input: FeedbackBugSend): Effect.Effect<FeedbackReceipt, KitmanClientError> {
    return this.request('sendFeedbackBug', `/workspaces/${segment(workspaceId)}/feedback/bugs`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  listFeedback(
    workspaceId: string,
    options: SentFeedbackListQuery = {}
  ): Effect.Effect<SentFeedbackList, KitmanClientError> {
    const search = new URLSearchParams()

    if (options.limit !== undefined) search.set('limit', String(options.limit))

    if (options.cursor !== undefined) search.set('cursor', options.cursor)
    const query = search.size === 0 ? '' : `?${search.toString()}`

    return this.request('listFeedback', `/workspaces/${segment(workspaceId)}/feedback${query}`, {
      headers: this.headers()
    })
  }

  getFeedback(workspaceId: string, feedbackId: string): Effect.Effect<SentFeedback, KitmanClientError> {
    return this.request('getFeedback', `/workspaces/${segment(workspaceId)}/feedback/${segment(feedbackId)}`, {
      headers: this.headers()
    })
  }

  draftFeedbackIdea(workspaceId: string, input: FeedbackDraftIdea): Effect.Effect<FeedbackDraft, KitmanClientError> {
    return this.request('draftFeedbackIdea', `/workspaces/${segment(workspaceId)}/feedback/drafts`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  prepareFeedbackBug(workspaceId: string, input: FeedbackBugPrepare): Effect.Effect<PreparedBug, KitmanClientError> {
    return this.request('prepareFeedbackBug', `/workspaces/${segment(workspaceId)}/feedback/bugs/prepared`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  confirmFeedbackQuestion(
    workspaceId: string,
    draftId: string,
    input: FeedbackConfirmRequest
  ): Effect.Effect<FeedbackConfirmQuestion, KitmanClientError> {
    return this.request(
      'confirmFeedbackQuestion',
      `/workspaces/${segment(workspaceId)}/feedback/bugs/prepared/${segment(draftId)}/question`,
      { method: 'POST', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  listFeedbackDrafts(
    workspaceId: string,
    options: FeedbackDraftListQuery = {}
  ): Effect.Effect<FeedbackDraftList, KitmanClientError> {
    const search = new URLSearchParams()

    if (options.limit !== undefined) search.set('limit', String(options.limit))

    if (options.cursor !== undefined) search.set('cursor', options.cursor)
    const query = search.size === 0 ? '' : `?${search.toString()}`

    return this.request('listFeedbackDrafts', `/workspaces/${segment(workspaceId)}/feedback/drafts${query}`, {
      headers: this.headers()
    })
  }

  editFeedbackDraft(
    workspaceId: string,
    draftId: string,
    input: FeedbackDraftEdit
  ): Effect.Effect<FeedbackDraft, KitmanClientError> {
    return this.request(
      'editFeedbackDraft',
      `/workspaces/${segment(workspaceId)}/feedback/drafts/${segment(draftId)}`,
      { method: 'PATCH', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  discardFeedbackDraft(workspaceId: string, draftId: string): Effect.Effect<FeedbackDraftDiscarded, KitmanClientError> {
    return this.request(
      'discardFeedbackDraft',
      `/workspaces/${segment(workspaceId)}/feedback/drafts/${segment(draftId)}`,
      { method: 'DELETE', headers: this.headers() }
    )
  }

  blockOnFeedback(
    workspaceId: string,
    feedbackId: string,
    input: FeedbackBlock
  ): Effect.Effect<FeedbackBlocker, KitmanClientError> {
    return this.request(
      'blockOnFeedback',
      `/workspaces/${segment(workspaceId)}/feedback/${segment(feedbackId)}/blockers`,
      { method: 'POST', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  resolveFeedback(taskId: string, input: FeedbackResolve): Effect.Effect<FeedbackResolution, KitmanClientError> {
    return this.request('resolveFeedback', `/tasks/${segment(taskId)}/feedback/resolution`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  getTaskFeedback(taskId: string): Effect.Effect<TaskFeedbackRef, KitmanClientError> {
    return this.request('getTaskFeedback', `/tasks/${segment(taskId)}/feedback`, {
      headers: this.headers()
    })
  }

  getWorkspaceModelRouting(
    workspaceId: string,
    options: WorkspaceModelRoutingQuery = {}
  ): Effect.Effect<WorkspaceModelRouting, KitmanClientError> {
    const query = options.domain === undefined ? '' : `?domain=${encodeURIComponent(options.domain)}`

    return this.request('getWorkspaceModelRouting', `/workspaces/${segment(workspaceId)}/model-routing${query}`, {
      headers: this.headers()
    })
  }

  getWorkspaceSetup(workspaceId: string): Effect.Effect<WorkspaceSetup, KitmanClientError> {
    return this.request('getWorkspaceSetup', `/workspaces/${segment(workspaceId)}/setup`, { headers: this.headers() })
  }

  markOnboardingSeen(workspaceId: string): Effect.Effect<WorkspaceSetup, KitmanClientError> {
    return this.request('markOnboardingSeen', `/workspaces/${segment(workspaceId)}/setup/onboarding-seen`, {
      method: 'POST',
      headers: this.headers()
    })
  }

  getWorkspaceStorage(workspaceId: string): Effect.Effect<WorkspaceStorageSettings, KitmanClientError> {
    return this.request('getWorkspaceStorage', `/workspaces/${segment(workspaceId)}/storage`, {
      headers: this.headers()
    })
  }

  setWorkspaceStorage(
    workspaceId: string,
    update: WorkspaceStorageUpdate
  ): Effect.Effect<WorkspaceStorageSaved, KitmanClientError> {
    return this.request('setWorkspaceStorage', `/workspaces/${segment(workspaceId)}/storage`, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify(update)
    })
  }

  mintPairingCode(workspaceId: string, input: PairingMint = {}): Effect.Effect<PairingCode, KitmanClientError> {
    return this.request('mintPairingCode', `/workspaces/${segment(workspaceId)}/pairing-codes`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  getPairingCodeStatus(workspaceId: string, pairingId: string): Effect.Effect<PairingStatus, KitmanClientError> {
    return this.request(
      'getPairingCodeStatus',
      `/workspaces/${segment(workspaceId)}/pairing-codes/${segment(pairingId)}`,
      { headers: this.headers() }
    )
  }

  redeemPairingCode(input: PairingRedeem): Effect.Effect<PairingRedemption, KitmanClientError> {
    return this.request('redeemPairingCode', '/pairing-codes/redeem', {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  reportPairingProgress(input: PairingReport): Effect.Effect<PairingProgress, KitmanClientError> {
    return this.request('reportPairingProgress', '/pairing-codes/report', {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  startGithubConnection(workspaceId: string): Effect.Effect<GithubConnectStart, KitmanClientError> {
    return this.request('startGithubConnection', `/workspaces/${segment(workspaceId)}/forge-connections/github`, {
      method: 'POST',
      headers: this.headers()
    })
  }

  completeGithubConnection(input: GithubConnectComplete): Effect.Effect<ForgeConnection, KitmanClientError> {
    return this.request('completeGithubConnection', '/forge-connections/github', {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  startGitlabConnection(workspaceId: string): Effect.Effect<GitlabConnectStart, KitmanClientError> {
    return this.request('startGitlabConnection', `/workspaces/${segment(workspaceId)}/forge-connections/gitlab`, {
      method: 'POST',
      headers: this.headers()
    })
  }

  completeGitlabConnection(input: GitlabConnectComplete): Effect.Effect<ForgeConnection, KitmanClientError> {
    return this.request('completeGitlabConnection', '/forge-connections/gitlab', {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  connectForgeWithToken(
    workspaceId: string,
    input: ForgeTokenConnect
  ): Effect.Effect<ForgeConnection, KitmanClientError> {
    return this.request('connectForgeWithToken', `/workspaces/${segment(workspaceId)}/forge-connections/token`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  listForgeRepositories(
    workspaceId: string,
    connectionId: string,
    page?: number
  ): Effect.Effect<ForgeRepositoryList, KitmanClientError> {
    const suffix = page === undefined ? '' : `?page=${page}`

    return this.request(
      'listForgeRepositories',
      `/workspaces/${segment(workspaceId)}/forge-connections/${segment(connectionId)}/repositories${suffix}`,
      { headers: this.headers() }
    )
  }

  listForgeGroups(workspaceId: string, connectionId: string): Effect.Effect<ForgeGroupList, KitmanClientError> {
    return this.request(
      'listForgeGroups',
      `/workspaces/${segment(workspaceId)}/forge-connections/${segment(connectionId)}/groups`,
      { headers: this.headers() }
    )
  }

  bindForgeRepositories(
    workspaceId: string,
    connectionId: string,
    input: ForgeRepositoryBind
  ): Effect.Effect<ForgeRepositoryBindResult, KitmanClientError> {
    return this.request(
      'bindForgeRepositories',
      `/workspaces/${segment(workspaceId)}/forge-connections/${segment(connectionId)}/repo-bindings`,
      { method: 'POST', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  useWorkspace(workspaceId: string): Effect.Effect<UseWorkspaceResult, KitmanClientError> {
    return this.request('useWorkspace', `/workspaces/${segment(workspaceId)}/use`, {
      method: 'POST',
      headers: this.headers()
    })
  }

  listTeams(workspaceId: string): Effect.Effect<TeamList, KitmanClientError> {
    return this.request('listTeams', `/workspaces/${segment(workspaceId)}/teams`, { headers: this.headers() })
  }

  createTeam(workspaceId: string, input: TeamCreate): Effect.Effect<TeamDetail, KitmanClientError> {
    return this.request('createTeam', `/workspaces/${segment(workspaceId)}/teams`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  getTeam(workspaceId: string, teamId: string): Effect.Effect<TeamDetail, KitmanClientError> {
    return this.request('getTeam', `/workspaces/${segment(workspaceId)}/teams/${segment(teamId)}`, {
      headers: this.headers()
    })
  }

  updateTeam(workspaceId: string, teamId: string, input: TeamUpdate): Effect.Effect<TeamDetail, KitmanClientError> {
    return this.request('updateTeam', `/workspaces/${segment(workspaceId)}/teams/${segment(teamId)}`, {
      method: 'PATCH',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  joinTeam(workspaceId: string, teamId: string): Effect.Effect<TeamDetail, KitmanClientError> {
    return this.request('joinTeam', `/workspaces/${segment(workspaceId)}/teams/${segment(teamId)}/join`, {
      method: 'POST',
      headers: this.headers()
    })
  }

  leaveTeam(workspaceId: string, teamId: string): Effect.Effect<TeamDetail, KitmanClientError> {
    return this.request('leaveTeam', `/workspaces/${segment(workspaceId)}/teams/${segment(teamId)}/leave`, {
      method: 'POST',
      headers: this.headers()
    })
  }

  addTeamMember(
    workspaceId: string,
    teamId: string,
    input: { readonly userId: string }
  ): Effect.Effect<TeamDetail, KitmanClientError> {
    return this.request('addTeamMember', `/workspaces/${segment(workspaceId)}/teams/${segment(teamId)}/members`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  removeTeamMember(workspaceId: string, teamId: string, userId: string): Effect.Effect<TeamDetail, KitmanClientError> {
    return this.request(
      'removeTeamMember',
      `/workspaces/${segment(workspaceId)}/teams/${segment(teamId)}/members/${segment(userId)}`,
      {
        method: 'DELETE',
        headers: this.headers()
      }
    )
  }

  addWorkflowState(
    workspaceId: string,
    teamId: string,
    input: WorkflowStateAdd
  ): Effect.Effect<TeamDetail, KitmanClientError> {
    return this.request('addWorkflowState', `/workspaces/${segment(workspaceId)}/teams/${segment(teamId)}/states`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  updateWorkflowState(
    workspaceId: string,
    teamId: string,
    stateId: string,
    input: WorkflowStateUpdate
  ): Effect.Effect<TeamDetail, KitmanClientError> {
    return this.request(
      'updateWorkflowState',
      `/workspaces/${segment(workspaceId)}/teams/${segment(teamId)}/states/${segment(stateId)}`,
      { method: 'PATCH', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  reorderWorkflowStates(
    workspaceId: string,
    teamId: string,
    input: WorkflowStateOrder
  ): Effect.Effect<TeamDetail, KitmanClientError> {
    return this.request(
      'reorderWorkflowStates',
      `/workspaces/${segment(workspaceId)}/teams/${segment(teamId)}/states/order`,
      { method: 'PUT', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  deleteWorkflowState(
    workspaceId: string,
    teamId: string,
    stateId: string,
    input: WorkflowStateReplacement
  ): Effect.Effect<TeamDetail, KitmanClientError> {
    return this.request(
      'deleteWorkflowState',
      `/workspaces/${segment(workspaceId)}/teams/${segment(teamId)}/states/${segment(stateId)}${replacementQuery(input)}`,
      { method: 'DELETE', headers: this.headers() }
    )
  }

  setDefaultWorkflowState(
    workspaceId: string,
    teamId: string,
    stateId: string
  ): Effect.Effect<TeamDetail, KitmanClientError> {
    return this.request(
      'setDefaultWorkflowState',
      `/workspaces/${segment(workspaceId)}/teams/${segment(teamId)}/default-state`,
      { method: 'PUT', headers: this.headers(true), body: JSON.stringify({ stateId }) }
    )
  }

  setMilestoneMapping(
    workspaceId: string,
    teamId: string,
    mapping: MilestoneMapping
  ): Effect.Effect<TeamDetail, KitmanClientError> {
    return this.request(
      'setMilestoneMapping',
      `/workspaces/${segment(workspaceId)}/teams/${segment(teamId)}/milestone-mapping`,
      { method: 'PUT', headers: this.headers(true), body: JSON.stringify(mapping) }
    )
  }

  setTeamTriage(workspaceId: string, teamId: string, enabled: boolean): Effect.Effect<TeamDetail, KitmanClientError> {
    return this.request('setTeamTriage', `/workspaces/${segment(workspaceId)}/teams/${segment(teamId)}/triage`, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify({ enabled })
    })
  }

  setTeamTriageRotation(
    workspaceId: string,
    teamId: string,
    memberIds: readonly string[]
  ): Effect.Effect<TeamDetail, KitmanClientError> {
    return this.request(
      'setTeamTriageRotation',
      `/workspaces/${segment(workspaceId)}/teams/${segment(teamId)}/triage/rotation`,
      { method: 'PUT', headers: this.headers(true), body: JSON.stringify({ memberIds }) }
    )
  }

  listTriageRules(workspaceId: string, teamId: string): Effect.Effect<TriageRuleList, KitmanClientError> {
    return this.request(
      'listTriageRules',
      `/workspaces/${segment(workspaceId)}/teams/${segment(teamId)}/triage/rules`,
      { headers: this.headers() }
    )
  }

  createTriageRule(
    workspaceId: string,
    teamId: string,
    rule: TriageRuleDraft
  ): Effect.Effect<TriageRule, KitmanClientError> {
    return this.request(
      'createTriageRule',
      `/workspaces/${segment(workspaceId)}/teams/${segment(teamId)}/triage/rules`,
      {
        method: 'POST',
        headers: this.headers(true),
        body: JSON.stringify(rule)
      }
    )
  }

  updateTriageRule(
    workspaceId: string,
    teamId: string,
    ruleId: string,
    rule: TriageRuleDraft
  ): Effect.Effect<TriageRule, KitmanClientError> {
    return this.request(
      'updateTriageRule',
      `/workspaces/${segment(workspaceId)}/teams/${segment(teamId)}/triage/rules/${segment(ruleId)}`,
      {
        method: 'PATCH',
        headers: this.headers(true),
        body: JSON.stringify(rule)
      }
    )
  }

  setTriageRuleEnabled(
    workspaceId: string,
    teamId: string,
    ruleId: string,
    enabled: boolean
  ): Effect.Effect<TriageRule, KitmanClientError> {
    return this.request(
      'setTriageRuleEnabled',
      `/workspaces/${segment(workspaceId)}/teams/${segment(teamId)}/triage/rules/${segment(ruleId)}/enabled`,
      {
        method: 'PUT',
        headers: this.headers(true),
        body: JSON.stringify({ enabled })
      }
    )
  }

  reorderTriageRules(
    workspaceId: string,
    teamId: string,
    ruleIds: readonly string[]
  ): Effect.Effect<TriageRuleList, KitmanClientError> {
    return this.request(
      'reorderTriageRules',
      `/workspaces/${segment(workspaceId)}/teams/${segment(teamId)}/triage/rules/order`,
      {
        method: 'PUT',
        headers: this.headers(true),
        body: JSON.stringify({ ruleIds })
      }
    )
  }

  deleteTriageRule(
    workspaceId: string,
    teamId: string,
    ruleId: string
  ): Effect.Effect<TriageRuleList, KitmanClientError> {
    return this.request(
      'deleteTriageRule',
      `/workspaces/${segment(workspaceId)}/teams/${segment(teamId)}/triage/rules/${segment(ruleId)}`,
      {
        method: 'DELETE',
        headers: this.headers()
      }
    )
  }

  getTeamTaskBoard(
    workspaceId: string,
    teamId: string,
    options: TeamTaskQueryOptions = {}
  ): Effect.Effect<TeamTaskBoard, KitmanClientError> {
    return this.request(
      'getTeamTaskBoard',
      `/workspaces/${segment(workspaceId)}/teams/${segment(teamId)}/board${teamTaskListQuery(options)}`,
      { headers: this.headers() }
    )
  }

  listSavedViews(workspaceId: string): Effect.Effect<SavedViewList, KitmanClientError> {
    return this.request('listSavedViews', `/workspaces/${segment(workspaceId)}/saved-views`, {
      headers: this.headers()
    })
  }

  createSavedView(workspaceId: string, input: SavedViewCreate): Effect.Effect<SavedView, KitmanClientError> {
    return this.request('createSavedView', `/workspaces/${segment(workspaceId)}/saved-views`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  getSavedView(workspaceId: string, viewId: string): Effect.Effect<SavedView, KitmanClientError> {
    return this.request('getSavedView', `/workspaces/${segment(workspaceId)}/saved-views/${segment(viewId)}`, {
      headers: this.headers()
    })
  }

  updateSavedView(
    workspaceId: string,
    viewId: string,
    input: SavedViewUpdate
  ): Effect.Effect<SavedView, KitmanClientError> {
    return this.request('updateSavedView', `/workspaces/${segment(workspaceId)}/saved-views/${segment(viewId)}`, {
      method: 'PATCH',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  starSavedView(workspaceId: string, viewId: string, starred: boolean): Effect.Effect<SavedView, KitmanClientError> {
    return this.request('starSavedView', `/workspaces/${segment(workspaceId)}/saved-views/${segment(viewId)}/star`, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify({ starred })
    })
  }

  deleteSavedView(workspaceId: string, viewId: string): Effect.Effect<SavedViewList, KitmanClientError> {
    return this.request('deleteSavedView', `/workspaces/${segment(workspaceId)}/saved-views/${segment(viewId)}`, {
      method: 'DELETE',
      headers: this.headers()
    })
  }

  runSavedView(
    workspaceId: string,
    viewId: string,
    options: SavedViewRunOptions = {}
  ): Effect.Effect<TeamTaskPage, KitmanClientError> {
    return this.request(
      'runSavedView',
      `/workspaces/${segment(workspaceId)}/saved-views/${segment(viewId)}/tasks${teamTaskListQuery(options)}`,
      { headers: this.headers() }
    )
  }

  listTriage(workspaceId: string, options: TriageListOptions = {}): Effect.Effect<TriageList, KitmanClientError> {
    return this.request('listTriage', `/workspaces/${segment(workspaceId)}/triage${triageQuery(options)}`, {
      headers: this.headers()
    })
  }

  acceptTriageTask(
    workspaceId: string,
    taskId: string,
    input: TriageAccept = {}
  ): Effect.Effect<TeamTask, KitmanClientError> {
    return this.request(
      'acceptTriageTask',
      `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/triage/accept`,
      { method: 'POST', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  declineTriageTask(
    workspaceId: string,
    taskId: string,
    input: TriageDecline = {}
  ): Effect.Effect<TeamTask, KitmanClientError> {
    return this.request(
      'declineTriageTask',
      `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/triage/decline`,
      { method: 'POST', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  snoozeTriageTask(
    workspaceId: string,
    taskId: string,
    input: TriageSnooze
  ): Effect.Effect<TeamTask, KitmanClientError> {
    return this.request(
      'snoozeTriageTask',
      `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/triage/snooze`,
      { method: 'POST', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  unsnoozeTriageTask(workspaceId: string, taskId: string): Effect.Effect<TeamTask, KitmanClientError> {
    return this.request(
      'unsnoozeTriageTask',
      `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/triage/snooze`,
      { method: 'DELETE', headers: this.headers() }
    )
  }

  listTeamTasks(
    workspaceId: string,
    teamId: string,
    options: TeamTaskListOptions = {}
  ): Effect.Effect<TeamTaskList, KitmanClientError> {
    return this.request(
      'listTeamTasks',
      `/workspaces/${segment(workspaceId)}/teams/${segment(teamId)}/tasks${teamTaskListQuery(options)}`,
      { headers: this.headers() }
    )
  }

  createTeamTask(workspaceId: string, input: TeamTaskCreate): Effect.Effect<TeamTask, KitmanClientError> {
    return this.request('createTeamTask', `/workspaces/${segment(workspaceId)}/tasks`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  /** The Task its id or any key it has had names. */
  getTeamTask(workspaceId: string, taskIdOrKey: string): Effect.Effect<TeamTask, KitmanClientError> {
    return this.request('getTeamTask', `/workspaces/${segment(workspaceId)}/tasks/${segment(taskIdOrKey)}`, {
      headers: this.headers()
    })
  }

  editTeamTask(workspaceId: string, taskId: string, input: TeamTaskEdit): Effect.Effect<TeamTask, KitmanClientError> {
    return this.request('editTeamTask', `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}`, {
      method: 'PATCH',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  changeTeamTaskState(
    workspaceId: string,
    taskId: string,
    input: TeamTaskStateChange
  ): Effect.Effect<TeamTask, KitmanClientError> {
    return this.request('changeTeamTaskState', `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/state`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  setTeamTaskPriority(
    workspaceId: string,
    taskId: string,
    input: TeamTaskPriorityChange
  ): Effect.Effect<TeamTask, KitmanClientError> {
    return this.request(
      'setTeamTaskPriority',
      `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/priority`,
      { method: 'POST', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  assignTeamTask(
    workspaceId: string,
    taskId: string,
    input: TeamTaskAssignment
  ): Effect.Effect<TeamTask, KitmanClientError> {
    return this.request('assignTeamTask', `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/assignee`, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  unassignTeamTask(workspaceId: string, taskId: string): Effect.Effect<TeamTask, KitmanClientError> {
    return this.request('unassignTeamTask', `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/assignee`, {
      method: 'DELETE',
      headers: this.headers()
    })
  }

  setTeamTaskRepository(
    workspaceId: string,
    taskId: string,
    input: TeamTaskRepositoryChange
  ): Effect.Effect<TeamTask, KitmanClientError> {
    return this.request(
      'setTeamTaskRepository',
      `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/repository`,
      {
        method: 'PUT',
        headers: this.headers(true),
        body: JSON.stringify(input)
      }
    )
  }

  addTeamTaskLabels(
    workspaceId: string,
    taskId: string,
    input: TeamTaskLabelsChange
  ): Effect.Effect<TeamTask, KitmanClientError> {
    return this.request(
      'addTeamTaskLabels',
      `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/labels/add`,
      { method: 'POST', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  removeTeamTaskLabels(
    workspaceId: string,
    taskId: string,
    input: TeamTaskLabelsChange
  ): Effect.Effect<TeamTask, KitmanClientError> {
    return this.request(
      'removeTeamTaskLabels',
      `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/labels/remove`,
      { method: 'POST', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  setTeamTaskType(
    workspaceId: string,
    taskId: string,
    input: TeamTaskTypeChange
  ): Effect.Effect<TeamTask, KitmanClientError> {
    return this.request('setTeamTaskType', `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/type`, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  setTeamTasksType(
    workspaceId: string,
    input: TeamTasksTypeChange
  ): Effect.Effect<{ readonly items: readonly TeamTask[] }, KitmanClientError> {
    return this.request('setTeamTasksType', `/workspaces/${segment(workspaceId)}/tasks/type`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  listTaskTemplates(
    workspaceId: string,
    options: { readonly teamId?: string } = {}
  ): Effect.Effect<TaskTemplateList, KitmanClientError> {
    const query = options.teamId === undefined ? '' : `?${new URLSearchParams({ teamId: options.teamId }).toString()}`

    return this.request('listTaskTemplates', `/workspaces/${segment(workspaceId)}/task-templates${query}`, {
      headers: this.headers()
    })
  }

  createTaskTemplate(workspaceId: string, input: TaskTemplateCreate): Effect.Effect<TaskTemplate, KitmanClientError> {
    return this.request('createTaskTemplate', `/workspaces/${segment(workspaceId)}/task-templates`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  updateTaskTemplate(
    workspaceId: string,
    templateId: string,
    input: TaskTemplateUpdate
  ): Effect.Effect<TaskTemplate, KitmanClientError> {
    return this.request(
      'updateTaskTemplate',
      `/workspaces/${segment(workspaceId)}/task-templates/${segment(templateId)}`,
      { method: 'PATCH', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  deleteTaskTemplate(workspaceId: string, templateId: string): Effect.Effect<TaskTemplateList, KitmanClientError> {
    return this.request(
      'deleteTaskTemplate',
      `/workspaces/${segment(workspaceId)}/task-templates/${segment(templateId)}`,
      { method: 'DELETE', headers: this.headers() }
    )
  }

  listTaskTypes(workspaceId: string): Effect.Effect<TaskTypeList, KitmanClientError> {
    return this.request('listTaskTypes', `/workspaces/${segment(workspaceId)}/task-types`, { headers: this.headers() })
  }

  createTaskType(workspaceId: string, input: TaskTypeCreate): Effect.Effect<TaskType, KitmanClientError> {
    return this.request('createTaskType', `/workspaces/${segment(workspaceId)}/task-types`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  updateTaskType(
    workspaceId: string,
    typeId: string,
    input: TaskTypeUpdate
  ): Effect.Effect<TaskType, KitmanClientError> {
    return this.request('updateTaskType', `/workspaces/${segment(workspaceId)}/task-types/${segment(typeId)}`, {
      method: 'PATCH',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  setDefaultTaskType(workspaceId: string, typeId: string): Effect.Effect<TaskType, KitmanClientError> {
    return this.request(
      'setDefaultTaskType',
      `/workspaces/${segment(workspaceId)}/task-types/${segment(typeId)}/default`,
      { method: 'POST', headers: this.headers() }
    )
  }

  removeTaskType(
    workspaceId: string,
    typeId: string,
    input: TaskTypeRemoval
  ): Effect.Effect<TaskTypeList, KitmanClientError> {
    return this.request('removeTaskType', `/workspaces/${segment(workspaceId)}/task-types/${segment(typeId)}/remove`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  listLabels(workspaceId: string): Effect.Effect<LabelList, KitmanClientError> {
    return this.request('listLabels', `/workspaces/${segment(workspaceId)}/labels`, { headers: this.headers() })
  }

  createLabel(workspaceId: string, input: LabelCreate): Effect.Effect<Label, KitmanClientError> {
    return this.request('createLabel', `/workspaces/${segment(workspaceId)}/labels`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  updateLabel(workspaceId: string, labelId: string, input: LabelUpdate): Effect.Effect<Label, KitmanClientError> {
    return this.request('updateLabel', `/workspaces/${segment(workspaceId)}/labels/${segment(labelId)}`, {
      method: 'PATCH',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  deleteLabel(workspaceId: string, labelId: string): Effect.Effect<LabelList, KitmanClientError> {
    return this.request('deleteLabel', `/workspaces/${segment(workspaceId)}/labels/${segment(labelId)}`, {
      method: 'DELETE',
      headers: this.headers()
    })
  }

  planTeamTask(workspaceId: string, taskId: string, input: TeamTaskPlan): Effect.Effect<TeamTask, KitmanClientError> {
    return this.request('planTeamTask', `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/plan`, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  listMissions(workspaceId: string): Effect.Effect<ProjectList, KitmanClientError> {
    return this.request('listMissions', `/workspaces/${segment(workspaceId)}/missions`, {
      headers: this.headers()
    })
  }

  createMission(workspaceId: string, input: ProjectCreate): Effect.Effect<Project, KitmanClientError> {
    return this.request('createMission', `/workspaces/${segment(workspaceId)}/missions`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  getMission(workspaceId: string, missionId: string): Effect.Effect<ProjectDetail, KitmanClientError> {
    return this.request('getMission', `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}`, {
      headers: this.headers()
    })
  }

  updateMission(workspaceId: string, missionId: string, input: ProjectEdit): Effect.Effect<Project, KitmanClientError> {
    return this.request('updateMission', `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}`, {
      method: 'PATCH',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  ensureMissionGate(
    workspaceId: string,
    missionId: string,
    input: MissionGateEnsure
  ): Effect.Effect<TeamTask, KitmanClientError> {
    return this.request(
      'ensureMissionGate',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/gate`,
      {
        method: 'POST',
        headers: this.headers(true),
        body: JSON.stringify(input)
      }
    )
  }

  deleteMission(workspaceId: string, missionId: string): Effect.Effect<ProjectList, KitmanClientError> {
    return this.request('deleteMission', `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}`, {
      method: 'DELETE',
      headers: this.headers()
    })
  }

  getMissionProgress(workspaceId: string, missionId: string): Effect.Effect<ProjectProgress, KitmanClientError> {
    return this.request(
      'getMissionProgress',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/progress`,
      {
        headers: this.headers()
      }
    )
  }

  /** Release now: starts Release for the Project, or one of its Milestones, by hand; with `preview`, only says what it would do. */
  releaseMission(
    workspaceId: string,
    missionId: string,
    input: ProjectReleaseRequest = {}
  ): Effect.Effect<ProjectReleaseResult, KitmanClientError> {
    return this.request(
      'releaseMission',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/release`,
      { method: 'POST', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  listMissionTasks(workspaceId: string, missionId: string): Effect.Effect<ProjectTaskList, KitmanClientError> {
    return this.request(
      'listMissionTasks',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/tasks`,
      {
        headers: this.headers()
      }
    )
  }

  listMissionUpdates(workspaceId: string, missionId: string): Effect.Effect<ProjectUpdateList, KitmanClientError> {
    return this.request(
      'listMissionUpdates',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/updates`,
      { headers: this.headers() }
    )
  }

  postMissionUpdate(
    workspaceId: string,
    missionId: string,
    input: ProjectUpdatePost
  ): Effect.Effect<ProjectUpdate, KitmanClientError> {
    return this.request(
      'postMissionUpdate',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/updates`,
      { method: 'POST', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  getMissionAutoPost(workspaceId: string, missionId: string): Effect.Effect<MissionAutoPost, KitmanClientError> {
    return this.request(
      'getMissionAutoPost',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/updates/autopost`,
      { headers: this.headers() }
    )
  }

  setMissionAutoPost(
    workspaceId: string,
    missionId: string,
    input: MissionAutoPostSet
  ): Effect.Effect<MissionAutoPost, KitmanClientError> {
    return this.request(
      'setMissionAutoPost',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/updates/autopost`,
      { method: 'PUT', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  getMissionDeliveryGrant(
    workspaceId: string,
    missionId: string
  ): Effect.Effect<MissionDeliveryGrant, KitmanClientError> {
    return this.request(
      'getMissionDeliveryGrant',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/delivery-grant`,
      { headers: this.headers() }
    )
  }

  setMissionDeliveryGrant(
    workspaceId: string,
    missionId: string,
    input: MissionDeliveryGrantSet
  ): Effect.Effect<MissionDeliveryGrant, KitmanClientError> {
    return this.request(
      'setMissionDeliveryGrant',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/delivery-grant`,
      { method: 'PUT', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  revokeMissionDeliveryGrant(
    workspaceId: string,
    missionId: string,
    input?: PersonsDecision
  ): Effect.Effect<MissionDeliveryGrant, KitmanClientError> {
    return this.request(
      'revokeMissionDeliveryGrant',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/delivery-grant`,
      { method: 'DELETE', ...this.decided(input) }
    )
  }

  listMissionDeliveryGrantActs(
    workspaceId: string,
    missionId: string,
    options: MissionDeliveryGrantActsOptions = {}
  ): Effect.Effect<MissionDeliveryGrantActList, KitmanClientError> {
    return this.request(
      'listMissionDeliveryGrantActs',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/delivery-grant/acts${deliveryGrantActsQuery(options)}`,
      { headers: this.headers() }
    )
  }

  listMissionDrafts(workspaceId: string, missionId: string): Effect.Effect<ProjectUpdateDraftList, KitmanClientError> {
    return this.request(
      'listMissionDrafts',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/drafts`,
      { headers: this.headers() }
    )
  }

  getMissionDraftDecision(
    workspaceId: string,
    missionId: string,
    draftId: string
  ): Effect.Effect<ProposalDecisionView, KitmanClientError> {
    return this.request(
      'getMissionDraftDecision',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/drafts/${segment(draftId)}/decision`,
      { headers: this.headers() }
    )
  }

  postMissionDraft(
    workspaceId: string,
    missionId: string,
    draftId: string,
    input: ProjectUpdatePost
  ): Effect.Effect<ProjectUpdate, KitmanClientError> {
    return this.request(
      'postMissionDraft',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/drafts/${segment(draftId)}/post`,
      { method: 'POST', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  discardMissionDraft(
    workspaceId: string,
    missionId: string,
    draftId: string
  ): Effect.Effect<ProjectUpdateDraftList, KitmanClientError> {
    return this.request(
      'discardMissionDraft',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/drafts/${segment(draftId)}`,
      { method: 'DELETE', headers: this.headers() }
    )
  }

  createMilestone(
    workspaceId: string,
    missionId: string,
    input: MilestoneCreate
  ): Effect.Effect<Project, KitmanClientError> {
    return this.request(
      'createMilestone',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/milestones`,
      {
        method: 'POST',
        headers: this.headers(true),
        body: JSON.stringify(input)
      }
    )
  }

  updateMilestone(
    workspaceId: string,
    missionId: string,
    milestoneId: string,
    input: MilestoneUpdate
  ): Effect.Effect<Project, KitmanClientError> {
    return this.request(
      'updateMilestone',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/milestones/${segment(milestoneId)}`,
      { method: 'PATCH', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  reorderMilestones(
    workspaceId: string,
    missionId: string,
    input: MilestoneOrder
  ): Effect.Effect<Project, KitmanClientError> {
    return this.request(
      'reorderMilestones',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/milestones/reorder`,
      {
        method: 'POST',
        headers: this.headers(true),
        body: JSON.stringify(input)
      }
    )
  }

  deleteMilestone(
    workspaceId: string,
    missionId: string,
    milestoneId: string
  ): Effect.Effect<Project, KitmanClientError> {
    return this.request(
      'deleteMilestone',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/milestones/${segment(milestoneId)}`,
      { method: 'DELETE', headers: this.headers() }
    )
  }

  listVisions(workspaceId: string): Effect.Effect<VisionList, KitmanClientError> {
    return this.request('listVisions', `/workspaces/${segment(workspaceId)}/visions`, {
      headers: this.headers()
    })
  }

  createVision(workspaceId: string, input: VisionCreate): Effect.Effect<Vision, KitmanClientError> {
    return this.request('createVision', `/workspaces/${segment(workspaceId)}/visions`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  getVision(workspaceId: string, visionId: string): Effect.Effect<Vision, KitmanClientError> {
    return this.request('getVision', `/workspaces/${segment(workspaceId)}/visions/${segment(visionId)}`, {
      headers: this.headers()
    })
  }

  updateVision(workspaceId: string, visionId: string, input: VisionUpdate): Effect.Effect<Vision, KitmanClientError> {
    return this.request('updateVision', `/workspaces/${segment(workspaceId)}/visions/${segment(visionId)}`, {
      method: 'PATCH',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  deleteVision(workspaceId: string, visionId: string): Effect.Effect<VisionList, KitmanClientError> {
    return this.request('deleteVision', `/workspaces/${segment(workspaceId)}/visions/${segment(visionId)}`, {
      method: 'DELETE',
      headers: this.headers()
    })
  }

  linkVisionMission(
    workspaceId: string,
    visionId: string,
    missionId: string
  ): Effect.Effect<Vision, KitmanClientError> {
    return this.request(
      'linkVisionMission',
      `/workspaces/${segment(workspaceId)}/visions/${segment(visionId)}/missions/${segment(missionId)}`,
      { method: 'PUT', headers: this.headers() }
    )
  }

  unlinkVisionMission(
    workspaceId: string,
    visionId: string,
    missionId: string
  ): Effect.Effect<Vision, KitmanClientError> {
    return this.request(
      'unlinkVisionMission',
      `/workspaces/${segment(workspaceId)}/visions/${segment(visionId)}/missions/${segment(missionId)}`,
      { method: 'DELETE', headers: this.headers() }
    )
  }

  showVisionPm(
    workspaceId: string,
    visionId: string,
    options: PmShowOptions = {}
  ): Effect.Effect<PmShow, KitmanClientError> {
    return this.request(
      'showVisionPm',
      `/workspaces/${segment(workspaceId)}/visions/${segment(visionId)}/pm${pageQuery(options)}`,
      { headers: this.headers() }
    )
  }

  showMissionPm(
    workspaceId: string,
    missionId: string,
    options: PmShowOptions = {}
  ): Effect.Effect<PmShow, KitmanClientError> {
    return this.request(
      'showMissionPm',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/pm${pageQuery(options)}`,
      { headers: this.headers() }
    )
  }

  /** The Events about a Mission you can see, newest first, with the name of each id in them. */
  listMissionActivity(
    workspaceId: string,
    missionId: string,
    options: PageOptions = {}
  ): Effect.Effect<MissionActivity, KitmanClientError> {
    return this.request(
      'listMissionActivity',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/activity${pageQuery(options)}`,
      { headers: this.headers() }
    )
  }

  startVisionPm(
    workspaceId: string,
    visionId: string,
    input: PmStart = {}
  ): Effect.Effect<PmRunStarted, KitmanClientError> {
    return this.request('startVisionPm', `/workspaces/${segment(workspaceId)}/visions/${segment(visionId)}/pm`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  requestVisionPmProposals(
    workspaceId: string,
    visionId: string,
    input?: PersonsDecision
  ): Effect.Effect<ProposalsRequested, KitmanClientError> {
    return this.request(
      'requestVisionPmProposals',
      `/workspaces/${segment(workspaceId)}/visions/${segment(visionId)}/pm/shape`,
      { method: 'POST', ...this.decided(input) }
    )
  }

  stopVisionPm(
    workspaceId: string,
    visionId: string,
    input?: PersonsDecision
  ): Effect.Effect<PmRunStarted, KitmanClientError> {
    return this.request('stopVisionPm', `/workspaces/${segment(workspaceId)}/visions/${segment(visionId)}/pm`, {
      method: 'DELETE',
      ...this.decided(input)
    })
  }

  startMissionPm(
    workspaceId: string,
    missionId: string,
    input: PmStart = {}
  ): Effect.Effect<PmRunStarted, KitmanClientError> {
    return this.request('startMissionPm', `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/pm`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  stopMissionPm(
    workspaceId: string,
    missionId: string,
    input?: PersonsDecision
  ): Effect.Effect<PmRunStarted, KitmanClientError> {
    return this.request('stopMissionPm', `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/pm`, {
      method: 'DELETE',
      ...this.decided(input)
    })
  }

  addMissionMember(
    workspaceId: string,
    missionId: string,
    input: { readonly userId: string }
  ): Effect.Effect<Project, KitmanClientError> {
    return this.request(
      'addMissionMember',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/members`,
      { method: 'POST', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  removeMissionMember(
    workspaceId: string,
    missionId: string,
    userId: string
  ): Effect.Effect<Project, KitmanClientError> {
    return this.request(
      'removeMissionMember',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/members/${segment(userId)}`,
      { method: 'DELETE', headers: this.headers() }
    )
  }

  addVisionMember(
    workspaceId: string,
    visionId: string,
    input: { readonly userId: string }
  ): Effect.Effect<Vision, KitmanClientError> {
    return this.request('addVisionMember', `/workspaces/${segment(workspaceId)}/visions/${segment(visionId)}/members`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  removeVisionMember(workspaceId: string, visionId: string, userId: string): Effect.Effect<Vision, KitmanClientError> {
    return this.request(
      'removeVisionMember',
      `/workspaces/${segment(workspaceId)}/visions/${segment(visionId)}/members/${segment(userId)}`,
      { method: 'DELETE', headers: this.headers() }
    )
  }

  listVisionMeasures(workspaceId: string, visionId: string): Effect.Effect<MeasureList, KitmanClientError> {
    return this.request(
      'listVisionMeasures',
      `/workspaces/${segment(workspaceId)}/visions/${segment(visionId)}/measures`,
      { headers: this.headers() }
    )
  }

  addVisionMeasure(
    workspaceId: string,
    visionId: string,
    input: MeasureAdd
  ): Effect.Effect<Measure, KitmanClientError> {
    return this.request(
      'addVisionMeasure',
      `/workspaces/${segment(workspaceId)}/visions/${segment(visionId)}/measures`,
      { method: 'POST', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  updateVisionMeasure(
    workspaceId: string,
    visionId: string,
    measureId: string,
    input: MeasureUpdate
  ): Effect.Effect<Measure, KitmanClientError> {
    return this.request(
      'updateVisionMeasure',
      `/workspaces/${segment(workspaceId)}/visions/${segment(visionId)}/measures/${segment(measureId)}`,
      { method: 'PATCH', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  deleteVisionMeasure(
    workspaceId: string,
    visionId: string,
    measureId: string,
    input?: PersonsDecision
  ): Effect.Effect<MeasureList, KitmanClientError> {
    return this.request(
      'deleteVisionMeasure',
      `/workspaces/${segment(workspaceId)}/visions/${segment(visionId)}/measures/${segment(measureId)}`,
      { method: 'DELETE', ...this.decided(input) }
    )
  }

  recordVisionMeasure(
    workspaceId: string,
    visionId: string,
    measureId: string,
    input: MeasureRecord
  ): Effect.Effect<MeasureRecording, KitmanClientError> {
    return this.request(
      'recordVisionMeasure',
      `/workspaces/${segment(workspaceId)}/visions/${segment(visionId)}/measures/${segment(measureId)}/values`,
      { method: 'POST', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  reorderTeamTask(
    workspaceId: string,
    taskId: string,
    input: TeamTaskReorder
  ): Effect.Effect<TeamTask, KitmanClientError> {
    return this.request('reorderTeamTask', `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/reorder`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  searchTeamTasks(workspaceId: string, query: string): Effect.Effect<TeamTaskSearchResults, KitmanClientError> {
    return this.request('searchTeamTasks', `/workspaces/${segment(workspaceId)}/tasks${taskSearchQuery(query)}`, {
      headers: this.headers()
    })
  }

  setTeamTaskParent(
    workspaceId: string,
    taskId: string,
    input: TeamTaskParentChange
  ): Effect.Effect<TeamTask, KitmanClientError> {
    return this.request('setTeamTaskParent', `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/parent`, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  listTeamTaskSubTasks(workspaceId: string, taskId: string): Effect.Effect<TeamTaskSubTasks, KitmanClientError> {
    return this.request(
      'listTeamTaskSubTasks',
      `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/sub-tasks`,
      { headers: this.headers() }
    )
  }

  listTeamTaskRelations(workspaceId: string, taskId: string): Effect.Effect<TeamTaskRelations, KitmanClientError> {
    return this.request(
      'listTeamTaskRelations',
      `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/relations`,
      { headers: this.headers() }
    )
  }

  addTeamTaskRelation(
    workspaceId: string,
    taskId: string,
    input: TeamTaskRelationAdd
  ): Effect.Effect<TeamTaskRelations, KitmanClientError> {
    return this.request(
      'addTeamTaskRelation',
      `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/relations`,
      { method: 'POST', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  removeTeamTaskRelation(
    workspaceId: string,
    taskId: string,
    relationId: string
  ): Effect.Effect<TeamTaskRelations, KitmanClientError> {
    return this.request(
      'removeTeamTaskRelation',
      `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/relations/${segment(relationId)}`,
      { method: 'DELETE', headers: this.headers() }
    )
  }

  listTaskRelationSuggestions(
    workspaceId: string,
    taskId: string,
    options: { readonly limit?: number } = {}
  ): Effect.Effect<RelationSuggestionList, KitmanClientError> {
    const query = options.limit === undefined ? '' : `?limit=${encodeURIComponent(String(options.limit))}`

    return this.request(
      'listTaskRelationSuggestions',
      `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/suggestions${query}`,
      { headers: this.headers() }
    )
  }

  acceptTaskRelationSuggestion(
    workspaceId: string,
    taskId: string,
    candidateTaskId: string,
    input: RelationSuggestionAcceptInput
  ): Effect.Effect<RelationSuggestionAcceptResult, KitmanClientError> {
    return this.request(
      'acceptTaskRelationSuggestion',
      `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/suggestions/${segment(candidateTaskId)}/accept`,
      { method: 'POST', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  dismissTaskRelationSuggestion(
    workspaceId: string,
    taskId: string,
    candidateTaskId: string,
    input: RelationSuggestionDismissInput = {}
  ): Effect.Effect<RelationSuggestionRecord, KitmanClientError> {
    return this.request(
      'dismissTaskRelationSuggestion',
      `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/suggestions/${segment(candidateTaskId)}/dismiss`,
      { method: 'POST', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  markTeamTaskDuplicate(
    workspaceId: string,
    taskId: string,
    input: TeamTaskDuplicateMark
  ): Effect.Effect<TeamTask, KitmanClientError> {
    return this.request(
      'markTeamTaskDuplicate',
      `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/duplicate`,
      {
        method: 'POST',
        headers: this.headers(true),
        body: JSON.stringify(input)
      }
    )
  }

  previewTeamTaskMove(
    workspaceId: string,
    taskId: string,
    input: TeamTaskTeamMove
  ): Effect.Effect<TeamTaskMovePreview, KitmanClientError> {
    return this.request(
      'previewTeamTaskMove',
      `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/team-move${teamMoveQuery(input)}`,
      { headers: this.headers() }
    )
  }

  moveTeamTask(
    workspaceId: string,
    taskId: string,
    input: TeamTaskTeamMove
  ): Effect.Effect<TeamTask, KitmanClientError> {
    return this.request('moveTeamTask', `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/team`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  batchTeamTasks(
    workspaceId: string,
    input: TeamTaskBatch
  ): Effect.Effect<{ readonly items: readonly TeamTask[] }, KitmanClientError> {
    return this.request('batchTeamTasks', `/workspaces/${segment(workspaceId)}/tasks/batch`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  getTeamTaskHistory(workspaceId: string, taskId: string): Effect.Effect<TeamTaskHistory, KitmanClientError> {
    return this.request('getTeamTaskHistory', `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/history`, {
      headers: this.headers()
    })
  }

  reactToTaskThreadEntry(
    workspaceId: string,
    taskId: string,
    entryId: string,
    input: TaskThreadReactionSet
  ): Effect.Effect<TaskThreadEntry, KitmanClientError> {
    return this.request(
      'reactToTaskThreadEntry',
      `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/thread-entries/${segment(entryId)}/reactions`,
      { method: 'PUT', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  listMyAssignedTasks(
    workspaceId: string,
    options: MyTaskListOptions = {}
  ): Effect.Effect<MyTaskList, KitmanClientError> {
    return this.request(
      'listMyAssignedTasks',
      `/workspaces/${segment(workspaceId)}/my-tasks/assigned${teamTaskListQuery(options)}`,
      {
        headers: this.headers()
      }
    )
  }

  listMyCreatedTasks(
    workspaceId: string,
    options: MyTaskListOptions = {}
  ): Effect.Effect<MyTaskList, KitmanClientError> {
    return this.request(
      'listMyCreatedTasks',
      `/workspaces/${segment(workspaceId)}/my-tasks/created${teamTaskListQuery(options)}`,
      {
        headers: this.headers()
      }
    )
  }

  listMySubscribedTasks(
    workspaceId: string,
    options: MyTaskListOptions = {}
  ): Effect.Effect<MyTaskList, KitmanClientError> {
    return this.request(
      'listMySubscribedTasks',
      `/workspaces/${segment(workspaceId)}/my-tasks/subscribed${teamTaskListQuery(options)}`,
      {
        headers: this.headers()
      }
    )
  }

  listSecrets(workspaceId: string, options: SecretScopeOptions = {}): Effect.Effect<SecretList, KitmanClientError> {
    return this.request('listSecrets', `/workspaces/${segment(workspaceId)}/secrets${secretScopeQuery(options)}`, {
      headers: this.headers()
    })
  }

  setSecret(workspaceId: string, name: string, input: SecretSet): Effect.Effect<SecretSummary, KitmanClientError> {
    return this.request('setSecret', `/workspaces/${segment(workspaceId)}/secrets/${segment(name)}`, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  deleteSecret(
    workspaceId: string,
    name: string,
    options: SecretRefOptions = {}
  ): Effect.Effect<{ readonly removed: string }, KitmanClientError> {
    return this.request(
      'deleteSecret',
      `/workspaces/${segment(workspaceId)}/secrets/${segment(name)}${secretRefQuery(options)}`,
      { method: 'DELETE', headers: this.headers() }
    )
  }

  listNetworkHosts(
    workspaceId: string,
    options: NetworkHostListOptions = {}
  ): Effect.Effect<NetworkHostList, KitmanClientError> {
    return this.request(
      'listNetworkHosts',
      `/workspaces/${segment(workspaceId)}/network-hosts${networkHostQuery(options)}`,
      { headers: this.headers() }
    )
  }

  addNetworkHost(
    workspaceId: string,
    host: string,
    scope: NetworkHostScopeOptions
  ): Effect.Effect<NetworkHostSummary, KitmanClientError> {
    return this.request('addNetworkHost', `/workspaces/${segment(workspaceId)}/network-hosts/${segment(host)}`, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify(scope)
    })
  }

  removeNetworkHost(
    workspaceId: string,
    host: string,
    scope: NetworkHostScopeOptions
  ): Effect.Effect<{ readonly removed: string }, KitmanClientError> {
    return this.request(
      'removeNetworkHost',
      `/workspaces/${segment(workspaceId)}/network-hosts/${segment(host)}${networkHostQuery(scope)}`,
      { method: 'DELETE', headers: this.headers() }
    )
  }

  listPolicies(workspaceId: string, scope: PolicyScope): Effect.Effect<PolicyBlockList, KitmanClientError> {
    return this.request('listPolicies', `/workspaces/${segment(workspaceId)}/policies${policyQuery(scope)}`, {
      headers: this.headers()
    })
  }

  blockPolicy(
    workspaceId: string,
    policy: PolicyName,
    scope: PolicyScope
  ): Effect.Effect<PolicyBlockSummary, KitmanClientError> {
    return this.request('blockPolicy', `/workspaces/${segment(workspaceId)}/policies/${segment(policy)}`, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify(scope)
    })
  }

  unblockPolicy(
    workspaceId: string,
    policy: PolicyName,
    scope: PolicyScope
  ): Effect.Effect<{ readonly unblocked: PolicyName }, KitmanClientError> {
    return this.request(
      'unblockPolicy',
      `/workspaces/${segment(workspaceId)}/policies/${segment(policy)}${policyQuery(scope)}`,
      { method: 'DELETE', headers: this.headers() }
    )
  }

  listRegistryConnections(
    workspaceId: string,
    options: SecretScopeOptions = {}
  ): Effect.Effect<RegistryConnectionList, KitmanClientError> {
    return this.request(
      'listRegistryConnections',
      `/workspaces/${segment(workspaceId)}/registry-connections${secretScopeQuery(options)}`,
      { headers: this.headers() }
    )
  }

  addRegistryConnection(
    workspaceId: string,
    name: string,
    input: RegistryConnectionAdd
  ): Effect.Effect<RegistryConnectionSummary, KitmanClientError> {
    return this.request(
      'addRegistryConnection',
      `/workspaces/${segment(workspaceId)}/registry-connections/${segment(name)}`,
      { method: 'PUT', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  removeRegistryConnection(
    workspaceId: string,
    name: string,
    options: SecretScopeOptions = {}
  ): Effect.Effect<{ readonly removed: string }, KitmanClientError> {
    return this.request(
      'removeRegistryConnection',
      `/workspaces/${segment(workspaceId)}/registry-connections/${segment(name)}${secretScopeQuery(options)}`,
      { method: 'DELETE', headers: this.headers() }
    )
  }

  listClaims(workspaceId: string): Effect.Effect<ResourceClaimList, KitmanClientError> {
    return this.request('listClaims', `/workspaces/${segment(workspaceId)}/claims`, { headers: this.headers() })
  }

  /** Lets a held resource go, with why; the oldest Run waiting for it gets it. */
  releaseClaim(
    workspaceId: string,
    resource: string,
    input: ClaimRelease
  ): Effect.Effect<{ readonly released: string }, KitmanClientError> {
    return this.request('releaseClaim', `/workspaces/${segment(workspaceId)}/claims/${segment(resource)}/release`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  /** Holds a resource by hand, with why: no Run gets it until it is let go. */
  holdClaim(
    workspaceId: string,
    resource: string,
    input: ClaimHoldInput
  ): Effect.Effect<{ readonly held: string }, KitmanClientError> {
    return this.request('holdClaim', `/workspaces/${segment(workspaceId)}/claims/${segment(resource)}/hold`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  /** Lets one ChangeRequest merge while a person holds its target branch's merge turn. */
  mergeThroughChangeRequest(changeRequestId: string): Effect.Effect<MergeThrough, KitmanClientError> {
    return this.request('mergeThroughChangeRequest', `/change-requests/${segment(changeRequestId)}/merge-through`, {
      method: 'POST',
      headers: this.headers()
    })
  }

  uploadKitBundle(
    workspaceId: string,
    digest: string,
    input: KitBundleUpload
  ): Effect.Effect<{ readonly digest: string }, KitmanClientError> {
    return this.request('uploadKitBundle', `/workspaces/${segment(workspaceId)}/kit-bundles/${segment(digest)}`, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  planKit(workspaceId: string, input: KitPlanRequest): Effect.Effect<KitPlanResult, KitmanClientError> {
    return this.request('planKit', `/workspaces/${segment(workspaceId)}/kits/plan`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  deployKit(workspaceId: string, input: KitDeployRequest): Effect.Effect<KitVersionSummary, KitmanClientError> {
    return this.request('deployKit', `/workspaces/${segment(workspaceId)}/kits/deploy`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  createDevKit(workspaceId: string, input: KitDevRequest): Effect.Effect<KitDevVersion, KitmanClientError> {
    return this.request('createDevKit', `/workspaces/${segment(workspaceId)}/kits/dev`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  listKits(workspaceId: string, options: KitScopeOptions = {}): Effect.Effect<KitList, KitmanClientError> {
    return this.request('listKits', `/workspaces/${segment(workspaceId)}/kits${secretScopeQuery(options)}`, {
      headers: this.headers()
    })
  }

  getKit(
    workspaceId: string,
    name: string,
    options: KitScopeOptions = {}
  ): Effect.Effect<KitDetail, KitmanClientError> {
    return this.request(
      'getKit',
      `/workspaces/${segment(workspaceId)}/kits/${segment(name)}${secretScopeQuery(options)}`,
      { headers: this.headers() }
    )
  }

  removeKit(
    workspaceId: string,
    name: string,
    options: KitScopeOptions = {}
  ): Effect.Effect<{ readonly removed: string }, KitmanClientError> {
    return this.request(
      'removeKit',
      `/workspaces/${segment(workspaceId)}/kits/${segment(name)}${secretScopeQuery(options)}`,
      { method: 'DELETE', headers: this.headers() }
    )
  }

  listKitInstalls(
    workspaceId: string,
    options: KitOwnerOptions = {}
  ): Effect.Effect<KitInstallList, KitmanClientError> {
    return this.request(
      'listKitInstalls',
      `/workspaces/${segment(workspaceId)}/kit-installs${kitOwnerQuery(options)}`,
      {
        headers: this.headers()
      }
    )
  }

  previewKitInstall(
    workspaceId: string,
    query: { readonly name: string; readonly version?: string }
  ): Effect.Effect<KitPreview, KitmanClientError> {
    return this.request(
      'previewKitInstall',
      `/workspaces/${segment(workspaceId)}/kit-installs/preview${kitPreviewQuery(query)}`,
      { headers: this.headers() }
    )
  }

  addKitInstall(workspaceId: string, input: KitAddRequest): Effect.Effect<KitInstall, KitmanClientError> {
    return this.request('addKitInstall', `/workspaces/${segment(workspaceId)}/kit-installs`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  pinKitInstall(
    workspaceId: string,
    name: string,
    input: { readonly version: string },
    options: KitOwnerOptions = {}
  ): Effect.Effect<KitInstall, KitmanClientError> {
    return this.request(
      'pinKitInstall',
      `/workspaces/${segment(workspaceId)}/kit-installs/${segment(name)}/pin${kitOwnerQuery(options)}`,
      { method: 'PUT', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  unpinKitInstall(
    workspaceId: string,
    name: string,
    options: KitOwnerOptions = {}
  ): Effect.Effect<KitInstall, KitmanClientError> {
    return this.request(
      'unpinKitInstall',
      `/workspaces/${segment(workspaceId)}/kit-installs/${segment(name)}/pin${kitOwnerQuery(options)}`,
      { method: 'DELETE', headers: this.headers() }
    )
  }

  removeKitInstall(
    workspaceId: string,
    name: string,
    options: KitOwnerOptions = {}
  ): Effect.Effect<{ readonly removed: string }, KitmanClientError> {
    return this.request(
      'removeKitInstall',
      `/workspaces/${segment(workspaceId)}/kit-installs/${segment(name)}${kitOwnerQuery(options)}`,
      { method: 'DELETE', headers: this.headers() }
    )
  }

  listOwnerKits(
    workspaceId: string,
    options: { readonly teamId?: string } = {}
  ): Effect.Effect<OwnerKits, KitmanClientError> {
    return this.request('listOwnerKits', `/workspaces/${segment(workspaceId)}/owner-kits${kitOwnerQuery(options)}`, {
      headers: this.headers()
    })
  }

  getKitChain(workspaceId: string): Effect.Effect<KitChain, KitmanClientError> {
    return this.request('getKitChain', `/workspaces/${segment(workspaceId)}/kit-chain`, { headers: this.headers() })
  }

  getKitSetup(workspaceId: string, digest: string): Effect.Effect<KitSetupDownload, KitmanClientError> {
    return this.request('getKitSetup', `/workspaces/${segment(workspaceId)}/kit-chain/setups/${segment(digest)}`, {
      headers: this.headers()
    })
  }

  listDeployBindings(workspaceId: string): Effect.Effect<DeployBindingList, KitmanClientError> {
    return this.request('listDeployBindings', `/workspaces/${segment(workspaceId)}/deploy-bindings`, {
      headers: this.headers()
    })
  }

  createDeployBinding(
    workspaceId: string,
    input: DeployBindingCreate
  ): Effect.Effect<DeployBinding, KitmanClientError> {
    return this.request('createDeployBinding', `/workspaces/${segment(workspaceId)}/deploy-bindings`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  deleteDeployBinding(
    workspaceId: string,
    bindingId: string
  ): Effect.Effect<{ readonly removed: string }, KitmanClientError> {
    return this.request(
      'deleteDeployBinding',
      `/workspaces/${segment(workspaceId)}/deploy-bindings/${segment(bindingId)}`,
      { method: 'DELETE', headers: this.headers() }
    )
  }

  listRepoBindings(workspaceId: string): Effect.Effect<RepoBindingList, KitmanClientError> {
    return this.request('listRepoBindings', `/workspaces/${segment(workspaceId)}/repo-bindings`, {
      headers: this.headers()
    })
  }

  createRepoBinding(workspaceId: string, input: RepoBindingCreate): Effect.Effect<RepoBinding, KitmanClientError> {
    return this.request('createRepoBinding', `/workspaces/${segment(workspaceId)}/repo-bindings`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  /** Whether the repository resolves checks at its default target branch; `none` is when Kitman offers to onboard it. */
  getRepositoryReadiness(
    workspaceId: string,
    repoBindingId: string
  ): Effect.Effect<RepositoryReadiness, KitmanClientError> {
    return this.request(
      'getRepositoryReadiness',
      `/workspaces/${segment(workspaceId)}/repo-bindings/${segment(repoBindingId)}/readiness`,
      { headers: this.headers() }
    )
  }

  removeRepoBinding(workspaceId: string, repoBindingId: string): Effect.Effect<RepoBinding, KitmanClientError> {
    return this.request(
      'removeRepoBinding',
      `/workspaces/${segment(workspaceId)}/repo-bindings/${segment(repoBindingId)}`,
      { method: 'DELETE', headers: this.headers() }
    )
  }

  listRepoTokens(workspaceId: string, repoBindingId: string): Effect.Effect<RepoTokenList, KitmanClientError> {
    return this.request(
      'listRepoTokens',
      `/workspaces/${segment(workspaceId)}/repo-bindings/${segment(repoBindingId)}/tokens`,
      { headers: this.headers() }
    )
  }

  setRepoToken(
    workspaceId: string,
    repoBindingId: string,
    purpose: RepoTokenPurpose,
    input: RepoTokenSet
  ): Effect.Effect<RepoTokenSummary, KitmanClientError> {
    return this.request(
      'setRepoToken',
      `/workspaces/${segment(workspaceId)}/repo-bindings/${segment(repoBindingId)}/tokens/${segment(purpose)}`,
      { method: 'PUT', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  removeRepoToken(
    workspaceId: string,
    repoBindingId: string,
    purpose: RepoTokenPurpose
  ): Effect.Effect<{ readonly removed: RepoTokenPurpose }, KitmanClientError> {
    return this.request(
      'removeRepoToken',
      `/workspaces/${segment(workspaceId)}/repo-bindings/${segment(repoBindingId)}/tokens/${segment(purpose)}`,
      { method: 'DELETE', headers: this.headers() }
    )
  }

  moveRepoBinding(
    workspaceId: string,
    repoBindingId: string,
    input: OwnerChange
  ): Effect.Effect<OwnerMoved, KitmanClientError> {
    return this.request(
      'moveRepoBinding',
      `/workspaces/${segment(workspaceId)}/repo-bindings/${segment(repoBindingId)}/owner`,
      { method: 'PATCH', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  moveMemory(workspaceId: string, memoryId: string, input: OwnerChange): Effect.Effect<OwnerMoved, KitmanClientError> {
    return this.request('moveMemory', `/workspaces/${segment(workspaceId)}/memories/${segment(memoryId)}/owner`, {
      method: 'PATCH',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  moveDecision(
    workspaceId: string,
    decisionId: string,
    input: OwnerChange
  ): Effect.Effect<OwnerMoved, KitmanClientError> {
    return this.request('moveDecision', `/workspaces/${segment(workspaceId)}/decisions/${segment(decisionId)}/owner`, {
      method: 'PATCH',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  moveSecret(
    workspaceId: string,
    name: string,
    input: OwnerChange,
    options: SecretRefOptions = {}
  ): Effect.Effect<OwnerMoved, KitmanClientError> {
    return this.request(
      'moveSecret',
      `/workspaces/${segment(workspaceId)}/secrets/${segment(name)}/owner${secretRefQuery(options)}`,
      { method: 'PATCH', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  getTeamDeliverySettings(teamId: string): Effect.Effect<TeamDeliverySettings, KitmanClientError> {
    return this.request('getTeamDeliverySettings', `/teams/${segment(teamId)}/delivery-settings`, {
      headers: this.headers()
    })
  }

  updateTeamDeliverySettings(
    teamId: string,
    input: TeamDeliverySettingsUpdate
  ): Effect.Effect<TeamDeliverySettings, KitmanClientError> {
    return this.request('updateTeamDeliverySettings', `/teams/${segment(teamId)}/delivery-settings`, {
      method: 'PATCH',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  listChangeRequests(
    teamId: string,
    options: ChangeRequestListOptions = {}
  ): Effect.Effect<ChangeRequestList, KitmanClientError> {
    return this.request(
      'listChangeRequests',
      `/teams/${segment(teamId)}/change-requests${changeRequestQuery(options)}`,
      {
        headers: this.headers()
      }
    )
  }

  createChangeRequest(
    teamId: string,
    input: ChangeRequestCreateInput
  ): Effect.Effect<ChangeRequest, KitmanClientError> {
    return this.request('createChangeRequest', `/teams/${segment(teamId)}/change-requests`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  /** The Workspace's Releases newest first, or one repository's, leaving out those in Teams the reader may not see. */
  listReleases(workspaceId: string, options: ReleaseListOptions = {}): Effect.Effect<ReleaseList, KitmanClientError> {
    return this.request('listReleases', `/workspaces/${segment(workspaceId)}/releases${releaseListQuery(options)}`, {
      headers: this.headers()
    })
  }

  /** Each repository's latest Release, what merged since and whose work it is, and its projected status. */
  listReleaseStatuses(workspaceId: string): Effect.Effect<RepositoryReleaseStatusList, KitmanClientError> {
    return this.request('listReleaseStatuses', `/workspaces/${segment(workspaceId)}/release-statuses`, {
      headers: this.headers()
    })
  }

  /** One Release, with the ChangeRequests and Tasks it contains that the reader may see. */
  getRelease(workspaceId: string, releaseId: string): Effect.Effect<ReleaseDetail, KitmanClientError> {
    return this.request('getRelease', `/workspaces/${segment(workspaceId)}/releases/${segment(releaseId)}`, {
      headers: this.headers()
    })
  }

  /** What a Release has that `sinceId`, an earlier Release of its repository, lacks; either order compares older to newer. */
  compareReleases(
    workspaceId: string,
    releaseId: string,
    sinceId: string
  ): Effect.Effect<ReleaseComparison, KitmanClientError> {
    return this.request(
      'compareReleases',
      `/workspaces/${segment(workspaceId)}/releases/${segment(releaseId)}/since/${segment(sinceId)}`,
      { headers: this.headers() }
    )
  }

  /** Per branch of a repository, the merged ChangeRequests and their Tasks that no Release contains yet. */
  listUnreleased(workspaceId: string, repoBindingId: string): Effect.Effect<UnreleasedBranches, KitmanClientError> {
    return this.request(
      'listUnreleased',
      `/workspaces/${segment(workspaceId)}/repo-bindings/${segment(repoBindingId)}/unreleased`,
      { headers: this.headers() }
    )
  }

  /** The Workspace's Deploys newest first, or one repository's, target's or tag's, leaving out repositories the reader may not see. */
  listDeploys(workspaceId: string, options: DeployListOptions = {}): Effect.Effect<DeployList, KitmanClientError> {
    return this.request('listDeploys', `/workspaces/${segment(workspaceId)}/deploys${deployListQuery(options)}`, {
      headers: this.headers()
    })
  }

  /** A repository's Deploy Targets in its order, each with what it runs and its latest Deploy. */
  getDeployTargets(workspaceId: string, repoBindingId: string): Effect.Effect<DeployTargets, KitmanClientError> {
    return this.request(
      'getDeployTargets',
      `/workspaces/${segment(workspaceId)}/repo-bindings/${segment(repoBindingId)}/deploy-targets`,
      { headers: this.headers() }
    )
  }

  /** A repository's Deploy Targets, each with what it runs, the Releases that have not reached it, and its Deploys. */
  getDeployTargetsView(
    workspaceId: string,
    repoBindingId: string
  ): Effect.Effect<DeployTargetsView, KitmanClientError> {
    return this.request(
      'getDeployTargetsView',
      `/workspaces/${segment(workspaceId)}/repo-bindings/${segment(repoBindingId)}/deploy-targets/view`,
      { headers: this.headers() }
    )
  }

  /** A repository's configured `commands.release`, read from its default branch `kitman.config.ts` via the forge. */
  getRepoReleaseCommand(
    workspaceId: string,
    repoBindingId: string
  ): Effect.Effect<RepoReleaseCommand, KitmanClientError> {
    return this.request(
      'getRepoReleaseCommand',
      `/workspaces/${segment(workspaceId)}/repo-bindings/${segment(repoBindingId)}/release-command`,
      { headers: this.headers() }
    )
  }

  setDeployTargets(
    workspaceId: string,
    repoBindingId: string,
    targets: readonly string[]
  ): Effect.Effect<DeployTargets, KitmanClientError> {
    return this.request(
      'setDeployTargets',
      `/workspaces/${segment(workspaceId)}/repo-bindings/${segment(repoBindingId)}/deploy-targets`,
      { method: 'PUT', headers: this.headers(true), body: JSON.stringify({ targets }) }
    )
  }

  /** Names the only Runners that deploy to a target, by id; with none, it deploys as one that never named any. */
  setDeployTargetRunners(
    workspaceId: string,
    repoBindingId: string,
    target: string,
    runners: readonly string[]
  ): Effect.Effect<DeployTargets, KitmanClientError> {
    return this.request(
      'setDeployTargetRunners',
      `/workspaces/${segment(workspaceId)}/repo-bindings/${segment(repoBindingId)}/deploy-target-runners`,
      { method: 'PUT', headers: this.headers(true), body: JSON.stringify({ target, runners }) }
    )
  }

  getChangeRequest(changeRequestId: string): Effect.Effect<ChangeRequest, KitmanClientError> {
    return this.request('getChangeRequest', `/change-requests/${segment(changeRequestId)}`, { headers: this.headers() })
  }

  updateChangeRequest(
    changeRequestId: string,
    input: ChangeRequestUpdateInput
  ): Effect.Effect<ChangeRequest, KitmanClientError> {
    return this.request('updateChangeRequest', `/change-requests/${segment(changeRequestId)}`, {
      method: 'PATCH',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  getChangeRequestReadiness(changeRequestId: string): Effect.Effect<ChangeRequestReadiness, KitmanClientError> {
    return this.request('getChangeRequestReadiness', `/change-requests/${segment(changeRequestId)}/readiness`, {
      headers: this.headers()
    })
  }

  refreshChangeRequest(changeRequestId: string): Effect.Effect<ChangeRequest, KitmanClientError> {
    return this.request('refreshChangeRequest', `/change-requests/${segment(changeRequestId)}/refresh`, {
      method: 'POST',
      headers: this.headers()
    })
  }

  /** Records a review; an independent approval is what readiness and Conductor's approval wait need. */
  recordChangeRequestReview(
    changeRequestId: string,
    input: ChangeRequestReviewInput
  ): Effect.Effect<ChangeRequestReview, KitmanClientError> {
    return this.request('recordChangeRequestReview', `/change-requests/${segment(changeRequestId)}/reviews`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  /** Submits a pending review at once with its anchored comments; Request changes sends them to the Run to fix. */
  submitChangeRequestReview(
    changeRequestId: string,
    input: ChangeRequestReviewSubmission
  ): Effect.Effect<ChangeRequestReviewSubmitted, KitmanClientError> {
    return this.request(
      'submitChangeRequestReview',
      `/change-requests/${segment(changeRequestId)}/review-submissions`,
      { method: 'POST', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  listChangeRequestReviewComments(
    changeRequestId: string
  ): Effect.Effect<ChangeRequestReviewCommentList, KitmanClientError> {
    return this.request(
      'listChangeRequestReviewComments',
      `/change-requests/${segment(changeRequestId)}/review-comments`,
      { headers: this.headers() }
    )
  }

  resolveChangeRequestReviewComment(
    changeRequestId: string,
    commentId: string,
    input: ReviewCommentResolve
  ): Effect.Effect<ChangeRequestReviewComment, KitmanClientError> {
    return this.request(
      'resolveChangeRequestReviewComment',
      `/change-requests/${segment(changeRequestId)}/review-comments/${segment(commentId)}/resolve`,
      { method: 'POST', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  redeliverChangeRequestReview(
    changeRequestId: string,
    reviewId: string,
    input: ReviewDeliveryRetry = {}
  ): Effect.Effect<ChangeRequestReviewSubmitted, KitmanClientError> {
    return this.request(
      'redeliverChangeRequestReview',
      `/change-requests/${segment(changeRequestId)}/reviews/${segment(reviewId)}/deliveries`,
      { method: 'POST', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  /** A pipeline run outside the forge, reported for the ChangeRequest at `input.head`. */
  reportPipelineResult(
    changeRequestId: string,
    input: PipelineResultInput
  ): Effect.Effect<{ readonly eventId: string }, KitmanClientError> {
    return this.request('reportPipelineResult', `/change-requests/${segment(changeRequestId)}/pipeline-results`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  listProposals(teamId: string, options: ProposalListOptions = {}): Effect.Effect<ProposalList, KitmanClientError> {
    return this.request('listProposals', `/teams/${segment(teamId)}/proposals${proposalListQuery(options)}`, {
      headers: this.headers()
    })
  }

  /** The Workspace's Proposals of no Team, such as a Retrospective's Task Proposals. */
  listWorkspaceProposals(
    workspaceId: string,
    options: ProposalListOptions = {}
  ): Effect.Effect<ProposalList, KitmanClientError> {
    return this.request(
      'listWorkspaceProposals',
      `/workspaces/${segment(workspaceId)}/proposals${proposalListQuery(options)}`,
      { headers: this.headers() }
    )
  }

  getProposal(proposalId: string, options: ProposalGetOptions = {}): Effect.Effect<ProposalDetail, KitmanClientError> {
    const query = options.revision === undefined ? '' : `?revision=${options.revision}`

    return this.request('getProposal', `/proposals/${segment(proposalId)}${query}`, { headers: this.headers() })
  }

  /** Applying an approved mission Proposal creates its Mission once; applying it again returns that Mission. */
  applyProposal(
    proposalId: string,
    input: ProposalApplicationInput
  ): Effect.Effect<ProposalApplicationResult, KitmanClientError> {
    return this.request('applyProposal', `/proposals/${segment(proposalId)}/apply`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  /** Reverts an applied model_profile, agent_rule, or classifier Proposal by restoring its base revision. */
  revertProposal(
    proposalId: string,
    input: ProposalApplicationInput
  ): Effect.Effect<ProposalApplicationResult, KitmanClientError> {
    return this.request('revertProposal', `/proposals/${segment(proposalId)}/revert`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  /** The Vision's open mission Proposals, by rank. */
  listMissionProposals(visionId: string): Effect.Effect<MissionProposalList, KitmanClientError> {
    return this.request('listMissionProposals', `/visions/${segment(visionId)}/mission-proposals`, {
      headers: this.headers()
    })
  }

  proposeMission(visionId: string, input: MissionProposalDiff): Effect.Effect<Proposal, KitmanClientError> {
    return this.request('proposeMission', `/visions/${segment(visionId)}/mission-proposals`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  /** The whole Mission as an open mission Proposal for the Vision should now read, as its next revision. */
  reviseMissionProposal(
    visionId: string,
    proposalId: string,
    input: MissionProposalDiff
  ): Effect.Effect<ProposalRevision, KitmanClientError> {
    return this.request(
      'reviseMissionProposal',
      `/visions/${segment(visionId)}/mission-proposals/${segment(proposalId)}/revisions`,
      { method: 'POST', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  /** A Task Proposal needs the Team its Task goes to. */
  approveProposal(proposalId: string, input: ProposalApproval = {}): Effect.Effect<Proposal, KitmanClientError> {
    return this.request('approveProposal', `/proposals/${segment(proposalId)}/approve`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  /**
   * Accepts a mission Proposal: approves `revisionId`, unless the Proposal is approved already, and applies it, which
   * creates its Mission once. When only applying fails, the error's `operation` is `applyProposal` and accepting it
   * again finishes it.
   */
  acceptMissionProposal(
    proposal: Pick<Proposal, 'id' | 'status'>,
    revisionId: string
  ): Effect.Effect<ProposalApplicationResult, KitmanClientError> {
    const apply = this.applyProposal(proposal.id, { revisionId })

    return proposal.status === 'approved' || proposal.status === 'applied'
      ? apply
      : Effect.andThen(this.approveProposal(proposal.id, { revisionId }), apply)
  }

  rejectProposal(
    proposalId: string,
    input: ProposalApplicationInput
  ): Effect.Effect<ProposalApplicationResult, KitmanClientError> {
    return this.request('rejectProposal', `/proposals/${segment(proposalId)}/reject`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  getProposalDecision(proposalId: string): Effect.Effect<ProposalDecisionView, KitmanClientError> {
    return this.request('getProposalDecision', `/proposals/${segment(proposalId)}/decision`, {
      headers: this.headers()
    })
  }

  decideProposal(
    proposalId: string,
    input: ProposalDecisionInput
  ): Effect.Effect<ProposalDecisionResult, KitmanClientError> {
    return this.request('decideProposal', `/proposals/${segment(proposalId)}/decide`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  listProposalMessages(
    proposalId: string,
    options: ProposalMessagesOptions = {}
  ): Effect.Effect<ProposalMessagePage, KitmanClientError> {
    const params = new URLSearchParams()

    if (options.limit !== undefined) params.set('limit', String(options.limit))

    if (options.cursor !== undefined) params.set('cursor', options.cursor)
    const query = params.size === 0 ? '' : `?${params.toString()}`

    return this.request('listProposalMessages', `/proposals/${segment(proposalId)}/messages${query}`, {
      headers: this.headers()
    })
  }

  replyOnProposal(proposalId: string, input: ProposalReplyCreate): Effect.Effect<ProposalMessage, KitmanClientError> {
    return this.request('replyOnProposal', `/proposals/${segment(proposalId)}/replies`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  listDecisions(
    scopeType: DecisionScopeType,
    scopeId: string,
    options: DecisionListOptions = {}
  ): Effect.Effect<DecisionList, KitmanClientError> {
    const scopeSegment = Match.value(scopeType).pipe(
      Match.when('team', () => 'teams'),
      Match.when('mission', () => 'missions'),
      Match.when('vision', () => 'visions'),
      Match.orElse(() => 'workspaces')
    )

    const path = `/${scopeSegment}/${segment(scopeId)}/decisions${decisionListQuery(options)}`

    return this.request('listDecisions', path, { headers: this.headers() })
  }

  getDecision(decisionId: string): Effect.Effect<Decision, KitmanClientError> {
    return this.request('getDecision', `/decisions/${segment(decisionId)}`, { headers: this.headers() })
  }

  /** Reopens an active PM-chosen Decision as a human-only overturn Question in the owning PM Run. */
  overturnDecision(decisionId: string): Effect.Effect<Question, KitmanClientError> {
    return this.request('overturnDecision', `/decisions/${segment(decisionId)}/overturn`, {
      method: 'POST',
      headers: this.headers()
    })
  }

  getRun(runId: string): Effect.Effect<ProjectedRun, KitmanClientError> {
    return this.request('getRun', `/runs/${segment(runId)}`, { headers: this.headers() })
  }

  listStepAttempts(runId: string): Effect.Effect<{ readonly items: readonly StepAttempt[] }, KitmanClientError> {
    return this.request('listStepAttempts', `/runs/${segment(runId)}/step-attempts`, {
      headers: this.headers()
    })
  }

  explainChoice(attemptId: string): Effect.Effect<ChoiceExplainResponse, KitmanClientError> {
    return this.request('explainChoice', `/choices/${segment(attemptId)}/explain`, {
      headers: this.headers()
    })
  }

  /** Holds an unsettled Run: Runners are offered none of its work until it resumes, and nothing is canceled. */
  pauseRun(runId: string): Effect.Effect<Run, KitmanClientError> {
    return this.request('pauseRun', `/runs/${segment(runId)}/pause`, { method: 'POST', headers: this.headers() })
  }

  /**
   * Continues a paused Run where it was held, or a stopped or failed Run, retrying its unfinished Steps; `steer` reaches
   * the next Step's agent first.
   */
  resumeRun(runId: string, input: RunResumeInput = {}): Effect.Effect<Run, KitmanClientError> {
    return this.request('resumeRun', `/runs/${segment(runId)}/resume`, {
      method: 'POST',
      headers: this.headers(input.steer !== undefined),
      ...(input.steer === undefined ? undefined : { body: JSON.stringify(input) })
    })
  }

  /** Drives a Run Kitman reported idle again from its last checkpoint; `not_idle` when something occupied it since. */
  recoverRun(runId: string, input: RunRecoverInput): Effect.Effect<RunRecovery, KitmanClientError> {
    return this.request('recoverRun', `/runs/${segment(runId)}/recover`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  /** The Run's open converse Step, for the person who started the Run: what a session is launched from. */
  openRunConversation(runId: string): Effect.Effect<RunConversation, KitmanClientError> {
    return this.request('openRunConversation', `/runs/${segment(runId)}/conversation`, { headers: this.headers() })
  }

  /** Authorizes and audits listing, opening, or closing a forwarded port in a Run's Environment. */
  authorizeRunPorts(runId: string, input: RunPortsInput): Effect.Effect<RunPortsResult, KitmanClientError> {
    return this.request('authorizeRunPorts', `/runs/${segment(runId)}/ports`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  /** Authorizes, audits, and records in the Transcript opening a shell or attaching in a Run's Environment. */
  openRunTerminal(runId: string, input: RunTerminalOpenInput): Effect.Effect<RunTerminalOpenResult, KitmanClientError> {
    return this.request('openRunTerminal', `/runs/${segment(runId)}/terminal`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  /** Claims the Run's converse Step with a lease; `takeOver` fences out a live one. */
  claimRunConversation(
    runId: string,
    input: RunConversationClaimInput
  ): Effect.Effect<RunConversationLease, KitmanClientError> {
    return this.request('claimRunConversation', `/runs/${segment(runId)}/conversation/claim`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  /** Extends a live conversation lease. */
  renewRunConversation(input: RunConversationLeaseInput): Effect.Effect<RunConversationLease, KitmanClientError> {
    return this.request('renewRunConversation', '/runs/conversation/renew', {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  /** Settles the converse Step under the live lease with its Output, or as Ended. */
  completeRunConversation(
    input: RunConversationCompleteInput
  ): Effect.Effect<RunConversationSettled, KitmanClientError> {
    return this.request('completeRunConversation', '/runs/conversation/complete', {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  /** Settles an unclaimed converse Step as Ended. */
  endRunConversation(
    runId: string,
    input: RunConversationEndInput
  ): Effect.Effect<RunConversationSettled, KitmanClientError> {
    return this.request('endRunConversation', `/runs/${segment(runId)}/conversation/end`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  /** Sends a note to the Run's live agent Session, or queues it for the Run's next agent Step. */
  steerRun(runId: string, input: RunSteerInput): Effect.Effect<RunSteerSent, KitmanClientError> {
    return this.request('steerRun', `/runs/${segment(runId)}/steer`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  closeRun(runId: string, input: RunCloseInput): Effect.Effect<Run, KitmanClientError> {
    return this.request('closeRun', `/runs/${segment(runId)}/close`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  /** What the Run is held to: its Intent's current version and every version. */
  runIntent(runId: string): Effect.Effect<RunIntent, KitmanClientError> {
    return this.request('runIntent', `/runs/${segment(runId)}/intent`, { headers: this.headers() })
  }

  amendRunIntent(runId: string, amendment: RunIntentAmend): Effect.Effect<RunIntent, KitmanClientError> {
    return this.request('amendRunIntent', `/runs/${segment(runId)}/intent`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(amendment)
    })
  }

  /** The Run's Drift Reports with their resolutions, and each Step boundary it was checked at. */
  runDrift(runId: string): Effect.Effect<RunDrift, KitmanClientError> {
    return this.request('runDrift', `/runs/${segment(runId)}/drift`, { headers: this.headers() })
  }

  dismissRunDrift(
    runId: string,
    constraintId: string,
    dismissal: RunDriftDismiss
  ): Effect.Effect<RunDrift, KitmanClientError> {
    return this.request('dismissRunDrift', `/runs/${segment(runId)}/drift/${segment(constraintId)}/dismiss`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(dismissal)
    })
  }

  listRunFiles(runId: string, options: { readonly step?: string } = {}): Effect.Effect<RunFileList, KitmanClientError> {
    const query = options.step === undefined ? '' : `?${new URLSearchParams({ step: options.step }).toString()}`

    return this.request('listRunFiles', `/runs/${segment(runId)}/files${query}`, { headers: this.headers() })
  }

  listFindings(options: {
    readonly runId?: string
    readonly changeRequestId?: string
    readonly cursor?: string
    readonly limit?: number
  }): Effect.Effect<ReviewFindingList, KitmanClientError> {
    const params = new URLSearchParams()

    if (options.runId !== undefined) params.set('runId', options.runId)

    if (options.changeRequestId !== undefined) params.set('changeRequestId', options.changeRequestId)

    if (options.cursor !== undefined) params.set('cursor', options.cursor)

    if (options.limit !== undefined) params.set('limit', String(options.limit))

    const query = `?${params.toString()}`

    return this.request('listFindings', `/findings${query}`, { headers: this.headers() })
  }

  runFileUrls(runId: string, request: RunFileUrlsRequest): Effect.Effect<RunFileUrls, KitmanClientError> {
    return this.request('runFileUrls', `/runs/${segment(runId)}/files/urls`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(request)
    })
  }

  readRunFile(
    runId: string,
    fileId: string,
    options: RunFileTextRequest = {}
  ): Effect.Effect<RunFileText, KitmanClientError> {
    const params = new URLSearchParams(
      Object.entries(options).flatMap(([name, value]) => (value === undefined ? [] : [[name, String(value)]]))
    ).toString()

    const query = params === '' ? '' : `?${params}`

    return this.request('readRunFile', `/runs/${segment(runId)}/files/${segment(fileId)}/text${query}`, {
      headers: this.headers()
    })
  }

  removeRunFile(
    runId: string,
    fileId: string,
    request: RunFileRemoveRequest = {}
  ): Effect.Effect<RunFileView, KitmanClientError> {
    return this.request('removeRunFile', `/runs/${segment(runId)}/files/${segment(fileId)}`, {
      method: 'DELETE',
      headers: this.headers(true),
      body: JSON.stringify(request)
    })
  }

  stopRun(runId: string, idempotencyKey: string): Effect.Effect<ControlCommand, KitmanClientError> {
    return this.request('stopRun', `/runs/${segment(runId)}/stop`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify({ idempotencyKey })
    })
  }

  /** Starts a Run from a launch: the words and the developer's checkout, with the Loop Input inferred. */
  startRun(input: RunStart): Effect.Effect<RunStarted, KitmanClientError> {
    return this.request('startRun', '/runs/start', {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  /** Hands the Task an id or key names to a Loop: starts its Run, refused while the Task has an agent. */
  createTeamTaskForLoop(
    workspaceId: string,
    input: TeamTaskCreateForLoop
  ): Effect.Effect<TeamTaskCreatedForLoop, KitmanClientError> {
    return this.request('createTeamTaskForLoop', `/workspaces/${segment(workspaceId)}/tasks/for-loop`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  assignTaskLoop(
    workspaceId: string,
    taskIdOrKey: string,
    input: TaskLoopAssignment
  ): Effect.Effect<RunStarted, KitmanClientError> {
    return this.request('assignTaskLoop', `/workspaces/${segment(workspaceId)}/tasks/${segment(taskIdOrKey)}/agent`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  /** What `startRun` would infer for this launch, and what it would still miss, without starting anything. */
  previewRunStart(input: RunStart): Effect.Effect<RunStartPreview, KitmanClientError> {
    return this.request('previewRunStart', '/runs/preview', {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  /** Each Loop as it resolves for the Workspace, and for the Team when given: its layer, digest and parent. */
  listProgramLoops(
    workspaceId: string,
    options: LoopScopeOptions = {}
  ): Effect.Effect<ProgramLoopList, KitmanClientError> {
    return this.request('listProgramLoops', `/workspaces/${segment(workspaceId)}/program-loops${scopeQuery(options)}`, {
      headers: this.headers()
    })
  }

  /** A Loop's resolved version and its stored versions with their source, status and check errors. */
  showProgramLoop(
    workspaceId: string,
    loop: string,
    options: LoopScopeOptions = {}
  ): Effect.Effect<LoopDetail, KitmanClientError> {
    return this.request(
      'showProgramLoop',
      `/workspaces/${segment(workspaceId)}/program-loops/${segment(loop)}${scopeQuery(options)}`,
      { headers: this.headers() }
    )
  }

  /**
   * Turns the Loop's offered Schedule on or off; a team-repository Schedule for one Team and RepoBinding at a time. Its
   * scheduled Runs act for the person who turned it on.
   */
  setLoopSchedule(
    workspaceId: string,
    loop: string,
    input: SetLoopScheduleInput
  ): Effect.Effect<LoopDetail, KitmanClientError> {
    return this.request(
      'setLoopSchedule',
      `/workspaces/${segment(workspaceId)}/program-loops/${segment(loop)}/schedule`,
      {
        method: 'PUT',
        headers: this.headers(true),
        body: JSON.stringify(input)
      }
    )
  }

  /** Turns a Team's Schedule on or off with a new current version; its scheduled Runs act for the person who turned it on. */
  setScheduleVersionEnabled(input: SetScheduleVersionEnabledInput): Effect.Effect<ScheduleVersion, KitmanClientError> {
    const { scheduleId, enabled } = input

    return this.request('setScheduleVersionEnabled', `/schedules/${segment(scheduleId)}/enabled`, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify({ enabled })
    })
  }

  /** The Schedules with no Loop to start: naming none, naming one their Team no longer has, or a catalog measure's. */
  listUnboundSchedules(workspaceId: string): Effect.Effect<UnboundScheduleList, KitmanClientError> {
    return this.request('listUnboundSchedules', `/workspaces/${segment(workspaceId)}/unbound-schedules`, {
      headers: this.headers()
    })
  }

  /** Turns the Loop's When Clause on an Event type on or off for the Team; an opt-in clause is off until then. */
  setLoopWhenClause(
    teamId: string,
    loop: string,
    input: { readonly event: string; readonly on: boolean }
  ): Effect.Effect<LoopDetail, KitmanClientError> {
    return this.request('setLoopWhenClause', `/teams/${segment(teamId)}/program-loops/${segment(loop)}/when`, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  /** A layer's Input Defaults for the Loop: the Workspace's, a Team's or a Project's, each with what it inherits. */
  getLoopInputDefaults(
    workspaceId: string,
    loop: string,
    options: InputDefaultScopeOptions = {}
  ): Effect.Effect<LoopInputDefaults, KitmanClientError> {
    return this.request(
      'getLoopInputDefaults',
      `/workspaces/${segment(workspaceId)}/program-loops/${segment(loop)}/input-defaults${inputDefaultQuery(options)}`,
      { headers: this.headers() }
    )
  }

  /** Sets a layer's Input Default for the Loop or one of its When Clauses, or turns that clause off there. */
  setLoopInputDefaults(
    workspaceId: string,
    loop: string,
    input: LoopInputDefaultUpdate
  ): Effect.Effect<LoopInputDefaults, KitmanClientError> {
    return this.request(
      'setLoopInputDefaults',
      `/workspaces/${segment(workspaceId)}/program-loops/${segment(loop)}/input-defaults`,
      { method: 'PUT', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  /** Clears a layer's Input Default for the Loop or one of its When Clauses. */
  clearLoopInputDefaults(
    workspaceId: string,
    loop: string,
    options: InputDefaultScopeOptions & { readonly when?: string } = {}
  ): Effect.Effect<LoopInputDefaults, KitmanClientError> {
    return this.request(
      'clearLoopInputDefaults',
      `/workspaces/${segment(workspaceId)}/program-loops/${segment(loop)}/input-defaults${inputDefaultQuery(options)}`,
      { method: 'DELETE', headers: this.headers() }
    )
  }

  listAutomaticStarts(
    teamId: string,
    options: { readonly limit?: number } = {}
  ): Effect.Effect<AutomaticStartList, KitmanClientError> {
    return this.request(
      'listAutomaticStarts',
      `/teams/${segment(teamId)}/automatic-starts${limitQuery(options.limit)}`,
      { headers: this.headers() }
    )
  }

  /** Each Agent as it resolves, merged with what it extends and patched by matching Agent Rules. */
  listProgramAgents(
    workspaceId: string,
    options: ProgramAgentListOptions = {}
  ): Effect.Effect<ProgramAgentList, KitmanClientError> {
    return this.request(
      'listProgramAgents',
      `/workspaces/${segment(workspaceId)}/program-agents${programAgentListQuery(options)}`,
      {
        headers: this.headers()
      }
    )
  }

  /** One Agent as it resolves for an Owner (and optional Loop), with per-field source provenance. */
  resolvedAgent(
    workspaceId: string,
    options: ResolvedAgentOptions
  ): Effect.Effect<ResolvedProgramAgent, KitmanClientError> {
    return this.request(
      'resolvedAgent',
      `/workspaces/${segment(workspaceId)}/agents/resolved${resolvedAgentQuery(options)}`,
      {
        headers: this.headers()
      }
    )
  }

  /** Dry-run resolves an Agent for an Owner, optional Loop/role, optional Task, and optional Facts without writing anything. */
  resolveAgent(
    workspaceId: string,
    input: AgentResolveRequest
  ): Effect.Effect<AgentResolveResponse, KitmanClientError> {
    return this.request('resolveAgent', `/workspaces/${segment(workspaceId)}/agents/resolve`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(input)
    })
  }

  /** Per-Agent performance report over `[since, until]` grouped by `by`. */
  reportAgents(workspaceId: string, options: AgentReportOptions): Effect.Effect<AgentReport, KitmanClientError> {
    return this.request(
      'reportAgents',
      `/workspaces/${segment(workspaceId)}/agents/report${agentReportQuery(options)}`,
      {
        headers: this.headers()
      }
    )
  }

  /** Queries active (unsuperseded) platform Signals grouped by attribution dimensions. */
  signalsQuery(workspaceId: string, options: SignalsQueryOptions): Effect.Effect<SignalQueryResult, KitmanClientError> {
    return this.request('signalsQuery', `/workspaces/${segment(workspaceId)}/signals${signalsQueryString(options)}`, {
      headers: this.headers()
    })
  }

  showRun(runId: string): Effect.Effect<RunShow, KitmanClientError> {
    return this.request('showRun', `/runs/${segment(runId)}/overview`, { headers: this.headers() })
  }

  /** The Workspace's top-level Runs, newest first; page on with the `next` cursor. */
  listRuns(
    workspaceId: string,
    options: RunListOptions & { readonly graph: false }
  ): Effect.Effect<GraphlessRunList, KitmanClientError>
  listRuns(
    workspaceId: string,
    options?: RunListOptions & { readonly graph?: true }
  ): Effect.Effect<RunList, KitmanClientError>
  listRuns(
    workspaceId: string,
    options: RunListOptions & RunListGraph
  ): Effect.Effect<RunList | GraphlessRunList, KitmanClientError>
  listRuns(
    workspaceId: string,
    options: RunListOptions & RunListGraph = {}
  ): Effect.Effect<RunList | GraphlessRunList, KitmanClientError> {
    return this.request('listRuns', `/workspaces/${segment(workspaceId)}/runs${runListQuery(options)}`, {
      headers: this.headers()
    })
  }

  /** Your Inbox in a Workspace: one item per subject, newest first. */
  listInbox(workspaceId: string, options: InboxListOptions = {}): Effect.Effect<InboxList, KitmanClientError> {
    return this.request('listInbox', `/workspaces/${segment(workspaceId)}/inbox${inboxQuery(options)}`, {
      headers: this.headers()
    })
  }

  inboxCounts(workspaceId: string): Effect.Effect<InboxCounts, KitmanClientError> {
    return this.request('inboxCounts', `/workspaces/${segment(workspaceId)}/inbox/counts`, { headers: this.headers() })
  }

  /** Runs on Tasks of your Teams, and Runs with no Task, in Needs you, Waiting on you, Working and Finished. */
  showMyTeams(workspaceId: string, options: LoopScopeOptions = {}): Effect.Effect<MyTeams, KitmanClientError> {
    return this.request('showMyTeams', `/workspaces/${segment(workspaceId)}/inbox/my-teams${scopeQuery(options)}`, {
      headers: this.headers()
    })
  }

  /** Everything waiting on you, oldest first: ChangeRequests to approve, plans, open Run Questions and proposed Memory. */
  showReviewQueue(workspaceId: string): Effect.Effect<ReviewQueue, KitmanClientError> {
    return this.request('showReviewQueue', `/workspaces/${segment(workspaceId)}/inbox/review-queue`, {
      headers: this.headers()
    })
  }

  /** Open Questions whose PM turn ended (or that had no PM), Proposals and Mission drafts waiting on you. */
  getDecisionInboxNeedsYou(
    workspaceId: string,
    options: DecisionInboxNeedsYouOptions = {}
  ): Effect.Effect<DecisionInboxNeedsYou, KitmanClientError> {
    return this.request(
      'getDecisionInboxNeedsYou',
      `/workspaces/${segment(workspaceId)}/decision-inbox/needs-you${decisionInboxNeedsYouQuery(options)}`,
      { headers: this.headers() }
    )
  }

  /** Reads one decision in full by DecisionRef with viewer-only pending answer and projected held Tasks. */
  getDecisionInboxDecision(
    workspaceId: string,
    ref: DecisionRef['ref'],
    id: string,
    options: DecisionInboxDecisionOptions = {}
  ): Effect.Effect<DecisionInboxDecision, KitmanClientError> {
    return this.request(
      'getDecisionInboxDecision',
      `/workspaces/${segment(workspaceId)}/decision-inbox/decisions/${segment(ref)}/${segment(id)}${decisionInboxDecisionQuery(options)}`,
      { headers: this.headers() }
    )
  }

  /** Exact Needs you count for the viewer. */
  getDecisionInboxCount(workspaceId: string): Effect.Effect<DecisionInboxCount, KitmanClientError> {
    return this.request('getDecisionInboxCount', `/workspaces/${segment(workspaceId)}/decision-inbox/count`, {
      headers: this.headers()
    })
  }

  /** Top-level Runs whose Delivery Owner is you that have not settled (plus unretried failed, canceled, or expired Runs on open Tasks). */
  getDecisionInboxInProgress(workspaceId: string): Effect.Effect<DecisionInboxInProgress, KitmanClientError> {
    return this.request(
      'getDecisionInboxInProgress',
      `/workspaces/${segment(workspaceId)}/decision-inbox/in-progress`,
      { headers: this.headers() }
    )
  }

  /** Settled Questions and Proposals you could have decided, newest first, with cursor pagination. */
  getDecisionInboxClosed(
    workspaceId: string,
    options: DecisionInboxClosedOptions = {}
  ): Effect.Effect<DecisionInboxClosed, KitmanClientError> {
    return this.request(
      'getDecisionInboxClosed',
      `/workspaces/${segment(workspaceId)}/decision-inbox/closed${decisionInboxClosedQuery(options)}`,
      { headers: this.headers() }
    )
  }

  /** Merged Tasks per day by visible Mission for the Workspace caughtUpDays window in the viewer's time zone. */
  getDecisionInboxShipped(workspaceId: string): Effect.Effect<DecisionInboxShipped, KitmanClientError> {
    return this.request('getDecisionInboxShipped', `/workspaces/${segment(workspaceId)}/decision-inbox/shipped`, {
      headers: this.headers()
    })
  }

  markInboxRead(workspaceId: string, input: InboxSubjects): Effect.Effect<InboxCounts, KitmanClientError> {
    return this.request('markInboxRead', `/workspaces/${segment(workspaceId)}/inbox/read`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  markInboxUnread(workspaceId: string, input: InboxSubjects): Effect.Effect<InboxCounts, KitmanClientError> {
    return this.request('markInboxUnread', `/workspaces/${segment(workspaceId)}/inbox/unread`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  markInboxDone(workspaceId: string, input: InboxSubjects): Effect.Effect<InboxCounts, KitmanClientError> {
    return this.request('markInboxDone', `/workspaces/${segment(workspaceId)}/inbox/done`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  markInboxUndone(workspaceId: string, input: InboxSubjects): Effect.Effect<InboxCounts, KitmanClientError> {
    return this.request('markInboxUndone', `/workspaces/${segment(workspaceId)}/inbox/undone`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  snoozeInbox(workspaceId: string, input: InboxSnooze): Effect.Effect<InboxCounts, KitmanClientError> {
    return this.request('snoozeInbox', `/workspaces/${segment(workspaceId)}/inbox/snooze`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  unsnoozeInbox(workspaceId: string, input: InboxSubjects): Effect.Effect<InboxCounts, KitmanClientError> {
    return this.request('unsnoozeInbox', `/workspaces/${segment(workspaceId)}/inbox/unsnooze`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  unsubscribeFromTasks(workspaceId: string, input: InboxUnsubscribe): Effect.Effect<InboxCounts, KitmanClientError> {
    return this.request('unsubscribeFromTasks', `/workspaces/${segment(workspaceId)}/inbox/unsubscribe`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  listTaskRuns(workspaceId: string, taskIdOrKey: string): Effect.Effect<TaskRuns, KitmanClientError> {
    return this.request('listTaskRuns', `/workspaces/${segment(workspaceId)}/tasks/${segment(taskIdOrKey)}/runs`, {
      headers: this.headers()
    })
  }

  listLatestTaskRuns(
    workspaceId: string,
    taskIds: readonly string[]
  ): Effect.Effect<LatestTaskRuns, KitmanClientError> {
    return this.request(
      'listLatestTaskRuns',
      `/workspaces/${segment(workspaceId)}/task-runs${taskRunsQuery(taskIds)}`,
      { headers: this.headers() }
    )
  }

  /** The newest top-level Run of each of `loops` that has one, in `teamId` when it names one. */
  listLatestLoopRuns(
    workspaceId: string,
    options: LatestLoopRunsOptions
  ): Effect.Effect<LatestLoopRuns, KitmanClientError> {
    return this.request(
      'listLatestLoopRuns',
      `/workspaces/${segment(workspaceId)}/loop-runs${latestLoopRunsQuery(options)}`,
      { headers: this.headers() }
    )
  }

  /** A page of an agent StepAttempt's Transcript, oldest first; pass a page's `next` as `after` for the following one, or its `previous` as `before` for the one before. */
  readTranscript(
    runId: string,
    stepAttemptId: string,
    options: TranscriptReadOptions = {}
  ): Effect.Effect<TranscriptPage, KitmanClientError> {
    return this.request(
      'readTranscript',
      `/runs/${segment(runId)}/step-attempts/${segment(stepAttemptId)}/transcript${transcriptQuery(options)}`,
      { headers: this.headers() }
    )
  }

  /** The Transcripts in the Workspace that mention `search.q` and that the caller may read, newest first. */
  searchTranscripts(
    workspaceId: string,
    search: TranscriptSearchOptions
  ): Effect.Effect<TranscriptSearchResult, KitmanClientError> {
    return this.request(
      'searchTranscripts',
      `/workspaces/${segment(workspaceId)}/transcripts/search${transcriptSearchQuery(search)}`,
      { headers: this.headers() }
    )
  }

  /** Searches available text Run Files across Runs in the Workspace by text or regex. */
  searchRunFiles(
    workspaceId: string,
    search: RunFileSearchOptions
  ): Effect.Effect<RunFileSearchResult, KitmanClientError> {
    return this.request(
      'searchRunFiles',
      `/workspaces/${segment(workspaceId)}/run-files/search${runFileSearchQuery(search)}`,
      { headers: this.headers() }
    )
  }

  /** Aggregates failed tests across Runs so retrospectives can query which tests failed, how often and since when. */
  listCheckTestFailures(
    workspaceId: string,
    options: CheckTestFailuresOptions = {}
  ): Effect.Effect<CheckTestFailuresResult, KitmanClientError> {
    return this.request(
      'listCheckTestFailures',
      `/workspaces/${segment(workspaceId)}/checks/test-failures${checkTestFailuresQuery(options)}`,
      { headers: this.headers() }
    )
  }

  /** The Marketplace's Kits, Loops and Kits, each with its state in the Workspace, or in `options.teamId`. */
  listMarketplace(
    workspaceId: string,
    options: MarketplaceListOptions = {}
  ): Effect.Effect<MarketplaceList, KitmanClientError> {
    return this.request(
      'listMarketplace',
      `/workspaces/${segment(workspaceId)}/marketplace${marketplaceQuery(options)}`,
      {
        headers: this.headers()
      }
    )
  }

  addToMarketplace(workspaceId: string, input: MarketplaceAdd): Effect.Effect<MarketplaceItem, KitmanClientError> {
    return this.request('addToMarketplace', `/workspaces/${segment(workspaceId)}/marketplace/add`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  getTranscriptRetention(workspaceId: string): Effect.Effect<TranscriptRetention, KitmanClientError> {
    return this.request('getTranscriptRetention', `/workspaces/${segment(workspaceId)}/transcript-retention`, {
      headers: this.headers()
    })
  }

  setTranscriptRetention(
    workspaceId: string,
    input: TranscriptRetention
  ): Effect.Effect<TranscriptRetention, KitmanClientError> {
    return this.request('setTranscriptRetention', `/workspaces/${segment(workspaceId)}/transcript-retention`, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  getWorkspaceReleaseTrigger(workspaceId: string): Effect.Effect<ReleaseTriggerSetting, KitmanClientError> {
    return this.request('getWorkspaceReleaseTrigger', `/workspaces/${segment(workspaceId)}/release-trigger`, {
      headers: this.headers()
    })
  }

  setWorkspaceReleaseTrigger(
    workspaceId: string,
    input: ReleaseTriggerUpdate
  ): Effect.Effect<ReleaseTriggerSetting, KitmanClientError> {
    return this.request('setWorkspaceReleaseTrigger', `/workspaces/${segment(workspaceId)}/release-trigger`, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  getTeamReleaseTrigger(teamId: string): Effect.Effect<ReleaseTriggerSetting, KitmanClientError> {
    return this.request('getTeamReleaseTrigger', `/teams/${segment(teamId)}/release-trigger`, {
      headers: this.headers()
    })
  }

  setTeamReleaseTrigger(
    teamId: string,
    input: ReleaseTriggerUpdate
  ): Effect.Effect<ReleaseTriggerSetting, KitmanClientError> {
    return this.request('setTeamReleaseTrigger', `/teams/${segment(teamId)}/release-trigger`, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  getMissionReleaseTrigger(
    workspaceId: string,
    missionId: string,
    options: { readonly teamId?: string } = {}
  ): Effect.Effect<ReleaseTriggerSetting, KitmanClientError> {
    const query = options.teamId === undefined ? '' : `?teamId=${encodeURIComponent(options.teamId)}`

    return this.request(
      'getMissionReleaseTrigger',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/release-trigger${query}`,
      { headers: this.headers() }
    )
  }

  setMissionReleaseTrigger(
    workspaceId: string,
    missionId: string,
    input: ReleaseTriggerUpdate
  ): Effect.Effect<ReleaseTriggerSetting, KitmanClientError> {
    return this.request(
      'setMissionReleaseTrigger',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/release-trigger`,
      { method: 'PUT', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  getMissionTargetBranch(
    workspaceId: string,
    missionId: string
  ): Effect.Effect<TargetBranchSetting, KitmanClientError> {
    return this.request(
      'getMissionTargetBranch',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/target-branch`,
      { headers: this.headers() }
    )
  }

  setMissionTargetBranch(
    workspaceId: string,
    missionId: string,
    input: TargetBranchUpdate
  ): Effect.Effect<TargetBranchSetting, KitmanClientError> {
    return this.request(
      'setMissionTargetBranch',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/target-branch`,
      { method: 'PUT', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  getMilestoneTargetBranch(
    workspaceId: string,
    missionId: string,
    milestoneId: string
  ): Effect.Effect<TargetBranchSetting, KitmanClientError> {
    return this.request(
      'getMilestoneTargetBranch',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/milestones/${segment(milestoneId)}/target-branch`,
      { headers: this.headers() }
    )
  }

  setMilestoneTargetBranch(
    workspaceId: string,
    missionId: string,
    milestoneId: string,
    input: TargetBranchUpdate
  ): Effect.Effect<TargetBranchSetting, KitmanClientError> {
    return this.request(
      'setMilestoneTargetBranch',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/milestones/${segment(milestoneId)}/target-branch`,
      { method: 'PUT', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  getTaskTargetBranch(taskId: string): Effect.Effect<TargetBranchSetting, KitmanClientError> {
    return this.request('getTaskTargetBranch', `/tasks/${segment(taskId)}/target-branch`, { headers: this.headers() })
  }

  setTaskTargetBranch(
    taskId: string,
    input: TargetBranchUpdate
  ): Effect.Effect<TargetBranchSetting, KitmanClientError> {
    return this.request('setTaskTargetBranch', `/tasks/${segment(taskId)}/target-branch`, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  getWorkspaceDeliveryTarget(workspaceId: string): Effect.Effect<DeliveryTargetSetting, KitmanClientError> {
    return this.request('getWorkspaceDeliveryTarget', `/workspaces/${segment(workspaceId)}/delivery-target`, {
      headers: this.headers()
    })
  }

  setWorkspaceDeliveryTarget(
    workspaceId: string,
    input: DeliveryTargetUpdate
  ): Effect.Effect<DeliveryTargetSetting, KitmanClientError> {
    return this.request('setWorkspaceDeliveryTarget', `/workspaces/${segment(workspaceId)}/delivery-target`, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  getTeamDeliveryTarget(teamId: string): Effect.Effect<DeliveryTargetSetting, KitmanClientError> {
    return this.request('getTeamDeliveryTarget', `/teams/${segment(teamId)}/delivery-target`, {
      headers: this.headers()
    })
  }

  setTeamDeliveryTarget(
    teamId: string,
    input: DeliveryTargetUpdate
  ): Effect.Effect<DeliveryTargetSetting, KitmanClientError> {
    return this.request('setTeamDeliveryTarget', `/teams/${segment(teamId)}/delivery-target`, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  getMissionDeliveryTarget(
    workspaceId: string,
    missionId: string,
    options: { readonly teamId?: string } = {}
  ): Effect.Effect<DeliveryTargetSetting, KitmanClientError> {
    const query = options.teamId === undefined ? '' : `?teamId=${encodeURIComponent(options.teamId)}`

    return this.request(
      'getMissionDeliveryTarget',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/delivery-target${query}`,
      { headers: this.headers() }
    )
  }

  setMissionDeliveryTarget(
    workspaceId: string,
    missionId: string,
    input: DeliveryTargetUpdate
  ): Effect.Effect<DeliveryTargetSetting, KitmanClientError> {
    return this.request(
      'setMissionDeliveryTarget',
      `/workspaces/${segment(workspaceId)}/missions/${segment(missionId)}/delivery-target`,
      { method: 'PUT', headers: this.headers(true), body: JSON.stringify(input) }
    )
  }

  /** Returns once the Run needs attention or settles, or after `timeoutSeconds` with reason `timeout`. */
  waitRun(runId: string, options: RunWaitOptions = {}): Effect.Effect<RunWaitResult, KitmanClientError> {
    return this.request('waitRun', `/runs/${segment(runId)}/wait${runWaitQuery(options)}`, { headers: this.headers() })
  }

  /** Answers the Run's only open Question, or the one `question` names. */
  answerRun(runId: string, input: RunAnswer): Effect.Effect<Question, KitmanClientError> {
    return this.request('answerRun', `/runs/${segment(runId)}/answer`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  listQuestionMessages(
    runId: string,
    questionId: string,
    options: { readonly cursor?: string; readonly limit?: number } = {}
  ): Effect.Effect<QuestionMessagePage, KitmanClientError> {
    const params = new URLSearchParams()

    if (options.cursor !== undefined) params.set('cursor', options.cursor)

    if (options.limit !== undefined) params.set('limit', String(options.limit))
    const query = params.size === 0 ? '' : `?${params.toString()}`

    return this.request(
      'listQuestionMessages',
      `/runs/${segment(runId)}/questions/${segment(questionId)}/messages${query}`,
      { headers: this.headers() }
    )
  }

  replyToQuestion(
    runId: string,
    questionId: string,
    input: QuestionReplyCreate
  ): Effect.Effect<QuestionMessage, KitmanClientError> {
    return this.request('replyToQuestion', `/runs/${segment(runId)}/questions/${segment(questionId)}/replies`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  rateQuestion(questionId: string, input: QuestionRating): Effect.Effect<Question, KitmanClientError> {
    return this.request('rateQuestion', `/questions/${segment(questionId)}/rating`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  undoAnswer(questionId: string): Effect.Effect<Question, KitmanClientError> {
    return this.request('undoAnswer', `/questions/${segment(questionId)}/undo`, {
      method: 'POST',
      headers: this.headers()
    })
  }

  listRunActions(runId: string): Effect.Effect<RunActionList, KitmanClientError> {
    return this.request('listRunActions', `/runs/${segment(runId)}/actions`, { headers: this.headers() })
  }

  listRunChildren(runId: string): Effect.Effect<RunChildList, KitmanClientError> {
    return this.request('listRunChildren', `/runs/${segment(runId)}/children`, { headers: this.headers() })
  }

  takeRunAction(
    runId: string,
    actionId: string,
    input?: RunActionTake
  ): Effect.Effect<RunActionTaken, KitmanClientError> {
    return this.request('takeRunAction', `/runs/${segment(runId)}/actions/${segment(actionId)}`, {
      method: 'POST',
      headers: this.headers(input !== undefined),
      ...(input === undefined ? undefined : { body: JSON.stringify(input) })
    })
  }

  listRunners(workspaceId: string): Effect.Effect<RunnerList, KitmanClientError> {
    return this.request('listRunners', `/workspaces/${segment(workspaceId)}/runners`, {
      headers: this.headers()
    })
  }

  getRunnerSummary(workspaceId: string): Effect.Effect<RunnerSummary, KitmanClientError> {
    return this.request('getRunnerSummary', `/workspaces/${segment(workspaceId)}/runners/summary`, {
      headers: this.headers()
    })
  }

  listRunnerActivity(workspaceId: string): Effect.Effect<RunnerActivityList, KitmanClientError> {
    return this.request('listRunnerActivity', `/workspaces/${segment(workspaceId)}/runners/activity`, {
      headers: this.headers()
    })
  }

  listRunnerModels(
    workspaceId: string,
    options: RunnerModelsQuery = {}
  ): Effect.Effect<RunnerModelsList, KitmanClientError> {
    const query = options.teamId === undefined ? '' : `?${new URLSearchParams({ teamId: options.teamId }).toString()}`

    return this.request('listRunnerModels', `/workspaces/${segment(workspaceId)}/runners/models${query}`, {
      headers: this.headers()
    })
  }

  listModelProfiles(
    workspaceId: string,
    options: ModelProfileQuery = {}
  ): Effect.Effect<ModelProfileList, KitmanClientError> {
    const query = options.teamId === undefined ? '' : `?${new URLSearchParams({ teamId: options.teamId }).toString()}`

    return this.request('listModelProfiles', `/workspaces/${segment(workspaceId)}/model-profiles${query}`, {
      headers: this.headers()
    })
  }

  showModelProfile(
    workspaceId: string,
    name: string,
    options: ModelProfileQuery = {}
  ): Effect.Effect<ModelProfile, KitmanClientError> {
    const query = options.teamId === undefined ? '' : `?${new URLSearchParams({ teamId: options.teamId }).toString()}`

    return this.request(
      'showModelProfile',
      `/workspaces/${segment(workspaceId)}/model-profiles/${segment(name)}${query}`,
      { headers: this.headers() }
    )
  }

  createModelProfile(
    workspaceId: string,
    input: ModelProfileCreate
  ): Effect.Effect<ModelProfileSaved, KitmanClientError> {
    return this.request('createModelProfile', `/workspaces/${segment(workspaceId)}/model-profiles`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(input)
    })
  }

  updateModelProfile(
    workspaceId: string,
    name: string,
    input: ModelProfileUpdate
  ): Effect.Effect<ModelProfileSaved, KitmanClientError> {
    return this.request('updateModelProfile', `/workspaces/${segment(workspaceId)}/model-profiles/${segment(name)}`, {
      method: 'PATCH',
      headers: this.headers(),
      body: JSON.stringify(input)
    })
  }

  deleteModelProfile(
    workspaceId: string,
    name: string,
    options: ModelProfileQuery = {}
  ): Effect.Effect<ModelProfileDeleted, KitmanClientError> {
    const query = options.teamId === undefined ? '' : `?${new URLSearchParams({ teamId: options.teamId }).toString()}`

    return this.request(
      'deleteModelProfile',
      `/workspaces/${segment(workspaceId)}/model-profiles/${segment(name)}${query}`,
      {
        method: 'DELETE',
        headers: this.headers()
      }
    )
  }

  modelProfileHistory(
    workspaceId: string,
    name: string,
    options: ModelProfileQuery = {}
  ): Effect.Effect<ModelProfileHistory, KitmanClientError> {
    const query = options.teamId === undefined ? '' : `?${new URLSearchParams({ teamId: options.teamId }).toString()}`

    return this.request(
      'modelProfileHistory',
      `/workspaces/${segment(workspaceId)}/model-profiles/${segment(name)}/history${query}`,
      { headers: this.headers() }
    )
  }

  restoreModelProfile(
    workspaceId: string,
    name: string,
    input: ModelProfileRestore
  ): Effect.Effect<ModelProfileSaved, KitmanClientError> {
    return this.request(
      'restoreModelProfile',
      `/workspaces/${segment(workspaceId)}/model-profiles/${segment(name)}/restore`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(input)
      }
    )
  }

  listAgentRules(workspaceId: string, options: AgentRuleQuery = {}): Effect.Effect<AgentRuleList, KitmanClientError> {
    const query = options.teamId === undefined ? '' : `?${new URLSearchParams({ teamId: options.teamId }).toString()}`

    return this.request('listAgentRules', `/workspaces/${segment(workspaceId)}/agent-rules${query}`, {
      headers: this.headers()
    })
  }

  showAgentRule(
    workspaceId: string,
    id: string,
    options: AgentRuleQuery = {}
  ): Effect.Effect<AgentRule, KitmanClientError> {
    const query = options.teamId === undefined ? '' : `?${new URLSearchParams({ teamId: options.teamId }).toString()}`

    return this.request('showAgentRule', `/workspaces/${segment(workspaceId)}/agent-rules/${segment(id)}${query}`, {
      headers: this.headers()
    })
  }

  createAgentRule(workspaceId: string, input: AgentRuleCreate): Effect.Effect<AgentRule, KitmanClientError> {
    return this.request('createAgentRule', `/workspaces/${segment(workspaceId)}/agent-rules`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(input)
    })
  }

  updateAgentRule(
    workspaceId: string,
    id: string,
    input: AgentRuleUpdate
  ): Effect.Effect<AgentRule, KitmanClientError> {
    return this.request('updateAgentRule', `/workspaces/${segment(workspaceId)}/agent-rules/${segment(id)}`, {
      method: 'PATCH',
      headers: this.headers(),
      body: JSON.stringify(input)
    })
  }

  deleteAgentRule(
    workspaceId: string,
    id: string,
    options: AgentRuleQuery = {}
  ): Effect.Effect<AgentRuleDeleted, KitmanClientError> {
    const query = options.teamId === undefined ? '' : `?${new URLSearchParams({ teamId: options.teamId }).toString()}`

    return this.request('deleteAgentRule', `/workspaces/${segment(workspaceId)}/agent-rules/${segment(id)}${query}`, {
      method: 'DELETE',
      headers: this.headers()
    })
  }

  agentRuleHistory(
    workspaceId: string,
    id: string,
    options: AgentRuleQuery = {}
  ): Effect.Effect<AgentRuleHistory, KitmanClientError> {
    const query = options.teamId === undefined ? '' : `?${new URLSearchParams({ teamId: options.teamId }).toString()}`

    return this.request(
      'agentRuleHistory',
      `/workspaces/${segment(workspaceId)}/agent-rules/${segment(id)}/history${query}`,
      { headers: this.headers() }
    )
  }

  restoreAgentRule(
    workspaceId: string,
    id: string,
    input: AgentRuleRestore
  ): Effect.Effect<AgentRule, KitmanClientError> {
    return this.request('restoreAgentRule', `/workspaces/${segment(workspaceId)}/agent-rules/${segment(id)}/restore`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(input)
    })
  }

  reorderAgentRules(workspaceId: string, input: AgentRuleReorder): Effect.Effect<AgentRuleList, KitmanClientError> {
    return this.request('reorderAgentRules', `/workspaces/${segment(workspaceId)}/agent-rules/reorder`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(input)
    })
  }

  listExperiments(
    workspaceId: string,
    options: ExperimentQuery = {}
  ): Effect.Effect<ExperimentList, KitmanClientError> {
    const query = options.teamId === undefined ? '' : `?${new URLSearchParams({ teamId: options.teamId }).toString()}`

    return this.request('listExperiments', `/workspaces/${segment(workspaceId)}/experiments${query}`, {
      headers: this.headers()
    })
  }

  showExperiment(
    workspaceId: string,
    id: string,
    options: ExperimentQuery = {}
  ): Effect.Effect<ExperimentShow, KitmanClientError> {
    const query = options.teamId === undefined ? '' : `?${new URLSearchParams({ teamId: options.teamId }).toString()}`

    return this.request('showExperiment', `/workspaces/${segment(workspaceId)}/experiments/${segment(id)}${query}`, {
      headers: this.headers()
    })
  }

  createExperiment(workspaceId: string, input: ExperimentCreate): Effect.Effect<Experiment, KitmanClientError> {
    return this.request('createExperiment', `/workspaces/${segment(workspaceId)}/experiments`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(input)
    })
  }

  updateExperiment(
    workspaceId: string,
    id: string,
    input: ExperimentUpdate
  ): Effect.Effect<Experiment, KitmanClientError> {
    return this.request('updateExperiment', `/workspaces/${segment(workspaceId)}/experiments/${segment(id)}`, {
      method: 'PATCH',
      headers: this.headers(),
      body: JSON.stringify(input)
    })
  }

  deleteExperiment(
    workspaceId: string,
    id: string,
    options: ExperimentQuery = {}
  ): Effect.Effect<ExperimentDeleted, KitmanClientError> {
    const query = options.teamId === undefined ? '' : `?${new URLSearchParams({ teamId: options.teamId }).toString()}`

    return this.request('deleteExperiment', `/workspaces/${segment(workspaceId)}/experiments/${segment(id)}${query}`, {
      method: 'DELETE',
      headers: this.headers()
    })
  }

  experimentHistory(
    workspaceId: string,
    id: string,
    options: ExperimentQuery = {}
  ): Effect.Effect<ExperimentHistory, KitmanClientError> {
    const query = options.teamId === undefined ? '' : `?${new URLSearchParams({ teamId: options.teamId }).toString()}`

    return this.request(
      'experimentHistory',
      `/workspaces/${segment(workspaceId)}/experiments/${segment(id)}/history${query}`,
      { headers: this.headers() }
    )
  }

  startExperiment(
    workspaceId: string,
    id: string,
    input: ExperimentActionInput = {}
  ): Effect.Effect<Experiment, KitmanClientError> {
    return this.request('startExperiment', `/workspaces/${segment(workspaceId)}/experiments/${segment(id)}/start`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(input)
    })
  }

  stopExperiment(
    workspaceId: string,
    id: string,
    input: ExperimentActionInput = {}
  ): Effect.Effect<Experiment, KitmanClientError> {
    return this.request('stopExperiment', `/workspaces/${segment(workspaceId)}/experiments/${segment(id)}/stop`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(input)
    })
  }

  proposeExperiment(
    workspaceId: string,
    id: string,
    input: ExperimentProposeInput
  ): Effect.Effect<Proposal, KitmanClientError> {
    return this.request('proposeExperiment', `/workspaces/${segment(workspaceId)}/experiments/${segment(id)}/propose`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  listClassifiers(
    workspaceId: string,
    options: ClassifierQuery = {}
  ): Effect.Effect<ClassifierList, KitmanClientError> {
    const query = options.teamId === undefined ? '' : `?${new URLSearchParams({ teamId: options.teamId }).toString()}`

    return this.request('listClassifiers', `/workspaces/${segment(workspaceId)}/classifiers${query}`, {
      headers: this.headers()
    })
  }

  showClassifier(
    workspaceId: string,
    name: string,
    options: ClassifierQuery = {}
  ): Effect.Effect<Classifier, KitmanClientError> {
    const query = options.teamId === undefined ? '' : `?${new URLSearchParams({ teamId: options.teamId }).toString()}`

    return this.request('showClassifier', `/workspaces/${segment(workspaceId)}/classifiers/${segment(name)}${query}`, {
      headers: this.headers()
    })
  }

  createClassifier(workspaceId: string, input: ClassifierCreate): Effect.Effect<Classifier, KitmanClientError> {
    return this.request('createClassifier', `/workspaces/${segment(workspaceId)}/classifiers`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(input)
    })
  }

  updateClassifier(
    workspaceId: string,
    name: string,
    input: ClassifierUpdate
  ): Effect.Effect<Classifier, KitmanClientError> {
    return this.request('updateClassifier', `/workspaces/${segment(workspaceId)}/classifiers/${segment(name)}`, {
      method: 'PATCH',
      headers: this.headers(),
      body: JSON.stringify(input)
    })
  }

  deleteClassifier(
    workspaceId: string,
    name: string,
    options: ClassifierQuery = {}
  ): Effect.Effect<ClassifierDeleted, KitmanClientError> {
    const query = options.teamId === undefined ? '' : `?${new URLSearchParams({ teamId: options.teamId }).toString()}`

    return this.request(
      'deleteClassifier',
      `/workspaces/${segment(workspaceId)}/classifiers/${segment(name)}${query}`,
      {
        method: 'DELETE',
        headers: this.headers()
      }
    )
  }

  classifierHistory(
    workspaceId: string,
    name: string,
    options: ClassifierQuery = {}
  ): Effect.Effect<ClassifierHistory, KitmanClientError> {
    const query = options.teamId === undefined ? '' : `?${new URLSearchParams({ teamId: options.teamId }).toString()}`

    return this.request(
      'classifierHistory',
      `/workspaces/${segment(workspaceId)}/classifiers/${segment(name)}/history${query}`,
      { headers: this.headers() }
    )
  }

  restoreClassifier(
    workspaceId: string,
    name: string,
    input: ClassifierRestore
  ): Effect.Effect<Classifier, KitmanClientError> {
    return this.request(
      'restoreClassifier',
      `/workspaces/${segment(workspaceId)}/classifiers/${segment(name)}/restore`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(input)
      }
    )
  }

  taskClassifierTags(
    workspaceId: string,
    taskId: string
  ): Effect.Effect<TaskClassifierTagsResponse, KitmanClientError> {
    return this.request('taskClassifierTags', `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/tags`, {
      headers: this.headers()
    })
  }

  correctTaskClassifierTags(
    workspaceId: string,
    taskId: string,
    input: ClassifierCorrectionRequest
  ): Effect.Effect<ClassifierCorrectionResult, KitmanClientError> {
    return this.request(
      'correctTaskClassifierTags',
      `/workspaces/${segment(workspaceId)}/tasks/${segment(taskId)}/tags`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(input)
      }
    )
  }

  listForegroundRunners(teamId: string): Effect.Effect<RunnerList, KitmanClientError> {
    return this.request('listForegroundRunners', `/teams/${segment(teamId)}/foreground-runners`, {
      headers: this.headers()
    })
  }

  rescopeRunner(runnerId: string, input: RunnerRescope): Effect.Effect<ProjectedRunner, KitmanClientError> {
    return this.request('rescopeRunner', `/runners/${segment(runnerId)}/scope`, {
      method: 'PATCH',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  updateRunner(runnerId: string, input: RunnerUpdate): Effect.Effect<ProjectedRunner, KitmanClientError> {
    return this.request('updateRunner', `/runners/${segment(runnerId)}`, {
      method: 'PATCH',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  getRunner(runnerId: string): Effect.Effect<ProjectedRunner, KitmanClientError> {
    return this.request('getRunner', `/runners/${segment(runnerId)}/state`, { headers: this.headers() })
  }

  requestRunnerUpdate(runnerId: string): Effect.Effect<RunnerUpdateRequested, KitmanClientError> {
    return this.request('requestRunnerUpdate', `/runners/${segment(runnerId)}/update`, {
      method: 'POST',
      headers: this.headers()
    })
  }

  drainRunner(runnerId: string): Effect.Effect<RunnerUpdateRequested, KitmanClientError> {
    return this.request('drainRunner', `/runners/${segment(runnerId)}/drain`, {
      method: 'POST',
      headers: this.headers()
    })
  }

  removeRunner(runnerId: string): Effect.Effect<RunnerRemoveResult, KitmanClientError> {
    return this.request('removeRunner', `/runners/${segment(runnerId)}`, { method: 'DELETE', headers: this.headers() })
  }

  updateRunnerSettings(
    runnerId: string,
    input: RunnerSettingsUpdate
  ): Effect.Effect<ProjectedRunner, KitmanClientError> {
    return this.request('updateRunnerSettings', `/runners/${segment(runnerId)}/settings`, {
      method: 'PATCH',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  listRunnerSettingsHistory(runnerId: string): Effect.Effect<RunnerSettingsHistory, KitmanClientError> {
    return this.request('listRunnerSettingsHistory', `/runners/${segment(runnerId)}/settings/history`, {
      headers: this.headers()
    })
  }

  listRunnerSizes(runnerId: string): Effect.Effect<RunnerSizes, KitmanClientError> {
    return this.request('listRunnerSizes', `/runners/${segment(runnerId)}/sizes`, {
      headers: this.headers()
    })
  }

  /** Over the Runner's last 200 Runs that used `vm`, or with `since` over every such Run that began after it. */
  getRunnerEnvironments(
    runnerId: string,
    options: RunnerEnvironmentsQuery = {}
  ): Effect.Effect<RunnerEnvironments, KitmanClientError> {
    const query = options.since === undefined ? '' : `?${new URLSearchParams({ since: options.since }).toString()}`

    return this.request('getRunnerEnvironments', `/runners/${segment(runnerId)}/environments${query}`, {
      headers: this.headers()
    })
  }

  /** Shadow comparison of what `auto` would have started versus what the set numbers started (last 7 days, max 30). */
  getRunnerRoom(runnerId: string, options: RunnerRoomQuery = {}): Effect.Effect<RunnerRoom, KitmanClientError> {
    const query = options.days === undefined ? '' : `?${new URLSearchParams({ days: String(options.days) }).toString()}`

    return this.request('getRunnerRoom', `/runners/${segment(runnerId)}/room${query}`, {
      headers: this.headers()
    })
  }

  setRunnerDefaultHarness(
    runnerId: string,
    input: RunnerDefaultHarnessInput
  ): Effect.Effect<Runner, KitmanClientError> {
    return this.request('setRunnerDefaultHarness', `/runners/${segment(runnerId)}/default-harness`, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  addRunnerTeamGrant(
    runnerId: string,
    input: RunnerTeamGrantCreate
  ): Effect.Effect<RunnerTeamGrant, KitmanClientError> {
    return this.request('addRunnerTeamGrant', `/runners/${segment(runnerId)}/team-grants`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  listRunnerTeamGrants(runnerId: string): Effect.Effect<RunnerTeamGrantList, KitmanClientError> {
    return this.request('listRunnerTeamGrants', `/runners/${segment(runnerId)}/team-grants`, {
      headers: this.headers()
    })
  }

  removeRunnerTeamGrant(
    runnerId: string,
    teamId: string
  ): Effect.Effect<RunnerTeamGrantDeleteResult, KitmanClientError> {
    return this.request('removeRunnerTeamGrant', `/runners/${segment(runnerId)}/team-grants/${segment(teamId)}`, {
      method: 'DELETE',
      headers: this.headers()
    })
  }

  listRunnerEmbedders(runnerId: string): Effect.Effect<RunnerEmbedderStatusList, KitmanClientError> {
    return this.request('listRunnerEmbedders', `/runners/${segment(runnerId)}/embedders`, {
      headers: this.headers()
    })
  }

  listRunnerHarnessHolds(runnerId: string): Effect.Effect<RunnerHarnessHoldList, KitmanClientError> {
    return this.request('listRunnerHarnessHolds', `/runners/${segment(runnerId)}/harness-holds`, {
      headers: this.headers()
    })
  }

  clearRunnerHarnessHold(
    runnerId: string,
    harness: string
  ): Effect.Effect<RunnerHarnessHoldClearResult, KitmanClientError> {
    return this.request('clearRunnerHarnessHold', `/runners/${segment(runnerId)}/harness-holds/${segment(harness)}`, {
      method: 'DELETE',
      headers: this.headers()
    })
  }

  listRunnerLogins(runnerId: string): Effect.Effect<RunnerLoginList, KitmanClientError> {
    return this.request('listRunnerLogins', `/runners/${segment(runnerId)}/logins`, {
      headers: this.headers()
    })
  }

  setRunnerLogin(
    runnerId: string,
    harness: string,
    input: RunnerLoginInput
  ): Effect.Effect<RunnerLogin, KitmanClientError> {
    return this.request('setRunnerLogin', `/runners/${segment(runnerId)}/logins/${segment(harness)}`, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  removeRunnerLogin(runnerId: string, harness: string): Effect.Effect<RunnerLoginRemoveResult, KitmanClientError> {
    return this.request('removeRunnerLogin', `/runners/${segment(runnerId)}/logins/${segment(harness)}`, {
      method: 'DELETE',
      headers: this.headers()
    })
  }

  attachRunnerWorkspace(
    runnerId: string,
    input: RunnerWorkspaceAttachmentCreate
  ): Effect.Effect<RunnerWorkspaceAttachment, KitmanClientError> {
    return this.request('attachRunnerWorkspace', `/runners/${segment(runnerId)}/workspace-attachments`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  listRunnerWorkspaceAttachments(runnerId: string): Effect.Effect<RunnerWorkspaceAttachmentList, KitmanClientError> {
    return this.request('listRunnerWorkspaceAttachments', `/runners/${segment(runnerId)}/workspace-attachments`, {
      headers: this.headers()
    })
  }

  detachRunnerWorkspace(
    runnerId: string,
    workspaceId: string
  ): Effect.Effect<RunnerWorkspaceAttachmentDeleteResult, KitmanClientError> {
    return this.request(
      'detachRunnerWorkspace',
      `/runners/${segment(runnerId)}/workspace-attachments/${segment(workspaceId)}`,
      { method: 'DELETE', headers: this.headers() }
    )
  }

  listRunnerControlCommands(
    runnerId: string,
    input: RunnerControlCommandListInput,
    traceparent?: string
  ): Effect.Effect<ControlCommandList, KitmanClientError> {
    return this.request(
      'listRunnerControlCommands',
      `/runners/${segment(runnerId)}/control-commands`,
      {
        method: 'POST',
        headers: this.headers(true),
        body: JSON.stringify(input)
      },
      traceparent
    )
  }

  registerRunner(workspaceId: string, input: RunnerCreate): Effect.Effect<RunnerRegistrationResult, KitmanClientError> {
    return this.request('registerRunner', `/workspaces/${segment(workspaceId)}/runners`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  provisionRunnerCredential(
    runnerId: string,
    input: RunnerCredentialProvisionInput
  ): Effect.Effect<Runner, KitmanClientError> {
    return this.request('provisionRunnerCredential', `/runners/${segment(runnerId)}/credential`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  getRunnerFlightDeck(
    workspaceId: string,
    input: RunnerFlightDeckInput = {}
  ): Effect.Effect<RunnerFlightDeck, KitmanClientError> {
    return this.request('getRunnerFlightDeck', `/workspaces/${segment(workspaceId)}/runners/flight-deck`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  heartbeatRunner(runnerId: string, input: RunnerHeartbeatInput): Effect.Effect<Runner, KitmanClientError> {
    return this.request('heartbeatRunner', `/runners/${segment(runnerId)}/heartbeat`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  listRunnerReplicas(runnerId: string): Effect.Effect<RunnerReplicaList, KitmanClientError> {
    return this.request('listRunnerReplicas', `/runners/${segment(runnerId)}/replicas`, {
      headers: this.headers()
    })
  }

  registerRunnerReplica(runnerId: string, input: RunnerReplicaCreate): Effect.Effect<RunnerReplica, KitmanClientError> {
    return this.request('registerRunnerReplica', `/runners/${segment(runnerId)}/replicas`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  heartbeatRunnerReplica(
    runnerId: string,
    replicaId: string,
    input: RunnerReplicaHeartbeatInput
  ): Effect.Effect<RunnerReplica, KitmanClientError> {
    return this.request(
      'heartbeatRunnerReplica',
      `/runners/${segment(runnerId)}/replicas/${segment(replicaId)}/heartbeat`,
      {
        method: 'POST',
        headers: this.headers(true),
        body: JSON.stringify(input)
      }
    )
  }

  stopRunnerReplica(runnerId: string, replicaId: string): Effect.Effect<RunnerReplica, KitmanClientError> {
    return this.request('stopRunnerReplica', `/runners/${segment(runnerId)}/replicas/${segment(replicaId)}/stop`, {
      method: 'POST',
      headers: this.headers(true)
    })
  }

  claimRunnerWorkUnit(
    runnerId: string,
    input: WorkUnitClaimInput,
    traceparent?: string
  ): Effect.Effect<WorkUnitClaimResult, KitmanClientError> {
    return this.request(
      'claimRunnerWorkUnit',
      `/runners/${segment(runnerId)}/work-units/claim`,
      { method: 'POST', headers: this.headers(true), body: JSON.stringify(input) },
      traceparent
    )
  }

  heartbeatRunnerWorkUnit(
    runnerId: string,
    input: WorkUnitHeartbeatInput,
    traceparent?: string
  ): Effect.Effect<WorkUnitHeartbeatResult, KitmanClientError> {
    return this.request(
      'heartbeatRunnerWorkUnit',
      `/runners/${segment(runnerId)}/work-units/heartbeat`,
      { method: 'POST', headers: this.headers(true), body: JSON.stringify(input) },
      traceparent
    )
  }

  completeRunnerWorkUnit(
    runnerId: string,
    input: WorkUnitCompletion,
    traceparent?: string
  ): Effect.Effect<void, KitmanClientError> {
    return this.request(
      'completeRunnerWorkUnit',
      `/runners/${segment(runnerId)}/work-units/complete`,
      { method: 'POST', headers: this.headers(true), body: JSON.stringify(input) },
      traceparent
    ).pipe(Effect.asVoid)
  }

  releaseRunnerWorkUnit(
    runnerId: string,
    input: WorkUnitReleaseInput,
    traceparent?: string
  ): Effect.Effect<void, KitmanClientError> {
    return this.request(
      'releaseRunnerWorkUnit',
      `/runners/${segment(runnerId)}/work-units/release`,
      { method: 'POST', headers: this.headers(true), body: JSON.stringify(input) },
      traceparent
    ).pipe(Effect.asVoid)
  }

  listTasks(teamId: string, options: TaskListOptions = {}): Effect.Effect<TaskList, KitmanClientError> {
    const search = new URLSearchParams()

    if (options.limit !== undefined) search.set('limit', String(options.limit))

    if (options.cursor !== undefined) search.set('cursor', options.cursor)
    const query = search.size === 0 ? '' : `?${search.toString()}`

    return this.request('listTasks', `/teams/${segment(teamId)}/tasks${query}`, {
      headers: this.headers()
    })
  }

  searchArtifacts(teamId: string, input: RunArtifactSearch): Effect.Effect<RunArtifactSearchResult, KitmanClientError> {
    return this.request('searchArtifacts', `/teams/${segment(teamId)}/artifacts/search${artifactSearchQuery(input)}`, {
      headers: this.headers()
    })
  }

  getTask(taskId: string): Effect.Effect<Task, KitmanClientError> {
    return this.request('getTask', `/tasks/${segment(taskId)}`, { headers: this.headers() })
  }

  getTaskEvidence(taskId: string): Effect.Effect<TaskEvidence, KitmanClientError> {
    return this.request('getTaskEvidence', `/tasks/${segment(taskId)}/evidence`, { headers: this.headers() })
  }

  listTaskMembers(taskId: string): Effect.Effect<TaskMemberList, KitmanClientError> {
    return this.request('listTaskMembers', `/tasks/${segment(taskId)}/members`, { headers: this.headers() })
  }

  addTaskMember(taskId: string, input: TaskMemberCreate): Effect.Effect<TaskMember, KitmanClientError> {
    return this.request('addTaskMember', `/tasks/${segment(taskId)}/members`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  removeTaskMember(taskId: string, memberId: string): Effect.Effect<TaskMemberDeleteResponse, KitmanClientError> {
    return this.request('removeTaskMember', `/tasks/${segment(taskId)}/members/${segment(memberId)}`, {
      method: 'DELETE',
      headers: this.headers()
    })
  }

  listWorkFollows(workspaceId: string, options: FollowListOptions = {}): Effect.Effect<FollowList, KitmanClientError> {
    return this.request('listWorkFollows', `/workspaces/${segment(workspaceId)}/follows${followListQuery(options)}`, {
      headers: this.headers()
    })
  }

  followWork(workspaceId: string, input: FollowCreate): Effect.Effect<Follow, KitmanClientError> {
    return this.request('followWork', `/workspaces/${segment(workspaceId)}/follows`, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  unfollowWork(workspaceId: string, followId: string): Effect.Effect<FollowDelete, KitmanClientError> {
    return this.request('unfollowWork', `/workspaces/${segment(workspaceId)}/follows/${segment(followId)}`, {
      method: 'DELETE',
      headers: this.headers()
    })
  }

  listTaskThreadEntries(
    taskId: string,
    options: TaskThreadEntryListOptions = {}
  ): Effect.Effect<TaskThreadEntryList, KitmanClientError> {
    return this.request(
      'listTaskThreadEntries',
      `/tasks/${segment(taskId)}/thread-entries${threadEntryQuery(options)}`,
      {
        headers: this.headers()
      }
    )
  }

  createTaskThreadEntry(
    taskId: string,
    input: TaskThreadEntryCreate
  ): Effect.Effect<TaskThreadEntry, KitmanClientError> {
    return this.request('createTaskThreadEntry', `/tasks/${segment(taskId)}/thread-entries`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  answerTaskQuestion(
    taskId: string,
    input: TaskQuestionAnswerCreate
  ): Effect.Effect<TaskThreadEntry, KitmanClientError> {
    return this.createTaskThreadEntry(taskId, {
      kind: 'answer',
      replyToEntryId: input.questionEntryId,
      content: input.content,
      ...(input.metadata === undefined ? undefined : { metadata: input.metadata })
    })
  }

  listTaskDependencies(taskId: string): Effect.Effect<TaskDependencyList, KitmanClientError> {
    return this.request('listTaskDependencies', `/tasks/${segment(taskId)}/dependencies`, {
      headers: this.headers()
    })
  }

  getTaskExecutionRecord(
    taskId: string,
    options: TaskExecutionRecordOptions = {}
  ): Effect.Effect<TaskExecutionRecord, KitmanClientError> {
    return this.request(
      'getTaskExecutionRecord',
      `/tasks/${segment(taskId)}/execution-record${taskExecutionRecordQuery(options)}`,
      {
        headers: this.headers()
      }
    )
  }

  listTaskStepAttempts(taskId: string): Effect.Effect<{ readonly items: readonly StepAttempt[] }, KitmanClientError> {
    return this.request('listTaskStepAttempts', `/tasks/${segment(taskId)}/step-attempts`, {
      headers: this.headers()
    })
  }

  listQuestions(taskId: string): Effect.Effect<{ readonly items: readonly ReadQuestion[] }, KitmanClientError> {
    return this.request('listQuestions', `/tasks/${segment(taskId)}/questions`, {
      headers: this.headers()
    })
  }

  answerQuestion(
    taskId: string,
    questionId: string,
    input: QuestionAnswerCreate
  ): Effect.Effect<Question, KitmanClientError> {
    return this.request('answerQuestion', `/tasks/${segment(taskId)}/questions/${segment(questionId)}/answer`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  listTaskLinks(taskId: string): Effect.Effect<TaskLinkList, KitmanClientError> {
    return this.request('listTaskLinks', `/tasks/${segment(taskId)}/links`, {
      headers: this.headers()
    })
  }

  createTaskLink(taskId: string, input: TaskLinkCreate): Effect.Effect<TaskLink, KitmanClientError> {
    return this.request('createTaskLink', `/tasks/${segment(taskId)}/links`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  deleteTaskLink(linkId: string): Effect.Effect<TaskLinkDeleteResult, KitmanClientError> {
    return this.request('deleteTaskLink', `/task-links/${segment(linkId)}`, {
      method: 'DELETE',
      headers: this.headers()
    })
  }

  createTaskAssetUpload(
    taskId: string,
    input: TaskAssetCreate
  ): Effect.Effect<TaskAssetUploadResponse, KitmanClientError> {
    return this.request('createTaskAssetUpload', `/tasks/${segment(taskId)}/assets`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  listTaskAssets(taskId: string, options: TaskAssetListOptions = {}): Effect.Effect<TaskAssetList, KitmanClientError> {
    return this.request('listTaskAssets', `/tasks/${segment(taskId)}/assets${assetQuery(options)}`, {
      headers: this.headers()
    })
  }

  completeTaskAssetUpload(assetId: string): Effect.Effect<TaskAssetCompleteResponse, KitmanClientError> {
    return this.request('completeTaskAssetUpload', `/task-assets/${segment(assetId)}/complete`, {
      method: 'POST',
      headers: this.headers()
    })
  }

  getTaskAssetDownloadUrl(assetId: string): Effect.Effect<TaskAssetDownloadUrlResponse, KitmanClientError> {
    return this.request('getTaskAssetDownloadUrl', `/task-assets/${segment(assetId)}/download-url`, {
      method: 'POST',
      headers: this.headers()
    })
  }

  deleteTaskAsset(assetId: string): Effect.Effect<TaskAssetDeleteResponse, KitmanClientError> {
    return this.request('deleteTaskAsset', `/task-assets/${segment(assetId)}`, {
      method: 'DELETE',
      headers: this.headers()
    })
  }

  listMemories(workspaceId: string, options: MemoryListOptions = {}): Effect.Effect<MemoryList, KitmanClientError> {
    return this.request('listMemories', `/workspaces/${segment(workspaceId)}/memories${memoryQuery(options)}`, {
      headers: this.headers()
    })
  }

  getMemory(memoryId: string): Effect.Effect<Memory, KitmanClientError> {
    return this.request('getMemory', `/memories/${segment(memoryId)}`, { headers: this.headers() })
  }

  createMemory(workspaceId: string, input: MemoryPropose): Effect.Effect<MemoryWritten, KitmanClientError> {
    return this.request('createMemory', `/workspaces/${segment(workspaceId)}/memories`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  proposeMemory(workspaceId: string, input: MemoryPropose): Effect.Effect<MemoryWritten, KitmanClientError> {
    return this.request('proposeMemory', `/workspaces/${segment(workspaceId)}/memories/propose`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  editMemory(memoryId: string, input: MemoryEdit): Effect.Effect<Memory, KitmanClientError> {
    return this.request('editMemory', `/memories/${segment(memoryId)}`, {
      method: 'PATCH',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  approveMemory(memoryId: string): Effect.Effect<MemoryTransitionResult, KitmanClientError> {
    return this.memoryTransition('approveMemory', memoryId, 'approve')
  }

  rejectMemory(memoryId: string): Effect.Effect<MemoryTransitionResult, KitmanClientError> {
    return this.memoryTransition('rejectMemory', memoryId, 'reject')
  }

  deprecateMemory(memoryId: string): Effect.Effect<MemoryTransitionResult, KitmanClientError> {
    return this.memoryTransition('deprecateMemory', memoryId, 'deprecate')
  }

  withdrawMemory(memoryId: string): Effect.Effect<MemoryWithdrawal, KitmanClientError> {
    return this.request('withdrawMemory', `/memories/${segment(memoryId)}/withdraw`, {
      method: 'POST',
      headers: this.headers()
    })
  }

  createSession(taskId: string, input: SessionCreate): Effect.Effect<Session, KitmanClientError> {
    return this.request('createSession', `/tasks/${segment(taskId)}/sessions`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  listSessions(taskId: string): Effect.Effect<SessionList, KitmanClientError> {
    return this.request('listSessions', `/tasks/${segment(taskId)}/sessions`, {
      headers: this.headers()
    })
  }

  recordSessionUpdate(sessionId: string, input: SessionUpdateCreate): Effect.Effect<SessionUpdate, KitmanClientError> {
    return this.request('recordSessionUpdate', `/sessions/${segment(sessionId)}/updates`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  listSessionUpdates(sessionId: string): Effect.Effect<SessionUpdateList, KitmanClientError> {
    return this.request('listSessionUpdates', `/sessions/${segment(sessionId)}/updates`, {
      headers: this.headers()
    })
  }

  endSession(sessionId: string, input: SessionEnd): Effect.Effect<Session, KitmanClientError> {
    return this.request('endSession', `/sessions/${segment(sessionId)}/end`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  createContextPack(
    taskId: string,
    input: ContextPackCreateInput = {}
  ): Effect.Effect<ContextPackResult, KitmanClientError> {
    return this.request('createContextPack', `/tasks/${segment(taskId)}/context-packs`, {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(input)
    })
  }

  getContextPack(contextPackId: string): Effect.Effect<ContextPackResult, KitmanClientError> {
    return this.request('getContextPack', `/context-packs/${segment(contextPackId)}`, {
      headers: this.headers()
    })
  }

  getLatestContextPack(
    taskId: string,
    options: ContextPackLatestOptions = {}
  ): Effect.Effect<ContextPackResult, KitmanClientError> {
    return this.request(
      'getLatestContextPack',
      `/tasks/${segment(taskId)}/context-packs/latest${contextPackQuery(options)}`,
      {
        headers: this.headers()
      }
    )
  }

  getContextPackRetrievalRef(
    contextPackId: string,
    ref: ContextPackRetrievalRefInput
  ): Effect.Effect<ContextPackRetrievalRefResult, KitmanClientError> {
    return this.request(
      'getContextPackRetrievalRef',
      `/context-packs/${segment(contextPackId)}/retrieval-refs/resolve`,
      {
        method: 'POST',
        headers: this.headers(true),
        body: JSON.stringify(ref)
      }
    )
  }

  private url(path: string): string {
    return `${this.options.baseUrl.replace(/\/+$/g, '')}/v1${path}`
  }

  private headers(json = false): Headers {
    const headers = new Headers(this.options.headers)

    if (json) headers.set('content-type', 'application/json')

    return headers
  }

  /** The headers and body of a call that carries nothing but the person's words, and no body without them. */
  private decided(input: PersonsDecision | undefined): Pick<RequestInit, 'headers' | 'body'> {
    return input === undefined
      ? { headers: this.headers() }
      : { headers: this.headers(true), body: JSON.stringify(input) }
  }

  private request<T>(
    operation: string,
    path: string,
    init?: RequestInit,
    traceparent?: string
  ): Effect.Effect<T, KitmanClientError> {
    const telemetry = this.options.telemetry
    const method = init?.method ?? 'GET'

    const failed = <ErrorType>(error: ErrorType) =>
      error instanceof KitmanClientError
        ? error
        : new KitmanClientError({ operation, message: `Kitman ${operation} failed: ${String(error)}`, cause: error })

    return Effect.gen({ self: this }, function* () {
      const startedAt = telemetry?.now()
      const requestId = normalizeRequestId(this.options.requestId)
      const parent = parseTraceparent(traceparent ?? this.options.traceparent)

      const span = telemetry?.startSpan('sdk.request', {
        ...(parent === undefined ? undefined : { parent }),
        attributes: { operation: safeOperation(operation), transport: 'sdk', 'http.method': method }
      })

      const headers = new Headers(init?.headers)

      if (span !== undefined) injectTraceContext(headers, span.context, requestId)
      else headers.set('x-request-id', requestId)

      if (traceparent !== undefined && span === undefined && parent !== undefined)
        headers.set('traceparent', traceparent)
      else if (
        traceparent === undefined &&
        this.options.traceparent !== undefined &&
        span === undefined &&
        parent !== undefined
      )
        headers.set('traceparent', this.options.traceparent)

      const exchange = Effect.gen({ self: this }, function* () {
        // Interrupting the request aborts its fetch.
        const send = Effect.tryPromise({
          try: signal => this.fetchImpl(this.url(path), { ...init, headers, signal }),
          catch: failed
        })

        // A GET's answer is read whole inside its timeout, so a body that stops arriving is asked again too; giving up
        // aborts the fetch, body included.
        const sendAndRead = Effect.suspend(() => {
          const abort = new AbortController()

          return Effect.tryPromise({
            try: () => this.fetchImpl(this.url(path), { ...init, headers, signal: abort.signal }),
            catch: failed
          }).pipe(
            Effect.flatMap(answer =>
              Effect.tryPromise({ try: () => answer.arrayBuffer(), catch: failed }).pipe(
                Effect.map(body => new Response(body.byteLength === 0 ? null : body, answer))
              )
            ),
            Effect.onInterrupt(() => Effect.sync(() => abort.abort()))
          )
        })

        const response = yield* method !== 'GET'
          ? send.pipe(Effect.retry({ schedule: unansweredGetRetry, times: 5, while: refusedConnection }))
          : sendAndRead.pipe(
              Effect.timeoutOrElse({
                duration: getAnswerTimeout,
                orElse: () =>
                  Effect.fail(
                    new KitmanClientError({
                      operation,
                      message: `Kitman ${operation} got no answer in ${getAnswerTimeout}`
                    })
                  )
              }),
              Effect.retry({ schedule: unansweredGetRetry, times: 5, while: error => error.status === undefined })
            )

        const metric = {
          transport: 'sdk',
          operation: safeOperation(operation),
          method,
          status_class: statusClass(response.status)
        }

        telemetry?.counter('http_requests_total', metric)

        if (telemetry !== undefined && startedAt !== undefined)
          telemetry.histogram(
            'http_request_duration_seconds',
            Math.max(0, (telemetry.now() - startedAt) / 1_000),
            metric
          )

        telemetry?.log(
          'sdk.request.completed',
          {
            operation: safeOperation(operation),
            status_class: statusClass(response.status),
            outcome: response.ok ? 'ok' : 'error'
          },
          span
        )

        if (!response.ok) {
          const details = yield* errorResponseDetails(response)

          return yield* new KitmanClientError({
            operation,
            message: `Kitman ${operation} failed with ${response.status}${details.message === undefined ? '' : `: ${details.message}`}`,
            status: response.status,
            ...(details.code === undefined ? undefined : { code: details.code }),
            ...(details.retryable === undefined ? undefined : { retryable: details.retryable }),
            ...(details.requestId === undefined ? undefined : { requestId: details.requestId }),
            ...(details.message === undefined ? undefined : { responseMessage: details.message }),
            ...(details.details === undefined ? undefined : { details: details.details }),
            ...(details.retryAfterSeconds === undefined ? undefined : { retryAfterSeconds: details.retryAfterSeconds }),
            ...(details.currentResourceVersion === undefined
              ? undefined
              : { currentResourceVersion: details.currentResourceVersion })
          })
        }

        const body: T = yield* Effect.tryPromise({
          try: () => response.json(),
          catch: failed
        })

        span?.end('ok')

        return body
      })

      return yield* exchange.pipe(
        Effect.tapError(error =>
          Effect.sync(() => {
            span?.recordException(error)
            span?.end('error')
            telemetry?.log('sdk.request.failed', { operation: safeOperation(operation), outcome: 'error' }, span)
          })
        )
      )
    })
  }

  private memoryTransition(
    operation: string,
    memoryId: string,
    transition: 'approve' | 'reject' | 'deprecate'
  ): Effect.Effect<MemoryTransitionResult, KitmanClientError> {
    return this.request(operation, `/memories/${segment(memoryId)}/${transition}`, {
      method: 'POST',
      headers: this.headers()
    })
  }
}

type ErrorResponseDetails = {
  readonly message?: string
  readonly code?: string
  readonly retryable?: boolean
  readonly requestId?: string
  readonly details?: unknown
  readonly retryAfterSeconds?: number
  readonly currentResourceVersion?: number
}

function errorResponseDetails(response: Response): Effect.Effect<ErrorResponseDetails> {
  const contentType = response.headers.get('content-type') ?? ''

  if (contentType.includes('application/json'))
    return Effect.tryPromise(() => response.json()).pipe(
      Effect.map(parseErrorResponse),
      Effect.orElseSucceed((): ErrorResponseDetails => ({}))
    )

  return Effect.tryPromise(() => response.text()).pipe(
    Effect.map((text): ErrorResponseDetails => {
      const message = sanitizeErrorDetail(text)

      return message === undefined ? {} : { message }
    }),
    Effect.orElseSucceed((): ErrorResponseDetails => ({}))
  )
}

function parseErrorResponse<BodyType>(body: BodyType): ErrorResponseDetails {
  if (RuntimeType.isString(body)) {
    const message = sanitizeErrorDetail(body)

    return message === undefined ? {} : { message }
  }

  const envelope = errorResponseObject(body)

  if (envelope === undefined) return {}
  const error = errorResponseObject(envelope.error) ?? envelope
  const message = firstErrorMessage(error)

  return {
    ...(message === undefined ? undefined : { message }),
    ...(RuntimeType.isString(error.code) ? { code: error.code } : undefined),
    ...(RuntimeType.isBoolean(error.retryable) ? { retryable: error.retryable } : undefined),
    ...(RuntimeType.isString(error.requestId) ? { requestId: error.requestId } : undefined),
    ...(error.details === undefined ? undefined : { details: error.details }),
    ...(RuntimeType.isNumber(error.retryAfterSeconds) ? { retryAfterSeconds: error.retryAfterSeconds } : undefined),
    ...(RuntimeType.isNumber(error.currentResourceVersion)
      ? { currentResourceVersion: error.currentResourceVersion }
      : undefined)
  }
}

function firstErrorMessage(record: ErrorResponseObject): string | undefined {
  for (const candidate of [record.message, record.error, record.detail, record.details]) {
    if (RuntimeType.isString(candidate)) return sanitizeErrorDetail(candidate)

    if (Array.isArray(candidate))
      return sanitizeErrorDetail(
        candidate.map(item => (RuntimeType.isString(item) ? item : JSON.stringify(item))).join('; ')
      )

    if (RuntimeType.isObject(candidate) && candidate !== null) return sanitizeErrorDetail(JSON.stringify(candidate))
  }

  return sanitizeErrorDetail(JSON.stringify(record))
}

type ErrorResponseObject = { readonly [field: string]: JsonValue }

function errorResponseObject<ValueType>(value: ValueType): ErrorResponseObject | undefined {
  if (!RuntimeType.isObject(value) || value === null || Array.isArray(value)) return undefined
  const object: { [field: string]: JsonValue } = {}

  for (const field of Object.keys(value)) object[field] = Object.getOwnPropertyDescriptor(value, field)?.value

  return object
}

function sanitizeErrorDetail(value: string): string | undefined {
  const trimmed = value.replace(/\s+/g, ' ').trim()

  if (trimmed.length === 0) return undefined

  return trimmed.slice(0, 500)
}

function workspaceQuery(options: WorkspaceContextOptions): string {
  if (!options.workspaceId) return ''

  return `?workspaceId=${encodeURIComponent(options.workspaceId)}`
}

function memoryQuery(options: MemoryListOptions): string {
  const search = new URLSearchParams()

  if (options.status !== undefined) search.set('status', options.status)

  if (options.kind !== undefined) search.set('kind', options.kind)

  if (options.scopeType !== undefined) search.set('scopeType', options.scopeType)

  if (options.scopeId !== undefined) search.set('scopeId', options.scopeId)

  if (options.visionId !== undefined) search.set('visionId', options.visionId)

  if (options.missionId !== undefined) search.set('missionId', options.missionId)

  if (options.limit !== undefined) search.set('limit', String(options.limit))

  if (options.cursor !== undefined) search.set('cursor', options.cursor)

  return search.size === 0 ? '' : `?${search.toString()}`
}

function deliveryGrantActsQuery(options: MissionDeliveryGrantActsOptions): string {
  const search = new URLSearchParams()

  if (options.limit !== undefined) search.set('limit', String(options.limit))

  if (options.cursor !== undefined) search.set('cursor', options.cursor)

  return search.size === 0 ? '' : `?${search.toString()}`
}

function followListQuery(options: FollowListOptions): string {
  const search = new URLSearchParams()

  if (options.limit !== undefined) search.set('limit', String(options.limit))

  if (options.cursor !== undefined) search.set('cursor', options.cursor)

  return search.size === 0 ? '' : `?${search.toString()}`
}

function threadEntryQuery(options: TaskThreadEntryListOptions): string {
  const search = new URLSearchParams()

  if (options.limit !== undefined) search.set('limit', String(options.limit))

  if (options.cursor !== undefined) search.set('cursor', options.cursor)

  return search.size === 0 ? '' : `?${search.toString()}`
}

function taskExecutionRecordQuery(options: TaskExecutionRecordOptions): string {
  const search = new URLSearchParams()

  if (options.limit !== undefined) search.set('limit', String(options.limit))

  if (options.cursor !== undefined) search.set('cursor', options.cursor)

  return search.size === 0 ? '' : `?${search.toString()}`
}

export type RunListOptions = {
  readonly loop?: string
  readonly states?: readonly RunDisplayState[]
  readonly teamId?: string
  /** The Task's id or any key it has had. */
  readonly task?: string
  readonly createdAfter?: string
  /** The id of the person the Runs act for. */
  readonly requestedBy?: string
  /** Words in the Task's key or title, or the Loop, ignoring case. */
  readonly search?: string
  readonly limit?: number
  readonly cursor?: string
}

/** `graph: false` leaves out each Run's `miniGraph` and `steps`, which makes the read cheaper. */
export type RunListGraph = { readonly graph?: boolean }

export type RunWaitOptions = { readonly until?: RunWaitUntil; readonly timeoutSeconds?: number }

export type InboxListOptions = { readonly filter?: InboxFilter }

export type DecisionInboxNeedsYouOptions = { readonly limit?: number; readonly cursor?: string }

export type DecisionInboxDecisionOptions = { readonly messagesLimit?: number }

export type DecisionInboxClosedOptions = {
  readonly limit?: number
  readonly cursor?: string
  readonly filter?: DecisionInboxClosedFilter
}

export type LoopScopeOptions = { readonly teamId?: string }

/** Where a Loop's offered Schedule turns on or off: a team-repository Schedule names its Team and RepoBinding. */
export type SetLoopScheduleInput = {
  readonly on: boolean
  readonly teamId?: string
  readonly repoBindingId?: string
}

/** A Team's Schedule by its id, which every version of it keeps, and whether it should fire. */
export type SetScheduleVersionEnabledInput = { readonly scheduleId: string; readonly enabled: boolean }

export type ProgramAgentListOptions = { readonly teamId?: string; readonly loop?: string }

function programAgentListQuery(options: ProgramAgentListOptions): string {
  const params = new URLSearchParams()

  if (options.teamId !== undefined) params.set('teamId', options.teamId)

  if (options.loop !== undefined) params.set('loop', options.loop)

  const query = params.toString()

  return query === '' ? '' : `?${query}`
}

export type ResolvedAgentOptions = {
  readonly teamId?: string
  readonly agent: string
  readonly loop?: string
}

function resolvedAgentQuery(options: ResolvedAgentOptions): string {
  const params = new URLSearchParams({ agent: options.agent })

  if (options.teamId !== undefined) params.set('teamId', options.teamId)

  if (options.loop !== undefined) params.set('loop', options.loop)

  return `?${params.toString()}`
}

export type SignalsQueryOptions = {
  readonly signal: readonly SignalName[]
  readonly teamId?: string
  readonly agent?: string
  readonly exact?: boolean
  readonly loop?: string
  readonly since: string
  readonly until?: string
  readonly by?: readonly SignalGroupDimension[]
}

function signalsQueryString(options: SignalsQueryOptions): string {
  const params = new URLSearchParams({
    signal: options.signal.join(','),
    since: options.since
  })

  if (options.teamId !== undefined) params.set('teamId', options.teamId)

  if (options.agent !== undefined) params.set('agent', options.agent)

  if (options.exact !== undefined) params.set('exact', options.exact ? 'true' : 'false')

  if (options.loop !== undefined) params.set('loop', options.loop)

  if (options.until !== undefined) params.set('until', options.until)

  if (options.by !== undefined) params.set('by', options.by.join(','))

  return `?${params.toString()}`
}

export type AgentReportOptions = {
  readonly teamId?: string
  readonly agent?: string
  readonly exact?: boolean
  readonly loop?: string
  readonly since: string
  readonly until?: string
  readonly by?: readonly AgentReportDimension[]
}

function agentReportQuery(options: AgentReportOptions): string {
  const params = new URLSearchParams({ since: options.since })

  if (options.teamId !== undefined) params.set('teamId', options.teamId)

  if (options.agent !== undefined) params.set('agent', options.agent)

  if (options.exact !== undefined) params.set('exact', options.exact ? 'true' : 'false')

  if (options.loop !== undefined) params.set('loop', options.loop)

  if (options.until !== undefined) params.set('until', options.until)

  if (options.by !== undefined) params.set('by', options.by.join(','))

  return `?${params.toString()}`
}

/**
 * One repository's Releases, by its RepoBinding id, those of one tag, full versions only with `prereleases: false`,
 * those after a page's `nextCursor`, and how many at most.
 */
export type ReleaseListOptions = {
  readonly repoBindingId?: string
  readonly tag?: string
  readonly prereleases?: boolean
  readonly cursor?: string
  readonly limit?: number
}

const releaseListQuery = (options: ReleaseListOptions) => {
  const query = new URLSearchParams({
    ...(options.repoBindingId === undefined ? undefined : { repoBindingId: options.repoBindingId }),
    ...(options.tag === undefined ? undefined : { tag: options.tag }),
    ...(options.prereleases === undefined ? undefined : { prereleases: String(options.prereleases) }),
    ...(options.cursor === undefined ? undefined : { cursor: options.cursor }),
    ...(options.limit === undefined ? undefined : { limit: String(options.limit) })
  }).toString()

  return query === '' ? '' : `?${query}`
}

/** One repository's Deploys, by its RepoBinding id, those to one target or of one tag, and how many at most. */
export type DeployListOptions = {
  readonly repoBindingId?: string
  readonly target?: string
  readonly tag?: string
  readonly limit?: number
}

const deployListQuery = (options: DeployListOptions) => {
  const query = new URLSearchParams({
    ...(options.repoBindingId === undefined ? undefined : { repoBindingId: options.repoBindingId }),
    ...(options.target === undefined ? undefined : { target: options.target }),
    ...(options.tag === undefined ? undefined : { tag: options.tag }),
    ...(options.limit === undefined ? undefined : { limit: String(options.limit) })
  }).toString()

  return query === '' ? '' : `?${query}`
}

/** Which layer's Input Defaults: a Team's, a Project's (read in a Team when both are given), else the Workspace's. */
export type InputDefaultScopeOptions = { readonly teamId?: string; readonly missionId?: string }

const inputDefaultQuery = (options: InputDefaultScopeOptions & { readonly when?: string }) => {
  const query = new URLSearchParams({
    ...(options.teamId === undefined ? undefined : { teamId: options.teamId }),
    ...(options.missionId === undefined ? undefined : { missionId: options.missionId }),
    ...(options.when === undefined ? undefined : { when: options.when })
  }).toString()

  return query === '' ? '' : `?${query}`
}

function scopeQuery(options: LoopScopeOptions): string {
  return options.teamId === undefined ? '' : `?${new URLSearchParams({ teamId: options.teamId }).toString()}`
}

function taskRunsQuery(taskIds: readonly string[]): string {
  return `?${new URLSearchParams({ taskIds: taskIds.join(',') }).toString()}`
}

export type LatestLoopRunsOptions = { readonly loops: readonly string[]; readonly teamId?: string }

function latestLoopRunsQuery({ loops, teamId }: LatestLoopRunsOptions): string {
  return `?${new URLSearchParams({ loops: loops.join(','), ...(teamId === undefined ? undefined : { teamId }) }).toString()}`
}

function inboxQuery(options: InboxListOptions): string {
  return options.filter === undefined ? '' : `?${new URLSearchParams({ filter: options.filter }).toString()}`
}

function decisionInboxNeedsYouQuery(options: DecisionInboxNeedsYouOptions): string {
  const params = new URLSearchParams()

  if (options.limit !== undefined) params.set('limit', String(options.limit))

  if (options.cursor !== undefined) params.set('cursor', options.cursor)
  const query = params.toString()

  return query === '' ? '' : `?${query}`
}

function decisionInboxDecisionQuery(options: DecisionInboxDecisionOptions): string {
  return options.messagesLimit === undefined
    ? ''
    : `?${new URLSearchParams({ messagesLimit: String(options.messagesLimit) }).toString()}`
}

function decisionInboxClosedQuery(options: DecisionInboxClosedOptions): string {
  const params = new URLSearchParams()

  if (options.limit !== undefined) params.set('limit', String(options.limit))

  if (options.cursor !== undefined) params.set('cursor', options.cursor)

  if (options.filter !== undefined) params.set('filter', options.filter)
  const query = params.toString()

  return query === '' ? '' : `?${query}`
}

function replacementQuery(input: WorkflowStateReplacement): string {
  return `?${new URLSearchParams({ replacementStateId: input.replacementStateId }).toString()}`
}

function teamMoveQuery(input: TeamTaskTeamMove): string {
  return `?${new URLSearchParams({ teamId: input.teamId })}`
}

function triageQuery(options: TriageListOptions): string {
  const search = new URLSearchParams()

  if (options.teamId !== undefined) search.set('teamId', options.teamId)

  if (options.includeSnoozed === true) search.set('includeSnoozed', 'true')

  const query = search.toString()

  return query === '' ? '' : `?${query}`
}

function taskSearchQuery(query: string) {
  return `?${new URLSearchParams({ query }).toString()}`
}

function teamTaskListQuery(options: TeamTaskListOptions): string {
  const search = new URLSearchParams()

  if (options.tab !== undefined) search.set('tab', options.tab)

  if (options.query !== undefined) search.set('query', JSON.stringify(options.query))

  if (options.stateId !== undefined) search.set('stateId', options.stateId)

  if (options.cursor !== undefined) search.set('cursor', options.cursor)

  if (options.limit !== undefined) search.set('limit', String(options.limit))

  return search.size === 0 ? '' : `?${search.toString()}`
}

function limitQuery(limit: number | undefined) {
  return limit === undefined ? '' : `?limit=${limit}`
}

function runListQuery({ states, limit, graph, ...options }: RunListOptions & RunListGraph): string {
  const search = new URLSearchParams(
    Object.entries(options).filter((entry): entry is [string, string] => entry[1] !== undefined)
  )

  if (states !== undefined && states.length > 0) search.set('state', states.join(','))

  if (limit !== undefined) search.set('limit', String(limit))

  if (graph !== undefined) search.set('graph', String(graph))

  return search.size === 0 ? '' : `?${search.toString()}`
}

export type TranscriptReadOptions = { readonly after?: number; readonly before?: number; readonly limit?: number }

export type TranscriptSearchOptions = { readonly q: string; readonly limit?: number }

export type RunFileSearchOptions = {
  readonly q: string
  readonly mode?: 'text' | 'regex'
  readonly caseSensitive?: boolean
  readonly task?: string
  readonly runId?: string
  readonly loop?: string
  readonly check?: string
  readonly status?: string
  readonly since?: string
  readonly until?: string
  readonly name?: string
  readonly limit?: number
  readonly cursor?: string
}

export type CheckTestFailuresOptions = {
  readonly task?: string
  readonly runId?: string
  readonly loop?: string
  readonly check?: string
  readonly repoBindingId?: string
  readonly test?: string
  readonly since?: string
  readonly until?: string
  readonly limit?: number
}

export type MarketplaceListOptions = {
  readonly teamId?: string
  readonly q?: string
  readonly kind?: MarketplaceItemKind
}

function marketplaceQuery({ teamId, q, kind }: MarketplaceListOptions): string {
  const search = new URLSearchParams({
    ...(teamId === undefined ? undefined : { teamId }),
    ...(q === undefined || q === '' ? undefined : { q }),
    ...(kind === undefined ? undefined : { kind })
  })

  return search.size === 0 ? '' : `?${search.toString()}`
}

function transcriptSearchQuery({ q, limit }: TranscriptSearchOptions): string {
  return `?${new URLSearchParams({ q, ...(limit === undefined ? undefined : { limit: String(limit) }) })}`
}

function runFileSearchQuery(input: RunFileSearchOptions): string {
  const entries: readonly (readonly [string, string | number | boolean | undefined])[] = [
    ['q', input.q],
    ['mode', input.mode],
    ['caseSensitive', input.caseSensitive],
    ['task', input.task],
    ['runId', input.runId],
    ['loop', input.loop],
    ['check', input.check],
    ['status', input.status],
    ['since', input.since],
    ['until', input.until],
    ['name', input.name],
    ['limit', input.limit],
    ['cursor', input.cursor]
  ]

  const search = new URLSearchParams()

  for (const [key, value] of entries) if (value !== undefined) search.set(key, String(value))

  return `?${search.toString()}`
}

function checkTestFailuresQuery(input: CheckTestFailuresOptions): string {
  const entries: readonly (readonly [string, string | number | undefined])[] = [
    ['task', input.task],
    ['runId', input.runId],
    ['loop', input.loop],
    ['check', input.check],
    ['repoBindingId', input.repoBindingId],
    ['test', input.test],
    ['since', input.since],
    ['until', input.until],
    ['limit', input.limit]
  ]

  const search = new URLSearchParams()

  for (const [key, value] of entries) if (value !== undefined) search.set(key, String(value))

  return search.size === 0 ? '' : `?${search.toString()}`
}

function transcriptQuery({ after, before, limit }: TranscriptReadOptions): string {
  const search = new URLSearchParams()

  if (after !== undefined) search.set('after', String(after))

  if (before !== undefined) search.set('before', String(before))

  if (limit !== undefined) search.set('limit', String(limit))

  return search.size === 0 ? '' : `?${search.toString()}`
}

function runWaitQuery(options: RunWaitOptions): string {
  const search = new URLSearchParams()

  if (options.until !== undefined) search.set('until', options.until)

  if (options.timeoutSeconds !== undefined) search.set('timeoutSeconds', String(options.timeoutSeconds))

  return search.size === 0 ? '' : `?${search.toString()}`
}

function artifactSearchQuery(input: RunArtifactSearch): string {
  const search = new URLSearchParams({ query: input.query })

  if (input.limit !== undefined) search.set('limit', String(input.limit))

  return `?${search.toString()}`
}

function assetQuery(options: TaskAssetListOptions): string {
  const search = new URLSearchParams()

  if (options.limit !== undefined) search.set('limit', String(options.limit))

  if (options.cursor !== undefined) search.set('cursor', options.cursor)

  return search.size === 0 ? '' : `?${search.toString()}`
}

function contextPackQuery(options: ContextPackLatestOptions): string {
  const search = new URLSearchParams()

  if (options.mode !== undefined) search.set('mode', options.mode)

  return search.size === 0 ? '' : `?${search.toString()}`
}

function policyQuery(scope: PolicyScope): string {
  return `?${new URLSearchParams({ ...scope }).toString()}`
}

function networkHostQuery(options: NetworkHostListOptions): string {
  const search = new URLSearchParams()

  if (options.level !== undefined) search.set('level', options.level)

  if (options.teamId !== undefined) search.set('teamId', options.teamId)

  if (options.runId !== undefined) search.set('runId', options.runId)

  if (options.effect !== undefined) search.set('effect', options.effect)

  return search.size === 0 ? '' : `?${search.toString()}`
}

function secretScopeQuery(options: SecretScopeOptions | KitScopeOptions): string {
  return options.teamId === undefined ? '' : `?${new URLSearchParams({ teamId: options.teamId }).toString()}`
}

function secretRefQuery({ teamId, deployTarget }: SecretRefOptions): string {
  const search = new URLSearchParams()

  if (teamId !== undefined) search.set('teamId', teamId)

  if (deployTarget !== undefined) {
    search.set('repoBindingId', deployTarget.repoBindingId)
    search.set('deployTarget', deployTarget.target)
  }

  return search.size === 0 ? '' : `?${search.toString()}`
}

function kitPreviewQuery(query: { readonly name: string; readonly version?: string }): string {
  const search = new URLSearchParams({ name: query.name })

  if (query.version !== undefined) search.set('version', query.version)

  return `?${search.toString()}`
}

function kitOwnerQuery(options: KitOwnerOptions): string {
  const search = new URLSearchParams()

  if (options.teamId !== undefined) search.set('teamId', options.teamId)

  if (options.me === true) search.set('me', 'true')

  return search.size === 0 ? '' : `?${search.toString()}`
}

function changeRequestQuery(options: ChangeRequestListOptions): string {
  const search = new URLSearchParams()

  if (options.taskId !== undefined) search.set('taskId', options.taskId)

  if (options.status !== undefined) search.set('status', options.status)

  if (options.limit !== undefined) search.set('limit', String(options.limit))

  return search.size === 0 ? '' : `?${search.toString()}`
}

function proposalListQuery(options: ProposalListOptions): string {
  const search = new URLSearchParams()

  if (options.status !== undefined) search.set('status', options.status)

  if (options.targetType !== undefined) search.set('targetType', options.targetType)

  if (options.limit !== undefined) search.set('limit', String(options.limit))

  if (options.offset !== undefined) search.set('offset', String(options.offset))

  return search.size === 0 ? '' : `?${search.toString()}`
}

function decisionListQuery(options: DecisionListOptions): string {
  const search = new URLSearchParams()

  if (options.status !== undefined) search.set('status', options.status)

  if (options.limit !== undefined) search.set('limit', String(options.limit))

  if (options.offset !== undefined) search.set('offset', String(options.offset))

  if (options.cursor !== undefined) search.set('cursor', options.cursor)

  return search.size === 0 ? '' : `?${search.toString()}`
}
