/**
 * Runtime values safe to import from browser bundles.
 *
 * Keep server-only modules, including runner trust and credential code, out of
 * this entrypoint. Browser consumers should use this module instead of the
 * root barrel when they need a runtime value from @kitman/core.
 */
export {
  copyRunnerSetting,
  DetectedHarnessIds,
  environmentWorkOf,
  matchRunnerToLoopStep,
  RunnerSettingNames,
  sameRunnerSetting,
  servesTeam,
  shownRunnerSetting,
  RunnerFlightDeckLiveSnapshot,
  RunnerOperationsLiveSnapshot,
  PinnedHarnessIds,
  runnerUpdate,
  autoComputeConcurrency,
  autoIoConcurrency,
  poolConcurrency
} from './runner'

export { ResourceClasses, ResourcePools, resourcePool } from './resource-class'

export { DefaultReleaseChannel, ReleaseChannels } from './release-channel'

export { Slug } from './common'

export { TimeZone } from './me'

export { ImageUrl } from './workspace'

export { AgentEfforts } from './loop-layers'

export { antigravityRejectsEffort } from './model-profile'

export {
  BudgetFactFields,
  BudgetPeriods,
  BudgetRevisionActions,
  budgetFactCompanionNames,
  budgetFactDefinition,
  budgetFactsForStatus,
  budgetUtcPeriodBounds,
  computeBudgetSpend,
  effectiveBudgets,
  formatBudgetMatch,
  normalizeBudgetMatch,
  parseBudgetFactName
} from './budget'

export {
  MODEL_PRICE_CATALOGUE_VERSION,
  ModelPriceCatalogue,
  ModelPriceSourceLayers,
  ModelPriceTokenClasses,
  canonicalPriceModelId,
  resolveCatalogueModelPrice,
  resolveEffectiveModelPrice,
  resolveModelContextWindow
} from './model-price'

export {
  AgentRuleInstructionModes,
  buildAgentRuleFactCatalogue,
  formatAgentRuleFlag,
  formatAgentRuleMatch,
  isConditionalAgentRule,
  normalizeAgentRuleMatch,
  validateAgentRuleFactsAgainstClassifiers
} from './agent-rule'

export {
  createFactCatalogue,
  FactOperators,
  factPredicateWords,
  operatorsForFactType,
  PlatformFactCatalogue,
  validateFactPredicate,
  WorkFactCatalogue
} from './facts'

export {
  ClassifierCardinalities,
  ClassifierFactCatalogue,
  ClassifierModelInputs,
  ClassifierModelModes,
  ClassifierShadowSkippedNotice,
  classifierFactDefinition,
  defaultClassifierStages,
  validateClassifierPredicate
} from './classifier'

export { DefaultExperimentErrorRate, ExperimentErrorRateHelp, isValidExperimentErrorRate } from './error-rate'

export {
  ExperimentDesigns,
  ExperimentQualityMeasures,
  ExperimentStatuses,
  ExperimentUnits,
  experimentCurrentShares,
  experimentGuardrailSignalKind,
  experimentPerIntervalErrorRate,
  isAAExperiment,
  isClassifierArmSet,
  isSimilarArmSet,
  validateExperimentCanarySteps,
  validateExperimentGuardrail,
  validateExperimentGuardrails,
  validateExperimentMeasureForDesign,
  validateExperimentShares,
  validateReplayExperimentSample
} from './experiment'

export { SignalNames } from './signal'

export { choiceSourceWords } from './choice-explanation'

export type { ReleaseChannel } from './release-channel'

export type { RunnerFlightDeck, RunnerFlightDeckInput, RunnerOperationsOverview } from './runner'

export { Session, SessionEnd, SessionUpdate, SessionUpdateCreate } from './session'

export * from './live'

export { launchInputSchema } from './run-launch'

export { loopInputFields } from './loop-input-fields'

export { whenClauseName } from './when-clause-name'

export { inputSourceLayerWords, inputSourceWords } from './input-defaults'

export type { InputDefaultLayer, InputSource, InputSourceLayer } from './input-defaults'

export type { LoopInputField } from './loop-input-fields'

export {
  enteredTokenNeeds,
  ForgeKinds,
  ForgeLabels,
  gitlabPermissionLabels,
  gitlabTokenReadsItself,
  RepoTokenPurposes
} from './repo-binding'

