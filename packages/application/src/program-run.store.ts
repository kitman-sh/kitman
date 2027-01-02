import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { admissionStore, type AdmissionStore } from './program-run/admission'
import { lifecycleStore, type LifecycleStore } from './program-run/lifecycle'
import { journalStore, type JournalStore } from './program-run/journal'
import { eventWaitsStore, type EventWaitsStore } from './program-run/event-waits'
import { questionsStore, type QuestionsStore } from './program-run/questions'
import { questionThreadStore, type QuestionThreadStore } from './program-run/question-thread'
import { agentStepsStore, type AgentStepsStore } from './program-run/agent-steps'
import { verificationsStore, type VerificationsStore } from './program-run/verifications'
import { artifactsStore, type ArtifactsStore } from './program-run/artifacts'
import { forgeAccessStore, type ForgeAccessStore } from './program-run/forge-access'
import { forgeEffectsStore, type ForgeEffectsStore } from './program-run/forge-effects'
import { planTasksStore, type PlanTasksStore } from './program-run/plan-tasks'
import { transcriptReadsStore, type TranscriptReadsStore } from './program-run/transcript-reads'
import { claimsStore, type ClaimsStore } from './program-run/claims'
import { claimOrderStore, type ClaimOrderStore } from './program-run/claim-order'
import { deploysStore, type DeploysStore } from './program-run/deploys'
import { mergedChangesStore, type MergedChangesStore } from './program-run/merged-changes'
import { blockerDeliveriesStore, type BlockerDeliveriesStore } from './program-run/blocker-deliveries'
import { revertsStore, type RevertsStore } from './program-run/reverts'
import { drivingPmStore, type DrivingPmStore } from './program-run/driving-pm'
import { taskCriteriaStore, type TaskCriteriaStore } from './program-run/task-criteria'
import { missionProposalStore, type MissionProposalStore } from './program-run/mission-proposal'
import { eventReadsStore, type EventReadsStore } from './program-run/event-reads'
import { missionReadsStore, type MissionReadsStore } from './program-run/missions'
import { childRunsStore, type ChildRunsStore } from './program-run/child-runs'
import { retriesStore, type RetriesStore } from './program-run/retries'
import { catchUpStore, type CatchUpStore } from './program-run/catch-up'
import { pmProposalsStore, type PmProposalsStore } from './program-run/pm-proposals'
import { pmConversationStore, type PmConversationStore } from './program-run/pm-conversation'
import { gateStartStore, type GateStartStore } from './program-run/gate-start'
import { missionActivationStore, type MissionActivationStore } from './program-run/mission-activation'
import { parkTaskStore, type ParkTaskStore } from './program-run/park-task'
import { targetDateStore, type TargetDateStore } from './program-run/target-date'
import { missionStandingStore, type MissionStandingStore } from './program-run/mission-standing'
import { pmNonconvergenceStore, type PmNonconvergenceStore } from './program-run/pm-nonconvergence'
import { decisionWriteBackStore, type DecisionWriteBackStore } from './program-run/decision-write-back'
import { decisionOverturnsStore, type DecisionOverturnsStore } from './program-run/decision-overturns'
import { kitmanFaultsStore, type KitmanFaultsStore } from './program-run/kitman-faults'
import { releaseBacklogStore, type ReleaseBacklogStore } from './program-run/release-backlog'
import { missionActivityStore, type MissionActivityStore } from './mission-event-feed'
import { pmStore, type PmStore } from './pm'
import { startedRunsStore, type StartedRunsStore } from './program-run/started-runs'
import { conversationsStore, type ConversationsStore } from './program-run/conversations'
import { capturesStore, type CapturesStore } from './program-run/captures'
import { surfacesStore, type SurfacesStore } from './program-run/surfaces'
import { embeddingWorkUnitsStore, type EmbeddingWorkUnitsStoreValue } from './embedding-work-units'
import { similarStore, type SimilarStore } from './program-run/similar'
import { findingFatesStore, type FindingFatesStore } from './program-run/finding-fates'
import { suggestRelationsStore, type SuggestRelationsStore } from './program-run/suggest-relations'
import { storeContext } from './program-run/shared'

export { maxProgramCrashes, requireLease, type ProgramLease } from './program-run/shared'

export { noReplyWords } from './program-run/question-thread'

export { admitIn, holdForBlockers, namedTask, programDigest, worksOnRepository } from './program-run/admission'

export { recordMergeIn } from './program-run/forge-effects'

export type { ClaimedOrchestration } from './program-run/lifecycle'

export { claimInOrder, type ClaimKind, type ClaimPass, type WorkWaitingOnRunner } from './program-run/claim-order'

export type { ProgramOutcome } from './program-run/journal'

export type { EventBatch, EventRead, ReadEvent } from './program-run/event-reads'

export type {
  MissionPmClaim,
  MissionPmRelease,
  MissionScope,
  MissionsSnapshot,
  PmMission,
  PmMissionWithPermissions
} from './program-run/missions'

export { childRunsOf, type ChildRun } from './program-run/child-runs'

export type { PmRunOf, RetriedRun } from './program-run/retries'

export type { CaughtUpFailure, CaughtUpQuestion, MissionCatchUp } from './program-run/catch-up'

export { NotYourProposal, type ProposedMission, type ProposalGrounds } from './program-run/pm-proposals'

export type { GateStart } from './program-run/gate-start'

export type { TaskParked } from './program-run/park-task'

export type { MissionStanding, MissionWork } from './program-run/mission-standing'

