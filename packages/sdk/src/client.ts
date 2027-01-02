import * as Effect from 'effect/Effect'
import {
  KitmanEffectClient,
  type TriageRule,
  type TriageRuleDraft,
  type TriageRuleList,
  type ContextPackCreateInput,
  type ContextPackLatestOptions,
  type ChangeRequestCreateInput,
  type ChangeRequestListOptions,
  type ChangeRequestUpdateInput,
  type PipelineResultInput,
  type ChangeRequestReviewInput,
  type ContextPackRetrievalRefInput,
  type ContextPackRetrievalRefResult,
  type KitmanClientOptions,
  type KitmanClientError,
  type MemoryList,
  type MemoryListOptions,
  type RepoBindingList,
  type SessionList,
  type SessionUpdateList,
  type UseWorkspaceResult,
  type Whoami,
  type LifecycleCapabilities,
  type FollowCreate,
  type FollowDelete,
  type FollowList,
  type FollowListOptions,
  type Follow,
  type TaskAssetListOptions,
  type TaskList,
  type TaskListOptions,
  type TaskLinkDeleteResult,
  type TaskQuestionAnswerCreate,
  type TaskExecutionRecordOptions,
  type TaskThreadEntryListOptions,
  type DecisionList,
  type DecisionListOptions,
  type ProposalApplicationInput,
  type ProposalApplicationResult,
  type ProposalApproval,
  type ProposalDetail,
  type ProposalGetOptions,
  type MissionProposalList,
  type ProposalList,
  type ProposalListOptions,
  type WorkspaceContextOptions,
  type RunListOptions,
  type RunListGraph,
  type LatestLoopRunsOptions,
  type RunWaitOptions,
  type TranscriptReadOptions,
  type TranscriptSearchOptions,
  type RunFileSearchOptions,
  type CheckTestFailuresOptions,
  type MarketplaceListOptions,
  type InboxListOptions,
  type DecisionInboxNeedsYouOptions,
  type DecisionInboxDecisionOptions,
  type DecisionInboxClosedOptions,
  type LoopScopeOptions,
  type SetLoopScheduleInput,
  type SetScheduleVersionEnabledInput,
  type ProgramAgentListOptions,
  type ResolvedAgentOptions,
  type AgentReportOptions,
  type SignalsQueryOptions,
  type ReleaseListOptions,
  type DeployListOptions,
  type InputDefaultScopeOptions,
  type TeamCreate,
  type TeamDetail,
  type TeamList,
  type TeamUpdate,
  type WorkflowStateAdd,
  type WorkflowStateUpdate,
  type WorkflowStateOrder,
  type WorkflowStateReplacement,
  type MilestoneMapping,
  type TeamTask,
  type TeamTaskList,
  type TeamTaskCreateForLoop,
  type TeamTaskCreatedForLoop,
  type TaskTemplate,
  type TaskTemplateList,
  type TaskTemplateCreate,
  type TaskTemplateUpdate,
  type TeamTaskHistory,
  type TeamTaskRelations,
  type TeamTaskRelationAdd,
  type TeamTaskDuplicateMark,
  type TeamTaskParentChange,
  type TeamTaskSubTasks,
  type TeamTaskSearchResults,
  type TriageAccept,
  type TriageDecline,
  type TriageList,
  type TriageListOptions,
  type TriageSnooze,
  type TeamTaskCreate,
  type TeamTaskEdit,
  type TeamTaskStateChange,
  type TeamTaskPriorityChange,
  type TeamTaskAssignment,
  type TeamTaskRepositoryChange,
  type TeamTaskReorder,
  type TeamTaskLabelsChange,
  type TeamTaskTypeChange,
  type TeamTasksTypeChange,
  type TeamTaskTeamMove,
  type TeamTaskMovePreview,
  type TeamTaskBatch,
  type TaskType,
  type TaskTypeList,
  type TaskTypeCreate,
  type TaskTypeUpdate,
  type TaskTypeRemoval,
  type Label,
  type LabelList,
  type LabelCreate,
  type LabelUpdate,
  type TeamTaskPlan,
  type Vision,
  type VisionList,
  type VisionCreate,
  type VisionUpdate,
  type PmStart,
  type PmRunStarted,
  type ProposalsRequested,
  type PmShow,
  type PageOptions,
  type PmShowOptions,
  type Measure,
  type MeasureList,
  type MeasureAdd,
  type MeasureUpdate,
  type MeasureRecord,
  type MeasureRecording,
  type Project,
  type ProjectDetail,
  type ProjectList,
  type ProjectCreate,
  type ProjectEdit,
  type MissionGateEnsure,
  type ProjectUpdate,
  type ProjectUpdateDraftList,
  type MissionAutoPost,
  type MissionAutoPostSet,
  type MissionDeliveryGrant,
  type MissionDeliveryGrantActList,
  type MissionDeliveryGrantActsOptions,
  type MissionDeliveryGrantSet,
  type ProjectUpdateList,
  type ProjectUpdatePost,
  type ProjectProgress,
  type ProjectTaskList,
  type MilestoneCreate,
  type MilestoneUpdate,
  type MilestoneOrder,
  type TeamTaskListOptions,
  type SavedViewRunOptions,
  type TeamTaskQueryOptions,
  type TeamTaskBoard,
  type TeamTaskPage,
  type SavedView,
  type SavedViewList,
  type SavedViewCreate,
  type SavedViewUpdate,
  type MyTaskList,
  type MyTaskListOptions,
  type SecretRefOptions,
  type SecretScopeOptions,
  type NetworkHostScopeOptions,
  type NetworkHostListOptions,
  type KitScopeOptions,
  type KitOwnerOptions,
  type ProposalMessagesOptions
} from './effect'
import { createKitmanSdkNamespaces, type KitmanSdkNamespaces } from './namespaces.generated'
import type {
  Runner,
  RunnerControlCommandListInput,
  ControlCommand,
  ControlCommandList,
  RunnerCreate,
  RunnerCredentialProvisionInput,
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
  Classifier,
  ClassifierCorrectionRequest,
  ClassifierCorrectionResult,
  ClassifierCreate,
  ClassifierDeleted,
  ClassifierHistory,
  ClassifierList,
  ClassifierQuery,
  ClassifierRestore,
  ClassifierUpdate,
  TaskClassifierTagsResponse,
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
  ChoiceExplainResponse,
  RunnerSizes,
  RunnerSettingsUpdate,
  RunnerRescope,
  RunnerUpdate,
  RunnerRemoveResult,
  RunnerUpdateRequested,
  Decision,
  ContextPackResult,
  ChangeRequest,
  ReleaseComparison,
  ReleaseDetail,
  ReleaseList,
  RepositoryReleaseStatusList,
  UnreleasedBranches,
  DeployList,
  DeployTargets,
  DeployTargetsView,
  RepoReleaseCommand,
  PersonsDecision,
  MissionReleaseRequest as ProjectReleaseRequest,
  MissionReleaseResult as ProjectReleaseResult,
  ChangeRequestList,
  ChangeRequestReadiness,
  ChangeRequestReview,
  ChangeRequestReviewComment,
  ChangeRequestReviewCommentList,
  ChangeRequestReviewSubmission,
  ChangeRequestReviewSubmitted,
  ReviewCommentResolve,
  ReviewDeliveryRetry,
  Run,
  StepAttempt,
  Question,
  QuestionMessage,
  QuestionMessagePage,
  QuestionReplyCreate,
  ReadQuestion,
  QuestionAnswerCreate,
  PushDevice,
  PushDeviceChange,
  PushDeviceInput,
  PushSettings,
  UserPreferences,
  UserPreferencesUpdate,
  Memory,
  MemoryEdit,
  MemoryPropose,
  MemoryTransitionResult,
  MemoryWithdrawal,
  MemoryWritten,
  OwnerChange,
  OwnerMoved,
  Proposal,
  ProposalDecisionInput,
  ProposalDecisionResult,
  ProposalDecisionView,
  ProposalMessage,
  ProposalMessagePage,
  ProposalReplyCreate,
  ProposalRevision,
  RepoBinding,
  RepoBindingCreate,
  RepositoryReadiness,
  RepoTokenList,
  RepoTokenPurpose,
  RepoTokenSet,
  RepoTokenSummary,
  TeamDeliverySettings,
  TeamDeliverySettingsUpdate,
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
  MarketplaceList,
  RunActionTake,
  RunActionTaken,
  RunAnswer,
  QuestionRating,
  RunCloseInput,
  RunDrift,
  RunFileList,
  ReviewFindingList,
  AgentReport,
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
  RunDriftDismiss,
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
  TaskAssetCompleteResponse,
  TaskAssetCreate,
  TaskAssetDeleteResponse,
  TaskAssetDownloadUrlResponse,
  TaskAssetList,
  TaskAssetUploadResponse,
  TaskDependencyList,
  TaskExecutionRecord,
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
  PairingCode,
  PairingMint,
  PairingProgress,
  PairingRedeem,
  PairingRedemption,
  PairingReport,
  PairingStatus,
  ForgeConnection,
  GithubConnectComplete,
  GithubConnectStart,
  ForgeRepositoryBind,
  ForgeRepositoryBindResult,
  ForgeGroupList,
  ForgeRepositoryList,
  GitlabConnectComplete,
  ForgeTokenConnect,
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
  MissionProposalDiff,
  MissionActivity
} from '@kitman/core'

export type {
  ContextPackCreateInput,
  ContextPackLatestOptions,
  KitmanClientOptions,
  MemoryList,
  MemoryListOptions,
  RepoBindingList,
  SessionList,
  SessionUpdateList,
  UseWorkspaceResult,
  Whoami,
  FixFlowPlanOptions,
  FollowListOptions,
  FixFlowRecovery,
  TaskFixFlowRecoveryRequest,
  TaskFixFlowRecoveryResult,
  TaskAssetListOptions,
  TaskList,
  TaskListOptions,
  TaskLinkDeleteResult,
  TaskQuestionAnswerCreate,
  TaskThreadEntryListOptions,
  DecisionList,
  DecisionListOptions,
  ProposalApplicationInput,
  ProposalApplicationResult,
  ProposalApproval,
  ProposalDetail,
  ProposalList,
  ProposalListOptions,
  WorkspaceContextOptions,
  RunListOptions,
  RunListGraph,
  LatestLoopRunsOptions,
  RunWaitOptions,
  TranscriptReadOptions,
  TranscriptSearchOptions,
  MarketplaceListOptions,
  InboxListOptions,
  LoopScopeOptions,
  SetLoopScheduleInput,
  SetScheduleVersionEnabledInput,
  ProgramAgentListOptions,
  ResolvedAgentOptions,
  AgentReportOptions,
  SignalsQueryOptions,
  ReleaseListOptions,
  DeployListOptions,
  InputDefaultScopeOptions,
  TeamCreate,
  TeamDetail,
  TeamList,
  TeamUpdate,
  WorkflowStateAdd,
  WorkflowStateUpdate,
  WorkflowStateOrder,
  WorkflowStateReplacement,
  MilestoneMapping,
  TeamTask,
  TeamTaskList,
  TeamTaskCreateForLoop,
  TeamTaskCreatedForLoop,
  TaskTemplate,
  TaskTemplateList,
  TaskTemplateCreate,
  TaskTemplateUpdate,
  TeamTaskHistory,
  TeamTaskRelations,
  TeamTaskRelationAdd,
  TeamTaskDuplicateMark,
  TeamTaskParentChange,
  TeamTaskSubTasks,
  TeamTaskSearchResults,
  TriageAccept,
  TriageDecline,
  TriageList,
  TriageListOptions,
  TriageSnooze,
  TeamTaskCreate,
  TeamTaskEdit,
  TeamTaskStateChange,
  TeamTaskPriorityChange,
  TeamTaskAssignment,
  TeamTaskRepositoryChange,
  TeamTaskReorder,
  TeamTaskLabelsChange,
  TeamTaskTypeChange,
  TeamTasksTypeChange,
  TeamTaskTeamMove,
  TeamTaskMovePreview,
  TeamTaskBatch,
  TaskType,
  TaskTypeList,
  TaskTypeCreate,
  TaskTypeUpdate,
  TaskTypeRemoval,
  Label,
  LabelList,
  LabelCreate,
  LabelUpdate,
  TeamTaskPlan,
  Vision,
  VisionList,
  VisionCreate,
  VisionUpdate,
  PmStart,
  PmRunStarted,
  ProposalsRequested,
  PmShow,
  PageOptions,
  PmShowOptions,
  PmAction,
  PmTokens,
  Measure,
  MeasureList,
  MeasureAdd,
  MeasureUpdate,
  MeasureRecord,
  MeasureRecording,
  Project,
  ProjectDetail,
  ProjectList,
  ProjectCreate,
  ProjectEdit,
  MissionGateEnsure,
  ProjectUpdate,
  ProjectUpdateDraftList,
  MissionAutoPost,
  MissionAutoPostSet,
  MissionDeliveryGrant,
  MissionDeliveryGrantActList,
  MissionDeliveryGrantActsOptions,
  MissionDeliveryGrantSet,
  ProjectUpdateList,
  ProjectUpdatePost,
  ProjectProgress,
  ProjectTaskList,
  MilestoneCreate,
  MilestoneUpdate,
  MilestoneOrder,
  TeamTaskListOptions,
  SavedViewRunOptions,
  TeamTaskQueryOptions,
  TeamTaskQuery,
  TeamTaskBoard,
  TeamTaskPage,
  SavedView,
  SavedViewList,
  SavedViewCreate,
  SavedViewUpdate,
  MyTaskList,
  MyTaskListOptions,
  SecretRefOptions,
  SecretScopeOptions,
  NetworkHostScopeOptions,
  NetworkHostListOptions,
  KitScopeOptions,
  KitOwnerOptions
} from './effect'

export { KitmanClientError } from './effect'

