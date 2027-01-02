import * as BunServices from '@effect/platform-bun/BunServices'
import * as Effect from 'effect/Effect'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as HttpClient from 'effect/http/HttpClient'
import * as Layer from 'effect/Layer'
import { hmacSha256 } from '@kitman/core/crypto'
import * as Redacted from 'effect/Redacted'
import { TaskCommands, TaskQueries, TaskRepository } from '@kitman/tasks/application'
import { PgClient } from '@effect/sql-pg'
import { docsIndex } from '@kitman/mcp/docs'
import {
  CitedProposalAccessLive,
  EmbeddingSourceRegistryLive,
  EmbeddingStore,
  EmbeddingStoreLive,
  FeedbackForwarderFromConfig,
  EventServiceLive,
  KitmanDb,
  ProgramEventsLive,
  MissionReleasesLive,
  DeliveryPolicyStoreLive,
  ExternalEffectLedgerLive,
  type ForgeWrites,
  HostEffectsLive,
  MonitoringConnectionsLive,
  DriftAppLive,
  IntentsAppLive,
  RunStoreLive,
  ProgramRunStoreLive,
  QueryEmbedding,
  QueryEmbeddingLive,
  QueryEmbeddingWaitersLive,
  SimilarKindRegistry,
  SimilarService,
  RelationSuggestionsService,
  makeRelationSuggestionsService,
  makeDecisionSimilarHandler,
  makeDocEmbeddingSource,
  makeDocSimilarHandler,
  makeKitmanFeedbackEmbeddingSource,
  makeKitmanFeedbackSimilarHandler,
  makeMemorySimilarHandler,
  makeReviewFindingSimilarHandler,
  makeRunOutputSimilarHandler,
  makeSimilarKindRegistry,
  makeSimilarService,
  makeTaskSimilarHandler,
  ConfirmedFeedbackFiler,
  TasteMemoryProposer,
  RunLauncherLive,
  RunOperationsLive,
  SecretKeyringLive,
  SecretStoreLive,
  NetworkHostStoreLive,
  PolicyStoreLive,
  RegistryConnectionStoreLive,
  OwnersLive,
  KitStoreLive,
  DeployBindingStoreLive,
  ScheduleDispatcherLive,
  ScheduleHostLive,
  ScheduleVersionStoreLive,
  TaskEventAdmissionLive,
  MissionEventsLive,
  TaskRunsLive,
  VisionEventAdmissionLive,
  MeasureSchedulesLive,
  TranscriptStoreLive,
  ReleaseTriggersLive,
  BranchSyncsLive,
  RunDiffStatsLive,
  ReleaseRecordsLive,
  DeliveryTargetsLive,
  WebAppUrl,
  decisionEmbeddingSource,
  memoryEmbeddingSource,
  reviewFindingEmbeddingSource,
  runOutputEmbeddingSource,
  taskEmbeddingSource
} from '@kitman/application'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { AgentBindingsLive } from './auth/agent-actor'
import { BetterAuthLive } from './auth/auth'
import { AppConfig, AppConfigLive } from './infra/config'
import { DbLive, KitmanDbFromApiDbLive, PgClientLive } from './infra/db'
import { RunnerServiceLive } from './services/runner.service'
import { DelegatedToolCredentialServiceLive } from './services/delegated-tool-credential.service'
import { AgentToolServiceLive } from './services/agent-tool.service'
import { A2aBridgeServiceLive } from './services/a2a-bridge.service'
import {
  AssetStorageServiceLive,
  ObjectStorageLive,
  RunFileStoreAppLive,
  WorkspaceStorageLive
} from './services/asset-storage.service'
import { AuditServiceLive } from './services/audit.service'
import { ApprovalQueueServiceLive } from './services/approval-queue.service'
import { ContextFeedbackServiceLive } from './services/context-feedback.service'
import { ContextPackServiceLive } from './services/context-pack.service'
import { ChangeRequestServiceLive } from './services/change-request.service'
import { ChangeRequestProviderServiceLive } from './services/change-request-provider.service'
import { GithubAppServiceLive } from './services/github-app.service'
import { GitlabOAuthServiceLive } from './services/gitlab-oauth.service'
import {
  DeployFileReaderLive,
  ForgeWritesLive,
  ReleaseCommandReaderLive,
  ReleaseHistoriesLive
} from './services/forge-writes.service'
import { MarketplaceCatalogLive, MarketplaceServiceLive } from './services/marketplace.service'
import { RepositoryReadinessServiceLive } from './services/repository-readiness.service'
import { CredentialEncryptionServiceLive } from './services/credential-encryption.service'
import { ForgeConnectionServiceLive } from './services/forge-connection.service'
import { ForgeTokensLive } from './services/forge-tokens.service'
import { RepoTokensLive } from './services/repo-tokens.service'
import { DataLifecycleServiceLive } from './services/data-lifecycle.service'
import { forgeHttpClient } from './services/forge-http'
import { FollowingServiceLive } from './services/following.service'
import { DecisionServiceLive } from './services/decision.service'
import { TeamServiceLive } from './services/team-context.service'
import { ProposalServiceLive } from './services/proposal.service'
import { RepoBindingServiceLive } from './services/repo-binding.service'
import { CiTokensLive } from './services/ci-tokens'
import { RedactionServiceLive } from './services/redaction.service'
import { LiveEventFanoutPostgresLive } from './services/live-event-fanout.service'
import { RunChangeSignalLive } from './services/run-change-signal'
import { HostedMcpApprovalServiceLive } from './services/hosted-mcp-approval.service'
import { GlobalSearchServiceLive } from './services/global-search.service'
import { LiveEventServiceLive } from './services/live-event.service'
import { MemoryService, MemoryServiceLive } from './services/memory.service'
import { NeverBlockedHostsLive } from './services/never-blocked-hosts'
import { SessionServiceLive } from './services/session.service'
import { TaskServiceLive } from './services/task.service'
import { ForgeContentAccessLive } from './services/forge-content-access.service'
import { TaskAssetServiceLive } from './services/task-asset.service'
import { TaskDependencyServiceLive } from './services/task-dependency.service'
import { TaskParticipationServiceLive } from './services/task-participation.service'
import { TaskExecutionRecordServiceLive } from './services/task-execution-record.service'
import { TaskLinkServiceLive } from './services/task-link.service'
import { TaskThreadServiceLive } from './services/task-thread.service'
import { WorkspaceAccessServiceLive } from './services/workspace-access.service'
import { WorkspaceServiceLive } from './services/workspace.service'
import { KitmanFeedbackService, KitmanFeedbackServiceLive } from './services/kitman-feedback.service'
import { WorkspaceSetupServiceLive } from './services/workspace-setup.service'
import { PairingServiceLive } from './services/pairing.service'
import { SignInOnboardingLive } from './services/sign-in-onboarding'
import { PersonErasureLive } from './services/person-erasure'
import { MemberDepartureLive } from './services/member-departure'
import { ScopeDirectoryServiceLive } from './services/scope-directory.service'
import { RunServiceLive } from './services/run.service'
import { DeliveryOperationServiceLive } from './services/delivery-operation.service'