export type {
  DiagnosisGrounds,
  IdleRunStop,
  LessonProposal,
  LessonRequest,
  PmLesson,
  NarrowTaskRequest,
  PurposedRun,
  TaskNarrowed
} from './program-run/pm-nonconvergence'

export type {
  DecisionWriteBackGrounds,
  TasteMemoryDraft,
  TasteMemoryProposalResult,
  WriteBackTasteMemory,
  WriteBackTaskSummary
} from './program-run/decision-write-back'

export type { BlockedOnFeedback, KitmanBugFiled, KitmanBugSending, TasksUnparked } from './program-run/kitman-faults'

export type { BacklogReleased } from './program-run/release-backlog'

export type { RunResult, StartedRun, StartRunRequest } from './program-run/started-runs'

export { startedChildPrefix } from './program-journal'

export { requireStepLease, type ClaimedAgentStep, type ResumedCheckpoint } from './program-run/agent-steps'

export {
  failedTestsField,
  notRunFields,
  requireVerificationLease,
  skippedRerunField,
  verificationChecks,
  verificationChecksBatch,
  type VerificationChecksOptions,
  type VerificationClaim
} from './program-run/verifications'

export type { CaptureClaim } from './program-run/captures'

export type { RunArtifact } from './program-run/artifacts'

export {
  journaledSimilarRefs,
  readJournaledSimilarRefs,
  readJournaledSimilarStepNames,
  similarJournalName
} from './program-run/similar'

export {
  findingFatesJournalName,
  findingFatesStore,
  readFindingFates,
  readJournaledFindingFatesResult
} from './program-run/finding-fates'

export {
  readJournaledSuggestRelationsResult,
  suggestRelationsJournalName,
  suggestRelationsStore
} from './program-run/suggest-relations'

export type {
  ChangeRequestRepository,
  HostEffectTarget,
  IntegrationTarget,
  RunChangeRequestTarget,
  RunReleaseTarget,
  RunTarget
} from './program-run/forge-effects'

export type ProgramRunStoreValue = AdmissionStore &
  LifecycleStore &
  JournalStore &
  EventWaitsStore &
  QuestionsStore &
  QuestionThreadStore &
  AgentStepsStore &
  VerificationsStore &
  ArtifactsStore &
  ForgeAccessStore &
  ForgeEffectsStore &
  PlanTasksStore &
  TranscriptReadsStore &
  ClaimsStore &
  ClaimOrderStore &
  DeploysStore &
  MergedChangesStore &
  BlockerDeliveriesStore &
  RevertsStore &
  TaskCriteriaStore &
  DrivingPmStore &
  MissionProposalStore &
  EventReadsStore &
  MissionReadsStore &
  ChildRunsStore &
  RetriesStore &
  CatchUpStore &
  PmProposalsStore &
  PmConversationStore &
  GateStartStore &
  MissionActivationStore &
  TargetDateStore &
  ParkTaskStore &
  MissionStandingStore &
  PmNonconvergenceStore &
  DecisionWriteBackStore &
  DecisionOverturnsStore &
  KitmanFaultsStore &
  ReleaseBacklogStore &
  PmStore &
  MissionActivityStore &
  StartedRunsStore &
  ConversationsStore &
  SurfacesStore &
  CapturesStore &
  EmbeddingWorkUnitsStoreValue &
  SimilarStore &
  FindingFatesStore &
  SuggestRelationsStore

export class ProgramRunStore extends Context.Service<ProgramRunStore, ProgramRunStoreValue>()('ProgramRunStore') {}

export const ProgramRunStoreLive = Layer.effect(
  ProgramRunStore,
  Effect.map(storeContext, context =>
    ProgramRunStore.of({
      ...admissionStore(context),
      ...lifecycleStore(context),
      ...journalStore(context),
      ...eventWaitsStore(context),
      ...questionsStore(context),
      ...questionThreadStore(context),
      ...agentStepsStore(context),
      ...verificationsStore(context),
      ...artifactsStore(context),
      ...forgeAccessStore(context),
      ...forgeEffectsStore(context),
      ...planTasksStore(context),
      ...transcriptReadsStore(context),
      ...claimOrderStore(context),
      ...claimsStore(context),
      ...deploysStore(context),
      ...mergedChangesStore(context),
      ...blockerDeliveriesStore(context),
      ...revertsStore(context),
      ...taskCriteriaStore(context),
      ...drivingPmStore(context),
      ...missionProposalStore(context),
      ...eventReadsStore(context),
      ...missionReadsStore(context),
      ...childRunsStore(context),
      ...retriesStore(context),
      ...catchUpStore(context),
      ...pmProposalsStore(context),
      ...pmConversationStore(context),
      ...gateStartStore(context),
      ...missionActivationStore(context),
      ...targetDateStore(context),
      ...parkTaskStore(context),
      ...missionStandingStore(context),
      ...pmNonconvergenceStore(context),
      ...decisionWriteBackStore(context),
      ...decisionOverturnsStore(context),
      ...kitmanFaultsStore(context),
      ...releaseBacklogStore(context),
      ...pmStore(context),
      ...missionActivityStore(context),
      ...startedRunsStore(context),
      ...conversationsStore(context),
      ...surfacesStore(context),
      ...capturesStore(context),
      ...embeddingWorkUnitsStore(context.db, context.embeddingSourceRegistry, context.queryEmbeddingWaiters),
      ...similarStore(context),
      ...findingFatesStore(context),
      ...suggestRelationsStore(context)
    })
  )
)