export class KitmanClient {
  private readonly effectClient: KitmanEffectClient
  readonly lifecycle!: KitmanSdkNamespaces['lifecycle']
  readonly auth!: KitmanSdkNamespaces['auth']
  readonly workspaces!: KitmanSdkNamespaces['workspaces']
  readonly teams!: KitmanSdkNamespaces['teams']
  readonly kits!: KitmanSdkNamespaces['kits']
  readonly repoBindings!: KitmanSdkNamespaces['repoBindings']
  readonly loops!: KitmanSdkNamespaces['loops']
  readonly schedules!: KitmanSdkNamespaces['schedules']
  readonly proposals!: KitmanSdkNamespaces['proposals']
  readonly decisions!: KitmanSdkNamespaces['decisions']
  readonly runs!: KitmanSdkNamespaces['runs']
  readonly runners!: KitmanSdkNamespaces['runners']
  readonly runnerReplicas!: KitmanSdkNamespaces['runnerReplicas']
  readonly tasks!: KitmanSdkNamespaces['tasks']
  readonly following!: KitmanSdkNamespaces['following']
  readonly taskThread!: KitmanSdkNamespaces['taskThread']
  readonly taskDependencies!: KitmanSdkNamespaces['taskDependencies']
  readonly taskLinks!: KitmanSdkNamespaces['taskLinks']
  readonly assets!: KitmanSdkNamespaces['assets']
  readonly memories!: KitmanSdkNamespaces['memories']
  readonly sessions!: KitmanSdkNamespaces['sessions']
  readonly contextPacks!: KitmanSdkNamespaces['contextPacks']
  readonly feedback!: KitmanSdkNamespaces['feedback']
  readonly similar!: KitmanSdkNamespaces['similar']

  constructor(options: KitmanClientOptions) {
    this.effectClient = new KitmanEffectClient(options)
    Object.assign(this, createKitmanSdkNamespaces(this))
  }

  getLifecycleCapabilities(): Promise<LifecycleCapabilities> {
    return this.run(this.effectClient.getLifecycleCapabilities())
  }

  whoami(options: WorkspaceContextOptions = {}): Promise<Whoami> {
    return this.run(this.effectClient.whoami(options))
  }

  getMyPreferences(): Promise<UserPreferences> {
    return this.run(this.effectClient.getMyPreferences())
  }

  updateMyPreferences(input: UserPreferencesUpdate): Promise<UserPreferences> {
    return this.run(this.effectClient.updateMyPreferences(input))
  }

  getPushSettings(): Promise<PushSettings> {
    return this.run(this.effectClient.getPushSettings())
  }

  registerPushDevice(input: PushDeviceInput): Promise<PushDevice> {
    return this.run(this.effectClient.registerPushDevice(input))
  }

  updatePushDevice(deviceId: string, input: PushDeviceChange): Promise<PushDevice> {
    return this.run(this.effectClient.updatePushDevice(deviceId, input))
  }

  removePushDevice(deviceId: string): Promise<{ readonly removed: boolean }> {
    return this.run(this.effectClient.removePushDevice(deviceId))
  }

  listWorkspaces(): Promise<WorkspaceList> {
    return this.run(this.effectClient.listWorkspaces())
  }

  createWorkspace(input: WorkspaceCreate): Promise<Workspace> {
    return this.run(this.effectClient.createWorkspace(input))
  }

  updateWorkspace(workspaceId: string, input: WorkspaceUpdate): Promise<Workspace> {
    return this.run(this.effectClient.updateWorkspace(workspaceId, input))
  }

  getAgentFeedback(workspaceId: string): Promise<WorkspaceAgentFeedback> {
    return this.run(this.effectClient.getAgentFeedback(workspaceId))
  }

  setAgentFeedback(workspaceId: string, input: WorkspaceAgentFeedbackSet): Promise<WorkspaceAgentFeedback> {
    return this.run(this.effectClient.setAgentFeedback(workspaceId, input))
  }

  getWorkspaceEmbedder(workspaceId: string): Promise<WorkspaceEmbedder> {
    return this.run(this.effectClient.getWorkspaceEmbedder(workspaceId))
  }

  getWorkspaceEmbedderStatus(workspaceId: string): Promise<WorkspaceEmbedderStatus> {
    return this.run(this.effectClient.getWorkspaceEmbedderStatus(workspaceId))
  }

  findSimilar(workspaceId: string, input: SimilarInput): Promise<SimilarResult> {
    return this.run(this.effectClient.findSimilar(workspaceId, input))
  }

  recordSimilarClick(workspaceId: string, input: SimilarClickInput): Promise<SimilarClickResult> {
    return this.run(this.effectClient.recordSimilarClick(workspaceId, input))
  }

  getWorkspaceEmbedderUsage(
    workspaceId: string,
    options?: WorkspaceEmbedderUsageQuery
  ): Promise<WorkspaceEmbedderUsage> {
    return this.run(this.effectClient.getWorkspaceEmbedderUsage(workspaceId, options))
  }

  getWorkspaceEmbedderFailed(workspaceId: string): Promise<WorkspaceEmbedderFailed> {
    return this.run(this.effectClient.getWorkspaceEmbedderFailed(workspaceId))
  }

  retryWorkspaceEmbedder(
    workspaceId: string,
    input?: WorkspaceEmbedderRetryInput
  ): Promise<WorkspaceEmbedderRetryResult> {
    return this.run(this.effectClient.retryWorkspaceEmbedder(workspaceId, input))
  }

  setWorkspaceEmbedder(workspaceId: string, input: WorkspaceEmbedderSet): Promise<WorkspaceEmbedder> {
    return this.run(this.effectClient.setWorkspaceEmbedder(workspaceId, input))
  }

  getTeamEmbedder(workspaceId: string, teamId: string): Promise<TeamEmbedder> {
    return this.run(this.effectClient.getTeamEmbedder(workspaceId, teamId))
  }

  setTeamEmbedder(workspaceId: string, teamId: string, input: TeamEmbedderSet): Promise<TeamEmbedder> {
    return this.run(this.effectClient.setTeamEmbedder(workspaceId, teamId, input))
  }

  previewFeedback(workspaceId: string, input: FeedbackPreviewRequest): Promise<FeedbackPreview> {
    return this.run(this.effectClient.previewFeedback(workspaceId, input))
  }

  sendFeedback(workspaceId: string, input: FeedbackSend): Promise<FeedbackReceipt> {
    return this.run(this.effectClient.sendFeedback(workspaceId, input))
  }

  sendFeedbackBug(workspaceId: string, input: FeedbackBugSend): Promise<FeedbackReceipt> {
    return this.run(this.effectClient.sendFeedbackBug(workspaceId, input))
  }

  listFeedback(workspaceId: string, options: SentFeedbackListQuery = {}): Promise<SentFeedbackList> {
    return this.run(this.effectClient.listFeedback(workspaceId, options))
  }

  getFeedback(workspaceId: string, feedbackId: string): Promise<SentFeedback> {
    return this.run(this.effectClient.getFeedback(workspaceId, feedbackId))
  }

  draftFeedbackIdea(workspaceId: string, input: FeedbackDraftIdea): Promise<FeedbackDraft> {
    return this.run(this.effectClient.draftFeedbackIdea(workspaceId, input))
  }

  prepareFeedbackBug(workspaceId: string, input: FeedbackBugPrepare): Promise<PreparedBug> {
    return this.run(this.effectClient.prepareFeedbackBug(workspaceId, input))
  }

  confirmFeedbackQuestion(
    workspaceId: string,
    draftId: string,
    input: FeedbackConfirmRequest
  ): Promise<FeedbackConfirmQuestion> {
    return this.run(this.effectClient.confirmFeedbackQuestion(workspaceId, draftId, input))
  }

  listFeedbackDrafts(workspaceId: string, options: FeedbackDraftListQuery = {}): Promise<FeedbackDraftList> {
    return this.run(this.effectClient.listFeedbackDrafts(workspaceId, options))
  }

  editFeedbackDraft(workspaceId: string, draftId: string, input: FeedbackDraftEdit): Promise<FeedbackDraft> {
    return this.run(this.effectClient.editFeedbackDraft(workspaceId, draftId, input))
  }

  discardFeedbackDraft(workspaceId: string, draftId: string): Promise<FeedbackDraftDiscarded> {
    return this.run(this.effectClient.discardFeedbackDraft(workspaceId, draftId))
  }

  blockOnFeedback(workspaceId: string, feedbackId: string, input: FeedbackBlock): Promise<FeedbackBlocker> {
    return this.run(this.effectClient.blockOnFeedback(workspaceId, feedbackId, input))
  }

  resolveFeedback(taskId: string, input: FeedbackResolve): Promise<FeedbackResolution> {
    return this.run(this.effectClient.resolveFeedback(taskId, input))
  }

  getWorkspaceModelRouting(workspaceId: string, options?: WorkspaceModelRoutingQuery): Promise<WorkspaceModelRouting> {
    return this.run(this.effectClient.getWorkspaceModelRouting(workspaceId, options))
  }

  getWorkspaceSetup(workspaceId: string): Promise<WorkspaceSetup> {
    return this.run(this.effectClient.getWorkspaceSetup(workspaceId))
  }

  markOnboardingSeen(workspaceId: string): Promise<WorkspaceSetup> {
    return this.run(this.effectClient.markOnboardingSeen(workspaceId))
  }

  getWorkspaceStorage(workspaceId: string): Promise<WorkspaceStorageSettings> {
    return this.run(this.effectClient.getWorkspaceStorage(workspaceId))
  }

  setWorkspaceStorage(workspaceId: string, update: WorkspaceStorageUpdate): Promise<WorkspaceStorageSaved> {
    return this.run(this.effectClient.setWorkspaceStorage(workspaceId, update))
  }

  mintPairingCode(workspaceId: string, input?: PairingMint): Promise<PairingCode> {
    return this.run(this.effectClient.mintPairingCode(workspaceId, input))
  }

  getPairingCodeStatus(workspaceId: string, pairingId: string): Promise<PairingStatus> {
    return this.run(this.effectClient.getPairingCodeStatus(workspaceId, pairingId))
  }

  redeemPairingCode(input: PairingRedeem): Promise<PairingRedemption> {
    return this.run(this.effectClient.redeemPairingCode(input))
  }

  reportPairingProgress(input: PairingReport): Promise<PairingProgress> {
    return this.run(this.effectClient.reportPairingProgress(input))
  }

  startGithubConnection(workspaceId: string): Promise<GithubConnectStart> {
    return this.run(this.effectClient.startGithubConnection(workspaceId))
  }

  completeGithubConnection(input: GithubConnectComplete): Promise<ForgeConnection> {
    return this.run(this.effectClient.completeGithubConnection(input))
  }

  startGitlabConnection(workspaceId: string): Promise<GitlabConnectStart> {
    return this.run(this.effectClient.startGitlabConnection(workspaceId))
  }

  completeGitlabConnection(input: GitlabConnectComplete): Promise<ForgeConnection> {
    return this.run(this.effectClient.completeGitlabConnection(input))
  }

  connectForgeWithToken(workspaceId: string, input: ForgeTokenConnect): Promise<ForgeConnection> {
    return this.run(this.effectClient.connectForgeWithToken(workspaceId, input))
  }

  listForgeRepositories(workspaceId: string, connectionId: string, page?: number): Promise<ForgeRepositoryList> {
    return this.run(this.effectClient.listForgeRepositories(workspaceId, connectionId, page))
  }

  listForgeGroups(workspaceId: string, connectionId: string): Promise<ForgeGroupList> {
    return this.run(this.effectClient.listForgeGroups(workspaceId, connectionId))
  }

  bindForgeRepositories(
    workspaceId: string,
    connectionId: string,
    input: ForgeRepositoryBind
  ): Promise<ForgeRepositoryBindResult> {
    return this.run(this.effectClient.bindForgeRepositories(workspaceId, connectionId, input))
  }

  useWorkspace(workspaceId: string): Promise<UseWorkspaceResult> {
    return this.run(this.effectClient.useWorkspace(workspaceId))
  }

  listTeams(workspaceId: string): Promise<TeamList> {
    return this.run(this.effectClient.listTeams(workspaceId))
  }

  createTeam(workspaceId: string, input: TeamCreate): Promise<TeamDetail> {
    return this.run(this.effectClient.createTeam(workspaceId, input))
  }

  getTeam(workspaceId: string, teamId: string): Promise<TeamDetail> {
    return this.run(this.effectClient.getTeam(workspaceId, teamId))
  }

  updateTeam(workspaceId: string, teamId: string, input: TeamUpdate): Promise<TeamDetail> {
    return this.run(this.effectClient.updateTeam(workspaceId, teamId, input))
  }

  joinTeam(workspaceId: string, teamId: string): Promise<TeamDetail> {
    return this.run(this.effectClient.joinTeam(workspaceId, teamId))
  }

  leaveTeam(workspaceId: string, teamId: string): Promise<TeamDetail> {
    return this.run(this.effectClient.leaveTeam(workspaceId, teamId))
  }

  addTeamMember(workspaceId: string, teamId: string, input: { readonly userId: string }): Promise<TeamDetail> {
    return this.run(this.effectClient.addTeamMember(workspaceId, teamId, input))
  }

  removeTeamMember(workspaceId: string, teamId: string, userId: string): Promise<TeamDetail> {
    return this.run(this.effectClient.removeTeamMember(workspaceId, teamId, userId))
  }

  addWorkflowState(workspaceId: string, teamId: string, input: WorkflowStateAdd): Promise<TeamDetail> {
    return this.run(this.effectClient.addWorkflowState(workspaceId, teamId, input))
  }

  updateWorkflowState(
    workspaceId: string,
    teamId: string,
    stateId: string,
    input: WorkflowStateUpdate
  ): Promise<TeamDetail> {
    return this.run(this.effectClient.updateWorkflowState(workspaceId, teamId, stateId, input))
  }

  reorderWorkflowStates(workspaceId: string, teamId: string, input: WorkflowStateOrder): Promise<TeamDetail> {
    return this.run(this.effectClient.reorderWorkflowStates(workspaceId, teamId, input))
  }