const InfraLive = DbLive.pipe(Layer.provideMerge(PgClientLive), Layer.provide(AppConfigLive))

const ApplicationDbLive = KitmanDbFromApiDbLive.pipe(Layer.provide(InfraLive))

const KitStoreAppLive = KitStoreLive.pipe(Layer.provide(ApplicationDbLive))

const OrchestrationPortsAppLive = Layer.mergeAll(
  TaskEventAdmissionLive,
  VisionEventAdmissionLive,
  MeasureSchedulesLive,
  RunLauncherLive,
  MissionEventsLive,
  TaskRunsLive
).pipe(Layer.provide(Layer.merge(ApplicationDbLive, NotificationsPgLive.pipe(Layer.provide(PgClientLive)))))

const TasksAppLive = TasksLive.pipe(
  Layer.provide(OrchestrationPortsAppLive),
  Layer.provide(PgClientLive),
  Layer.provide(AppConfigLive)
)

/** The database, with the Notifications port that writes in its transactions. */
const NotifyingDbLive = Layer.merge(ApplicationDbLive, TasksAppLive)

const AuditServiceAppLive = AuditServiceLive.pipe(Layer.provide(InfraLive))

const ApprovalQueueServiceAppLive = ApprovalQueueServiceLive.pipe(Layer.provide(InfraLive))

