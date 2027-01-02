import { Elysia } from 'elysia'
import { ApprovalQueueRoutes } from './routes/approval-queue'
import { RunnerRoutes } from './routes/runners'
import { AuditEventRoutes } from './routes/audit-events'
import { ChoiceRoutes } from './routes/choices'
import { ChangeRequestRoutes } from './routes/change-requests'
import { ContextFeedbackRoutes } from './routes/context-feedback'
import { ContextPackRoutes } from './routes/context-packs'
import { DecisionRoutes } from './routes/decisions'
import { DelegatedToolCredentialRoutes } from './routes/delegated-tool-credentials'
import { GlobalSearchRoutes } from './routes/global-search'
import { SimilarRoutes } from './routes/similar'
import { LiveTokenRoutes } from './routes/live-token'
import { MeRoutes } from './routes/me'
import { PushRoutes } from './routes/push'
import { MemoryRoutes } from './routes/memories'
import { ProposalRoutes } from './routes/proposals'
import { RepoBindingRoutes } from './routes/repo-bindings'
import { ReleaseTriggerRoutes } from './routes/release-triggers'
import { DeliveryTargetRoutes } from './routes/delivery-targets'
import { RedactionFindingRoutes } from './routes/redaction-findings'
import { SessionRoutes } from './routes/sessions'
import { TaskRoutes } from './routes/tasks'
import { TeamRoutes } from './routes/teams'
import { TeamTaskRoutes } from './routes/team-tasks'
import { RelationSuggestionRoutes } from './routes/relation-suggestions'
import { FollowingRoutes } from './routes/following'
import { AgentReportRoutes } from './routes/agent-report'
import { SignalRoutes } from './routes/signals'
import { FindingRoutes } from './routes/findings'
import { LoopRoutes } from './routes/loops'
import { InputDefaultRoutes } from './routes/input-defaults'
import { ModelProfileRoutes } from './routes/model-profiles'
import { ModelPriceRoutes } from './routes/model-prices'
import { BudgetRoutes } from './routes/budgets'
import { QuotaRoutes } from './routes/quota'
import { AgentRuleRoutes } from './routes/agent-rules'
import { ExperimentRoutes } from './routes/experiments'
import { AgentResolveRoutes } from './routes/agent-resolve'
import { ClassifierRoutes } from './routes/classifiers'
import { ReleaseRoutes } from './routes/releases'
import { DeployRoutes } from './routes/deploys'
import { ReviewSubmissionRoutes } from './routes/review-submissions'
import { MarketplaceRoutes } from './routes/marketplace'
import { TranscriptRoutes } from './routes/transcripts'
import { RunPortsRoutes } from './routes/run-ports'
import { RunTerminalRoutes } from './routes/run-terminal'
import { RunFileRoutes } from './routes/run-files'
import { WorkspaceStorageRoutes } from './routes/workspace-storage'
import { WorkspaceRoutes } from './routes/workspaces'
import { ScopeDirectoryRoutes } from './routes/scope-directory'
import { PublicLifecycleApiRoutes } from './routes/public-lifecycle'
import { DataLifecycleActionRoutes, DataLifecycleRoutes } from './routes/data-lifecycle'
import { ForgeConnectionRoutes } from './routes/forge-connections'
import { InboxRoutes } from './routes/inbox'
import { MonitoringConnectionRoutes } from './routes/monitoring-connections'
import { DeliveryOperationRoutes } from './routes/delivery-operations'
import { SecretRoutes } from './routes/secrets'
import { NetworkHostRoutes } from './routes/network-hosts'
import { PolicyRoutes } from './routes/policies'
import { RegistryConnectionRoutes } from './routes/registry-connections'
import { ClaimRoutes } from './routes/claims'
import { OwnerRoutes } from './routes/owners'
import { clientAddress } from './infra/client-address'
import { KitInstallRoutes } from './routes/kit-installs'
import { KitRoutes } from './routes/kits'
import { DeployBindingRoutes } from './routes/deploy-bindings'
import { createPairingPublicRoutes, PairingRoutes } from './routes/pairing'

/** The public HTTP contract shared by the real server, OpenAPI, and Eden. */
export const KitmanApiRoutes = new Elysia()
  .use(MeRoutes)
  .use(PushRoutes)
  .use(LiveTokenRoutes)
  .use(WorkspaceRoutes)
  .use(PairingRoutes)
  .use(ForgeConnectionRoutes)
  .use(MonitoringConnectionRoutes)
  .use(SecretRoutes)
  .use(NetworkHostRoutes)
  .use(PolicyRoutes)
  .use(RegistryConnectionRoutes)
  .use(ClaimRoutes)
  .use(OwnerRoutes)
  .use(KitRoutes)
  .use(KitInstallRoutes)
  .use(DeployBindingRoutes)
  .use(InboxRoutes)
  .use(ScopeDirectoryRoutes)
  .use(TeamRoutes)
  .use(TeamTaskRoutes)
  .use(RelationSuggestionRoutes)
  .use(RepoBindingRoutes)
  .use(ReleaseTriggerRoutes)
  .use(InputDefaultRoutes)
  .use(ModelProfileRoutes)
  .use(ModelPriceRoutes)
  .use(BudgetRoutes)
  .use(QuotaRoutes)
  .use(AgentRuleRoutes)
  .use(ExperimentRoutes)
  .use(AgentResolveRoutes)
  .use(ClassifierRoutes)
  .use(ReleaseRoutes)
  .use(DeployRoutes)
  .use(DeliveryTargetRoutes)
  .use(RedactionFindingRoutes)
  .use(GlobalSearchRoutes)
  .use(SimilarRoutes)
  .use(TaskRoutes)
  .use(FollowingRoutes)
  .use(ChangeRequestRoutes)
  .use(AgentReportRoutes)
  .use(SignalRoutes)
  .use(FindingRoutes)
  .use(DeliveryOperationRoutes)
  .use(ProposalRoutes)
  .use(ApprovalQueueRoutes)
  .use(DecisionRoutes)
  .use(MemoryRoutes)
  .use(SessionRoutes)
  .use(ContextPackRoutes)
  .use(ContextFeedbackRoutes)
  .use(AuditEventRoutes)
  .use(LoopRoutes)
  .use(ChoiceRoutes)
  .use(ReviewSubmissionRoutes)
  .use(TranscriptRoutes)
  .use(RunPortsRoutes)
  .use(RunTerminalRoutes)
  .use(MarketplaceRoutes)
  .use(RunFileRoutes)
  .use(WorkspaceStorageRoutes)
  .use(DelegatedToolCredentialRoutes)
  .use(RunnerRoutes)
  .use(PublicLifecycleApiRoutes)
  .use(DataLifecycleRoutes)
  .use(DataLifecycleActionRoutes)

export const kitmanApiContract = new Elysia().group('/v1', app =>
  app.use(KitmanApiRoutes).use(createPairingPublicRoutes(clientAddress()))
)