  deleteWorkflowState(
    workspaceId: string,
    teamId: string,
    stateId: string,
    input: WorkflowStateReplacement
  ): Promise<TeamDetail> {
    return this.run(this.effectClient.deleteWorkflowState(workspaceId, teamId, stateId, input))
  }

  setDefaultWorkflowState(workspaceId: string, teamId: string, stateId: string): Promise<TeamDetail> {
    return this.run(this.effectClient.setDefaultWorkflowState(workspaceId, teamId, stateId))
  }

  setMilestoneMapping(workspaceId: string, teamId: string, mapping: MilestoneMapping): Promise<TeamDetail> {
    return this.run(this.effectClient.setMilestoneMapping(workspaceId, teamId, mapping))
  }

  listTeamTasks(workspaceId: string, teamId: string, options?: TeamTaskListOptions): Promise<TeamTaskList> {
    return this.run(this.effectClient.listTeamTasks(workspaceId, teamId, options))
  }

  createTeamTask(workspaceId: string, input: TeamTaskCreate): Promise<TeamTask> {
    return this.run(this.effectClient.createTeamTask(workspaceId, input))
  }

  getTeamTask(workspaceId: string, taskIdOrKey: string): Promise<TeamTask> {
    return this.run(this.effectClient.getTeamTask(workspaceId, taskIdOrKey))
  }

  editTeamTask(workspaceId: string, taskId: string, input: TeamTaskEdit): Promise<TeamTask> {
    return this.run(this.effectClient.editTeamTask(workspaceId, taskId, input))
  }

  changeTeamTaskState(workspaceId: string, taskId: string, input: TeamTaskStateChange): Promise<TeamTask> {
    return this.run(this.effectClient.changeTeamTaskState(workspaceId, taskId, input))
  }

  setTeamTaskPriority(workspaceId: string, taskId: string, input: TeamTaskPriorityChange): Promise<TeamTask> {
    return this.run(this.effectClient.setTeamTaskPriority(workspaceId, taskId, input))
  }

  assignTeamTask(workspaceId: string, taskId: string, input: TeamTaskAssignment): Promise<TeamTask> {
    return this.run(this.effectClient.assignTeamTask(workspaceId, taskId, input))
  }

  unassignTeamTask(workspaceId: string, taskId: string): Promise<TeamTask> {
    return this.run(this.effectClient.unassignTeamTask(workspaceId, taskId))
  }

  setTeamTaskRepository(workspaceId: string, taskId: string, input: TeamTaskRepositoryChange): Promise<TeamTask> {
    return this.run(this.effectClient.setTeamTaskRepository(workspaceId, taskId, input))
  }

  addTeamTaskLabels(workspaceId: string, taskId: string, input: TeamTaskLabelsChange): Promise<TeamTask> {
    return this.run(this.effectClient.addTeamTaskLabels(workspaceId, taskId, input))
  }

  removeTeamTaskLabels(workspaceId: string, taskId: string, input: TeamTaskLabelsChange): Promise<TeamTask> {
    return this.run(this.effectClient.removeTeamTaskLabels(workspaceId, taskId, input))
  }

  setTeamTaskType(workspaceId: string, taskId: string, input: TeamTaskTypeChange): Promise<TeamTask> {
    return this.run(this.effectClient.setTeamTaskType(workspaceId, taskId, input))
  }

  setTeamTasksType(workspaceId: string, input: TeamTasksTypeChange): Promise<{ readonly items: readonly TeamTask[] }> {
    return this.run(this.effectClient.setTeamTasksType(workspaceId, input))
  }

  listTaskTemplates(workspaceId: string, options: { readonly teamId?: string } = {}): Promise<TaskTemplateList> {
    return this.run(this.effectClient.listTaskTemplates(workspaceId, options))
  }

  createTaskTemplate(workspaceId: string, input: TaskTemplateCreate): Promise<TaskTemplate> {
    return this.run(this.effectClient.createTaskTemplate(workspaceId, input))
  }

  updateTaskTemplate(workspaceId: string, templateId: string, input: TaskTemplateUpdate): Promise<TaskTemplate> {
    return this.run(this.effectClient.updateTaskTemplate(workspaceId, templateId, input))
  }

  deleteTaskTemplate(workspaceId: string, templateId: string): Promise<TaskTemplateList> {
    return this.run(this.effectClient.deleteTaskTemplate(workspaceId, templateId))
  }

  listTaskTypes(workspaceId: string): Promise<TaskTypeList> {
    return this.run(this.effectClient.listTaskTypes(workspaceId))
  }

  createTaskType(workspaceId: string, input: TaskTypeCreate): Promise<TaskType> {
    return this.run(this.effectClient.createTaskType(workspaceId, input))
  }

  updateTaskType(workspaceId: string, typeId: string, input: TaskTypeUpdate): Promise<TaskType> {
    return this.run(this.effectClient.updateTaskType(workspaceId, typeId, input))
  }

  setDefaultTaskType(workspaceId: string, typeId: string): Promise<TaskType> {
    return this.run(this.effectClient.setDefaultTaskType(workspaceId, typeId))
  }

  removeTaskType(workspaceId: string, typeId: string, input: TaskTypeRemoval): Promise<TaskTypeList> {
    return this.run(this.effectClient.removeTaskType(workspaceId, typeId, input))
  }

  listLabels(workspaceId: string): Promise<LabelList> {
    return this.run(this.effectClient.listLabels(workspaceId))
  }

  createLabel(workspaceId: string, input: LabelCreate): Promise<Label> {
    return this.run(this.effectClient.createLabel(workspaceId, input))
  }

  updateLabel(workspaceId: string, labelId: string, input: LabelUpdate): Promise<Label> {
    return this.run(this.effectClient.updateLabel(workspaceId, labelId, input))
  }

  deleteLabel(workspaceId: string, labelId: string): Promise<LabelList> {
    return this.run(this.effectClient.deleteLabel(workspaceId, labelId))
  }

  planTeamTask(workspaceId: string, taskId: string, input: TeamTaskPlan): Promise<TeamTask> {
    return this.run(this.effectClient.planTeamTask(workspaceId, taskId, input))
  }

  listMissions(workspaceId: string): Promise<ProjectList> {
    return this.run(this.effectClient.listMissions(workspaceId))
  }

  createMission(workspaceId: string, input: ProjectCreate): Promise<Project> {
    return this.run(this.effectClient.createMission(workspaceId, input))
  }

  getMission(workspaceId: string, missionId: string): Promise<ProjectDetail> {
    return this.run(this.effectClient.getMission(workspaceId, missionId))
  }

  updateMission(workspaceId: string, missionId: string, input: ProjectEdit): Promise<Project> {
    return this.run(this.effectClient.updateMission(workspaceId, missionId, input))
  }

  ensureMissionGate(workspaceId: string, missionId: string, input: MissionGateEnsure): Promise<TeamTask> {
    return this.run(this.effectClient.ensureMissionGate(workspaceId, missionId, input))
  }

  deleteMission(workspaceId: string, missionId: string): Promise<ProjectList> {
    return this.run(this.effectClient.deleteMission(workspaceId, missionId))
  }

  getMissionProgress(workspaceId: string, missionId: string): Promise<ProjectProgress> {
    return this.run(this.effectClient.getMissionProgress(workspaceId, missionId))
  }

  releaseMission(
    workspaceId: string,
    missionId: string,
    input: ProjectReleaseRequest = {}
  ): Promise<ProjectReleaseResult> {
    return this.run(this.effectClient.releaseMission(workspaceId, missionId, input))
  }

  listMissionTasks(workspaceId: string, missionId: string): Promise<ProjectTaskList> {
    return this.run(this.effectClient.listMissionTasks(workspaceId, missionId))
  }

  listMissionUpdates(workspaceId: string, missionId: string): Promise<ProjectUpdateList> {
    return this.run(this.effectClient.listMissionUpdates(workspaceId, missionId))
  }

  postMissionUpdate(workspaceId: string, missionId: string, input: ProjectUpdatePost): Promise<ProjectUpdate> {
    return this.run(this.effectClient.postMissionUpdate(workspaceId, missionId, input))
  }

  getMissionAutoPost(workspaceId: string, missionId: string): Promise<MissionAutoPost> {
    return this.run(this.effectClient.getMissionAutoPost(workspaceId, missionId))
  }

  setMissionAutoPost(workspaceId: string, missionId: string, input: MissionAutoPostSet): Promise<MissionAutoPost> {
    return this.run(this.effectClient.setMissionAutoPost(workspaceId, missionId, input))
  }

  getMissionDeliveryGrant(workspaceId: string, missionId: string): Promise<MissionDeliveryGrant> {
    return this.run(this.effectClient.getMissionDeliveryGrant(workspaceId, missionId))
  }

  setMissionDeliveryGrant(
    workspaceId: string,
    missionId: string,
    input: MissionDeliveryGrantSet
  ): Promise<MissionDeliveryGrant> {
    return this.run(this.effectClient.setMissionDeliveryGrant(workspaceId, missionId, input))
  }

  revokeMissionDeliveryGrant(
    workspaceId: string,
    missionId: string,
    input?: PersonsDecision
  ): Promise<MissionDeliveryGrant> {
    return this.run(this.effectClient.revokeMissionDeliveryGrant(workspaceId, missionId, input))
  }

  listMissionDeliveryGrantActs(
    workspaceId: string,
    missionId: string,
    options: MissionDeliveryGrantActsOptions = {}
  ): Promise<MissionDeliveryGrantActList> {
    return this.run(this.effectClient.listMissionDeliveryGrantActs(workspaceId, missionId, options))
  }

  listMissionDrafts(workspaceId: string, missionId: string): Promise<ProjectUpdateDraftList> {
    return this.run(this.effectClient.listMissionDrafts(workspaceId, missionId))
  }

  getMissionDraftDecision(workspaceId: string, missionId: string, draftId: string): Promise<ProposalDecisionView> {
    return this.run(this.effectClient.getMissionDraftDecision(workspaceId, missionId, draftId))
  }

  postMissionDraft(
    workspaceId: string,
    missionId: string,
    draftId: string,
    input: ProjectUpdatePost
  ): Promise<ProjectUpdate> {
    return this.run(this.effectClient.postMissionDraft(workspaceId, missionId, draftId, input))
  }

  discardMissionDraft(workspaceId: string, missionId: string, draftId: string): Promise<ProjectUpdateDraftList> {
    return this.run(this.effectClient.discardMissionDraft(workspaceId, missionId, draftId))
  }

  createMilestone(workspaceId: string, missionId: string, input: MilestoneCreate): Promise<Project> {
    return this.run(this.effectClient.createMilestone(workspaceId, missionId, input))
  }

  updateMilestone(
    workspaceId: string,
    missionId: string,
    milestoneId: string,
    input: MilestoneUpdate
  ): Promise<Project> {
    return this.run(this.effectClient.updateMilestone(workspaceId, missionId, milestoneId, input))
  }

  reorderMilestones(workspaceId: string, missionId: string, input: MilestoneOrder): Promise<Project> {
    return this.run(this.effectClient.reorderMilestones(workspaceId, missionId, input))
  }

  deleteMilestone(workspaceId: string, missionId: string, milestoneId: string): Promise<Project> {
    return this.run(this.effectClient.deleteMilestone(workspaceId, missionId, milestoneId))
  }

  listVisions(workspaceId: string): Promise<VisionList> {
    return this.run(this.effectClient.listVisions(workspaceId))
  }

  createVision(workspaceId: string, input: VisionCreate): Promise<Vision> {
    return this.run(this.effectClient.createVision(workspaceId, input))
  }

  getVision(workspaceId: string, visionId: string): Promise<Vision> {
    return this.run(this.effectClient.getVision(workspaceId, visionId))
  }

  updateVision(workspaceId: string, visionId: string, input: VisionUpdate): Promise<Vision> {
    return this.run(this.effectClient.updateVision(workspaceId, visionId, input))
  }

  deleteVision(workspaceId: string, visionId: string): Promise<VisionList> {
    return this.run(this.effectClient.deleteVision(workspaceId, visionId))
  }

  linkVisionMission(workspaceId: string, visionId: string, missionId: string): Promise<Vision> {
    return this.run(this.effectClient.linkVisionMission(workspaceId, visionId, missionId))
  }

  unlinkVisionMission(workspaceId: string, visionId: string, missionId: string): Promise<Vision> {
    return this.run(this.effectClient.unlinkVisionMission(workspaceId, visionId, missionId))
  }

  showVisionPm(workspaceId: string, visionId: string, options: PmShowOptions = {}): Promise<PmShow> {
    return this.run(this.effectClient.showVisionPm(workspaceId, visionId, options))
  }

  showMissionPm(workspaceId: string, missionId: string, options: PmShowOptions = {}): Promise<PmShow> {
    return this.run(this.effectClient.showMissionPm(workspaceId, missionId, options))
  }

  listMissionActivity(workspaceId: string, missionId: string, options: PageOptions = {}): Promise<MissionActivity> {
    return this.run(this.effectClient.listMissionActivity(workspaceId, missionId, options))
  }

  startVisionPm(workspaceId: string, visionId: string, input: PmStart = {}): Promise<PmRunStarted> {
    return this.run(this.effectClient.startVisionPm(workspaceId, visionId, input))
  }

  requestVisionPmProposals(
    workspaceId: string,
    visionId: string,
    input?: PersonsDecision
  ): Promise<ProposalsRequested> {
    return this.run(this.effectClient.requestVisionPmProposals(workspaceId, visionId, input))
  }

  stopVisionPm(workspaceId: string, visionId: string, input?: PersonsDecision): Promise<PmRunStarted> {
    return this.run(this.effectClient.stopVisionPm(workspaceId, visionId, input))
  }

  startMissionPm(workspaceId: string, missionId: string, input: PmStart = {}): Promise<PmRunStarted> {
    return this.run(this.effectClient.startMissionPm(workspaceId, missionId, input))
  }

  stopMissionPm(workspaceId: string, missionId: string, input?: PersonsDecision): Promise<PmRunStarted> {
    return this.run(this.effectClient.stopMissionPm(workspaceId, missionId, input))
  }