const RedactionServiceAppLive = RedactionServiceLive.pipe(Layer.provide(InfraLive))

const WorkspaceAccessAppLive = WorkspaceAccessServiceLive.pipe(Layer.provide(Layer.mergeAll(BetterAuthLive, InfraLive)))

const DataLifecycleServiceAppLive = DataLifecycleServiceLive.pipe(
  Layer.provide(Layer.mergeAll(InfraLive, WorkspaceAccessAppLive))
)

const ApiEmbeddingSourceRegistryLive = Layer.unwrap(
  Effect.map(AppConfig, config =>
    EmbeddingSourceRegistryLive([
      taskEmbeddingSource,
      memoryEmbeddingSource,
      decisionEmbeddingSource,
      runOutputEmbeddingSource,
      reviewFindingEmbeddingSource,
      makeKitmanFeedbackEmbeddingSource({ destination: config.feedback }),
      makeDocEmbeddingSource({ guides: docsIndex, kitmanVersion: config.build?.version })
    ])
  )
).pipe(Layer.provide(AppConfigLive))

const ApiSimilarKindRegistryLive = Layer.effect(
  SimilarKindRegistry,
  Effect.gen(function* () {
    const config = yield* AppConfig
    const db = yield* KitmanDb
    const tasks = yield* TaskRepository

    return makeSimilarKindRegistry([
      makeTaskSimilarHandler({ db, tasks }),
      makeMemorySimilarHandler({ db }),
      makeDecisionSimilarHandler({ db }),
      makeRunOutputSimilarHandler({ db }),
      makeReviewFindingSimilarHandler({ db }),
      makeKitmanFeedbackSimilarHandler({ db, destination: config.feedback }),
      makeDocSimilarHandler({ db })
    ])
  })
).pipe(Layer.provide(Layer.mergeAll(AppConfigLive, ApplicationDbLive, TasksAppLive)))

const WorkspaceServiceAppLive = WorkspaceServiceLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      BetterAuthLive,
      InfraLive,
      TasksAppLive,
      KitStoreAppLive,
      WorkspaceAccessAppLive,
      ApiEmbeddingSourceRegistryLive,
      ApiSimilarKindRegistryLive
    )
  ),
  Layer.provide(AppConfigLive)
)

const FeedbackForwarderAppLive = FeedbackForwarderFromConfig.pipe(
  Layer.provide(Layer.merge(NotifyingDbLive, FetchHttpClient.layer))
)

const KitmanFeedbackServiceAppLive = KitmanFeedbackServiceLive.pipe(
  Layer.provide(Layer.mergeAll(ApplicationDbLive, TasksAppLive, WorkspaceAccessAppLive, FeedbackForwarderAppLive)),
  Layer.provide(AppConfigLive)
)

const WorkspaceSetupServiceAppLive = WorkspaceSetupServiceLive.pipe(
  Layer.provide(Layer.mergeAll(InfraLive, WorkspaceAccessAppLive))
)

const SignInOnboardingAppLive = SignInOnboardingLive.pipe(
  Layer.provide(Layer.mergeAll(BetterAuthLive, InfraLive, WorkspaceServiceAppLive))
)

const HostedMcpApprovalServiceAppLive = HostedMcpApprovalServiceLive.pipe(
  Layer.provide(Layer.mergeAll(InfraLive, WorkspaceAccessAppLive, TasksAppLive))
)

const TeamServiceAppLive = TeamServiceLive.pipe(Layer.provide(InfraLive))

const ScopeDirectoryServiceAppLive = ScopeDirectoryServiceLive.pipe(Layer.provide(InfraLive))

const GlobalSearchServiceAppLive = GlobalSearchServiceLive.pipe(Layer.provide(InfraLive))

const LiveEventFanoutAppLive = LiveEventFanoutPostgresLive.pipe(Layer.provide(AppConfigLive))

const ForgeContentAccessAppLive = ForgeContentAccessLive.pipe(Layer.provide(WorkspaceAccessAppLive))

const CitedProposalAccessAppLive = CitedProposalAccessLive.pipe(Layer.provide(ApplicationDbLive))

const LiveEventServiceAppLive = LiveEventServiceLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      InfraLive,
      WorkspaceAccessAppLive,
      LiveEventFanoutAppLive,
      ForgeContentAccessAppLive,
      CitedProposalAccessAppLive
    )
  )
)