export { noWebSearchLine } from './policy'

export { commandOutOfMemoryLine } from './run-queue'

export { loginRemovedLine, terminalOpenedLine } from './transcript'

export {
  loginOnlyProvidersIgnoredLine,
  openNetworkIgnoredLine,
  privateHostsIgnoredLine,
  refusedNetworkHostText
} from './network-host'

export { changeDiscarded, writtenFromText } from './notification'

export type {
  TeamSelectorItem,
  TeamSelectorPage,
  ScopeDirectoryPageInfo,
  WorkspaceSelectorItem,
  WorkspaceSelectorPage
} from './scope-directory'

export { ScopeDirectoryIdMaximum } from './scope-directory'

export { parseTeamSelectorPage, parseWorkspaceSelectorPage } from './scope-directory'

export { parseApprovalQueuePage } from './approval-queue'

export type { ApprovalQueueItem, ApprovalQueuePage } from './approval-queue'

export { enumerateScheduleCandidates } from './schedule'

export { redactDurableSurface } from './redaction'

export { githubTokenPageUrl, gitlabRepositoryTokenPageUrl, gitlabTokenPageUrl } from './integration'

export { describeEmbedderRoute, EmbedderOptOutDisclosure, EmbedderQueryDisclosure } from './embedder-disclosure'

export { transcriptEnd } from './transcript'

export { formatBytes, maxRunFileRetentionDays, runFileStorageWords, storageLimitWords } from './storage'

export { alignCheckLogColumns } from './check-log'

export { SimilarMaxTextLength } from './similar'

export {
  isRunFileRefusalReason,
  RunFileSearchModes,
  runFileContentBytes,
  runFileRefusalWords,
  runFileTryWords
} from './run-file'

export type {
  CheckTestFailureSample,
  CheckTestFailuresQuery,
  CheckTestFailuresResult,
  CheckTestFailureSummary,
  RunFileSearchMatch,
  RunFileSearchMode,
  RunFileSearchQuery,
  RunFileSearchResult
} from './run-file'

export type { RunFileStorageBreakdown, WorkspaceStorageSaved, WorkspaceStorageSettings } from './storage'

export { baseBranchLayerWords, isBranchName } from './target-branch'

export { changeRequestReference, releaseDeployState, releaseTasks } from './release'

export {
  branchSyncWords,
  deliveryStateWords,
  missionBranchWords,
  releasePlanDeployWords,
  releasePlanShipWords,
  releasePlanTagWords
} from './mission-delivery'

export type {
  BranchSyncState,
  DeliveryState,
  MissionDelivery,
  MissionReleasePlan,
  MissionReleaseRequest,
  MissionReleaseResult,
  MissionRepository
} from './mission-delivery'

export {
  AcceptableProviderId,
  buildRoutingPreview,
  CatalogModel,
  CuratedModelCatalogue,
  CustomModelEntry,
  defaultWorkspaceModelRoutingPolicy,
  DomainSource,
  DomainSources,
  effectiveModelCatalogue,
  extractTaskPaths,
  inferWorkDomain,
  ModelProvider,
  ModelProviders,
  ModelRoutingChoice,
  ModelTier,
  ModelTiers,
  ProviderAcceptance,
  providerAcceptance,
  providerOfChoice,
  ProvidersNeedingAcceptance,
  resolveRoutingRole,
  routeModelChoices,
  RoutingAvailabilityStatus,
  RoutingAvailabilityStatuses,
  RoutingPosture,
  RoutingPostures,
  RoutingRole,
  RoutingRoles,
  StepRoutingProvenance,
  StepRoutingSource,
  StepRoutingSources,
  WorkDomain,
  WorkDomains,
  WorkspaceModelRoutingPolicy
} from './model-routing'

export type {
  BuildRoutingPreviewInput,
  InferredWorkDomain,
  InferWorkDomainInput,
  LeftOutChoice,
  RouteModelChoicesInput,
  RouteModelChoicesResult,
  RoutingPreviewCell,
  RoutingPreviewMatrix
} from './model-routing'

export {
  QuotaAccountIdentityUnavailable,
  QuotaAccountLabel,
  QuotaEstimateLabel,
  estimateQuotaWindow,
  formatQuotaWindowDuration
} from './quota'