  addMissionMember(workspaceId: string, missionId: string, input: { readonly userId: string }): Promise<Project> {
    return this.run(this.effectClient.addMissionMember(workspaceId, missionId, input))
  }

  removeMissionMember(workspaceId: string, missionId: string, userId: string): Promise<Project> {
    return this.run(this.effectClient.removeMissionMember(workspaceId, missionId, userId))
  }

  addVisionMember(workspaceId: string, visionId: string, input: { readonly userId: string }): Promise<Vision> {
    return this.run(this.effectClient.addVisionMember(workspaceId, visionId, input))
  }

  removeVisionMember(workspaceId: string, visionId: string, userId: string): Promise<Vision> {
    return this.run(this.effectClient.removeVisionMember(workspaceId, visionId, userId))
  }

  listVisionMeasures(workspaceId: string, visionId: string): Promise<MeasureList> {
    return this.run(this.effectClient.listVisionMeasures(workspaceId, visionId))
  }

  addVisionMeasure(workspaceId: string, visionId: string, input: MeasureAdd): Promise<Measure> {
    return this.run(this.effectClient.addVisionMeasure(workspaceId, visionId, input))
  }

  updateVisionMeasure(
    workspaceId: string,
    visionId: string,
    measureId: string,
    input: MeasureUpdate
  ): Promise<Measure> {
    return this.run(this.effectClient.updateVisionMeasure(workspaceId, visionId, measureId, input))
  }

  deleteVisionMeasure(
    workspaceId: string,
    visionId: string,
    measureId: string,
    input?: PersonsDecision
  ): Promise<MeasureList> {
    return this.run(this.effectClient.deleteVisionMeasure(workspaceId, visionId, measureId, input))
  }

  recordVisionMeasure(
    workspaceId: string,
    visionId: string,
    measureId: string,
    input: MeasureRecord
  ): Promise<MeasureRecording> {
    return this.run(this.effectClient.recordVisionMeasure(workspaceId, visionId, measureId, input))
  }

  reorderTeamTask(workspaceId: string, taskId: string, input: TeamTaskReorder): Promise<TeamTask> {
    return this.run(this.effectClient.reorderTeamTask(workspaceId, taskId, input))
  }

  searchTeamTasks(workspaceId: string, query: string): Promise<TeamTaskSearchResults> {
    return this.run(this.effectClient.searchTeamTasks(workspaceId, query))
  }

  setTeamTaskParent(workspaceId: string, taskId: string, input: TeamTaskParentChange): Promise<TeamTask> {
    return this.run(this.effectClient.setTeamTaskParent(workspaceId, taskId, input))
  }

  listTeamTaskSubTasks(workspaceId: string, taskId: string): Promise<TeamTaskSubTasks> {
    return this.run(this.effectClient.listTeamTaskSubTasks(workspaceId, taskId))
  }

  listTeamTaskRelations(workspaceId: string, taskId: string): Promise<TeamTaskRelations> {
    return this.run(this.effectClient.listTeamTaskRelations(workspaceId, taskId))
  }

  addTeamTaskRelation(workspaceId: string, taskId: string, input: TeamTaskRelationAdd): Promise<TeamTaskRelations> {
    return this.run(this.effectClient.addTeamTaskRelation(workspaceId, taskId, input))
  }

  removeTeamTaskRelation(workspaceId: string, taskId: string, relationId: string): Promise<TeamTaskRelations> {
    return this.run(this.effectClient.removeTeamTaskRelation(workspaceId, taskId, relationId))
  }

  listTaskRelationSuggestions(
    workspaceId: string,
    taskId: string,
    options?: { readonly limit?: number }
  ): Promise<RelationSuggestionList> {
    return this.run(this.effectClient.listTaskRelationSuggestions(workspaceId, taskId, options))
  }

  acceptTaskRelationSuggestion(
    workspaceId: string,
    taskId: string,
    candidateTaskId: string,
    input: RelationSuggestionAcceptInput
  ): Promise<RelationSuggestionAcceptResult> {
    return this.run(this.effectClient.acceptTaskRelationSuggestion(workspaceId, taskId, candidateTaskId, input))
  }

  dismissTaskRelationSuggestion(
    workspaceId: string,
    taskId: string,
    candidateTaskId: string,
    input?: RelationSuggestionDismissInput
  ): Promise<RelationSuggestionRecord> {
    return this.run(this.effectClient.dismissTaskRelationSuggestion(workspaceId, taskId, candidateTaskId, input))
  }

  setTeamTriage(workspaceId: string, teamId: string, enabled: boolean): Promise<TeamDetail> {
    return this.run(this.effectClient.setTeamTriage(workspaceId, teamId, enabled))
  }

  setTeamTriageRotation(workspaceId: string, teamId: string, memberIds: readonly string[]): Promise<TeamDetail> {
    return this.run(this.effectClient.setTeamTriageRotation(workspaceId, teamId, memberIds))
  }

  listTriageRules(workspaceId: string, teamId: string): Promise<TriageRuleList> {
    return this.run(this.effectClient.listTriageRules(workspaceId, teamId))
  }

  createTriageRule(workspaceId: string, teamId: string, rule: TriageRuleDraft): Promise<TriageRule> {
    return this.run(this.effectClient.createTriageRule(workspaceId, teamId, rule))
  }

  updateTriageRule(workspaceId: string, teamId: string, ruleId: string, rule: TriageRuleDraft): Promise<TriageRule> {
    return this.run(this.effectClient.updateTriageRule(workspaceId, teamId, ruleId, rule))
  }

  setTriageRuleEnabled(workspaceId: string, teamId: string, ruleId: string, enabled: boolean): Promise<TriageRule> {
    return this.run(this.effectClient.setTriageRuleEnabled(workspaceId, teamId, ruleId, enabled))
  }

  reorderTriageRules(workspaceId: string, teamId: string, ruleIds: readonly string[]): Promise<TriageRuleList> {
    return this.run(this.effectClient.reorderTriageRules(workspaceId, teamId, ruleIds))
  }

  deleteTriageRule(workspaceId: string, teamId: string, ruleId: string): Promise<TriageRuleList> {
    return this.run(this.effectClient.deleteTriageRule(workspaceId, teamId, ruleId))
  }

  getTeamTaskBoard(workspaceId: string, teamId: string, options: TeamTaskQueryOptions = {}): Promise<TeamTaskBoard> {
    return this.run(this.effectClient.getTeamTaskBoard(workspaceId, teamId, options))
  }

  listSavedViews(workspaceId: string): Promise<SavedViewList> {
    return this.run(this.effectClient.listSavedViews(workspaceId))
  }

  createSavedView(workspaceId: string, input: SavedViewCreate): Promise<SavedView> {
    return this.run(this.effectClient.createSavedView(workspaceId, input))
  }

  getSavedView(workspaceId: string, viewId: string): Promise<SavedView> {
    return this.run(this.effectClient.getSavedView(workspaceId, viewId))
  }

  updateSavedView(workspaceId: string, viewId: string, input: SavedViewUpdate): Promise<SavedView> {
    return this.run(this.effectClient.updateSavedView(workspaceId, viewId, input))
  }

  starSavedView(workspaceId: string, viewId: string, starred: boolean): Promise<SavedView> {
    return this.run(this.effectClient.starSavedView(workspaceId, viewId, starred))
  }

  deleteSavedView(workspaceId: string, viewId: string): Promise<SavedViewList> {
    return this.run(this.effectClient.deleteSavedView(workspaceId, viewId))
  }

  runSavedView(workspaceId: string, viewId: string, options: SavedViewRunOptions = {}): Promise<TeamTaskPage> {
    return this.run(this.effectClient.runSavedView(workspaceId, viewId, options))
  }

  listTriage(workspaceId: string, options: TriageListOptions = {}): Promise<TriageList> {
    return this.run(this.effectClient.listTriage(workspaceId, options))
  }

  acceptTriageTask(workspaceId: string, taskId: string, input: TriageAccept = {}): Promise<TeamTask> {
    return this.run(this.effectClient.acceptTriageTask(workspaceId, taskId, input))
  }

  declineTriageTask(workspaceId: string, taskId: string, input: TriageDecline = {}): Promise<TeamTask> {
    return this.run(this.effectClient.declineTriageTask(workspaceId, taskId, input))
  }

  snoozeTriageTask(workspaceId: string, taskId: string, input: TriageSnooze): Promise<TeamTask> {
    return this.run(this.effectClient.snoozeTriageTask(workspaceId, taskId, input))
  }

  unsnoozeTriageTask(workspaceId: string, taskId: string): Promise<TeamTask> {
    return this.run(this.effectClient.unsnoozeTriageTask(workspaceId, taskId))
  }

  markTeamTaskDuplicate(workspaceId: string, taskId: string, input: TeamTaskDuplicateMark): Promise<TeamTask> {
    return this.run(this.effectClient.markTeamTaskDuplicate(workspaceId, taskId, input))
  }

  previewTeamTaskMove(workspaceId: string, taskId: string, input: TeamTaskTeamMove): Promise<TeamTaskMovePreview> {
    return this.run(this.effectClient.previewTeamTaskMove(workspaceId, taskId, input))
  }

  moveTeamTask(workspaceId: string, taskId: string, input: TeamTaskTeamMove): Promise<TeamTask> {
    return this.run(this.effectClient.moveTeamTask(workspaceId, taskId, input))
  }

  batchTeamTasks(workspaceId: string, input: TeamTaskBatch): Promise<{ readonly items: readonly TeamTask[] }> {
    return this.run(this.effectClient.batchTeamTasks(workspaceId, input))
  }

  getTeamTaskHistory(workspaceId: string, taskId: string): Promise<TeamTaskHistory> {
    return this.run(this.effectClient.getTeamTaskHistory(workspaceId, taskId))
  }

  reactToTaskThreadEntry(
    workspaceId: string,
    taskId: string,
    entryId: string,
    input: TaskThreadReactionSet
  ): Promise<TaskThreadEntry> {
    return this.run(this.effectClient.reactToTaskThreadEntry(workspaceId, taskId, entryId, input))
  }

  listMyAssignedTasks(workspaceId: string, options?: MyTaskListOptions): Promise<MyTaskList> {
    return this.run(this.effectClient.listMyAssignedTasks(workspaceId, options))
  }

  listMyCreatedTasks(workspaceId: string, options?: MyTaskListOptions): Promise<MyTaskList> {
    return this.run(this.effectClient.listMyCreatedTasks(workspaceId, options))
  }

  listMySubscribedTasks(workspaceId: string, options?: MyTaskListOptions): Promise<MyTaskList> {
    return this.run(this.effectClient.listMySubscribedTasks(workspaceId, options))
  }

  listSecrets(workspaceId: string, options: SecretScopeOptions = {}): Promise<SecretList> {
    return this.run(this.effectClient.listSecrets(workspaceId, options))
  }

  setSecret(workspaceId: string, name: string, input: SecretSet): Promise<SecretSummary> {
    return this.run(this.effectClient.setSecret(workspaceId, name, input))
  }

  listNetworkHosts(workspaceId: string, options: NetworkHostListOptions = {}): Promise<NetworkHostList> {
    return this.run(this.effectClient.listNetworkHosts(workspaceId, options))
  }

  addNetworkHost(workspaceId: string, host: string, scope: NetworkHostScopeOptions): Promise<NetworkHostSummary> {
    return this.run(this.effectClient.addNetworkHost(workspaceId, host, scope))
  }

  removeNetworkHost(
    workspaceId: string,
    host: string,
    scope: NetworkHostScopeOptions
  ): Promise<{ readonly removed: string }> {
    return this.run(this.effectClient.removeNetworkHost(workspaceId, host, scope))
  }

  listPolicies(workspaceId: string, scope: PolicyScope): Promise<PolicyBlockList> {
    return this.run(this.effectClient.listPolicies(workspaceId, scope))
  }

  blockPolicy(workspaceId: string, policy: PolicyName, scope: PolicyScope): Promise<PolicyBlockSummary> {
    return this.run(this.effectClient.blockPolicy(workspaceId, policy, scope))
  }

  unblockPolicy(
    workspaceId: string,
    policy: PolicyName,
    scope: PolicyScope
  ): Promise<{ readonly unblocked: PolicyName }> {
    return this.run(this.effectClient.unblockPolicy(workspaceId, policy, scope))
  }

  listRegistryConnections(workspaceId: string, options: SecretScopeOptions = {}): Promise<RegistryConnectionList> {
    return this.run(this.effectClient.listRegistryConnections(workspaceId, options))
  }

  addRegistryConnection(
    workspaceId: string,
    name: string,
    input: RegistryConnectionAdd
  ): Promise<RegistryConnectionSummary> {
    return this.run(this.effectClient.addRegistryConnection(workspaceId, name, input))
  }

  removeRegistryConnection(
    workspaceId: string,
    name: string,
    options: SecretScopeOptions = {}
  ): Promise<{ readonly removed: string }> {
    return this.run(this.effectClient.removeRegistryConnection(workspaceId, name, options))
  }

  listClaims(workspaceId: string): Promise<ResourceClaimList> {
    return this.run(this.effectClient.listClaims(workspaceId))
  }

  releaseClaim(workspaceId: string, resource: string, input: ClaimRelease): Promise<{ readonly released: string }> {
    return this.run(this.effectClient.releaseClaim(workspaceId, resource, input))
  }

  holdClaim(workspaceId: string, resource: string, input: ClaimHoldInput): Promise<{ readonly held: string }> {
    return this.run(this.effectClient.holdClaim(workspaceId, resource, input))
  }

  mergeThroughChangeRequest(changeRequestId: string): Promise<MergeThrough> {
    return this.run(this.effectClient.mergeThroughChangeRequest(changeRequestId))
  }

  deleteSecret(
    workspaceId: string,
    name: string,
    options: SecretRefOptions = {}
  ): Promise<{ readonly removed: string }> {
    return this.run(this.effectClient.deleteSecret(workspaceId, name, options))
  }

  uploadKitBundle(workspaceId: string, digest: string, input: KitBundleUpload): Promise<{ readonly digest: string }> {
    return this.run(this.effectClient.uploadKitBundle(workspaceId, digest, input))
  }