const ObjectStorageAppLive = ObjectStorageLive.pipe(Layer.provide(AppConfigLive), Layer.provide(BunServices.layer))

const AssetStorageAppLive = AssetStorageServiceLive.pipe(
  Layer.provide(Layer.mergeAll(AppConfigLive, ObjectStorageAppLive))
)

const TaskThreadServiceAppLive = TaskThreadServiceLive.pipe(
  Layer.provide(Layer.mergeAll(InfraLive, WorkspaceAccessAppLive, LiveEventServiceAppLive, TasksAppLive))
)

const TaskAssetServiceAppLive = TaskAssetServiceLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      InfraLive,
      WorkspaceAccessAppLive,
      AssetStorageAppLive,
      LiveEventServiceAppLive,
      WorkspaceStorageLive.pipe(Layer.provide(AppConfigLive))
    )
  )
)

const TaskLinkServiceAppLive = TaskLinkServiceLive.pipe(
  Layer.provide(Layer.mergeAll(InfraLive, WorkspaceAccessAppLive, LiveEventServiceAppLive))
)

const TaskDependencyServiceAppLive = TaskDependencyServiceLive.pipe(
  Layer.provide(Layer.mergeAll(InfraLive, WorkspaceAccessAppLive, LiveEventServiceAppLive))
)

const TaskParticipationServiceAppLive = TaskParticipationServiceLive.pipe(
  Layer.provide(Layer.mergeAll(InfraLive, WorkspaceAccessAppLive, LiveEventServiceAppLive))
)

const CredentialEncryptionServiceAppLive = CredentialEncryptionServiceLive.pipe(Layer.provide(AppConfigLive))

const ForgeConnectionServiceAppLive = ForgeConnectionServiceLive.pipe(
  Layer.provide(Layer.mergeAll(InfraLive, CredentialEncryptionServiceAppLive, AppConfigLive))
)

const RepoTokensAppLive = RepoTokensLive.pipe(
  Layer.provide(Layer.mergeAll(InfraLive, SecretKeyringLive, ForgeConnectionServiceAppLive))
)

const ForgeTokensAppLive = ForgeTokensLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      InfraLive,
      TasksAppLive,
      CredentialEncryptionServiceAppLive,
      ForgeConnectionServiceAppLive,
      RepoTokensAppLive
    )
  )
)

const ChangeRequestServiceAppLive = ChangeRequestServiceLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      InfraLive,
      WorkspaceAccessAppLive,
      LiveEventServiceAppLive,
      CredentialEncryptionServiceAppLive,
      ForgeConnectionServiceAppLive,
      TasksAppLive,
      Layer.suspend(() => RunServiceAppLive),
      Layer.suspend(() => EventServiceAppLive)
    )
  )
)

const RepoBindingServiceAppLive = RepoBindingServiceLive.pipe(
  Layer.provide(Layer.mergeAll(InfraLive, CredentialEncryptionServiceAppLive, ForgeConnectionServiceAppLive))
)

const ProposalServiceAppLive = ProposalServiceLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      InfraLive,
      WorkspaceAccessAppLive,
      TasksAppLive,
      Layer.suspend(() => MemoryServiceAppLive)
    )
  )
)

const DecisionServiceAppLive = DecisionServiceLive.pipe(
  Layer.provide(Layer.mergeAll(InfraLive, ProposalServiceAppLive, WorkspaceAccessAppLive))
)

const TaskServiceAppLive = TaskServiceLive.pipe(Layer.provide(Layer.merge(InfraLive, TasksAppLive)))

const FollowingServiceAppLive = FollowingServiceLive.pipe(
  Layer.provide(Layer.mergeAll(InfraLive, WorkspaceAccessAppLive, LiveEventServiceAppLive))
)

const QueryEmbeddingWaitersAppLive = QueryEmbeddingWaitersLive

const EmbeddingStoreAppLive = EmbeddingStoreLive.pipe(Layer.provide(ApplicationDbLive))

const QueryEmbeddingAppLive = QueryEmbeddingLive.pipe(
  Layer.provide(Layer.mergeAll(ApplicationDbLive, QueryEmbeddingWaitersAppLive))
)

const SimilarServiceAppLive = Layer.effect(
  SimilarService,
  Effect.gen(function* () {
    const config = yield* AppConfig
    const db = yield* KitmanDb
    const registry = yield* SimilarKindRegistry
    const embeddingStore = yield* EmbeddingStore
    const queryEmbedding = yield* QueryEmbedding
    const cursorSecret = hmacSha256(Redacted.value(config.betterAuthSecret), 'kitman:similar-cursor:v1', 'base64url')

    return makeSimilarService({
      db,
      registry,
      embeddingStore,
      queryEmbedding,
      cursorSecret
    })
  })
).pipe(
  Layer.provide(
    Layer.mergeAll(
      AppConfigLive,
      ApplicationDbLive,
      ApiSimilarKindRegistryLive,
      EmbeddingStoreAppLive,
      QueryEmbeddingAppLive
    )
  )
)

const ContextPackServiceAppLive = ContextPackServiceLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      InfraLive,
      AuditServiceAppLive,
      WorkspaceAccessAppLive,
      LiveEventServiceAppLive,
      ForgeContentAccessLive.pipe(Layer.provide(WorkspaceAccessAppLive)),
      SimilarServiceAppLive,
      ApiSimilarKindRegistryLive
    )
  )
)

const SessionServiceAppLive = SessionServiceLive.pipe(
  Layer.provide(Layer.mergeAll(InfraLive, AuditServiceAppLive, WorkspaceAccessAppLive, LiveEventServiceAppLive))
)

const MemoryServiceAppLive = MemoryServiceLive.pipe(
  Layer.provide(
    Layer.mergeAll(InfraLive, AuditServiceAppLive, WorkspaceAccessAppLive, LiveEventServiceAppLive, TasksAppLive)
  )
)

const ContextFeedbackServiceAppLive = ContextFeedbackServiceLive.pipe(
  Layer.provide(Layer.mergeAll(InfraLive, WorkspaceAccessAppLive, ProposalServiceAppLive))
)

const DeliveryPolicyStoreAppLive = DeliveryPolicyStoreLive.pipe(Layer.provide(NotifyingDbLive))

const ExternalEffectLedgerAppLive = ExternalEffectLedgerLive.pipe(Layer.provide(ApplicationDbLive))

const DeliveryOperationServiceAppLive = DeliveryOperationServiceLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      InfraLive,
      WorkspaceAccessAppLive,
      CredentialEncryptionServiceLive,
      ForgeConnectionServiceAppLive,
      DeliveryPolicyStoreAppLive,
      ExternalEffectLedgerAppLive
    )
  )
)

const SecretStoreAppLive = SecretStoreLive.pipe(Layer.provide(Layer.merge(ApplicationDbLive, SecretKeyringLive)))

const NetworkHostStoreAppLive = NetworkHostStoreLive.pipe(
  Layer.provide(
    Layer.merge(
      ApplicationDbLive,
      NeverBlockedHostsLive.pipe(Layer.provide(Layer.merge(AppConfigLive, ObjectStorageAppLive)))
    )
  )
)

const PolicyStoreAppLive = PolicyStoreLive.pipe(Layer.provide(ApplicationDbLive))

/** Registries are hosts a person names, so calls to them get the forge client's guard against non-public addresses. */
const RegistryConnectionStoreAppLive = RegistryConnectionStoreLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      ApplicationDbLive,
      SecretKeyringLive,
      Layer.effect(HttpClient.HttpClient, forgeHttpClient(undefined).pipe(Effect.orDie))
    )
  )
)

const OwnersAppLive = OwnersLive.pipe(Layer.provide(Layer.merge(ApplicationDbLive, SecretKeyringLive)))

const TranscriptStoreAppLive = TranscriptStoreLive.pipe(Layer.provide(Layer.merge(NotifyingDbLive, SecretStoreAppLive)))

const PersonErasureAppLive = PersonErasureLive.pipe(
  Layer.provide(Layer.mergeAll(BetterAuthLive, TranscriptStoreAppLive, TasksAppLive))
)

const MemberDepartureAppLive = MemberDepartureLive.pipe(Layer.provide(Layer.merge(BetterAuthLive, TasksAppLive)))

const MarketplaceServiceAppLive = MarketplaceServiceLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      WorkspaceAccessAppLive,
      ApplicationDbLive,
      KitStoreAppLive,
      MarketplaceCatalogLive.pipe(Layer.provide(BunServices.layer))
    )
  )
)