  planKit(workspaceId: string, input: KitPlanRequest): Promise<KitPlanResult> {
    return this.run(this.effectClient.planKit(workspaceId, input))
  }

  deployKit(workspaceId: string, input: KitDeployRequest): Promise<KitVersionSummary> {
    return this.run(this.effectClient.deployKit(workspaceId, input))
  }

  createDevKit(workspaceId: string, input: KitDevRequest): Promise<KitDevVersion> {
    return this.run(this.effectClient.createDevKit(workspaceId, input))
  }

  listKits(workspaceId: string, options: KitScopeOptions = {}): Promise<KitList> {
    return this.run(this.effectClient.listKits(workspaceId, options))
  }

  getKit(workspaceId: string, name: string, options: KitScopeOptions = {}): Promise<KitDetail> {
    return this.run(this.effectClient.getKit(workspaceId, name, options))
  }

  removeKit(workspaceId: string, name: string, options: KitScopeOptions = {}): Promise<{ readonly removed: string }> {
    return this.run(this.effectClient.removeKit(workspaceId, name, options))
  }

  listKitInstalls(workspaceId: string, options: KitOwnerOptions = {}): Promise<KitInstallList> {
    return this.run(this.effectClient.listKitInstalls(workspaceId, options))
  }

  previewKitInstall(
    workspaceId: string,
    query: { readonly name: string; readonly version?: string }
  ): Promise<KitPreview> {
    return this.run(this.effectClient.previewKitInstall(workspaceId, query))
  }

  addKitInstall(workspaceId: string, input: KitAddRequest): Promise<KitInstall> {
    return this.run(this.effectClient.addKitInstall(workspaceId, input))
  }

  pinKitInstall(
    workspaceId: string,
    name: string,
    input: { readonly version: string },
    options: KitOwnerOptions = {}
  ): Promise<KitInstall> {
    return this.run(this.effectClient.pinKitInstall(workspaceId, name, input, options))
  }

  unpinKitInstall(workspaceId: string, name: string, options: KitOwnerOptions = {}): Promise<KitInstall> {
    return this.run(this.effectClient.unpinKitInstall(workspaceId, name, options))
  }

  removeKitInstall(
    workspaceId: string,
    name: string,
    options: KitOwnerOptions = {}
  ): Promise<{ readonly removed: string }> {
    return this.run(this.effectClient.removeKitInstall(workspaceId, name, options))
  }

  listOwnerKits(workspaceId: string, options: { readonly teamId?: string } = {}): Promise<OwnerKits> {
    return this.run(this.effectClient.listOwnerKits(workspaceId, options))
  }

  getKitChain(workspaceId: string): Promise<KitChain> {
    return this.run(this.effectClient.getKitChain(workspaceId))
  }

  getKitSetup(workspaceId: string, digest: string): Promise<KitSetupDownload> {
    return this.run(this.effectClient.getKitSetup(workspaceId, digest))
  }

  listDeployBindings(workspaceId: string): Promise<DeployBindingList> {
    return this.run(this.effectClient.listDeployBindings(workspaceId))
  }

  createDeployBinding(workspaceId: string, input: DeployBindingCreate): Promise<DeployBinding> {
    return this.run(this.effectClient.createDeployBinding(workspaceId, input))
  }

  deleteDeployBinding(workspaceId: string, bindingId: string): Promise<{ readonly removed: string }> {
    return this.run(this.effectClient.deleteDeployBinding(workspaceId, bindingId))
  }

  listRepoBindings(workspaceId: string): Promise<RepoBindingList> {
    return this.run(this.effectClient.listRepoBindings(workspaceId))
  }

  createRepoBinding(workspaceId: string, input: RepoBindingCreate): Promise<RepoBinding> {
    return this.run(this.effectClient.createRepoBinding(workspaceId, input))
  }

  /** Whether the repository resolves checks at its default target branch; `none` is when Kitman offers to onboard it. */
  getRepositoryReadiness(workspaceId: string, repoBindingId: string): Promise<RepositoryReadiness> {
    return this.run(this.effectClient.getRepositoryReadiness(workspaceId, repoBindingId))
  }

  removeRepoBinding(workspaceId: string, repoBindingId: string): Promise<RepoBinding> {
    return this.run(this.effectClient.removeRepoBinding(workspaceId, repoBindingId))
  }

  listRepoTokens(workspaceId: string, repoBindingId: string): Promise<RepoTokenList> {
    return this.run(this.effectClient.listRepoTokens(workspaceId, repoBindingId))
  }

  setRepoToken(
    workspaceId: string,
    repoBindingId: string,
    purpose: RepoTokenPurpose,
    input: RepoTokenSet
  ): Promise<RepoTokenSummary> {
    return this.run(this.effectClient.setRepoToken(workspaceId, repoBindingId, purpose, input))
  }

  removeRepoToken(
    workspaceId: string,
    repoBindingId: string,
    purpose: RepoTokenPurpose
  ): Promise<{ readonly removed: RepoTokenPurpose }> {
    return this.run(this.effectClient.removeRepoToken(workspaceId, repoBindingId, purpose))
  }

  moveRepoBinding(workspaceId: string, repoBindingId: string, input: OwnerChange): Promise<OwnerMoved> {
    return this.run(this.effectClient.moveRepoBinding(workspaceId, repoBindingId, input))
  }

  moveMemory(workspaceId: string, memoryId: string, input: OwnerChange): Promise<OwnerMoved> {
    return this.run(this.effectClient.moveMemory(workspaceId, memoryId, input))
  }

  moveDecision(workspaceId: string, decisionId: string, input: OwnerChange): Promise<OwnerMoved> {
    return this.run(this.effectClient.moveDecision(workspaceId, decisionId, input))
  }

  moveSecret(
    workspaceId: string,
    name: string,
    input: OwnerChange,
    options: SecretRefOptions = {}
  ): Promise<OwnerMoved> {
    return this.run(this.effectClient.moveSecret(workspaceId, name, input, options))
  }

  getTeamDeliverySettings(teamId: string): Promise<TeamDeliverySettings> {
    return this.run(this.effectClient.getTeamDeliverySettings(teamId))
  }

  updateTeamDeliverySettings(teamId: string, input: TeamDeliverySettingsUpdate): Promise<TeamDeliverySettings> {
    return this.run(this.effectClient.updateTeamDeliverySettings(teamId, input))
  }

  listChangeRequests(teamId: string, options: ChangeRequestListOptions = {}): Promise<ChangeRequestList> {
    return this.run(this.effectClient.listChangeRequests(teamId, options))
  }

  createChangeRequest(teamId: string, input: ChangeRequestCreateInput): Promise<ChangeRequest> {
    return this.run(this.effectClient.createChangeRequest(teamId, input))
  }

  listReleases(workspaceId: string, options: ReleaseListOptions = {}): Promise<ReleaseList> {
    return this.run(this.effectClient.listReleases(workspaceId, options))
  }

  listReleaseStatuses(workspaceId: string): Promise<RepositoryReleaseStatusList> {
    return this.run(this.effectClient.listReleaseStatuses(workspaceId))
  }

  getRelease(workspaceId: string, releaseId: string): Promise<ReleaseDetail> {
    return this.run(this.effectClient.getRelease(workspaceId, releaseId))
  }

  compareReleases(workspaceId: string, releaseId: string, sinceId: string): Promise<ReleaseComparison> {
    return this.run(this.effectClient.compareReleases(workspaceId, releaseId, sinceId))
  }

  listUnreleased(workspaceId: string, repoBindingId: string): Promise<UnreleasedBranches> {
    return this.run(this.effectClient.listUnreleased(workspaceId, repoBindingId))
  }

  listDeploys(workspaceId: string, options: DeployListOptions = {}): Promise<DeployList> {
    return this.run(this.effectClient.listDeploys(workspaceId, options))
  }

  getDeployTargets(workspaceId: string, repoBindingId: string): Promise<DeployTargets> {
    return this.run(this.effectClient.getDeployTargets(workspaceId, repoBindingId))
  }

  getDeployTargetsView(workspaceId: string, repoBindingId: string): Promise<DeployTargetsView> {
    return this.run(this.effectClient.getDeployTargetsView(workspaceId, repoBindingId))
  }

  getRepoReleaseCommand(workspaceId: string, repoBindingId: string): Promise<RepoReleaseCommand> {
    return this.run(this.effectClient.getRepoReleaseCommand(workspaceId, repoBindingId))
  }

  setDeployTargets(workspaceId: string, repoBindingId: string, targets: readonly string[]): Promise<DeployTargets> {
    return this.run(this.effectClient.setDeployTargets(workspaceId, repoBindingId, targets))
  }

  setDeployTargetRunners(
    workspaceId: string,
    repoBindingId: string,
    target: string,
    runners: readonly string[]
  ): Promise<DeployTargets> {
    return this.run(this.effectClient.setDeployTargetRunners(workspaceId, repoBindingId, target, runners))
  }

  getChangeRequest(changeRequestId: string): Promise<ChangeRequest> {
    return this.run(this.effectClient.getChangeRequest(changeRequestId))
  }

  updateChangeRequest(changeRequestId: string, input: ChangeRequestUpdateInput): Promise<ChangeRequest> {
    return this.run(this.effectClient.updateChangeRequest(changeRequestId, input))
  }

  getChangeRequestReadiness(changeRequestId: string): Promise<ChangeRequestReadiness> {
    return this.run(this.effectClient.getChangeRequestReadiness(changeRequestId))
  }

  refreshChangeRequest(changeRequestId: string): Promise<ChangeRequest> {
    return this.run(this.effectClient.refreshChangeRequest(changeRequestId))
  }

  recordChangeRequestReview(changeRequestId: string, input: ChangeRequestReviewInput): Promise<ChangeRequestReview> {
    return this.run(this.effectClient.recordChangeRequestReview(changeRequestId, input))
  }

  submitChangeRequestReview(
    changeRequestId: string,
    input: ChangeRequestReviewSubmission
  ): Promise<ChangeRequestReviewSubmitted> {
    return this.run(this.effectClient.submitChangeRequestReview(changeRequestId, input))
  }

  listChangeRequestReviewComments(changeRequestId: string): Promise<ChangeRequestReviewCommentList> {
    return this.run(this.effectClient.listChangeRequestReviewComments(changeRequestId))
  }

  resolveChangeRequestReviewComment(
    changeRequestId: string,
    commentId: string,
    input: ReviewCommentResolve
  ): Promise<ChangeRequestReviewComment> {
    return this.run(this.effectClient.resolveChangeRequestReviewComment(changeRequestId, commentId, input))
  }

  redeliverChangeRequestReview(
    changeRequestId: string,
    reviewId: string,
    input?: ReviewDeliveryRetry
  ): Promise<ChangeRequestReviewSubmitted> {
    return this.run(this.effectClient.redeliverChangeRequestReview(changeRequestId, reviewId, input))
  }

  reportPipelineResult(changeRequestId: string, input: PipelineResultInput): Promise<{ readonly eventId: string }> {
    return this.run(this.effectClient.reportPipelineResult(changeRequestId, input))
  }

  listProposals(teamId: string, options: ProposalListOptions = {}): Promise<ProposalList> {
    return this.run(this.effectClient.listProposals(teamId, options))
  }

  listWorkspaceProposals(workspaceId: string, options: ProposalListOptions = {}): Promise<ProposalList> {
    return this.run(this.effectClient.listWorkspaceProposals(workspaceId, options))
  }

  getProposal(proposalId: string, options: ProposalGetOptions = {}): Promise<ProposalDetail> {
    return this.run(this.effectClient.getProposal(proposalId, options))
  }

  applyProposal(proposalId: string, input: ProposalApplicationInput): Promise<ProposalApplicationResult> {
    return this.run(this.effectClient.applyProposal(proposalId, input))
  }

  revertProposal(proposalId: string, input: ProposalApplicationInput): Promise<ProposalApplicationResult> {
    return this.run(this.effectClient.revertProposal(proposalId, input))
  }

  listMissionProposals(visionId: string): Promise<MissionProposalList> {
    return this.run(this.effectClient.listMissionProposals(visionId))
  }

  proposeMission(visionId: string, input: MissionProposalDiff): Promise<Proposal> {
    return this.run(this.effectClient.proposeMission(visionId, input))
  }

  reviseMissionProposal(visionId: string, proposalId: string, input: MissionProposalDiff): Promise<ProposalRevision> {
    return this.run(this.effectClient.reviseMissionProposal(visionId, proposalId, input))
  }

  approveProposal(proposalId: string, input: ProposalApproval = {}): Promise<Proposal> {
    return this.run(this.effectClient.approveProposal(proposalId, input))
  }

  rejectProposal(proposalId: string, input: ProposalApplicationInput): Promise<ProposalApplicationResult> {
    return this.run(this.effectClient.rejectProposal(proposalId, input))
  }

  getProposalDecision(proposalId: string): Promise<ProposalDecisionView> {
    return this.run(this.effectClient.getProposalDecision(proposalId))
  }

  decideProposal(proposalId: string, input: ProposalDecisionInput): Promise<ProposalDecisionResult> {
    return this.run(this.effectClient.decideProposal(proposalId, input))
  }

  listProposalMessages(proposalId: string, options: ProposalMessagesOptions = {}): Promise<ProposalMessagePage> {
    return this.run(this.effectClient.listProposalMessages(proposalId, options))
  }

  replyOnProposal(proposalId: string, input: ProposalReplyCreate): Promise<ProposalMessage> {
    return this.run(this.effectClient.replyOnProposal(proposalId, input))
  }

  listDecisions(
    scopeType: 'workspace' | 'team' | 'mission' | 'vision',
    scopeId: string,
    options: DecisionListOptions = {}
  ): Promise<DecisionList> {
    return this.run(this.effectClient.listDecisions(scopeType, scopeId, options))
  }

  getDecision(decisionId: string): Promise<Decision> {
    return this.run(this.effectClient.getDecision(decisionId))
  }