const IntentsLayer = IntentsAppLive.pipe(Layer.provide(NotifyingDbLive))

const DriftLayer = DriftAppLive.pipe(Layer.provide(NotifyingDbLive))

const RunServiceAppLive = RunServiceLive.pipe(Layer.provide(Layer.merge(NotifyingDbLive, SecretStoreAppLive)))

const ConfirmedFeedbackFilerAppLive = Layer.effect(
  ConfirmedFeedbackFiler,
  Effect.gen(function* () {
    return (yield* KitmanFeedbackService).confirmedFiler
  })
).pipe(Layer.provide(KitmanFeedbackServiceAppLive))

const TasteMemoryProposerAppLive = Layer.effect(
  TasteMemoryProposer,
  Effect.gen(function* () {
    const memories = yield* MemoryService

    return TasteMemoryProposer.of({
      propose: ({ runId, workspaceId, actsFor, subject, decisionId, content }) =>
        memories
          .propose(
            {
              actorType: 'delegated_agent',
              actorId: `run:${runId}`,
              delegatedByUserId: actsFor,
              toolName: 'loop'
            },
            workspaceId,
            { ...subject, kind: 'taste', content, sourceType: 'decision', sourceId: decisionId }
          )
          .pipe(
            Effect.map(memory =>
              memory.status === 'already_proposed'
                ? { status: memory.status }
                : { status: 'proposed' as const, memoryId: memory.id }
            )
          )
    })
  })
).pipe(Layer.provide(MemoryServiceAppLive))

const RelationSuggestionsServiceAppLive = Layer.effect(
  RelationSuggestionsService,
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const sql = yield* PgClient.PgClient
    const similar = yield* SimilarService
    const taskRepository = yield* TaskRepository
    const taskQueries = yield* TaskQueries
    const taskCommands = yield* TaskCommands

    return makeRelationSuggestionsService({
      db,
      sql,
      similar,
      taskRepository,
      taskQueries,
      taskCommands
    })
  })
).pipe(Layer.provide(Layer.mergeAll(ApplicationDbLive, PgClientLive, SimilarServiceAppLive, TasksAppLive)))

const ProgramRunStoreAppLive = ProgramRunStoreLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      ApplicationDbLive,
      SecretStoreAppLive,
      TasksAppLive,
      ObjectStorageAppLive,
      ConfirmedFeedbackFilerAppLive,
      TasteMemoryProposerAppLive,
      ApiEmbeddingSourceRegistryLive,
      QueryEmbeddingWaitersAppLive,
      SimilarServiceAppLive,
      DeployFileReaderLive.pipe(Layer.provide(Layer.mergeAll(InfraLive, ForgeConnectionServiceAppLive)))
    )
  )
)

const DeployBindingStoreAppLive = DeployBindingStoreLive.pipe(Layer.provide(ApplicationDbLive))

const RunOperationsAppLive = RunOperationsLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      ApplicationDbLive,
      ProgramRunStoreAppLive,
      TasksAppLive,
      RunChangeSignalLive.pipe(Layer.provide(LiveEventFanoutAppLive))
    )
  )
)

const TaskExecutionRecordServiceAppLive = TaskExecutionRecordServiceLive.pipe(
  Layer.provide(Layer.merge(InfraLive, RunOperationsAppLive))
)

const AgentToolServiceAppLive = AgentToolServiceLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      ContextPackServiceAppLive,
      ContextFeedbackServiceAppLive,
      MemoryServiceAppLive,
      TeamServiceAppLive,
      ChangeRequestServiceAppLive,
      RepoBindingServiceAppLive,
      SessionServiceAppLive,
      TaskServiceAppLive,
      TaskThreadServiceAppLive,
      TaskLinkServiceAppLive,
      TaskDependencyServiceAppLive,
      TaskParticipationServiceAppLive,
      TaskExecutionRecordServiceAppLive,
      TaskAssetServiceAppLive,
      WorkspaceAccessAppLive,
      WorkspaceServiceAppLive,
      KitmanFeedbackServiceAppLive
    )
  )
)

const ProgramEventsAppLive = ProgramEventsLive.pipe(Layer.provide(NotifyingDbLive))