  overturnDecision(decisionId: string): Promise<Question> {
    return this.run(this.effectClient.overturnDecision(decisionId))
  }

  getRun(runId: string): Promise<ProjectedRun> {
    return this.run(this.effectClient.getRun(runId))
  }

  listStepAttempts(runId: string): Promise<{ readonly items: readonly StepAttempt[] }> {
    return this.run(this.effectClient.listStepAttempts(runId))
  }

  explainChoice(attemptId: string): Promise<ChoiceExplainResponse> {
    return this.run(this.effectClient.explainChoice(attemptId))
  }

  pauseRun(runId: string): Promise<Run> {
    return this.run(this.effectClient.pauseRun(runId))
  }

  resumeRun(runId: string, input?: RunResumeInput): Promise<Run> {
    return this.run(this.effectClient.resumeRun(runId, input))
  }

  recoverRun(runId: string, input: RunRecoverInput): Promise<RunRecovery> {
    return this.run(this.effectClient.recoverRun(runId, input))
  }

  openRunConversation(runId: string): Promise<RunConversation> {
    return this.run(this.effectClient.openRunConversation(runId))
  }

  authorizeRunPorts(runId: string, input: RunPortsInput): Promise<RunPortsResult> {
    return this.run(this.effectClient.authorizeRunPorts(runId, input))
  }

  openRunTerminal(runId: string, input: RunTerminalOpenInput): Promise<RunTerminalOpenResult> {
    return this.run(this.effectClient.openRunTerminal(runId, input))
  }

  claimRunConversation(runId: string, input: RunConversationClaimInput): Promise<RunConversationLease> {
    return this.run(this.effectClient.claimRunConversation(runId, input))
  }

  renewRunConversation(input: RunConversationLeaseInput): Promise<RunConversationLease> {
    return this.run(this.effectClient.renewRunConversation(input))
  }

  completeRunConversation(input: RunConversationCompleteInput): Promise<RunConversationSettled> {
    return this.run(this.effectClient.completeRunConversation(input))
  }

  endRunConversation(runId: string, input: RunConversationEndInput): Promise<RunConversationSettled> {
    return this.run(this.effectClient.endRunConversation(runId, input))
  }

  steerRun(runId: string, input: RunSteerInput): Promise<RunSteerSent> {
    return this.run(this.effectClient.steerRun(runId, input))
  }

  closeRun(runId: string, input: RunCloseInput): Promise<Run> {
    return this.run(this.effectClient.closeRun(runId, input))
  }

  runIntent(runId: string): Promise<RunIntent> {
    return this.run(this.effectClient.runIntent(runId))
  }

  amendRunIntent(runId: string, amendment: RunIntentAmend): Promise<RunIntent> {
    return this.run(this.effectClient.amendRunIntent(runId, amendment))
  }

  runDrift(runId: string): Promise<RunDrift> {
    return this.run(this.effectClient.runDrift(runId))
  }

  dismissRunDrift(runId: string, constraintId: string, dismissal: RunDriftDismiss): Promise<RunDrift> {
    return this.run(this.effectClient.dismissRunDrift(runId, constraintId, dismissal))
  }

  listRunFiles(runId: string, options: { readonly step?: string } = {}): Promise<RunFileList> {
    return this.run(this.effectClient.listRunFiles(runId, options))
  }

  listFindings(options: {
    readonly runId?: string
    readonly changeRequestId?: string
    readonly cursor?: string
    readonly limit?: number
  }): Promise<ReviewFindingList> {
    return this.run(this.effectClient.listFindings(options))
  }

  runFileUrls(runId: string, request: RunFileUrlsRequest): Promise<RunFileUrls> {
    return this.run(this.effectClient.runFileUrls(runId, request))
  }

  readRunFile(runId: string, fileId: string, options: RunFileTextRequest = {}): Promise<RunFileText> {
    return this.run(this.effectClient.readRunFile(runId, fileId, options))
  }

  removeRunFile(runId: string, fileId: string, request: RunFileRemoveRequest = {}): Promise<RunFileView> {
    return this.run(this.effectClient.removeRunFile(runId, fileId, request))
  }

  stopRun(runId: string, idempotencyKey: string): Promise<ControlCommand> {
    return this.run(this.effectClient.stopRun(runId, idempotencyKey))
  }

  listRunners(workspaceId: string): Promise<RunnerList> {
    return this.run(this.effectClient.listRunners(workspaceId))
  }

  getRunnerSummary(workspaceId: string): Promise<RunnerSummary> {
    return this.run(this.effectClient.getRunnerSummary(workspaceId))
  }

  listRunnerActivity(workspaceId: string): Promise<RunnerActivityList> {
    return this.run(this.effectClient.listRunnerActivity(workspaceId))
  }

  listRunnerModels(workspaceId: string, options: RunnerModelsQuery = {}): Promise<RunnerModelsList> {
    return this.run(this.effectClient.listRunnerModels(workspaceId, options))
  }

  listModelProfiles(workspaceId: string, options: ModelProfileQuery = {}): Promise<ModelProfileList> {
    return this.run(this.effectClient.listModelProfiles(workspaceId, options))
  }

  showModelProfile(workspaceId: string, name: string, options: ModelProfileQuery = {}): Promise<ModelProfile> {
    return this.run(this.effectClient.showModelProfile(workspaceId, name, options))
  }

  createModelProfile(workspaceId: string, input: ModelProfileCreate): Promise<ModelProfileSaved> {
    return this.run(this.effectClient.createModelProfile(workspaceId, input))
  }

  updateModelProfile(workspaceId: string, name: string, input: ModelProfileUpdate): Promise<ModelProfileSaved> {
    return this.run(this.effectClient.updateModelProfile(workspaceId, name, input))
  }

  deleteModelProfile(workspaceId: string, name: string, options: ModelProfileQuery = {}): Promise<ModelProfileDeleted> {
    return this.run(this.effectClient.deleteModelProfile(workspaceId, name, options))
  }

  modelProfileHistory(
    workspaceId: string,
    name: string,
    options: ModelProfileQuery = {}
  ): Promise<ModelProfileHistory> {
    return this.run(this.effectClient.modelProfileHistory(workspaceId, name, options))
  }

  restoreModelProfile(workspaceId: string, name: string, input: ModelProfileRestore): Promise<ModelProfileSaved> {
    return this.run(this.effectClient.restoreModelProfile(workspaceId, name, input))
  }

  listAgentRules(workspaceId: string, options: AgentRuleQuery = {}): Promise<AgentRuleList> {
    return this.run(this.effectClient.listAgentRules(workspaceId, options))
  }

  showAgentRule(workspaceId: string, id: string, options: AgentRuleQuery = {}): Promise<AgentRule> {
    return this.run(this.effectClient.showAgentRule(workspaceId, id, options))
  }

  createAgentRule(workspaceId: string, input: AgentRuleCreate): Promise<AgentRule> {
    return this.run(this.effectClient.createAgentRule(workspaceId, input))
  }

  updateAgentRule(workspaceId: string, id: string, input: AgentRuleUpdate): Promise<AgentRule> {
    return this.run(this.effectClient.updateAgentRule(workspaceId, id, input))
  }

  deleteAgentRule(workspaceId: string, id: string, options: AgentRuleQuery = {}): Promise<AgentRuleDeleted> {
    return this.run(this.effectClient.deleteAgentRule(workspaceId, id, options))
  }

  agentRuleHistory(workspaceId: string, id: string, options: AgentRuleQuery = {}): Promise<AgentRuleHistory> {
    return this.run(this.effectClient.agentRuleHistory(workspaceId, id, options))
  }

  restoreAgentRule(workspaceId: string, id: string, input: AgentRuleRestore): Promise<AgentRule> {
    return this.run(this.effectClient.restoreAgentRule(workspaceId, id, input))
  }

  reorderAgentRules(workspaceId: string, input: AgentRuleReorder): Promise<AgentRuleList> {
    return this.run(this.effectClient.reorderAgentRules(workspaceId, input))
  }

  listExperiments(workspaceId: string, options: ExperimentQuery = {}): Promise<ExperimentList> {
    return this.run(this.effectClient.listExperiments(workspaceId, options))
  }

  showExperiment(workspaceId: string, id: string, options: ExperimentQuery = {}): Promise<ExperimentShow> {
    return this.run(this.effectClient.showExperiment(workspaceId, id, options))
  }

  createExperiment(workspaceId: string, input: ExperimentCreate): Promise<Experiment> {
    return this.run(this.effectClient.createExperiment(workspaceId, input))
  }

  updateExperiment(workspaceId: string, id: string, input: ExperimentUpdate): Promise<Experiment> {
    return this.run(this.effectClient.updateExperiment(workspaceId, id, input))
  }

  deleteExperiment(workspaceId: string, id: string, options: ExperimentQuery = {}): Promise<ExperimentDeleted> {
    return this.run(this.effectClient.deleteExperiment(workspaceId, id, options))
  }

  experimentHistory(workspaceId: string, id: string, options: ExperimentQuery = {}): Promise<ExperimentHistory> {
    return this.run(this.effectClient.experimentHistory(workspaceId, id, options))
  }

  startExperiment(workspaceId: string, id: string, input: ExperimentActionInput = {}): Promise<Experiment> {
    return this.run(this.effectClient.startExperiment(workspaceId, id, input))
  }

  stopExperiment(workspaceId: string, id: string, input: ExperimentActionInput = {}): Promise<Experiment> {
    return this.run(this.effectClient.stopExperiment(workspaceId, id, input))
  }

  proposeExperiment(workspaceId: string, id: string, input: ExperimentProposeInput): Promise<Proposal> {
    return this.run(this.effectClient.proposeExperiment(workspaceId, id, input))
  }

  listClassifiers(workspaceId: string, options: ClassifierQuery = {}): Promise<ClassifierList> {
    return this.run(this.effectClient.listClassifiers(workspaceId, options))
  }

  showClassifier(workspaceId: string, name: string, options: ClassifierQuery = {}): Promise<Classifier> {
    return this.run(this.effectClient.showClassifier(workspaceId, name, options))
  }

  createClassifier(workspaceId: string, input: ClassifierCreate): Promise<Classifier> {
    return this.run(this.effectClient.createClassifier(workspaceId, input))
  }

  updateClassifier(workspaceId: string, name: string, input: ClassifierUpdate): Promise<Classifier> {
    return this.run(this.effectClient.updateClassifier(workspaceId, name, input))
  }

  deleteClassifier(workspaceId: string, name: string, options: ClassifierQuery = {}): Promise<ClassifierDeleted> {
    return this.run(this.effectClient.deleteClassifier(workspaceId, name, options))
  }

  classifierHistory(workspaceId: string, name: string, options: ClassifierQuery = {}): Promise<ClassifierHistory> {
    return this.run(this.effectClient.classifierHistory(workspaceId, name, options))
  }

  restoreClassifier(workspaceId: string, name: string, input: ClassifierRestore): Promise<Classifier> {
    return this.run(this.effectClient.restoreClassifier(workspaceId, name, input))
  }

  taskClassifierTags(workspaceId: string, taskId: string): Promise<TaskClassifierTagsResponse> {
    return this.run(this.effectClient.taskClassifierTags(workspaceId, taskId))
  }

  correctTaskClassifierTags(
    workspaceId: string,
    taskId: string,
    input: ClassifierCorrectionRequest
  ): Promise<ClassifierCorrectionResult> {
    return this.run(this.effectClient.correctTaskClassifierTags(workspaceId, taskId, input))
  }

  listForegroundRunners(teamId: string): Promise<RunnerList> {
    return this.run(this.effectClient.listForegroundRunners(teamId))
  }

  listRunnerControlCommands(runnerId: string, input: RunnerControlCommandListInput): Promise<ControlCommandList> {
    return this.run(this.effectClient.listRunnerControlCommands(runnerId, input))
  }

  registerRunner(workspaceId: string, input: RunnerCreate): Promise<RunnerRegistrationResult> {
    return this.run(this.effectClient.registerRunner(workspaceId, input))
  }

  rescopeRunner(runnerId: string, input: RunnerRescope): Promise<ProjectedRunner> {
    return this.run(this.effectClient.rescopeRunner(runnerId, input))
  }

  updateRunner(runnerId: string, input: RunnerUpdate): Promise<ProjectedRunner> {
    return this.run(this.effectClient.updateRunner(runnerId, input))
  }

  getRunner(runnerId: string): Promise<ProjectedRunner> {
    return this.run(this.effectClient.getRunner(runnerId))
  }

  requestRunnerUpdate(runnerId: string): Promise<RunnerUpdateRequested> {
    return this.run(this.effectClient.requestRunnerUpdate(runnerId))
  }

  drainRunner(runnerId: string): Promise<RunnerUpdateRequested> {
    return this.run(this.effectClient.drainRunner(runnerId))
  }

  removeRunner(runnerId: string): Promise<RunnerRemoveResult> {
    return this.run(this.effectClient.removeRunner(runnerId))
  }

  updateRunnerSettings(runnerId: string, input: RunnerSettingsUpdate): Promise<ProjectedRunner> {
    return this.run(this.effectClient.updateRunnerSettings(runnerId, input))
  }

  listRunnerSettingsHistory(runnerId: string): Promise<RunnerSettingsHistory> {
    return this.run(this.effectClient.listRunnerSettingsHistory(runnerId))
  }

  listRunnerSizes(runnerId: string): Promise<RunnerSizes> {
    return this.run(this.effectClient.listRunnerSizes(runnerId))
  }

  getRunnerEnvironments(runnerId: string, options: RunnerEnvironmentsQuery = {}): Promise<RunnerEnvironments> {
    return this.run(this.effectClient.getRunnerEnvironments(runnerId, options))
  }

  getRunnerRoom(runnerId: string, options: RunnerRoomQuery = {}): Promise<RunnerRoom> {
    return this.run(this.effectClient.getRunnerRoom(runnerId, options))
  }

  setRunnerDefaultHarness(runnerId: string, input: RunnerDefaultHarnessInput): Promise<Runner> {
    return this.run(this.effectClient.setRunnerDefaultHarness(runnerId, input))
  }