const EventServiceAppLive = EventServiceLive.pipe(Layer.provide(Layer.mergeAll(NotifyingDbLive, ProgramEventsAppLive)))

const WebAppUrlLive = Layer.effect(
  WebAppUrl,
  Effect.map(AppConfig, config => config.webAppUrl ?? config.betterAuthUrl)
).pipe(Layer.provide(AppConfigLive))

const ReleaseHistoriesAppLive = ReleaseHistoriesLive.pipe(
  Layer.provide(Layer.mergeAll(InfraLive, ForgeConnectionServiceAppLive))
)

const HostEffectsAppLive = HostEffectsLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      ProgramRunStoreAppLive,
      ExternalEffectLedgerAppLive,
      EventServiceAppLive,
      WebAppUrlLive,
      ApplicationDbLive,
      TasksAppLive,
      ReleaseHistoriesAppLive
    )
  )
)

const BranchSyncsAppLive = BranchSyncsLive.pipe(Layer.provide(Layer.mergeAll(ApplicationDbLive, TasksAppLive)))

const RunDiffStatsAppLive = RunDiffStatsLive.pipe(
  Layer.provide(Layer.mergeAll(ApplicationDbLive, SecretStoreAppLive, SimilarServiceAppLive))
)

const ReleaseRecordsAppLive = ReleaseRecordsLive.pipe(
  Layer.provide(Layer.mergeAll(ApplicationDbLive, TasksAppLive, ReleaseHistoriesAppLive))
)

const RunFileStoreProvidedLive = RunFileStoreAppLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      AppConfigLive,
      ApplicationDbLive,
      ObjectStorageAppLive,
      WorkspaceStorageLive.pipe(Layer.provide(AppConfigLive))
    )
  )
)

const RunnerServiceAppLive = RunnerServiceLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      InfraLive,
      RegistryConnectionStoreAppLive,
      TasksAppLive,
      WorkspaceAccessAppLive,
      RunServiceAppLive,
      LiveEventServiceAppLive,
      LiveEventFanoutAppLive,
      ContextPackServiceAppLive,
      ProgramRunStoreAppLive,
      SecretStoreAppLive,
      NetworkHostStoreAppLive,
      PolicyStoreAppLive,
      TranscriptStoreAppLive,
      HostEffectsAppLive,
      ForgeContentAccessAppLive,
      ForgeTokensAppLive,
      MemoryServiceAppLive,
      ProposalServiceAppLive,
      TasksAppLive,
      ObjectStorageAppLive,
      RunFileStoreProvidedLive
    )
  )
)

const PairingServiceAppLive = PairingServiceLive.pipe(
  Layer.provide(Layer.mergeAll(BetterAuthLive, InfraLive, WorkspaceAccessAppLive, RunnerServiceAppLive))
)

const RunStoreAppLive = RunStoreLive.pipe(Layer.provide(ApplicationDbLive))

const ScheduleVersionStoreAppLive = ScheduleVersionStoreLive.pipe(Layer.provide(ApplicationDbLive))

const ChangeRequestProviderServiceAppLive = ChangeRequestProviderServiceLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      InfraLive,
      TasksAppLive,
      CredentialEncryptionServiceLive,
      ForgeConnectionServiceAppLive,
      LiveEventServiceAppLive,
      EventServiceAppLive,
      ReleaseRecordsAppLive
    )
  )
)

const MonitoringConnectionsAppLive = MonitoringConnectionsLive.pipe(
  Layer.provide(Layer.mergeAll(ApplicationDbLive, CredentialEncryptionServiceLive, EventServiceAppLive))
)

const ScheduleDispatcherAppLive = ScheduleDispatcherLive.pipe(Layer.provide(ApplicationDbLive))

const ScheduleHostAppLive = ScheduleHostLive.pipe(
  Layer.provide(Layer.mergeAll(ApplicationDbLive, ScheduleDispatcherAppLive, EventServiceAppLive))
)