  addRunnerTeamGrant(runnerId: string, input: RunnerTeamGrantCreate): Promise<RunnerTeamGrant> {
    return this.run(this.effectClient.addRunnerTeamGrant(runnerId, input))
  }

  listRunnerTeamGrants(runnerId: string): Promise<RunnerTeamGrantList> {
    return this.run(this.effectClient.listRunnerTeamGrants(runnerId))
  }

  removeRunnerTeamGrant(runnerId: string, teamId: string): Promise<RunnerTeamGrantDeleteResult> {
    return this.run(this.effectClient.removeRunnerTeamGrant(runnerId, teamId))
  }

  listRunnerEmbedders(runnerId: string): Promise<RunnerEmbedderStatusList> {
    return this.run(this.effectClient.listRunnerEmbedders(runnerId))
  }

  listRunnerHarnessHolds(runnerId: string): Promise<RunnerHarnessHoldList> {
    return this.run(this.effectClient.listRunnerHarnessHolds(runnerId))
  }

  clearRunnerHarnessHold(runnerId: string, harness: string): Promise<RunnerHarnessHoldClearResult> {
    return this.run(this.effectClient.clearRunnerHarnessHold(runnerId, harness))
  }

  listRunnerLogins(runnerId: string): Promise<RunnerLoginList> {
    return this.run(this.effectClient.listRunnerLogins(runnerId))
  }

  setRunnerLogin(runnerId: string, harness: string, input: RunnerLoginInput): Promise<RunnerLogin> {
    return this.run(this.effectClient.setRunnerLogin(runnerId, harness, input))
  }

  removeRunnerLogin(runnerId: string, harness: string): Promise<RunnerLoginRemoveResult> {
    return this.run(this.effectClient.removeRunnerLogin(runnerId, harness))
  }

  attachRunnerWorkspace(runnerId: string, input: RunnerWorkspaceAttachmentCreate): Promise<RunnerWorkspaceAttachment> {
    return this.run(this.effectClient.attachRunnerWorkspace(runnerId, input))
  }

  listRunnerWorkspaceAttachments(runnerId: string): Promise<RunnerWorkspaceAttachmentList> {
    return this.run(this.effectClient.listRunnerWorkspaceAttachments(runnerId))
  }

  detachRunnerWorkspace(runnerId: string, workspaceId: string): Promise<RunnerWorkspaceAttachmentDeleteResult> {
    return this.run(this.effectClient.detachRunnerWorkspace(runnerId, workspaceId))
  }

  provisionRunnerCredential(runnerId: string, input: RunnerCredentialProvisionInput): Promise<Runner> {
    return this.run(this.effectClient.provisionRunnerCredential(runnerId, input))
  }

  getRunnerFlightDeck(workspaceId: string, input: RunnerFlightDeckInput = {}): Promise<RunnerFlightDeck> {
    return this.run(this.effectClient.getRunnerFlightDeck(workspaceId, input))
  }

  heartbeatRunner(runnerId: string, input: RunnerHeartbeatInput): Promise<Runner> {
    return this.run(this.effectClient.heartbeatRunner(runnerId, input))
  }

  listRunnerReplicas(runnerId: string): Promise<RunnerReplicaList> {
    return this.run(this.effectClient.listRunnerReplicas(runnerId))
  }

  registerRunnerReplica(runnerId: string, input: RunnerReplicaCreate): Promise<RunnerReplica> {
    return this.run(this.effectClient.registerRunnerReplica(runnerId, input))
  }

  heartbeatRunnerReplica(
    runnerId: string,
    replicaId: string,
    input: RunnerReplicaHeartbeatInput
  ): Promise<RunnerReplica> {
    return this.run(this.effectClient.heartbeatRunnerReplica(runnerId, replicaId, input))
  }

  stopRunnerReplica(runnerId: string, replicaId: string): Promise<RunnerReplica> {
    return this.run(this.effectClient.stopRunnerReplica(runnerId, replicaId))
  }

  claimRunnerWorkUnit(runnerId: string, input: WorkUnitClaimInput): Promise<WorkUnitClaimResult> {
    return this.run(this.effectClient.claimRunnerWorkUnit(runnerId, input))
  }

  heartbeatRunnerWorkUnit(runnerId: string, input: WorkUnitHeartbeatInput): Promise<WorkUnitHeartbeatResult> {
    return this.run(this.effectClient.heartbeatRunnerWorkUnit(runnerId, input))
  }

  completeRunnerWorkUnit(runnerId: string, input: WorkUnitCompletion): Promise<void> {
    return this.run(this.effectClient.completeRunnerWorkUnit(runnerId, input))
  }

  releaseRunnerWorkUnit(runnerId: string, input: WorkUnitReleaseInput): Promise<void> {
    return this.run(this.effectClient.releaseRunnerWorkUnit(runnerId, input))
  }

  listTasks(teamId: string, options: TaskListOptions = {}): Promise<TaskList> {
    return this.run(this.effectClient.listTasks(teamId, options))
  }

  startRun(input: RunStart): Promise<RunStarted> {
    return this.run(this.effectClient.startRun(input))
  }

  previewRunStart(input: RunStart): Promise<RunStartPreview> {
    return this.run(this.effectClient.previewRunStart(input))
  }

  listProgramLoops(workspaceId: string, options: LoopScopeOptions = {}): Promise<ProgramLoopList> {
    return this.run(this.effectClient.listProgramLoops(workspaceId, options))
  }

  showProgramLoop(workspaceId: string, loop: string, options: LoopScopeOptions = {}): Promise<LoopDetail> {
    return this.run(this.effectClient.showProgramLoop(workspaceId, loop, options))
  }

  setLoopSchedule(workspaceId: string, loop: string, input: SetLoopScheduleInput): Promise<LoopDetail> {
    return this.run(this.effectClient.setLoopSchedule(workspaceId, loop, input))
  }

  setScheduleVersionEnabled(input: SetScheduleVersionEnabledInput): Promise<ScheduleVersion> {
    return this.run(this.effectClient.setScheduleVersionEnabled(input))
  }

  listUnboundSchedules(workspaceId: string): Promise<UnboundScheduleList> {
    return this.run(this.effectClient.listUnboundSchedules(workspaceId))
  }

  setLoopWhenClause(
    teamId: string,
    loop: string,
    input: { readonly event: string; readonly on: boolean }
  ): Promise<LoopDetail> {
    return this.run(this.effectClient.setLoopWhenClause(teamId, loop, input))
  }

  getLoopInputDefaults(
    workspaceId: string,
    loop: string,
    options: InputDefaultScopeOptions = {}
  ): Promise<LoopInputDefaults> {
    return this.run(this.effectClient.getLoopInputDefaults(workspaceId, loop, options))
  }

  setLoopInputDefaults(workspaceId: string, loop: string, input: LoopInputDefaultUpdate): Promise<LoopInputDefaults> {
    return this.run(this.effectClient.setLoopInputDefaults(workspaceId, loop, input))
  }

  clearLoopInputDefaults(
    workspaceId: string,
    loop: string,
    options: InputDefaultScopeOptions & { readonly when?: string } = {}
  ): Promise<LoopInputDefaults> {
    return this.run(this.effectClient.clearLoopInputDefaults(workspaceId, loop, options))
  }

  listAutomaticStarts(teamId: string, options: { readonly limit?: number } = {}): Promise<AutomaticStartList> {
    return this.run(this.effectClient.listAutomaticStarts(teamId, options))
  }

  listProgramAgents(workspaceId: string, options: ProgramAgentListOptions = {}): Promise<ProgramAgentList> {
    return this.run(this.effectClient.listProgramAgents(workspaceId, options))
  }

  resolvedAgent(workspaceId: string, options: ResolvedAgentOptions): Promise<ResolvedProgramAgent> {
    return this.run(this.effectClient.resolvedAgent(workspaceId, options))
  }

  resolveAgent(workspaceId: string, input: AgentResolveRequest): Promise<AgentResolveResponse> {
    return this.run(this.effectClient.resolveAgent(workspaceId, input))
  }

  reportAgents(workspaceId: string, options: AgentReportOptions): Promise<AgentReport> {
    return this.run(this.effectClient.reportAgents(workspaceId, options))
  }

  signalsQuery(workspaceId: string, options: SignalsQueryOptions): Promise<SignalQueryResult> {
    return this.run(this.effectClient.signalsQuery(workspaceId, options))
  }

  showRun(runId: string): Promise<RunShow> {
    return this.run(this.effectClient.showRun(runId))
  }

  listInbox(workspaceId: string, options: InboxListOptions = {}): Promise<InboxList> {
    return this.run(this.effectClient.listInbox(workspaceId, options))
  }

  inboxCounts(workspaceId: string): Promise<InboxCounts> {
    return this.run(this.effectClient.inboxCounts(workspaceId))
  }

  showMyTeams(workspaceId: string, options: LoopScopeOptions = {}): Promise<MyTeams> {
    return this.run(this.effectClient.showMyTeams(workspaceId, options))
  }

  showReviewQueue(workspaceId: string): Promise<ReviewQueue> {
    return this.run(this.effectClient.showReviewQueue(workspaceId))
  }

  getDecisionInboxNeedsYou(
    workspaceId: string,
    options: DecisionInboxNeedsYouOptions = {}
  ): Promise<DecisionInboxNeedsYou> {
    return this.run(this.effectClient.getDecisionInboxNeedsYou(workspaceId, options))
  }

  getDecisionInboxDecision(
    workspaceId: string,
    ref: DecisionRef['ref'],
    id: string,
    options: DecisionInboxDecisionOptions = {}
  ): Promise<DecisionInboxDecision> {
    return this.run(this.effectClient.getDecisionInboxDecision(workspaceId, ref, id, options))
  }

  getDecisionInboxCount(workspaceId: string): Promise<DecisionInboxCount> {
    return this.run(this.effectClient.getDecisionInboxCount(workspaceId))
  }

  getDecisionInboxInProgress(workspaceId: string): Promise<DecisionInboxInProgress> {
    return this.run(this.effectClient.getDecisionInboxInProgress(workspaceId))
  }

  getDecisionInboxClosed(workspaceId: string, options: DecisionInboxClosedOptions = {}): Promise<DecisionInboxClosed> {
    return this.run(this.effectClient.getDecisionInboxClosed(workspaceId, options))
  }

  getDecisionInboxShipped(workspaceId: string): Promise<DecisionInboxShipped> {
    return this.run(this.effectClient.getDecisionInboxShipped(workspaceId))
  }

  markInboxRead(workspaceId: string, input: InboxSubjects): Promise<InboxCounts> {
    return this.run(this.effectClient.markInboxRead(workspaceId, input))
  }

  markInboxUnread(workspaceId: string, input: InboxSubjects): Promise<InboxCounts> {
    return this.run(this.effectClient.markInboxUnread(workspaceId, input))
  }

  markInboxDone(workspaceId: string, input: InboxSubjects): Promise<InboxCounts> {
    return this.run(this.effectClient.markInboxDone(workspaceId, input))
  }

  markInboxUndone(workspaceId: string, input: InboxSubjects): Promise<InboxCounts> {
    return this.run(this.effectClient.markInboxUndone(workspaceId, input))
  }

  snoozeInbox(workspaceId: string, input: InboxSnooze): Promise<InboxCounts> {
    return this.run(this.effectClient.snoozeInbox(workspaceId, input))
  }

  unsnoozeInbox(workspaceId: string, input: InboxSubjects): Promise<InboxCounts> {
    return this.run(this.effectClient.unsnoozeInbox(workspaceId, input))
  }

  unsubscribeFromTasks(workspaceId: string, input: InboxUnsubscribe): Promise<InboxCounts> {
    return this.run(this.effectClient.unsubscribeFromTasks(workspaceId, input))
  }

  listRuns(workspaceId: string, options: RunListOptions & { readonly graph: false }): Promise<GraphlessRunList>
  listRuns(workspaceId: string, options?: RunListOptions & { readonly graph?: true }): Promise<RunList>
  listRuns(workspaceId: string, options: RunListOptions & RunListGraph): Promise<RunList | GraphlessRunList>
  listRuns(workspaceId: string, options: RunListOptions & RunListGraph = {}): Promise<RunList | GraphlessRunList> {
    return this.run(this.effectClient.listRuns(workspaceId, options))
  }

  listTaskRuns(workspaceId: string, taskIdOrKey: string): Promise<TaskRuns> {
    return this.run(this.effectClient.listTaskRuns(workspaceId, taskIdOrKey))
  }

  createTeamTaskForLoop(workspaceId: string, input: TeamTaskCreateForLoop): Promise<TeamTaskCreatedForLoop> {
    return this.run(this.effectClient.createTeamTaskForLoop(workspaceId, input))
  }

  assignTaskLoop(workspaceId: string, taskIdOrKey: string, input: TaskLoopAssignment): Promise<RunStarted> {
    return this.run(this.effectClient.assignTaskLoop(workspaceId, taskIdOrKey, input))
  }

  listLatestTaskRuns(workspaceId: string, taskIds: readonly string[]): Promise<LatestTaskRuns> {
    return this.run(this.effectClient.listLatestTaskRuns(workspaceId, taskIds))
  }

  listLatestLoopRuns(workspaceId: string, options: LatestLoopRunsOptions): Promise<LatestLoopRuns> {
    return this.run(this.effectClient.listLatestLoopRuns(workspaceId, options))
  }

  readTranscript(runId: string, stepAttemptId: string, options: TranscriptReadOptions = {}): Promise<TranscriptPage> {
    return this.run(this.effectClient.readTranscript(runId, stepAttemptId, options))
  }

  searchTranscripts(workspaceId: string, search: TranscriptSearchOptions): Promise<TranscriptSearchResult> {
    return this.run(this.effectClient.searchTranscripts(workspaceId, search))
  }

  searchRunFiles(workspaceId: string, search: RunFileSearchOptions): Promise<RunFileSearchResult> {
    return this.run(this.effectClient.searchRunFiles(workspaceId, search))
  }

  listCheckTestFailures(workspaceId: string, options: CheckTestFailuresOptions = {}): Promise<CheckTestFailuresResult> {
    return this.run(this.effectClient.listCheckTestFailures(workspaceId, options))
  }

  listMarketplace(workspaceId: string, options: MarketplaceListOptions = {}): Promise<MarketplaceList> {
    return this.run(this.effectClient.listMarketplace(workspaceId, options))
  }

  addToMarketplace(workspaceId: string, input: MarketplaceAdd): Promise<MarketplaceItem> {
    return this.run(this.effectClient.addToMarketplace(workspaceId, input))
  }

  getTranscriptRetention(workspaceId: string): Promise<TranscriptRetention> {
    return this.run(this.effectClient.getTranscriptRetention(workspaceId))
  }

  setTranscriptRetention(workspaceId: string, input: TranscriptRetention): Promise<TranscriptRetention> {
    return this.run(this.effectClient.setTranscriptRetention(workspaceId, input))
  }

  getWorkspaceReleaseTrigger(workspaceId: string): Promise<ReleaseTriggerSetting> {
    return this.run(this.effectClient.getWorkspaceReleaseTrigger(workspaceId))
  }

  setWorkspaceReleaseTrigger(workspaceId: string, input: ReleaseTriggerUpdate): Promise<ReleaseTriggerSetting> {
    return this.run(this.effectClient.setWorkspaceReleaseTrigger(workspaceId, input))
  }

  getTeamReleaseTrigger(teamId: string): Promise<ReleaseTriggerSetting> {
    return this.run(this.effectClient.getTeamReleaseTrigger(teamId))
  }

  setTeamReleaseTrigger(teamId: string, input: ReleaseTriggerUpdate): Promise<ReleaseTriggerSetting> {
    return this.run(this.effectClient.setTeamReleaseTrigger(teamId, input))
  }

  getMissionReleaseTrigger(
    workspaceId: string,
    missionId: string,
    options: { readonly teamId?: string } = {}
  ): Promise<ReleaseTriggerSetting> {
    return this.run(this.effectClient.getMissionReleaseTrigger(workspaceId, missionId, options))
  }

  setMissionReleaseTrigger(
    workspaceId: string,
    missionId: string,
    input: ReleaseTriggerUpdate
  ): Promise<ReleaseTriggerSetting> {
    return this.run(this.effectClient.setMissionReleaseTrigger(workspaceId, missionId, input))
  }

  getMissionTargetBranch(workspaceId: string, missionId: string): Promise<TargetBranchSetting> {
    return this.run(this.effectClient.getMissionTargetBranch(workspaceId, missionId))
  }

  setMissionTargetBranch(
    workspaceId: string,
    missionId: string,
    input: TargetBranchUpdate
  ): Promise<TargetBranchSetting> {
    return this.run(this.effectClient.setMissionTargetBranch(workspaceId, missionId, input))
  }

  getMilestoneTargetBranch(workspaceId: string, missionId: string, milestoneId: string): Promise<TargetBranchSetting> {
    return this.run(this.effectClient.getMilestoneTargetBranch(workspaceId, missionId, milestoneId))
  }

  setMilestoneTargetBranch(
    workspaceId: string,
    missionId: string,
    milestoneId: string,
    input: TargetBranchUpdate
  ): Promise<TargetBranchSetting> {
    return this.run(this.effectClient.setMilestoneTargetBranch(workspaceId, missionId, milestoneId, input))
  }

  getTaskTargetBranch(taskId: string): Promise<TargetBranchSetting> {
    return this.run(this.effectClient.getTaskTargetBranch(taskId))
  }

  setTaskTargetBranch(taskId: string, input: TargetBranchUpdate): Promise<TargetBranchSetting> {
    return this.run(this.effectClient.setTaskTargetBranch(taskId, input))
  }

  getWorkspaceDeliveryTarget(workspaceId: string): Promise<DeliveryTargetSetting> {
    return this.run(this.effectClient.getWorkspaceDeliveryTarget(workspaceId))
  }

  setWorkspaceDeliveryTarget(workspaceId: string, input: DeliveryTargetUpdate): Promise<DeliveryTargetSetting> {
    return this.run(this.effectClient.setWorkspaceDeliveryTarget(workspaceId, input))
  }

  getTeamDeliveryTarget(teamId: string): Promise<DeliveryTargetSetting> {
    return this.run(this.effectClient.getTeamDeliveryTarget(teamId))
  }

  setTeamDeliveryTarget(teamId: string, input: DeliveryTargetUpdate): Promise<DeliveryTargetSetting> {
    return this.run(this.effectClient.setTeamDeliveryTarget(teamId, input))
  }

  getMissionDeliveryTarget(
    workspaceId: string,
    missionId: string,
    options: { readonly teamId?: string } = {}
  ): Promise<DeliveryTargetSetting> {
    return this.run(this.effectClient.getMissionDeliveryTarget(workspaceId, missionId, options))
  }

  setMissionDeliveryTarget(
    workspaceId: string,
    missionId: string,
    input: DeliveryTargetUpdate
  ): Promise<DeliveryTargetSetting> {
    return this.run(this.effectClient.setMissionDeliveryTarget(workspaceId, missionId, input))
  }

  waitRun(runId: string, options: RunWaitOptions = {}): Promise<RunWaitResult> {
    return this.run(this.effectClient.waitRun(runId, options))
  }

  answerRun(runId: string, input: RunAnswer): Promise<Question> {
    return this.run(this.effectClient.answerRun(runId, input))
  }

  listQuestionMessages(
    runId: string,
    questionId: string,
    options: { readonly cursor?: string; readonly limit?: number } = {}
  ): Promise<QuestionMessagePage> {
    return this.run(this.effectClient.listQuestionMessages(runId, questionId, options))
  }

  replyToQuestion(runId: string, questionId: string, input: QuestionReplyCreate): Promise<QuestionMessage> {
    return this.run(this.effectClient.replyToQuestion(runId, questionId, input))
  }

  rateQuestion(questionId: string, input: QuestionRating): Promise<Question> {
    return this.run(this.effectClient.rateQuestion(questionId, input))
  }

  undoAnswer(questionId: string): Promise<Question> {
    return this.run(this.effectClient.undoAnswer(questionId))
  }

  listRunActions(runId: string): Promise<RunActionList> {
    return this.run(this.effectClient.listRunActions(runId))
  }

  listRunChildren(runId: string): Promise<RunChildList> {
    return this.run(this.effectClient.listRunChildren(runId))
  }

  takeRunAction(runId: string, actionId: string, input?: RunActionTake): Promise<RunActionTaken> {
    return this.run(this.effectClient.takeRunAction(runId, actionId, input))
  }

  searchArtifacts(teamId: string, input: RunArtifactSearch): Promise<RunArtifactSearchResult> {
    return this.run(this.effectClient.searchArtifacts(teamId, input))
  }

  getTask(taskId: string): Promise<Task> {
    return this.run(this.effectClient.getTask(taskId))
  }

  getTaskEvidence(taskId: string): Promise<TaskEvidence> {
    return this.run(this.effectClient.getTaskEvidence(taskId))
  }

  listTaskMembers(taskId: string): Promise<TaskMemberList> {
    return this.run(this.effectClient.listTaskMembers(taskId))
  }

  addTaskMember(taskId: string, input: TaskMemberCreate): Promise<TaskMember> {
    return this.run(this.effectClient.addTaskMember(taskId, input))
  }

  removeTaskMember(taskId: string, memberId: string): Promise<TaskMemberDeleteResponse> {
    return this.run(this.effectClient.removeTaskMember(taskId, memberId))
  }

  listWorkFollows(workspaceId: string, options: FollowListOptions = {}): Promise<FollowList> {
    return this.run(this.effectClient.listWorkFollows(workspaceId, options))
  }

  followWork(workspaceId: string, input: FollowCreate): Promise<Follow> {
    return this.run(this.effectClient.followWork(workspaceId, input))
  }

  unfollowWork(workspaceId: string, followId: string): Promise<FollowDelete> {
    return this.run(this.effectClient.unfollowWork(workspaceId, followId))
  }

  listTaskThreadEntries(taskId: string, options: TaskThreadEntryListOptions = {}): Promise<TaskThreadEntryList> {
    return this.run(this.effectClient.listTaskThreadEntries(taskId, options))
  }

  createTaskThreadEntry(taskId: string, input: TaskThreadEntryCreate): Promise<TaskThreadEntry> {
    return this.run(this.effectClient.createTaskThreadEntry(taskId, input))
  }

  answerTaskQuestion(taskId: string, input: TaskQuestionAnswerCreate): Promise<TaskThreadEntry> {
    return this.run(this.effectClient.answerTaskQuestion(taskId, input))
  }

  listTaskDependencies(taskId: string): Promise<TaskDependencyList> {
    return this.run(this.effectClient.listTaskDependencies(taskId))
  }

  getTaskExecutionRecord(taskId: string, options: TaskExecutionRecordOptions = {}): Promise<TaskExecutionRecord> {
    return this.run(this.effectClient.getTaskExecutionRecord(taskId, options))
  }

  listTaskStepAttempts(taskId: string): Promise<{ readonly items: readonly StepAttempt[] }> {
    return this.run(this.effectClient.listTaskStepAttempts(taskId))
  }

  listQuestions(taskId: string): Promise<{ readonly items: readonly ReadQuestion[] }> {
    return this.run(this.effectClient.listQuestions(taskId))
  }

  answerQuestion(taskId: string, questionId: string, input: QuestionAnswerCreate): Promise<Question> {
    return this.run(this.effectClient.answerQuestion(taskId, questionId, input))
  }

  listTaskLinks(taskId: string): Promise<TaskLinkList> {
    return this.run(this.effectClient.listTaskLinks(taskId))
  }

  createTaskLink(taskId: string, input: TaskLinkCreate): Promise<TaskLink> {
    return this.run(this.effectClient.createTaskLink(taskId, input))
  }

  deleteTaskLink(linkId: string): Promise<TaskLinkDeleteResult> {
    return this.run(this.effectClient.deleteTaskLink(linkId))
  }

  createTaskAssetUpload(taskId: string, input: TaskAssetCreate): Promise<TaskAssetUploadResponse> {
    return this.run(this.effectClient.createTaskAssetUpload(taskId, input))
  }

  listTaskAssets(taskId: string, options: TaskAssetListOptions = {}): Promise<TaskAssetList> {
    return this.run(this.effectClient.listTaskAssets(taskId, options))
  }

  completeTaskAssetUpload(assetId: string): Promise<TaskAssetCompleteResponse> {
    return this.run(this.effectClient.completeTaskAssetUpload(assetId))
  }

  getTaskAssetDownloadUrl(assetId: string): Promise<TaskAssetDownloadUrlResponse> {
    return this.run(this.effectClient.getTaskAssetDownloadUrl(assetId))
  }

  deleteTaskAsset(assetId: string): Promise<TaskAssetDeleteResponse> {
    return this.run(this.effectClient.deleteTaskAsset(assetId))
  }

  listMemories(workspaceId: string, options: MemoryListOptions = {}): Promise<MemoryList> {
    return this.run(this.effectClient.listMemories(workspaceId, options))
  }

  getMemory(memoryId: string): Promise<Memory> {
    return this.run(this.effectClient.getMemory(memoryId))
  }

  createMemory(workspaceId: string, input: MemoryPropose): Promise<MemoryWritten> {
    return this.run(this.effectClient.createMemory(workspaceId, input))
  }

  proposeMemory(workspaceId: string, input: MemoryPropose): Promise<MemoryWritten> {
    return this.run(this.effectClient.proposeMemory(workspaceId, input))
  }

  editMemory(memoryId: string, input: MemoryEdit): Promise<Memory> {
    return this.run(this.effectClient.editMemory(memoryId, input))
  }

  approveMemory(memoryId: string): Promise<MemoryTransitionResult> {
    return this.run(this.effectClient.approveMemory(memoryId))
  }

  rejectMemory(memoryId: string): Promise<MemoryTransitionResult> {
    return this.run(this.effectClient.rejectMemory(memoryId))
  }

  deprecateMemory(memoryId: string): Promise<MemoryTransitionResult> {
    return this.run(this.effectClient.deprecateMemory(memoryId))
  }

  withdrawMemory(memoryId: string): Promise<MemoryWithdrawal> {
    return this.run(this.effectClient.withdrawMemory(memoryId))
  }

  createSession(taskId: string, input: SessionCreate): Promise<Session> {
    return this.run(this.effectClient.createSession(taskId, input))
  }

  listSessions(taskId: string): Promise<SessionList> {
    return this.run(this.effectClient.listSessions(taskId))
  }

  recordSessionUpdate(sessionId: string, input: SessionUpdateCreate): Promise<SessionUpdate> {
    return this.run(this.effectClient.recordSessionUpdate(sessionId, input))
  }

  listSessionUpdates(sessionId: string): Promise<SessionUpdateList> {
    return this.run(this.effectClient.listSessionUpdates(sessionId))
  }

  endSession(sessionId: string, input: SessionEnd): Promise<Session> {
    return this.run(this.effectClient.endSession(sessionId, input))
  }

  createContextPack(taskId: string, input: ContextPackCreateInput = {}): Promise<ContextPackResult> {
    return this.run(this.effectClient.createContextPack(taskId, input))
  }

  getContextPack(contextPackId: string): Promise<ContextPackResult> {
    return this.run(this.effectClient.getContextPack(contextPackId))
  }

  getLatestContextPack(taskId: string, options: ContextPackLatestOptions = {}): Promise<ContextPackResult> {
    return this.run(this.effectClient.getLatestContextPack(taskId, options))
  }

  getContextPackRetrievalRef(
    contextPackId: string,
    ref: ContextPackRetrievalRefInput
  ): Promise<ContextPackRetrievalRefResult> {
    return this.run(this.effectClient.getContextPackRetrievalRef(contextPackId, ref))
  }

  private run<T>(effect: Effect.Effect<T, KitmanClientError>): Promise<T> {
    return Effect.runPromise(effect)
  }
}