const AppServices = Layer.mergeAll(
  InfraLive,
  ApplicationDbLive,
  TasksAppLive,
  AuditServiceAppLive,
  ApprovalQueueServiceAppLive,
  RedactionServiceAppLive,
  DataLifecycleServiceAppLive,
  CredentialEncryptionServiceLive,
  BetterAuthLive,
  AgentBindingsLive.pipe(Layer.provide(InfraLive)),
  DelegatedToolCredentialServiceLive.pipe(Layer.provide(InfraLive)),
  A2aBridgeServiceLive,
  RunnerServiceAppLive,
  TeamServiceAppLive,
  GlobalSearchServiceAppLive,
  SimilarServiceAppLive,
  RelationSuggestionsServiceAppLive,
  ChangeRequestProviderServiceAppLive,
  ChangeRequestServiceAppLive,
  DeliveryOperationServiceAppLive,
  RepoBindingServiceAppLive,
  ForgeConnectionServiceAppLive,
  ForgeTokensAppLive,
  RepoTokensAppLive,
  GithubAppServiceLive.pipe(
    Layer.provide(
      Layer.mergeAll(ForgeConnectionServiceAppLive, ChangeRequestProviderServiceAppLive, WorkspaceAccessAppLive)
    )
  ),
  GitlabOAuthServiceLive.pipe(Layer.provide(Layer.merge(ForgeConnectionServiceAppLive, WorkspaceAccessAppLive))),
  ProposalServiceAppLive,
  DecisionServiceAppLive,
  LiveEventServiceAppLive,
  MemoryServiceAppLive,
  FollowingServiceAppLive,
  HostedMcpApprovalServiceAppLive,
  ScopeDirectoryServiceAppLive,
  SessionServiceAppLive,
  TaskThreadServiceAppLive,
  TaskLinkServiceAppLive,
  TaskDependencyServiceAppLive,
  TaskParticipationServiceAppLive,
  TaskExecutionRecordServiceAppLive,
  TaskAssetServiceAppLive,
  AssetStorageAppLive,
  RunFileStoreProvidedLive,
  ForgeContentAccessLive.pipe(Layer.provide(WorkspaceAccessAppLive)),
  ContextPackServiceAppLive,
  ContextFeedbackServiceAppLive,
  RunStoreAppLive,
  ProgramRunStoreAppLive,
  RunOperationsAppLive,
  SecretStoreAppLive,
  NetworkHostStoreAppLive,
  PolicyStoreAppLive,
  RegistryConnectionStoreAppLive,
  OwnersAppLive,
  KitStoreAppLive,
  DeployBindingStoreAppLive,
  CiTokensLive,
  ScheduleVersionStoreAppLive,
  EventServiceAppLive,
  ProgramEventsAppLive,
  MonitoringConnectionsAppLive,
  IntentsLayer,
  DriftLayer,
  HostEffectsAppLive,
  ScheduleDispatcherAppLive,
  ScheduleHostAppLive,
  TaskServiceAppLive,
  AgentToolServiceAppLive,
  WorkspaceServiceAppLive,
  KitmanFeedbackServiceAppLive,
  WorkspaceSetupServiceAppLive,
  PairingServiceAppLive,
  SignInOnboardingAppLive,
  PersonErasureAppLive,
  MemberDepartureAppLive,
  RunServiceAppLive,
  WorkspaceAccessAppLive,
  TranscriptStoreAppLive,
  ReleaseTriggersLive.pipe(Layer.provide(ApplicationDbLive)),
  BranchSyncsAppLive,
  RunDiffStatsAppLive,
  ReleaseRecordsAppLive,
  MissionReleasesLive.pipe(Layer.provide(NotifyingDbLive)),
  DeliveryTargetsLive.pipe(Layer.provide(ApplicationDbLive)),
  ForgeContentAccessAppLive,
  CitedProposalAccessAppLive,
  MarketplaceServiceAppLive,
  RepositoryReadinessServiceLive,
  ReleaseCommandReaderLive.pipe(Layer.provide(Layer.mergeAll(InfraLive, ForgeConnectionServiceAppLive)))
).pipe(Layer.provide(AppConfigLive))

/** The API's services, writing to forges through `forgeWrites`. */
export const appLayer = <E>(forgeWrites: Layer.Layer<ForgeWrites, E>) => AppServices.pipe(Layer.provide(forgeWrites))

export const AppLayer = appLayer(
  ForgeWritesLive.pipe(
    Layer.provide(Layer.mergeAll(InfraLive, CredentialEncryptionServiceAppLive, ForgeConnectionServiceAppLive))
  )
)
