import type { WorkDomain } from '@kitman/core'
import { matchesAnyPath } from '@kitman/core/check-paths'
import {
  captureCaption,
  checkedOutSurface,
  type CaptureMissingCause,
  type CaptureProblem,
  type DescribedSurfaces,
  type SurfaceRef,
  type SurfaceStage
} from '@kitman/core/surface'
import type { RunSandbox } from '@kitman/core/execution-backend'
import * as Clock from 'effect/Clock'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Context from 'effect/Context'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import type * as Scope from 'effect/Scope'
import { DurableDeferred, Workflow, WorkflowEngine } from 'effect/workflow'
import { actionsOfJournal } from './action'
import {
  DeliveryBaseStep,
  FailureStandingRequest,
  FailureStandingStep,
  hostSteps,
  keptFiles,
  type RecordedEvent
} from './activities'
import { captureDeferred, type CaptureResult, captureVariants, undeclaredBaseline } from './capture'
import {
  type AskInTest,
  type AskerWritingRecord,
  type ChildRun,
  childRunsOfJournal,
  type QuestionMessageRecord,
  type StartedInTest,
  type ScriptedSettlement,
  testParentRunId,
  testRunEvents,
  type TestRunEvents
} from './child-runs'
import { recordScriptedStart, StartedRun, StartRunRequest, StartRunStep, startedRunsOfJournal } from './started-runs'
import { changedSurfacesDeferred, deletedFilesDeferred, surfacesDeferred } from './surfaces'
import { decideInTest, type DecisionSettlement } from './decision-double'
import { questionRepliedEvent, type OpenedInTest } from './open-question'
import { deployTargetOrder } from './deploy-target-order'
import { testPages, type TestPage } from './test-pages'
import type {
  ApproveChangeRequestStep,
  ArtifactStep,
  BranchStep,
  ChangeRequestStep,
  ChangeRequestBetweenStep,
  CloseChangeRequestStep,
  CommentStep,
  CreateTasksStep,
  AlertTaskStep,
  FollowUpStep,
  SplitOffStep,
  CallableLoopsStep,
  DeployTargetStep,
  BlockersInBaseStep,
  FindingFatesStep,
  SuggestRelationsStep,
  SimilarStep,
  LiveBranchesStep,
  MergedChangeRequestStep,
  DraftUpdateStep,
  RecordMeasureStep,
  MissionStandingStep,
  MissionWorkStep,
  ReadEventsStep,
  FileStep,
  IntegrationBranchStep,
  MergeChangeRequestStep,
  NoteStep,
  OpenChangeRequestsStep,
  OwnChangeRequestsStep,
  PipelineStatusStep,
  ProjectActivityStep,
  ProposeStep,
  RecordDeployStep,
  PrepareCommandReleaseStep,
  RecordReleaseStep,
  ReleaseStep,
  VerifyCommandReleaseStep,
  RerunPipelineStep,
  ReportPipelineStep,
  ReviewThreadsStep,
  DeleteBranchStep,
  RunTelemetryStep,
  ComparisonTasksStep,
  TranscriptsStep,
  WriteBackStep,
  KitmanHostStep
} from './activities'
import type {
  AnyHostStep,
  HostStepDefinition,
  HostStepRun,
  HostStepServices as HostStepServicesOf,
  SharedInTestRun
} from './host-step'
import { capabilitiesOf, type LoopCapability, type LoopDefinition } from './define'
import { LoopRunContext, partialRunContext, type PartialRunContext, type RunContext } from './run-context'
import { agentRoundOf } from '@kitman/core/agent-round'
import { needsDecisionCode, needsDecisionReason } from '@kitman/core/needs-decision'
import type { ResourceClass } from '@kitman/core/resource-class'
import * as RuntimeType from '@kitman/core/runtime-type'
import { overranReason, type StepTime } from '@kitman/core/step-time'
import type { MeasureEvidence } from '@kitman/core/work-unit'
import type { AnswerSchema } from '@kitman/core/question-answer'
import { decodeAnswerSchema } from '@kitman/core/question-answer'
import { decisionAnswerProblem, type DecisionDeclaration, type PmQuestionRequest } from '@kitman/core/decision-question'
import type { VerifyResult } from './evidence'
import { claimDeferred, claimEndDeferred, holdingTheRun, letGoDeferred, type ClaimResult } from './claims'
import { measureDeferred } from './measure'
import { outsideVisits } from './step'
import { profileDeferred, type ProfileRead } from './profile'
import { resolveDeferred } from './resolve'
import { type Train, trainDeferred } from './train'
import { type DeployOutcome, deployDeferred } from './deploy'
import { type TagVersions, versionsDeferred } from './versions'
import { type Comparison, compareDeferred } from './compare'
import { type ProfileChange, profileChangeDeferred } from './profile-change'
import { type ReleaseBuild, releaseBuildDeferred } from './release-build'
import { type CommandResult, commandDeferred } from './command'
import { conversationDeferred, type ConversationSettled } from './converse'
import {
  inResourceClass,
  agentDeferredNamed,
  answerDeferred,
  structuredAnswerDeferred,
  childDeferred,
  decisionDeferred,
  ChildFailed,
  eventDeferred,
  InputInvalid,
  LoopHost,
  LoopRun,
  QuestionClosed,
  StepFailed,
  verifyDeferred,
  WaitTimedOut,
  type AgentWorkLaunch,
  type CaptureLaunch,
  type ChangeToApply,
  type DeployLaunch,
  type CommandLaunch,
  type VersionsLaunch,
  type CompareLaunch,
  type SurfacesLaunch,
  type ProfileChangeLaunch,
  type ReleaseBuildLaunch,
  type TrainLaunch,
  type ConversationLaunch,
  type EventWaitLaunch,
  type QuestionLaunch,
  type DecisionLaunch,
  type LoopEvent,
  type ScriptedVisit,
  type StepRecord,
  type StoppedLaunch,
  type VisitRecord,
  type VerificationLaunch
} from './steps'

/** Activity and deferred results, encoded as JSON; replaying from it runs no Activity again. */
export const LoopJournal = Schema.Struct({
  activities: Schema.Record(Schema.String, Schema.Json),
  deferreds: Schema.Record(Schema.String, Schema.Json)
})

export type LoopJournal = typeof LoopJournal.Type

export class ScriptedFailure extends Data.TaggedClass('ScriptedFailure')<{
  readonly reason: string
  readonly code?: string
  readonly time?: StepTime
}> {}

/** Scripts an agent Step whose agent asks `decision` with the Kitman MCP ask tool, instead of submitting an Output. */
export class ScriptedAsk extends Data.TaggedClass('ScriptedAsk')<{ readonly decision: string }> {}

export const scriptedAsk = (decision: string) => new ScriptedAsk({ decision })

/** What Kitman does with an agent's ask: refuses it when the Step may ask nobody; testLoop answers none otherwise. */
const askedOrScripted = (scripted: ScriptedRound | undefined, launch: Pick<AgentWorkLaunch, 'questions'>) =>
  scripted instanceof ScriptedAsk
    ? new ScriptedFailure({
        reason:
          launch.questions === 'refuse'
            ? needsDecisionReason(scripted.decision)
            : `the agent asked "${scripted.decision}", which testLoop does not answer`
      })
    : scripted

/** The id a test Run gives the Child Run a `call` Step started, which names its Loop and the Step. */
export const testCalledRunId = (loop: string, step: string) => `test-call:${loop}:${encodeURIComponent(step)}`

/** Scripts an agent Step that ran past its time budget; `time` when it waited on an answer meanwhile. */
export const scriptedOverrun = (time?: StepTime) =>
  new ScriptedFailure({ reason: overranReason(time), ...(time === undefined ? undefined : { time }) })

/** Scripts a failed agent Step or Child Run, or a verify, command, runDeploy or host Step Kitman refused with its `code`. */
export const scriptedFailure = (reason: string, code?: string) =>
  new ScriptedFailure(code === undefined ? { reason } : { reason, code })

type Scripted = Schema.Json | ScriptedFailure

/** An agent Step's scripted round: its Output, its failure, or the decision its agent asks. */
type ScriptedRound = Scripted | ScriptedAsk

type RunOf<Step> =
  Step extends HostStepDefinition<string, string, infer Request, infer Result> ? HostStepRun<Request, Result> : never

/** What each host Step does, by its id. */
export type HostStepImplementations = { readonly [Step in KitmanHostStep as Step['id']]: RunOf<Step> }

/** Implements every host Step from one function of its definition. */
export const hostStepImplementations = (implement: (step: AnyHostStep) => HostStepRun<unknown, unknown>) =>
  // SAFETY: each id gets what `implement` made of that id's own definition, so it has that Step's signature.
  Object.fromEntries(hostSteps.map(step => [step.id, implement(step)])) as HostStepImplementations

/** The host Steps grouped by the services they had before `defineStep`, as `testLoop`'s `activities` replaces them. */
export type HostActivities = {
  readonly changeRequest: {
    readonly run: RunOf<typeof ChangeRequestStep>
    readonly between: RunOf<typeof ChangeRequestBetweenStep>
  }
  readonly writeBack: { readonly run: RunOf<typeof WriteBackStep> }
  readonly artifact: { readonly run: RunOf<typeof ArtifactStep> }
  readonly file: { readonly run: RunOf<typeof FileStep> }
  readonly note: { readonly run: RunOf<typeof NoteStep> }
  readonly comment: { readonly run: RunOf<typeof CommentStep> }
  readonly createTasks: { readonly run: RunOf<typeof CreateTasksStep> }
  readonly alertTask: { readonly run: RunOf<typeof AlertTaskStep> }
  readonly followUp: { readonly run: RunOf<typeof FollowUpStep> }
  readonly splitOff: { readonly run: RunOf<typeof SplitOffStep> }
  readonly integrationBranch: { readonly run: RunOf<typeof IntegrationBranchStep> }
  readonly branch: { readonly run: RunOf<typeof BranchStep> }
  readonly mergeChangeRequest: {
    readonly run: RunOf<typeof MergeChangeRequestStep>
    readonly close: RunOf<typeof CloseChangeRequestStep>
    readonly rerun: RunOf<typeof RerunPipelineStep>
    readonly report: RunOf<typeof ReportPipelineStep>
    readonly approve: RunOf<typeof ApproveChangeRequestStep>
  }
  readonly release: {
    readonly run: RunOf<typeof ReleaseStep>
    readonly record: RunOf<typeof RecordReleaseStep>
    readonly prepareCommand: RunOf<typeof PrepareCommandReleaseStep>
    readonly verifyCommand: RunOf<typeof VerifyCommandReleaseStep>
  }
  readonly transcripts: { readonly run: RunOf<typeof TranscriptsStep> }
  readonly runTelemetry: { readonly run: RunOf<typeof RunTelemetryStep> }
  readonly comparisonTasks: { readonly run: RunOf<typeof ComparisonTasksStep> }
  readonly deleteBranch: { readonly run: RunOf<typeof DeleteBranchStep> }
  readonly changeRequestRead: {
    readonly pipeline: RunOf<typeof PipelineStatusStep>
    readonly reviewThreads: RunOf<typeof ReviewThreadsStep>
    readonly opened: RunOf<typeof OpenChangeRequestsStep>
    readonly own: (step: string) => ReturnType<RunOf<typeof OwnChangeRequestsStep>>
    readonly merged: RunOf<typeof MergedChangeRequestStep>
    readonly liveBranches: RunOf<typeof LiveBranchesStep>
  }
  readonly propose: { readonly run: RunOf<typeof ProposeStep> }
  readonly projectActivity: { readonly run: RunOf<typeof ProjectActivityStep> }
  readonly draftUpdate: { readonly run: RunOf<typeof DraftUpdateStep> }
  readonly recordMeasure: { readonly run: RunOf<typeof RecordMeasureStep> }
  readonly loopCatalog: { readonly callable: RunOf<typeof CallableLoopsStep> }
  readonly deploy: {
    readonly record: RunOf<typeof RecordDeployStep>
    readonly target: RunOf<typeof DeployTargetStep>
  }
  readonly startRun: { readonly run: RunOf<typeof StartRunStep> }
  readonly missionStanding: { readonly run: RunOf<typeof MissionStandingStep> }
  readonly missionWork: { readonly run: RunOf<typeof MissionWorkStep> }
  readonly nextEvents: { readonly run: RunOf<typeof ReadEventsStep> }
  readonly blockersInBase: { readonly run: RunOf<typeof BlockersInBaseStep> }
  readonly similar: { readonly run: RunOf<typeof SimilarStep> }
  readonly findingFates: { readonly run: RunOf<typeof FindingFatesStep> }
  readonly suggestRelations: { readonly run: RunOf<typeof SuggestRelationsStep> }
}

type ActivityOverrides = { readonly [K in keyof HostActivities]?: Partial<HostActivities[K]> }

/** The host Steps an `activities` override replaces, by id. */
const overriddenSteps = (
  overrides: ActivityOverrides
): { readonly [id: string]: HostStepRun<unknown, unknown> | undefined } => {
  const own = overrides.changeRequestRead?.own
  const integrationBranch = overrides.integrationBranch?.run

  const replaced = {
    changeRequest: overrides.changeRequest?.run,
    changeRequestBetween: overrides.changeRequest?.between,
    branch: overrides.branch?.run,
    writeBack: overrides.writeBack?.run,
    artifact: overrides.artifact?.run,
    file: overrides.file?.run,
    note: overrides.note?.run,
    comment: overrides.comment?.run,
    createTasks: overrides.createTasks?.run,
    alertTask: overrides.alertTask?.run,
    followUp: overrides.followUp?.run,
    splitOff: overrides.splitOff?.run,
    integrationBranch: overrides.integrationBranch?.run,
    deliveryBase:
      integrationBranch === undefined ? undefined : (_request, step) => integrationBranch({ base: true }, step),
    mergeChangeRequest: overrides.mergeChangeRequest?.run,
    closeChangeRequest: overrides.mergeChangeRequest?.close,
    rerunPipeline: overrides.mergeChangeRequest?.rerun,
    reportPipeline: overrides.mergeChangeRequest?.report,
    approveChangeRequest: overrides.mergeChangeRequest?.approve,
    release: overrides.release?.run,
    recordRelease: overrides.release?.record,
    prepareCommandRelease: overrides.release?.prepareCommand,
    verifyCommandRelease: overrides.release?.verifyCommand,
    transcripts: overrides.transcripts?.run,
    runTelemetry: overrides.runTelemetry?.run,
    comparisonTasks: overrides.comparisonTasks?.run,
    deleteBranch: overrides.deleteBranch?.run,
    pipelineStatus: overrides.changeRequestRead?.pipeline,
    reviewThreads: overrides.changeRequestRead?.reviewThreads,
    openChangeRequests: overrides.changeRequestRead?.opened,
    ownChangeRequests: own === undefined ? undefined : (_request, step) => own(step),
    propose: overrides.propose?.run,
    projectActivity: overrides.projectActivity?.run,
    draftUpdate: overrides.draftUpdate?.run,
    recordMeasure: overrides.recordMeasure?.run,
    callableLoops: overrides.loopCatalog?.callable,
    recordDeploy: overrides.deploy?.record,
    deployTarget: overrides.deploy?.target,
    mergedChangeRequest: overrides.changeRequestRead?.merged,
    liveBranches: overrides.changeRequestRead?.liveBranches,
    blockersInBase: overrides.blockersInBase?.run,
    similar: overrides.similar?.run,
    findingFates: overrides.findingFates?.run,
    suggestRelations: overrides.suggestRelations?.run,
    startRun: overrides.startRun?.run,
    missionStanding: overrides.missionStanding?.run,
    missionWork: overrides.missionWork?.run,
    nextEvents: overrides.nextEvents?.run
  } satisfies { readonly [Id in keyof HostStepImplementations]?: HostStepImplementations[Id] | undefined }

  return Object.fromEntries(Object.entries(replaced).filter(([, run]) => run !== undefined))
}

/** A Surface that did not come up: how far it got, and why. */
export type ScriptedNotUp = { readonly stage: SurfaceStage; readonly problem: string }

/** Plays a Surface's capture hook for one variant, which it is given by name. Throwing is the hook crashing. */
export type ScriptedCaptureHook = (call: {
  readonly variant: string
  readonly targets: CaptureLaunch['targets']
  /** For a `captureBaseline` alone: the commit it is captured at, and the files deleted there. */
  readonly baseline?: { readonly commit: string; readonly remove: readonly string[] }
}) => {
  readonly captures: readonly (
    | { readonly target: string; readonly status: 'captured' }
    | {
        readonly target: string
        readonly status: 'missing'
        /** `upload_refused`: the hook captured it, and the Run File limits refused its file. */
        readonly cause: Exclude<CaptureMissingCause, 'not_up'>
      }
  )[]
  readonly problems: readonly Omit<CaptureProblem, 'variant'>[]
}

/** What a `captureBaseline` meets at its commit: the capture hook there, or a Surface that is not up, declared or allowed. */
export type ScriptedBaseline = ScriptedCaptureHook | ScriptedNotUp | ScriptedFailure | 'not_declared'

/** A person's scripted reply to a decision `ask` in `testLoop`, with what the reply Step does. */
export type ScriptedReply = {
  /** The person's words. */
  readonly words: string
  /** Who replied; a made-up user id when left out. */
  readonly userId?: string
  /** What the replier agent outputs (`{ words, draft? }`), or a failure. */
  readonly reply: Scripted
}

export type TestLoopScript = {
  /** The Loop Input as JSON, as a Run receives it. */
  readonly input: Schema.Json
  /**
   * Outcomes of defined Steps, by a visit's name such as `green#2`, or by the Step's name for every visit; a scripted
   * visit runs none of its Steps.
   */
  readonly steps?: { readonly [step: string]: ScriptedVisit }
  /** Outputs by Step name; a Step left out fails. */
  readonly outputs?: { readonly [step: string]: ScriptedRound }
  /** The Outputs an agent submits each time one is sent back, in order, by Step name; past them, its `outputs` again. */
  readonly sentBack?: { readonly [step: string]: readonly ScriptedRound[] }
  /**
   * Answers by Step name: a decision's by option id, or its `answer` schema's JSON, and any other Question's as a person
   * gives it. One its decision does not take fails the test, naming the option ids.
   */
  readonly answers?: { readonly [step: string]: string }
  /**
   * Scripted person replies to decision `ask` Steps, in order, by Step name, each with what the reply Step outputs or
   * fails with. Replies run while the Question is open, before `answers` or `unanswered` settles it.
   */
  readonly replies?: { readonly [step: string]: readonly ScriptedReply[] }
  /** How each `converse` Step settles, by Step name: the Output its session submits, or `{ ended: true }`; one left out fails. */
  readonly conversations?: { readonly [step: string]: ConversationSettled }
  /** Runs as a full-auto Team's Run: an unscripted Question with a full-auto answer takes it. */
  readonly fullAuto?: boolean
  /**
   * Runs as a Run a person started: an unscripted Question takes only its `auto` answer, and otherwise waits for them,
   * which fails its Step here since no time passes. Unattended by default. A decision nobody answers waits on the Effect
   * `Clock` instead, attended or not: its `unanswered` rule applies once its time passes, and without one it waits
   * forever.
   */
  readonly attended?: boolean
  readonly children?: { readonly [step: string]: Scripted }
  /** Child Runs Kitman refuses to start, by Step name, with why, as it refuses one on a branch another Run works. */
  readonly refusedChildren?: { readonly [step: string]: string | { readonly code: string; readonly reason: string } }
  /**
   * The entry that wins each `first`, by its Step name; the others launch and never settle. A `first` left out is won
   * by its first entry to settle, in entry order.
   */
  readonly first?: { readonly [step: string]: string }
  /** Events by Step name; a waitFor left out times out. */
  readonly events?: { readonly [step: string]: LoopEvent }
  /** Verification results by Step name; a verify left out passes with the suggested and extra checks it was given, if any. */
  readonly verifications?: { readonly [step: string]: VerifyResult | ScriptedFailure }
  /** Samples by `measure` Step name; a measure left out measures base and head the same. */
  readonly measurements?: { readonly [step: string]: MeasureEvidence | ScriptedFailure }
  /**
   * The commit each revision a `resolveRevisions` Step resolves names, by revision; `null` names none. A revision left
   * out names itself when it is a full SHA, and otherwise a commit made up from its name.
   */
  readonly commits?: { readonly [revision: string]: string | null }
  /** What each `<name>:profile` read of a `pipelineStatus` found; one left out read its branch. */
  readonly profiles?: { readonly [step: string]: ProfileRead | ScriptedFailure }
  /** What each `runDeploy` Step's deploy command did; one left out finds no `deploy` command. */
  readonly deploys?: { readonly [step: string]: DeployOutcome | ScriptedFailure }
  /** What each `versions` Step read of the tags; one left out reads a repository with no tags. */
  readonly versions?: { readonly [step: string]: TagVersions | ScriptedFailure }
  /**
   * What each `compare` Step found, by Step name; one left out finds nothing either way, with `base` and `head` as
   * `commits` would resolve them and `base` as their merge base.
   */
  readonly comparisons?: { readonly [step: string]: Comparison | ScriptedFailure }
  /**
   * What each `profileChange` Step read, by Step name; one left out finds no change, with `base` and `head` as `commits`
   * would resolve them.
   */
  readonly profileChanges?: { readonly [step: string]: ProfileChange | ScriptedFailure }
  /**
   * What each `releaseBuild` Step read, by Step name; one left out finds no platforms, no Release and no digests, at the
   * commit `commits` gives its tag.
   */
  readonly releaseBuilds?: { readonly [step: string]: ReleaseBuild | ScriptedFailure }
  /** What each `buildTrain` Step built; one left out merges every head, its revisions made up from the heads. */
  readonly trains?: { readonly [step: string]: Train | ScriptedFailure }
  /** What each `surfaces` Step read; one left out reads a repository that declares none. */
  readonly surfaces?: { readonly [step: string]: DescribedSurfaces | ScriptedFailure }
  /**
   * The files that differ between two commits, by their full SHAs, which `changedSurfaces` matches Surfaces' `paths`
   * with as a Runner does. Without it, a `changedSurfaces` that asks fails.
   */
  readonly changedFiles?: (from: string, to: string) => readonly string[]
  /** The files the second commit no longer has of the first's, which `deletedFiles` reads; none when left out. */
  readonly deletedFiles?: (from: string, to: string) => readonly string[]
  /**
   * How bringing up each Surface given to an agent or a `capture` went, by the Surface's name: its address, the stage it
   * did not come up at, or a refusal. Either of the last two fails an agent's Step before its agent starts; only a
   * refusal fails a `capture`. One left out comes up at a made-up address.
   */
  readonly broughtUp?: { readonly [surface: string]: { readonly address: string } | ScriptedNotUp | ScriptedFailure }
  /** The capture hook of each Surface, by its name; one left out captures every target. */
  readonly captured?: { readonly [surface: string]: ScriptedCaptureHook }
  /** What each `captureBaseline` meets, by the Surface's name; one left out captures every target. */
  readonly baselines?: { readonly [surface: string]: ScriptedBaseline }
  /** What each `command` Step came to; one left out is `missing`, as on a repository with no such command. */
  readonly commands?: { readonly [step: string]: CommandResult | ScriptedFailure }
  /** What each `claim` Step came to; a claim left out is granted. */
  readonly claims?: { readonly [step: string]: ClaimResult }
  /**
   * Settles each claim and let go itself, as a queue that several test Runs share does: what it gives a claim wins over
   * `claims`, and a claim waits for as long as it takes.
   */
  readonly claimed?: (request: {
    readonly step: string
    readonly resource: string
    readonly action: 'claim' | 'take_over' | 'let_go'
    readonly changeRequestId?: string
    /** The claim Steps a let-go ends. */
    readonly claims?: readonly string[]
    /** What a claim shows the Run holding the resource. */
    readonly offer?: Schema.Json
    /** What a let-go gives the Run granted the resource next. */
    readonly hand?: Schema.Json
  }) => Effect.Effect<ClaimResult | undefined>
  /** What the control plane grants; the declared capabilities by default. */
  readonly grant?: readonly LoopCapability[]
  /** The repository's ordered Deploy Targets, which `deployTarget` reads as its `order`; none by default. */
  readonly deployTargets?: readonly string[]
  /** What `pageSections` reads in each HTML Run File, by the file's id; one left out is no page. */
  readonly pages?: { readonly [file: string]: TestPage }
  /**
   * The Events `nextEvents` reads, as recorded, each with its `sequence`. A read that finds none returns an empty batch,
   * as when its `until` passes, since no time passes here.
   */
  readonly recordedEvents?: readonly RecordedEvent[]
  /**
   * How each Child Run `startChild` starts, or Run `startRun` starts, settles, by the Step that starts it: the first
   * `nextEvents` read after it started while it is not paused records its `run.settled`. One left out runs until it
   * is stopped.
   */
  readonly childSettlements?: { readonly [step: string]: ScriptedSettlement }
  /**
   * Results of host Steps by Step name, decoded against the Step's result; a Step left out runs its double. A
   * `failureStanding` whose `actedAs` names an action the journal holds is needed whatever is scripted, as in Kitman.
   */
  readonly hostSteps?: { readonly [step: string]: Scripted }
  /** Replaces host Steps by the services they had before, method by method; a method left out keeps its double. */
  readonly activities?: ActivityOverrides
  readonly journal?: LoopJournal
  /** Secret values the program reads with `Config`; none by default. */
  readonly secrets?: { readonly [name: string]: string }
  /**
   * The Run's context, as `runContext` reads it; a field left out fails the Loop that reads it, and one set to
   * `undefined` reads as a Run without it, such as one with no Task.
   */
  readonly context?: PartialRunContext
}

/** A check run twice, once from the journal: a Loop's `checks`, or a stored Loop module's `checks` export. */
export type LoopCheck = { readonly name: string; readonly script: TestLoopScript }

export type TestLoopResult<Out, E> = {
  readonly result: Exit.Exit<Out, E | InputInvalid | StepFailed>
  readonly steps: readonly StepRecord[]
  /** Every visit of a defined Step that ended, in the order each ended, with its outcome. */
  readonly visits: readonly VisitRecord[]
  readonly journal: LoopJournal
  /** Activities that ran rather than replayed from the journal. */
  readonly activities: readonly string[]
  readonly agentLaunches: readonly AgentLaunchRecord[]
  /** Child Runs admitted, with their Input as JSON, in admission order. */
  readonly childLaunches: readonly ChildLaunchRecord[]
  /** Every `waitFor` started, in order. */
  readonly waits: readonly WaitRecord[]
  /** Every `verify` started, in order. */
  readonly verifyLaunches: readonly VerifyRecord[]
  /** Every `runDeploy` started, in order. */
  readonly deployLaunches: readonly DeployRecord[]
  /** Every `versions` started, in order. */
  readonly versionsLaunches: readonly VersionsRecord[]
  /** Every `compare` started, in order. */
  readonly compareLaunches: readonly CompareRecord[]
  /** Every `profileChange` started, in order. */
  readonly profileChangeLaunches: readonly ProfileChangeRecord[]
  /** Every `releaseBuild` started, in order. */
  readonly releaseBuildLaunches: readonly ReleaseBuildRecord[]
  readonly trainLaunches: readonly TrainRecord[]
  /** Every `surfaces`, `changedSurfaces` and `deletedFiles` started, in order. */
  readonly surfacesLaunches: readonly SurfacesRecord[]
  /** Every `capture` started, in order. */
  readonly captureLaunches: readonly CaptureRecord[]
  /** The Run Files the `capture` Steps kept, in order. */
  readonly capturedFiles: readonly CapturedFile[]
  /** Every `command` started, in order. */
  readonly commandLaunches: readonly CommandRecord[]
  /** Every Question put, in order. */
  readonly questions: readonly QuestionRecord[]
  /** Every Question answered, in order, with what full auto relied on when it took the answer. */
  readonly answers: readonly AnswerRecord[]
  /** Every message recorded in a Question's conversation during the test Run, in order. */
  readonly questionMessages: readonly QuestionMessageRecord[]
  /** Every `decision.asker_writing` state recorded during the test Run, in order. */
  readonly askerWriting: readonly AskerWritingRecord[]
  /** Every conversation a `converse` Step opened, in order. */
  readonly conversations: readonly ConversationRecord[]
  /** Every launch a `first` stopped, in order: a wait dropped, a Question withdrawn or a Child Run canceled. */
  readonly stopped: readonly StoppedLaunch[]
  /** Every Child Run `startChild` started in this test Run, with how it stands at its end. */
  readonly childRuns: readonly ChildRun[]
  /** Every Run `startRun` started or found in this test Run, with what it asked for. */
  readonly startedRuns: readonly StartedInTest[]
  /** Every Question `openQuestion` opened, with what it asked and whether its `question.settled` was recorded. */
  readonly openedQuestions: readonly OpenedInTest[]
  /** Every decision `openQuestion` opened, with what it asked and whether its `question.settled` was recorded. */
  readonly openedDecisions: readonly {
    readonly questionId: string
    readonly step: string
    readonly prompt: string
    readonly decision: DecisionDeclaration
    readonly humanOnly?: true
    readonly to?: string
    readonly pm?: PmQuestionRequest
    readonly settled: boolean
  }[]
  /** What each host Step that ran, rather than replayed from the journal, asked of Kitman, in order. */
  readonly hostRequests: readonly HostRequestRecord[]
}

type HostRequestRecord = { readonly step: string; readonly kind: string; readonly request: unknown }

type AnswerRecord = {
  readonly step: string
  readonly value: string
  readonly byAuto?: true
  /** A decision's `unanswered` rule applied it. */
  readonly byUnanswered?: true
  readonly evidence?: QuestionLaunch['evidence']
}

type WaitRecord = Pick<EventWaitLaunch, 'step' | 'event' | 'filter' | 'since' | 'or' | 'timeoutMillis'>

type VerifyRecord = Pick<
  VerificationLaunch,
  | 'step'
  | 'revision'
  | 'repoBindingId'
  | 'checks'
  | 'tier'
  | 'suggested'
  | 'extra'
  | 'rerunFailed'
  | 'reuseProof'
  | 'resourceClass'
  | 'changedSince'
>

type DeployRecord = { readonly step: string } & DeployLaunch

type VersionsRecord = { readonly step: string } & VersionsLaunch

type CompareRecord = { readonly step: string } & CompareLaunch

type ProfileChangeRecord = { readonly step: string } & ProfileChangeLaunch

type ReleaseBuildRecord = { readonly step: string } & ReleaseBuildLaunch

type TrainRecord = { readonly step: string } & TrainLaunch

type SurfacesRecord = { readonly step: string } & SurfacesLaunch

type CaptureRecord = Omit<CaptureLaunch, 'token'>

type CapturedFile = { readonly step: string; readonly id: string; readonly caption: string }

type CommandRecord = { readonly step: string } & CommandLaunch

/** What a repository with no tags gives. */
const untagged = (launch: VersionsLaunch): TagVersions => {
  const prefix = launch.prefix ?? ''
  const pre = launch.prerelease === undefined ? '' : `-${launch.prerelease}.1`

  return {
    revision: madeUpCommit(launch.revision ?? 'HEAD'),
    next: { major: `${prefix}1.0.0${pre}`, minor: `${prefix}0.1.0${pre}`, patch: `${prefix}0.0.1${pre}` },
    ...(launch.series === undefined ? undefined : { series: launch.series.map(series => ({ series })) })
  }
}

type QuestionRecord = {
  readonly step: string
  readonly prompt: string
  /** What it asked, when asked in the decision schema, which then holds its answer schema and full-auto options. */
  readonly decision?: DecisionDeclaration
  /** The schema a structured answer is checked against. */
  readonly answerSchema?: AnswerSchema
  /** What the host takes when nobody answers. */
  readonly default?: string
  /** What full auto takes when nobody attends. */
  readonly unattendedAuto?: string
  /** What an answer to it relies on. */
  readonly evidence?: QuestionLaunch['evidence']
  /** Only a person may answer it: neither full auto nor its default does. */
  readonly humanOnly?: true
  /** The one person it is addressed to. */
  readonly to?: string
}

type ConversationRecord = Pick<ConversationLaunch, 'step' | 'agent' | 'prompt' | 'output' | 'grants'>

type AgentLaunchRecord = {
  readonly step: string
  readonly agent: string
  readonly prompt: string
  /** The JSON Schema of the Output the Step's brief asks for. */
  readonly output: Schema.Json
  readonly skill?: string
  readonly secrets?: readonly string[]
  readonly mergeTarget?: string
  readonly leavesConflicts?: true
  readonly applyChange?: ChangeToApply
  /** The Surfaces brought up for it, each at the address its brief names. */
  readonly surfaces?: readonly (SurfaceRef & { readonly address: string })[]
  readonly questions?: 'refuse'
  readonly steers?: 'leave'
  readonly domain?: WorkDomain
  readonly resourceClass?: ResourceClass
  readonly round?: number
}

type ChildLaunchRecord = {
  readonly step: string
  readonly loop: string
  readonly input: Schema.Json
  readonly constraints?: readonly string[]
  readonly byId?: true
  readonly sandbox?: RunSandbox
}

type Journal = { activities: { [key: string]: Schema.Json }; deferreds: { [key: string]: Schema.Json } }

/** Whether Kitman answers `failureStanding` as needed whatever its Task's state, as the journal holds an action in `actedAs`. */
const isActedOn = ({ actedAs = [] }: typeof FailureStandingRequest.Type, { activities }: Journal) =>
  actionsOfJournal(activities).some(({ step }) => actedAs.includes(step))

/** Runs a journal codec. Workflow exit schemas are built from JSON codecs, which need no services. */
const withoutServices = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  // SAFETY: see above.
  Effect.orDie(Effect.provide(effect, Context.empty() as Context.Context<R>))

/** A deferred's exit schema, typed by its success and error schemas. */
const deferredExit = <Success extends Schema.Constraint, Error extends Schema.Constraint>(
  deferred: DurableDeferred.DurableDeferred<Success, Error>
) =>
  Schema.Exit(
    Schema.toCodecJson(deferred.successSchema),
    Schema.toCodecJson(deferred.errorSchema),
    Schema.toCodecJson(Schema.Defect())
  )

/**
 * Completes a deferred from outside the run, as a Runner's answer does: done within the run, the engine's wake would
 * interrupt it at whatever yield it reached, an Activity's included.
 */
const outsideRun = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.updateContext(
    effect,
    // SAFETY: what is left out is the run's instance, which completing a deferred does not require.
    (context: Context.Context<R>) => Context.omit(WorkflowEngine.WorkflowInstance)(context) as Context.Context<R>
  )

/** Effect's engine, reading and recording Activity and deferred results through `journal`. */
const journaled = (
  engine: WorkflowEngine.WorkflowEngine['Service'],
  journal: Journal,
  ran: string[]
): WorkflowEngine.WorkflowEngine['Service'] => ({
  ...engine,
  activityExecute: (activity, attempt) =>
    Effect.gen(function* () {
      const key = `${activity.name}/${attempt}`
      const recorded = journal.activities[key]

      if (recorded !== undefined)
        return new Workflow.Complete({
          exit: yield* withoutServices(Schema.decodeEffect(Schema.toCodecJson(activity.exitSchema))(recorded))
        })

      // A wake that interrupts the run must not drop an Activity that already ran, or the replay runs it again.
      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const result = yield* engine.activityExecute(activity, attempt)

          if (result instanceof Workflow.Complete) {
            ran.push(activity.name)
            journal.activities[key] = yield* withoutServices(
              Schema.encodeEffect(Schema.toCodecJson(activity.exitSchema))(result.exit)
            )
          }

          return result
        })
      )
    }),
  deferredDone: (deferred, options) =>
    Effect.tap(engine.deferredDone(deferred, options), () =>
      Effect.map(
        withoutServices(Schema.encodeEffect(Schema.toCodecJson(deferredExit(deferred)))(options.exit)),
        encoded => {
          journal.deferreds[deferred.name] = encoded
        }
      )
    ),
  deferredResult: <Success extends Schema.Constraint, Error extends Schema.Constraint>(
    deferred: DurableDeferred.DurableDeferred<Success, Error>
  ) =>
    Effect.gen(function* () {
      const recorded = journal.deferreds[deferred.name]

      if (recorded !== undefined)
        return Option.some(
          yield* withoutServices(Schema.decodeEffect(Schema.toCodecJson(deferredExit(deferred)))(recorded))
        )

      const result = yield* engine.deferredResult(deferred)

      if (Option.isSome(result))
        journal.deferreds[deferred.name] = yield* withoutServices(
          Schema.encodeEffect(Schema.toCodecJson(deferredExit(deferred)))(result.value)
        )

      return result
    })
})

const scriptedExit = <E>(scripted: Scripted | undefined, failure: (reason: string, time?: StepTime) => E) =>
  scripted === undefined
    ? Exit.fail(failure('nothing was scripted for this Step'))
    : scripted instanceof ScriptedFailure
      ? Exit.fail(failure(scripted.reason, scripted.time))
      : Exit.succeed(scripted)

const refusedStep = (step: string, { reason, code }: ScriptedFailure) =>
  Exit.fail(new StepFailed({ step, reason, ...(code === undefined ? undefined : { code }) }))

const scriptedOutput = (script: TestLoopScript, launch: Pick<AgentWorkLaunch, 'step' | 'deferredName'>) => {
  const round = agentRoundOf(launch.deferredName)?.round ?? 1
  const again = round === 1 ? undefined : script.sentBack?.[launch.step]?.[round - 2]

  return again === undefined ? script.outputs?.[launch.step] : again
}

/** What a `capture` comes to as the script says, and what it keeps, or why Kitman refuses it. */
const scriptedCapture = (
  script: TestLoopScript,
  { token: _token, step, variants: asked, ...launch }: CaptureLaunch
): { readonly result: CaptureResult; readonly files: readonly CapturedFile[] } | ScriptedFailure => {
  const { surface, targets, baseline } = launch
  const ref = checkedOutSurface(surface)
  const atBase = baseline === undefined ? undefined : script.baselines?.[ref.name]

  const came = baseline === undefined ? script.broughtUp?.[ref.name] : Predicate.isFunction(atBase) ? undefined : atBase

  if (came instanceof ScriptedFailure) return came

  const described = (baseline === undefined ? Object.values(script.surfaces ?? {}) : [])
    .flatMap(read => (read instanceof ScriptedFailure ? [] : read.surfaces))
    .find(({ name, definitionDigest }) => name === ref.name && definitionDigest === ref.definitionDigest)

  const chosen = captureVariants(described ?? { name: ref.name, hasCapture: true, variants: asked ?? [] }, asked)

  if ('refused' in chosen)
    return scriptedFailure(`Surface ${ref.name} cannot be captured: ${chosen.refused}`, 'SurfaceCaptureRefused')

  const { variants } = chosen
  const request = { surface, targets, variants }

  const missing = (variant: string, target: string, cause: CaptureMissingCause) =>
    ({ target, variant, status: 'missing', cause }) as const

  if (came === 'not_declared') return { result: { request, ...undeclaredBaseline(ref, targets, variants) }, files: [] }

  if (came !== undefined && 'stage' in came)
    return {
      result: {
        request,
        surface: { status: 'not_up', stage: came.stage, problem: came.problem },
        captures: variants.flatMap(variant => targets.map(({ id }) => missing(variant, id, 'not_up'))),
        problems: []
      },
      files: []
    }

  const files: CapturedFile[] = []

  const calls = variants.map((variant): Pick<CaptureResult, 'captures' | 'problems'> => {
    const captured = (target: string) => {
      const file = { step, id: `file-${step}-${target}-${variant}` }

      files.push({ ...file, caption: captureCaption({ surface: ref.name, target, variant }) })

      return { target, variant, status: 'captured', runFile: { id: file.id } } as const
    }

    const hook =
      baseline === undefined ? script.captured?.[ref.name] : Predicate.isFunction(atBase) ? atBase : undefined

    if (hook === undefined) return { captures: targets.map(({ id }) => captured(id)), problems: [] }

    try {
      const answer = hook({
        variant,
        targets,
        ...(baseline === undefined ? undefined : { baseline: { commit: ref.commit, remove: baseline.remove } })
      })

      const shots = targets.map(({ id }) => answer.captures.find(({ target }) => target === id))

      if (shots.includes(undefined)) throw new Error('The scripted capture hook left a target out')

      return {
        captures: shots.flatMap(shot =>
          shot === undefined
            ? []
            : [shot.status === 'captured' ? captured(shot.target) : missing(variant, shot.target, shot.cause)]
        ),
        problems: answer.problems.map(problem => ({ ...problem, variant }))
      }
    } catch (error) {
      return {
        captures: targets.map(({ id }) => missing(variant, id, 'tool_failed')),
        problems: [{ variant, kind: 'tool_failed', message: error instanceof Error ? error.message : String(error) }]
      }
    }
  })

  return {
    result: {
      request,
      surface: { status: 'up' },
      captures: calls.flatMap(({ captures }) => captures),
      problems: calls.flatMap(({ problems }) => problems)
    },
    files
  }
}

/** Resolves every launch at once from the script, as Kitman would once the work is done. */
const scriptedHost = (
  script: TestLoopScript,
  engine: WorkflowEngine.WorkflowEngine['Service'],
  agentLaunches: AgentLaunchRecord[],
  childLaunches: ChildLaunchRecord[],
  waits: WaitRecord[],
  verifyLaunches: VerifyRecord[],
  deployLaunches: DeployRecord[],
  versionsLaunches: VersionsRecord[],
  compareLaunches: CompareRecord[],
  profileChangeLaunches: ProfileChangeRecord[],
  releaseBuildLaunches: ReleaseBuildRecord[],
  trainLaunches: TrainRecord[],
  surfacesLaunches: SurfacesRecord[],
  captureLaunches: CaptureRecord[],
  capturedFiles: CapturedFile[],
  kept: Set<string>,
  commandLaunches: CommandRecord[],
  questions: QuestionRecord[],
  answers: AnswerRecord[],
  conversations: ConversationRecord[],
  stopped: StoppedLaunch[],
  launched: Map<DurableDeferred.Token, Exit.Exit<unknown, StepFailed>>,
  runEvents: TestRunEvents,
  scope: Scope.Scope,
  journal: Journal,
  /** Holds each launch's settling here by its deferred's name, as for an entry scripted to lose a `first`. */
  held?: Map<string, Effect.Effect<void>>
): LoopHost['Service'] => {
  const resolve = <Success extends Schema.Constraint, Error extends Schema.Constraint>(
    deferred: DurableDeferred.DurableDeferred<Success, Error>,
    token: DurableDeferred.Token,
    exit: Exit.Exit<Success['Type'], Error['Type']>,
    settling: (done: Effect.Effect<void>) => Effect.Effect<void> = done => done
  ) =>
    Effect.suspend(() => {
      const done = settling(
        withoutServices(
          DurableDeferred.done(deferred, { token, exit }).pipe(
            Effect.provideService(WorkflowEngine.WorkflowEngine, engine),
            outsideVisits,
            outsideRun
          )
        )
      )

      if (held === undefined) return done
      held.set(deferred.name, done)

      return Effect.void
    })

  const answered = (step: string, { answer, by }: DecisionSettlement) =>
    Effect.sync(() =>
      answers.push({
        step,
        value: answer,
        ...(by === 'auto' ? { byAuto: true } : undefined),
        ...(by === 'unanswered' ? { byUnanswered: true } : undefined)
      })
    )

  const resolveDirect = <Success extends Schema.Constraint, Error extends Schema.Constraint>(
    deferred: DurableDeferred.DurableDeferred<Success, Error>,
    token: DurableDeferred.Token,
    exit: Exit.Exit<Success['Type'], Error['Type']>
  ) =>
    Effect.andThen(
      withoutServices(
        Schema.encodeEffect(Schema.toCodecJson(deferredExit(deferred)))(exit).pipe(
          Effect.tap(encoded =>
            Effect.sync(() => {
              journal.deferreds[deferred.name] = encoded
            })
          )
        )
      ),
      withoutServices(
        DurableDeferred.done(deferred, { token, exit }).pipe(
          Effect.provideService(WorkflowEngine.WorkflowEngine, engine),
          outsideVisits,
          outsideRun,
          Effect.forkIn(scope),
          Effect.asVoid
        )
      )
    )

  /** Settles a decision once its unanswered rule's time passes, unless a `first` or `withdraw` closed it. */
  const onceDue =
    (launch: DecisionLaunch, settlement: DecisionSettlement, at: number, askEntry: { settled: boolean }) =>
    (done: Effect.Effect<void>): Effect.Effect<void> =>
      Effect.gen(function* () {
        yield* Effect.sleep(at - (yield* Clock.currentTimeMillis))

        if (askEntry.settled || stopped.some(({ deferredName }) => deferredName === decisionDeferred(launch.step).name))
          return
        askEntry.settled = true
        yield* answered(launch.step, settlement)
        yield* done
      }).pipe(outsideRun, Effect.forkIn(scope), Effect.asVoid)

  return launchedOnce(launched, {
    putDecision: launch =>
      Effect.gen(function* () {
        const hasPendingReplies = (runEvents.pendingReplies.get(launch.step)?.length ?? 0) > 0

        const settlement = yield* decideInTest(hasPendingReplies ? { ...runEvents, answers: {} } : runEvents, launch)

        const questionId = `test-question/${launch.step}`

        questions.push({
          step: launch.step,
          prompt: launch.prompt,
          decision: launch.decision,
          ...(launch.humanOnly === true ? { humanOnly: true } : undefined),
          ...(launch.to === undefined ? undefined : { to: launch.to })
        })

        const optionIds = (launch.decision.options ?? []).map(option => option.id)

        const settleAfterReplies = (): Effect.Effect<void> =>
          Effect.gen(function* () {
            if (askEntry.settled) return

            const scripted = runEvents.answers[launch.step]

            if (scripted !== undefined) {
              const drafted = askEntry.draftedOptions.find(option => option.id === scripted)

              if (drafted !== undefined) {
                askEntry.settled = true
                yield* answered(launch.step, { answer: scripted, by: 'person' })
                yield* resolve(
                  decisionDeferred(launch.step),
                  launch.token,
                  Exit.succeed({
                    drafted: {
                      optionId: drafted.id,
                      label: drafted.label,
                      consequence: drafted.consequence
                    }
                  })
                )

                return
              }

              const readSchema =
                launch.decision.answerSchema === undefined
                  ? undefined
                  : decodeAnswerSchema(launch.decision.answerSchema)

              const problem = decisionAnswerProblem(
                {
                  optionIds: [...optionIds, ...askEntry.draftedOptions.map(option => option.id)],
                  ...(readSchema !== undefined && 'schema' in readSchema
                    ? { answerSchema: readSchema.schema }
                    : undefined)
                },
                scripted
              )

              if (problem !== undefined) {
                const reason = `testLoop's answers script "${scripted}" for "${launch.step}". ${problem}`
                runEvents.scriptProblems.push(reason)
                askEntry.settled = true
                yield* resolve(
                  decisionDeferred(launch.step),
                  launch.token,
                  Exit.fail(new StepFailed({ step: launch.step, reason }))
                )

                return
              }

              askEntry.settled = true
              yield* answered(launch.step, { answer: scripted, by: 'person' })
              yield* resolve(
                decisionDeferred(launch.step),
                launch.token,
                Exit.succeed(launch.decision.answerSchema === undefined ? scripted : { answer: scripted, by: 'person' })
              )

              return
            }

            if (settlement === undefined) return

            const { answer, by, at } = settlement

            if (at === undefined) {
              askEntry.settled = true
              yield* answered(launch.step, settlement)
            }

            yield* resolve(
              decisionDeferred(launch.step),
              launch.token,
              Exit.succeed(launch.decision.answerSchema === undefined ? answer : { answer, by }),
              at === undefined ? undefined : onceDue(launch, settlement, at, askEntry)
            )
          })

        const askEntry: AskInTest = {
          questionId,
          step: launch.step,
          optionIds,
          ...(launch.decision.drafts === undefined ? undefined : { drafts: launch.decision.drafts }),
          draftedOptions: [],
          askerWriting: false,
          settled: false,
          settle: settleAfterReplies,
          close: () =>
            resolveDirect(
              decisionDeferred(launch.step),
              launch.token,
              Exit.fail(new QuestionClosed({ step: launch.step, closedBecause: 'withdrawn' }))
            )
        }

        runEvents.asks.set(launch.step, askEntry)

        if (!hasPendingReplies && settlement !== undefined) {
          const { answer, by, at } = settlement

          if (at === undefined) {
            askEntry.settled = true
            yield* answered(launch.step, settlement)
          }

          yield* resolve(
            decisionDeferred(launch.step),
            launch.token,
            Exit.succeed(launch.decision.answerSchema === undefined ? answer : { answer, by }),
            at === undefined ? undefined : onceDue(launch, settlement, at, askEntry)
          )
        }

        return { questionId, runId: testParentRunId }
      }),
    recordAskerReply: ({ step, ...reply }) =>
      Effect.gen(function* () {
        const existing = runEvents.askerRepliesByKey.get(`${reply.questionId}:${reply.idempotencyKey}`)

        if (existing !== undefined) return existing

        const ask = [...runEvents.asks.values()].find(entry => entry.questionId === reply.questionId)
        const questionStep = ask?.step ?? step
        const questionOpen = ask === undefined ? true : !ask.settled

        let draftedOptionId: string | undefined

        if (reply.draft !== undefined) {
          if (ask !== undefined && ask.drafts === undefined)
            return yield* new StepFailed({
              step,
              code: 'drafts_not_accepted',
              reason:
                'The Question accepts no drafted option: code asked it without declaring drafts, so it could not act on one'
            })

          if (ask !== undefined) {
            const taken = new Set([...ask.optionIds, ...ask.draftedOptions.map(option => option.id)])
            let place = ask.draftedOptions.length + 1

            while (taken.has(`draft-${place}`)) place++
            draftedOptionId = `draft-${place}`
            ask.draftedOptions.push({ id: draftedOptionId, ...reply.draft })
          } else {
            draftedOptionId = 'draft-1'
          }
        }

        const messageId = `test-reply:${reply.idempotencyKey}`

        runEvents.questionMessages.push({
          questionId: reply.questionId,
          step: questionStep,
          author: 'asker',
          words: reply.words,
          ...(draftedOptionId === undefined ? undefined : { draftedOptionId }),
          questionOpen
        })

        const result = { messageId, ...(draftedOptionId === undefined ? undefined : { draftedOptionId }) }

        runEvents.askerRepliesByKey.set(`${reply.questionId}:${reply.idempotencyKey}`, result)

        return result
      }),
    recordAskerWriting: ({ step, decision, state }) =>
      Effect.sync(() => {
        runEvents.askerWriting.push({ decision, state, step })

        if (decision.ref === 'question') {
          const ask = [...runEvents.asks.values()].find(entry => entry.questionId === decision.id)

          if (ask !== undefined) ask.askerWriting = state === 'started'
        }
      }),
    openDecision: asked =>
      Effect.gen(function* () {
        const scripted = script.hostSteps?.[asked.step]

        if (scripted instanceof ScriptedFailure)
          return yield* new StepFailed({
            step: asked.step,
            reason: scripted.reason,
            ...(scripted.code === undefined ? undefined : { code: scripted.code })
          })

        const settlement = yield* decideInTest(runEvents, asked)
        const questionId = `test-question/${asked.step}`

        if (!runEvents.decisions.has(questionId))
          runEvents.decisions.set(questionId, {
            questionId,
            asked,
            ...(settlement === undefined ? undefined : { settlement }),
            settled: false
          })

        return { questionId, runId: testParentRunId }
      }),
    stopLaunches: stop => Effect.sync(() => stopped.push(...stop.launches)),
    startAgentWork: launch => {
      const broughtUp = (launch.surfaces ?? []).map(ref => ({ ref, came: script.broughtUp?.[ref.name] }))

      const failed = broughtUp
        .map(({ came }) => came)
        .find(came => came !== undefined && (came instanceof ScriptedFailure || 'problem' in came))

      if (failed !== undefined)
        return resolve(
          agentDeferredNamed(launch.deferredName),
          launch.token,
          Exit.fail(
            new StepFailed({
              step: launch.step,
              reason: 'problem' in failed ? failed.problem : failed.reason,
              ...('problem' in failed || failed.code === undefined ? undefined : { code: failed.code })
            })
          )
        )

      const surfaces = broughtUp.map(({ ref, came }) => ({
        ...ref,
        address: came !== undefined && 'address' in came ? came.address : `http://${ref.name}.test/`
      }))

      // SAFETY: `scriptedReplies` only stores `Scripted` values queued from `script.replies`.
      const scriptedReply = runEvents.scriptedReplies.has(launch.step)
        ? (runEvents.scriptedReplies.get(launch.step) as Scripted)
        : scriptedOutput(script, launch)

      return Effect.andThen(
        Effect.sync(() =>
          agentLaunches.push({
            step: launch.step,
            agent: launch.agent,
            prompt: launch.prompt,
            output: launch.output,
            ...(launch.skill === undefined ? undefined : { skill: launch.skill }),
            ...(launch.secrets === undefined ? undefined : { secrets: launch.secrets }),
            ...(launch.mergeTarget === undefined ? undefined : { mergeTarget: launch.mergeTarget }),
            ...(launch.leavesConflicts === undefined ? undefined : { leavesConflicts: launch.leavesConflicts }),
            ...(launch.applyChange === undefined ? undefined : { applyChange: launch.applyChange }),
            ...(surfaces.length === 0 ? undefined : { surfaces }),
            ...(launch.questions === undefined ? undefined : { questions: launch.questions }),
            ...(launch.steers === undefined ? undefined : { steers: launch.steers }),
            ...(launch.domain === undefined ? undefined : { domain: launch.domain }),
            ...(launch.resourceClass === undefined ? undefined : { resourceClass: launch.resourceClass }),
            ...(launch.round === undefined ? undefined : { round: launch.round })
          })
        ),
        resolve(
          agentDeferredNamed(launch.deferredName),
          launch.token,
          scriptedExit(
            askedOrScripted(scriptedReply, launch),
            (reason, time) =>
              new StepFailed({ step: launch.step, reason, ...(time === undefined ? undefined : { time }) })
          )
        )
      )
    },
    putQuestion: launch => {
      // Kitman refuses it before anyone could answer it or be told.
      if (launch.questions === 'refuse')
        return Effect.fail(
          new StepFailed({ step: launch.step, reason: needsDecisionReason(launch.prompt), code: needsDecisionCode })
        )

      // An unscripted Question takes its full-auto answer in a full-auto Team, else its default, as an unattended Run does.
      // A person alone answers a human-only one.
      const attended = script.attended === true
      const humanOnly = launch.humanOnly === true

      const auto =
        script.fullAuto === true && !humanOnly
          ? (launch.auto ?? (attended ? undefined : launch.unattendedAuto))
          : undefined

      const scripted = script.answers?.[launch.step]
      const answer = scripted ?? auto ?? (attended || humanOnly ? undefined : launch.default)

      if (answer !== undefined)
        answers.push({
          step: launch.step,
          value: answer,
          ...(scripted === undefined && auto !== undefined
            ? { byAuto: true, ...(launch.evidence === undefined ? undefined : { evidence: launch.evidence }) }
            : undefined)
        })

      return Effect.andThen(
        Effect.sync(() => {
          runEvents.asks.set(launch.step, {
            settled: true,
            optionIds: [...(launch.options ?? [])],
            draftedOptions: [],
            close: () => Effect.void
          })
          questions.push({
            step: launch.step,
            prompt: launch.prompt,
            ...(launch.answerSchema === undefined ? undefined : { answerSchema: launch.answerSchema }),
            ...(launch.default === undefined ? undefined : { default: launch.default }),
            ...(launch.unattendedAuto === undefined ? undefined : { unattendedAuto: launch.unattendedAuto }),
            ...(launch.evidence === undefined ? undefined : { evidence: launch.evidence }),
            ...(humanOnly ? { humanOnly: true } : undefined),
            ...(launch.to === undefined ? undefined : { to: launch.to })
          })
        }),
        answer === undefined
          ? resolve(
              answerDeferred(launch.step),
              launch.token,
              Exit.fail(new StepFailed({ step: launch.step, reason: 'no answer was scripted' }))
            )
          : launch.answerSchema === undefined
            ? resolve(answerDeferred(launch.step), launch.token, Exit.succeed(answer))
            : resolve(
                structuredAnswerDeferred(launch.step),
                launch.token,
                Exit.succeed({
                  answer,
                  by:
                    scripted !== undefined
                      ? ('person' as const)
                      : auto !== undefined
                        ? ('auto' as const)
                        : ('default' as const)
                })
              )
      )
    },
    startCapture: launch => {
      const { token, ...record } = launch
      const capture = scriptedCapture(script, launch)

      captureLaunches.push(record)

      if (capture instanceof ScriptedFailure)
        return resolve(
          captureDeferred(launch.step),
          token,
          Exit.fail(
            new StepFailed({
              step: launch.step,
              reason: capture.reason,
              ...(capture.code === undefined ? undefined : { code: capture.code })
            })
          )
        )

      for (const file of capture.files) {
        capturedFiles.push(file)
        kept.add(file.id)
      }

      return resolve(captureDeferred(launch.step), token, Exit.succeed(capture.result))
    },
    admitChild: launch => {
      const refused = script.refusedChildren?.[launch.step]

      return refused !== undefined
        ? Effect.fail(
            new StepFailed(
              RuntimeType.isString(refused) ? { step: launch.step, reason: refused } : { step: launch.step, ...refused }
            )
          )
        : Effect.andThen(
            Effect.sync(() =>
              childLaunches.push({
                step: launch.step,
                loop: launch.loop,
                input: launch.input,
                ...(launch.constraints === undefined ? undefined : { constraints: launch.constraints }),
                ...(launch.byId === true ? { byId: true } : undefined),
                ...(launch.sandbox === undefined ? undefined : { sandbox: launch.sandbox })
              })
            ),
            resolve(
              childDeferred(launch.step),
              launch.token,
              scriptedExit(
                script.children?.[launch.step],
                reason =>
                  new ChildFailed({
                    step: launch.step,
                    loop: launch.loop,
                    reason,
                    runId: testCalledRunId(launch.loop, launch.step)
                  })
              )
            )
          )
    },
    awaitEvent: launch => {
      if (launch.event === questionRepliedEvent && RuntimeType.isString(launch.filter?.questionId)) {
        const questionId = launch.filter.questionId
        const ask = [...runEvents.asks.values()].find(entry => entry.questionId === questionId)
        const queue = ask?.step === undefined ? undefined : runEvents.pendingReplies.get(ask.step)
        const next = queue?.shift()

        if (ask?.step !== undefined && next !== undefined) {
          const messageId = `test-person:${launch.step}`

          runEvents.questionMessages.push({
            questionId,
            step: ask.step,
            author: 'person',
            words: next.words,
            questionOpen: !ask.settled
          })
          runEvents.scriptedReplies.set(launch.step, next.reply)

          return resolve(
            eventDeferred(launch.step),
            launch.token,
            Exit.succeed({
              type: questionRepliedEvent,
              payload: {
                questionId,
                runId: testParentRunId,
                name: ask.step,
                messageId,
                words: next.words,
                userId: next.userId ?? 'test-user'
              }
            })
          )
        }

        return ask?.settle?.() ?? Effect.void
      }

      const event = script.events?.[launch.step]

      waits.push({
        step: launch.step,
        event: launch.event,
        ...(launch.filter === undefined ? undefined : { filter: launch.filter }),
        ...(launch.since === undefined ? undefined : { since: launch.since }),
        ...(launch.or === undefined ? undefined : { or: launch.or }),
        timeoutMillis: launch.timeoutMillis
      })

      return resolve(
        eventDeferred(launch.step),
        launch.token,
        event === undefined
          ? Exit.fail(new WaitTimedOut({ step: launch.step, event: launch.event }))
          : Exit.succeed(event)
      )
    },
    openConversation: launch => {
      const settled = script.conversations?.[launch.step]

      conversations.push({
        step: launch.step,
        agent: launch.agent,
        prompt: launch.prompt,
        output: launch.output,
        ...(launch.grants === undefined ? undefined : { grants: launch.grants })
      })

      return resolve(
        conversationDeferred(launch.step),
        launch.token,
        settled === undefined
          ? Exit.fail(new StepFailed({ step: launch.step, reason: 'nothing was scripted for this conversation' }))
          : Exit.succeed(settled)
      )
    },
    claimResource: launch =>
      Effect.flatMap(
        script.claimed?.({
          step: launch.step,
          resource: launch.resource,
          action: launch.action,
          ...(launch.changeRequestId === undefined ? undefined : { changeRequestId: launch.changeRequestId }),
          ...(launch.claims === undefined ? undefined : { claims: launch.claims }),
          ...(launch.offer === undefined ? undefined : { offer: launch.offer }),
          ...(launch.hand === undefined ? undefined : { hand: launch.hand })
        }) ?? Effect.undefined,
        settled =>
          launch.action === 'let_go'
            ? resolve(
                (launch.deferredName === undefined ? letGoDeferred : claimEndDeferred)(launch.step),
                launch.token,
                Exit.succeed(null)
              )
            : resolve(
                claimDeferred(launch.step),
                launch.token,
                Exit.succeed(
                  settled ?? script.claims?.[launch.step] ?? { status: 'granted', resource: launch.resource }
                )
              )
      ),
    startVerification: launch => {
      const scripted = script.verifications?.[launch.step]
      const commitOf = (revision: string) => script.commits?.[revision] ?? madeUpCommit(revision)

      const unnamedOf = (revisions: readonly string[]) =>
        revisions.filter(revision => script.commits?.[revision] === null)

      if (launch.profileChange !== undefined) {
        const read = script.profileChanges?.[launch.step]
        const { base, head } = launch.profileChange
        const unnamed = unnamedOf([base, head])

        profileChangeLaunches.push({ step: launch.step, base, head })

        return resolve(
          profileChangeDeferred(launch.step),
          launch.token,
          read instanceof ScriptedFailure
            ? Exit.fail(new StepFailed({ step: launch.step, reason: read.reason }))
            : read === undefined && unnamed.length > 0
              ? Exit.fail(new StepFailed({ step: launch.step, reason: `No commit named ${unnamed.join(', ')}` }))
              : Exit.succeed(read ?? { base: commitOf(base), head: commitOf(head), changed: [], files: [] })
        )
      }

      if (launch.compare !== undefined) {
        const compared = script.comparisons?.[launch.step]
        const { base, head } = launch.compare
        const unnamed = unnamedOf([base, head])

        compareLaunches.push({ step: launch.step, base, head })

        const nothing = { commits: 0, changeRequests: [], unlinked: 0 }

        return resolve(
          compareDeferred(launch.step),
          launch.token,
          compared instanceof ScriptedFailure
            ? Exit.fail(new StepFailed({ step: launch.step, reason: compared.reason }))
            : compared === undefined && unnamed.length > 0
              ? Exit.fail(new StepFailed({ step: launch.step, reason: `No commit named ${unnamed.join(', ')}` }))
              : Exit.succeed(
                  compared ?? {
                    base: commitOf(base),
                    head: commitOf(head),
                    mergeBase: commitOf(base),
                    ahead: nothing,
                    behind: nothing
                  }
                )
        )
      }

      if (launch.surfaces !== undefined) {
        const asked = launch.surfaces

        surfacesLaunches.push({ step: launch.step, ...asked })

        if (asked.kind === 'changed') {
          const files = script.changedFiles?.(asked.from, asked.to)

          return resolve(
            changedSurfacesDeferred(launch.step),
            launch.token,
            files === undefined
              ? Exit.fail(new StepFailed({ step: launch.step, reason: 'no changedFiles was scripted' }))
              : Exit.succeed(asked.surfaces.filter(({ paths }) => matchesAnyPath(files, paths)).map(({ name }) => name))
          )
        }

        if (asked.kind === 'deleted') {
          const deleted = script.deletedFiles?.(asked.from, asked.to) ?? []

          return resolve(
            deletedFilesDeferred(launch.step),
            launch.token,
            Exit.succeed(asked.files.filter(file => deleted.includes(file)))
          )
        }

        const described = script.surfaces?.[launch.step]

        return resolve(
          surfacesDeferred(launch.step),
          launch.token,
          described instanceof ScriptedFailure
            ? Exit.fail(new StepFailed({ step: launch.step, reason: described.reason }))
            : Exit.succeed(
                described ?? {
                  binding: { repoBindingId: testRepoBindingId, baseCommit: madeUpCommit('target') },
                  surfaces: [],
                  problems: []
                }
              )
        )
      }

      if (launch.releaseBuild !== undefined) {
        const read = script.releaseBuilds?.[launch.step]
        const { tag } = launch.releaseBuild
        const tagCommit = script.commits?.[tag]

        releaseBuildLaunches.push({ step: launch.step, tag })

        return resolve(
          releaseBuildDeferred(launch.step),
          launch.token,
          read instanceof ScriptedFailure
            ? refusedStep(launch.step, read)
            : read === undefined && tagCommit === null
              ? Exit.fail(new StepFailed({ step: launch.step, reason: `No tag named ${tag}` }))
              : Exit.succeed(read ?? { platforms: [], tagCommit: tagCommit ?? madeUpCommit(tag), digests: {} })
        )
      }

      if (launch.command !== undefined) {
        const commanded = script.commands?.[launch.step]

        commandLaunches.push({ step: launch.step, ...launch.command })

        return resolve(
          commandDeferred(launch.step),
          launch.token,
          commanded instanceof ScriptedFailure
            ? refusedStep(launch.step, commanded)
            : Exit.succeed(commanded ?? { status: 'missing' })
        )
      }

      if (launch.versions !== undefined) {
        const read = script.versions?.[launch.step]

        versionsLaunches.push({ step: launch.step, ...launch.versions })

        return resolve(
          versionsDeferred(launch.step),
          launch.token,
          read instanceof ScriptedFailure
            ? Exit.fail(new StepFailed({ step: launch.step, reason: read.reason }))
            : Exit.succeed(read ?? untagged(launch.versions))
        )
      }

      if (launch.deploy !== undefined) {
        const deployed = script.deploys?.[launch.step]

        deployLaunches.push({ step: launch.step, ...launch.deploy })

        return resolve(
          deployDeferred(launch.step),
          launch.token,
          deployed instanceof ScriptedFailure
            ? refusedStep(launch.step, deployed)
            : Exit.succeed(deployed ?? { status: 'none', detail: 'The repository has no deploy command' })
        )
      }

      if (launch.train !== undefined) {
        const { target, heads } = launch.train
        const built = script.trains?.[launch.step]

        trainLaunches.push({ step: launch.step, ...launch.train })

        const cars = heads.map((head, index) => ({
          head,
          revision: madeUpCommit(`${target}+${heads.slice(0, index + 1).join('+')}`)
        }))

        const targetHead = script.commits?.[`origin/${target}`] ?? madeUpCommit(`origin/${target}`)

        return resolve(
          trainDeferred(launch.step),
          launch.token,
          built instanceof ScriptedFailure
            ? Exit.fail(new StepFailed({ step: launch.step, reason: built.reason }))
            : Exit.succeed(
                built ?? { target: targetHead, revision: cars.at(-1)?.revision ?? targetHead, cars, left: [] }
              )
        )
      }

      if (launch.profile !== undefined) {
        const read = script.profiles?.[launch.step]

        return resolve(
          profileDeferred(launch.step),
          launch.token,
          read instanceof ScriptedFailure
            ? Exit.fail(new StepFailed({ step: launch.step, reason: read.reason }))
            : Exit.succeed(read ?? { branch: launch.profile.branch })
        )
      }

      if (launch.resolve !== undefined) {
        const commits = launch.resolve.revisions.map(revision => {
          const scriptedCommit = script.commits?.[revision]

          return scriptedCommit === undefined ? madeUpCommit(revision) : scriptedCommit
        })

        const unnamed = launch.resolve.revisions.filter((_, index) => commits[index] === null)

        return resolve(
          resolveDeferred(launch.step),
          launch.token,
          unnamed.length > 0
            ? Exit.fail(new StepFailed({ step: launch.step, reason: `No commit named ${unnamed.join(', ')}` }))
            : Exit.succeed({ commits: commits.filter(commit => commit !== null) })
        )
      }

      if (launch.measure === undefined)
        verifyLaunches.push({
          step: launch.step,
          ...(launch.revision === undefined ? undefined : { revision: launch.revision }),
          ...(launch.repoBindingId === undefined ? undefined : { repoBindingId: launch.repoBindingId }),
          ...(launch.checks === undefined ? undefined : { checks: launch.checks }),
          ...(launch.tier === undefined ? undefined : { tier: launch.tier }),
          ...(launch.suggested === undefined ? undefined : { suggested: launch.suggested }),
          ...(launch.extra === undefined ? undefined : { extra: launch.extra }),
          ...(launch.rerunFailed === undefined ? undefined : { rerunFailed: launch.rerunFailed }),
          ...(launch.reuseProof === undefined ? undefined : { reuseProof: launch.reuseProof }),
          ...(launch.resourceClass === undefined ? undefined : { resourceClass: launch.resourceClass }),
          ...(launch.changedSince === undefined ? undefined : { changedSince: launch.changedSince })
        })

      if (launch.measure !== undefined) {
        const measured = script.measurements?.[launch.step]

        // Unscripted, both sides measure the same, so a gain never comes for free.
        const flat = Array.from({ length: launch.measure.samples }, () =>
          Object.fromEntries(launch.measure?.plan.metrics.map(metric => [metric.name, 100]) ?? [])
        )

        return resolve(
          measureDeferred(launch.step),
          launch.token,
          measured instanceof ScriptedFailure
            ? Exit.fail(new StepFailed({ step: launch.step, reason: measured.reason }))
            : Exit.succeed(
                measured ?? { base: flat, head: flat, ...(launch.measure.calibrate ? { baseAgain: flat } : undefined) }
              )
        )
      }

      return resolve(
        verifyDeferred(launch.step),
        launch.token,
        scripted instanceof ScriptedFailure
          ? refusedStep(launch.step, scripted)
          : Exit.succeed(
              scripted ?? {
                revision: launch.revision ?? 'head',
                tree: launch.revision ?? 'head',
                passed: true,
                // Unscripted, the agent's suggested and extra checks pass, as on a repository that resolves no checks.
                checks: [...(launch.suggested ?? []), ...(launch.extra ?? [])].map(check => ({
                  name: check.name,
                  command: check.command,
                  status: 'passed' as const,
                  preExisting: false,
                  durationMs: 0,
                  evidenceId: `suggested-${check.name}`,
                  suggested: true
                }))
              }
            )
      )
    }
  })
}

/**
 * Gives a launch made again its first exit: a wake can interrupt the Run partway through a launch Activity, which then
 * runs again on replay, and the test host records each launch once.
 */
const launchedOnce = (
  launched: Map<DurableDeferred.Token, Exit.Exit<unknown, StepFailed>>,
  host: LoopHost['Service']
): LoopHost['Service'] => {
  const once =
    <L extends { readonly token: DurableDeferred.Token }, A>(start: (launch: L) => Effect.Effect<A, StepFailed>) =>
    (launch: L): Effect.Effect<A, StepFailed> =>
      Effect.suspend(() => {
        const first = launched.get(launch.token)

        if (first !== undefined) {
          // SAFETY: `launched` is keyed by each launch's own unique token.
          return first as Exit.Exit<A, StepFailed>
        }

        return Effect.tap(Effect.exit(start(launch)), exit => Effect.sync(() => launched.set(launch.token, exit))).pipe(
          Effect.flatten
        )
      })

  return {
    stopLaunches: host.stopLaunches,
    recordAskerReply: host.recordAskerReply,
    recordAskerWriting: host.recordAskerWriting,
    startAgentWork: once(host.startAgentWork),
    putQuestion: once(host.putQuestion),
    putDecision: once(host.putDecision),
    openDecision: host.openDecision,
    admitChild: once(host.admitChild),
    awaitEvent: once(host.awaitEvent),
    startVerification: once(host.startVerification),
    startCapture: once(host.startCapture),
    claimResource: once(host.claimResource),
    openConversation: once(host.openConversation)
  }
}

/** The repository `testLoop` reads Surfaces of when none are scripted. */
const testRepoBindingId = '01900000-0000-7000-8000-000000000001'

const fullSha = /^[0-9a-f]{40}$/u

/** A revision's own SHA, or a stable one made up from its name. */
const madeUpCommit = (revision: string) => {
  if (fullSha.test(revision)) return revision

  const word = (seed: number) => {
    let hash = seed

    for (const char of revision) hash = Math.imul(hash ^ char.charCodeAt(0), 16_777_619) >>> 0

    return hash.toString(16).padStart(8, '0')
  }

  return [0x81_1c_9d_c5, 0x01_00_01_93, 0x5b_d1_e9_95, 0x27_d4_eb_2f, 0x16_56_67_b1].map(word).join('')
}

/** The workflow a Loop's program runs as; a Run is one execution of it. */
export const loopWorkflow = <In, Out, E>(loop: LoopDefinition<In, Out, E>) =>
  Workflow.make(`kitman-loop/${loop.id}`, {
    payload: { input: Schema.Json },
    idempotencyKey: () => loop.id,
    success: loop.output,
    // A Run's failure is reported from the Runner, never decoded from the journal.
    error: Schema.declare((_error): _error is E | InputInvalid | StepFailed => true)
  })

/** A host Step's service and what it does. */
type HostStepProvision = { readonly step: AnyHostStep; readonly run: HostStepRun<unknown, unknown> }

export type LoopRuntime = {
  readonly host: LoopHost['Service']
  readonly hostSteps: HostStepImplementations
  /** Host Steps defined outside the SDK, with what each does. */
  readonly extraSteps?: readonly HostStepProvision[]
  /** The declared capabilities the control plane granted. */
  readonly granted: ReadonlySet<LoopCapability>
  /** What was true of the Run at admission. */
  readonly context: RunContext
  readonly onRun?: (run: LoopRun['Service']) => void
  readonly scriptedVisit?: LoopRun['Service']['scriptedVisit']
  readonly scriptedFirst?: LoopRun['Service']['scriptedFirst']
}

const targetBranchStep = 'kitman:target-branch'

/** Makes the Project's target branch a Run starts from out of the repository's default branch when it is missing. */
const targetBranch = DeliveryBaseStep.stepForKitman(targetBranchStep, {}).pipe(
  Effect.catchTags({ DuplicateStep: Effect.die, CapabilityDenied: Effect.die })
)

/** Provides each host Step's service, doing what `runtime` says it does. */
const provideHostSteps =
  (runtime: LoopRuntime) =>
  <A, E, R>(program: Effect.Effect<A, E, R>) => {
    const provisions: readonly HostStepProvision[] = [
      ...hostSteps.map(step => ({ step, run: runtime.hostSteps[step.id] })),
      ...(runtime.extraSteps ?? [])
    ]

    const provided = provisions.reduce<Effect.Effect<A, E, R>>(
      (effect, { step, run }) => Effect.provideService(effect, step.service, { run }),
      program
    )

    // SAFETY: the services of every host Step, and of each extra one, are provided above.
    // oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- provided one by one, which a fold cannot type
    return provided as Effect.Effect<A, E, Exclude<R, HostStepServicesOf<KitmanHostStep>>>
  }

/** Kitman names the Project's target branch in the Input of a Run that starts from it. */
const startsFromTargetBranch = (input: Schema.Json) =>
  RuntimeType.isJsonObject(input) && RuntimeType.isString(input.targetBranch)

const isLayerList = (
  provide: Layer.Layer<never> | readonly Layer.Layer<never>[]
): provide is readonly Layer.Layer<never>[] => Array.isArray(provide)

const layersOf = (provide: LoopDefinition<unknown, unknown, unknown>['provide']): readonly Layer.Layer<never>[] =>
  provide === undefined ? [] : isLayerList(provide) ? provide : [provide]

/**
 * Decodes the Loop Input and runs the program with what Kitman lends it, first making the Project's target branch the
 * Run starts from when the Input names one; the engine comes from the caller.
 */
export const executeLoop =
  <In, Out, E>(loop: LoopDefinition<In, Out, E>, runtime: LoopRuntime) =>
  ({ input }: { readonly input: Schema.Json }) =>
    Effect.gen(function* () {
      const decoded = yield* Schema.decodeEffect(Schema.toCodecJson(loop.input))(input).pipe(
        Effect.mapError(error => new InputInvalid({ loop: loop.id, message: error.message }))
      )

      const run = LoopRun.of({
        loop: loop.id,
        agents: loop.agents,
        granted: runtime.granted,
        secrets: new Set(loop.secrets),
        names: new Set(),
        steps: [],
        visits: [],
        visitCounts: new Map(),
        refused: new Map(),
        ...(runtime.scriptedVisit === undefined ? undefined : { scriptedVisit: runtime.scriptedVisit }),
        ...(runtime.scriptedFirst === undefined ? undefined : { scriptedFirst: runtime.scriptedFirst })
      })

      runtime.onRun?.(run)

      const program = startsFromTargetBranch(input)
        ? Effect.andThen(targetBranch, loop.run(decoded))
        : loop.run(decoded)

      const [layer, ...layers] = layersOf(loop.provide)

      return yield* (layer === undefined ? program : Effect.provide(program, Layer.mergeAll(layer, ...layers))).pipe(
        inResourceClass(loop.resourceClass),
        holdingTheRun,
        // A replay starts at the Loop's top, even when a Step taken inside a visit woke it.
        outsideVisits,
        Effect.provideService(LoopRun, run),
        Effect.provideService(LoopRunContext, runtime.context),
        Effect.provideService(LoopHost, runtime.host),
        provideHostSteps(runtime)
      )
    })

/**
 * Runs a Loop on Effect's in-memory workflow engine with scripted Outputs, answers, child results and Events.
 * Given a `journal`, it replays from it.
 */
export const testLoop = <In, Out, E>(
  loop: LoopDefinition<In, Out, E>,
  script: TestLoopScript
): Effect.Effect<TestLoopResult<Out, E>> => testLoopTaking([])(loop, script)

/** `testLoop` for a program that also takes host Steps the SDK does not list, such as a test's; not exported publicly. */
export const testLoopTaking =
  (extraSteps: readonly AnyHostStep[]) =>
  <In, Out, E>(loop: LoopDefinition<In, Out, E>, script: TestLoopScript): Effect.Effect<TestLoopResult<Out, E>> => {
    const journal: Journal = {
      activities: { ...script.journal?.activities },
      deferreds: { ...script.journal?.deferreds }
    }

    const ran: string[] = []
    const agentLaunches: AgentLaunchRecord[] = []
    const childLaunches: ChildLaunchRecord[] = []
    const waits: WaitRecord[] = []
    const verifyLaunches: VerifyRecord[] = []
    const deployLaunches: DeployRecord[] = []
    const versionsLaunches: VersionsRecord[] = []
    const compareLaunches: CompareRecord[] = []
    const profileChangeLaunches: ProfileChangeRecord[] = []
    const releaseBuildLaunches: ReleaseBuildRecord[] = []
    const trainLaunches: TrainRecord[] = []
    const surfacesLaunches: SurfacesRecord[] = []
    const captureLaunches: CaptureRecord[] = []
    const capturedFiles: CapturedFile[] = []
    const commandLaunches: CommandRecord[] = []
    const questions: QuestionRecord[] = []
    const answers: AnswerRecord[] = []
    const conversations: ConversationRecord[] = []
    const stopped: StoppedLaunch[] = []
    const hostRequests: HostRequestRecord[] = []
    const launched = new Map<DurableDeferred.Token, Exit.Exit<unknown, StepFailed>>()

    let latestSteps: readonly StepRecord[] = []
    let latestVisits: readonly VisitRecord[] = []

    const declared = capabilitiesOf(loop)

    const granted = new Set((script.grant ?? declared).filter(capability => declared.includes(capability)))

    const scripted =
      <Request, Result>(
        step: HostStepDefinition<string, string, Request, Result>,
        fallback: HostStepRun<Request, Result>
      ) =>
      (request: Request, name: string) => {
        hostRequests.push({ step: name, kind: step.kind, request })

        const actedOn =
          step.id === FailureStandingStep.id &&
          Schema.is(FailureStandingRequest)(request) &&
          isActedOn(request, journal)

        const result = actedOn ? { needed: true } : script.hostSteps?.[name]

        if (result === undefined) return fallback(request, name)

        if (result instanceof ScriptedFailure)
          return Effect.fail(
            new StepFailed({
              step: name,
              reason: result.reason,
              ...(result.code === undefined ? undefined : { code: result.code })
            })
          )

        return Schema.decodeEffect(Schema.toCodecJson(step.result))(result).pipe(
          Effect.mapError(error => new StepFailed({ step: name, reason: error.message })),
          Effect.tap(decoded =>
            step.id === StartRunStep.id && Schema.is(StartRunRequest)(request) && Schema.is(StartedRun)(decoded)
              ? Effect.sync(() => recordScriptedStart(runEvents, name, request, decoded))
              : Effect.void
          )
        )
      }

    const overrides = overriddenSteps(script.activities ?? {})

    const runEvents: TestRunEvents = {
      recorded: [...(script.recordedEvents ?? [])],
      children: childRunsOfJournal(journal.activities),
      started: startedRunsOfJournal(journal.activities),
      settlements: script.childSettlements ?? {},
      questions: new Map(),
      decisions: new Map(),
      asks: new Map(),
      pendingReplies: new Map(Object.entries(script.replies ?? {}).map(([step, list]) => [step, [...list]])),
      scriptedReplies: new Map(),
      questionMessages: [],
      askerWriting: [],
      askerRepliesByKey: new Map(),
      answers: script.answers ?? {},
      attended: script.attended === true,
      fullAuto: script.fullAuto === true,
      scriptProblems: []
    }

    const sharedState = new Map<object, unknown>([
      [testRunEvents, runEvents],
      ...(script.deployTargets === undefined ? [] : [[deployTargetOrder, script.deployTargets] as const]),
      ...(script.pages === undefined ? [] : [[testPages, new Map(Object.entries(script.pages))] as const])
    ])

    const shared: SharedInTestRun = make => {
      if (!sharedState.has(make)) sharedState.set(make, make())

      // SAFETY: the state under `make` is what `make` made.
      return sharedState.get(make) as ReturnType<typeof make>
    }

    const implementations = hostStepImplementations(step => scripted(step, overrides[step.id] ?? step.double(shared)))

    const extraProvisions = extraSteps.map(step => ({ step, run: scripted(step, step.double(shared)) }))

    const workflow = loopWorkflow(loop)

    const executeIn = (scope: Scope.Scope) => (payload: { readonly input: Schema.Json }) =>
      Effect.gen(function* () {
        const engine = yield* WorkflowEngine.WorkflowEngine

        const held = new Map<string, Effect.Effect<void>>()

        const hostOf = (holding?: Map<string, Effect.Effect<void>>) =>
          scriptedHost(
            script,
            engine,
            agentLaunches,
            childLaunches,
            waits,
            verifyLaunches,
            deployLaunches,
            versionsLaunches,
            compareLaunches,
            profileChangeLaunches,
            releaseBuildLaunches,
            trainLaunches,
            surfacesLaunches,
            captureLaunches,
            capturedFiles,
            shared(keptFiles),
            commandLaunches,
            questions,
            answers,
            conversations,
            stopped,
            launched,
            runEvents,
            scope,
            journal,
            holding
          )

        return yield* executeLoop(loop, {
          host: hostOf(),
          hostSteps: implementations,
          extraSteps: extraProvisions,
          granted,
          context: partialRunContext(
            script.context ?? {},
            field => `testLoop's context leaves out "${field}", which the Loop reads; script it in \`context\``
          ),
          onRun: run => {
            latestSteps = run.steps
            latestVisits = run.visits
          },
          scriptedVisit: (visit, step) => script.steps?.[visit] ?? script.steps?.[step],
          scriptedFirst: {
            winner: step => script.first?.[step],
            holding: hostOf(held),
            settleKept: launches =>
              Effect.forEach(launches, launch => held.get(launch.deferredName) ?? Effect.void, { discard: true })
          }
        })(payload).pipe(Effect.provideService(WorkflowEngine.WorkflowEngine, journaled(engine, journal, ran)))
      })

    const run = Effect.gen(function* () {
      const result = yield* Effect.exit(
        workflow
          .execute({ input: script.input })
          .pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(script.secrets ?? {})))
      )

      const [scriptProblem] = runEvents.scriptProblems

      if (scriptProblem !== undefined) return yield* Effect.die(new Error(scriptProblem))

      return {
        result,
        steps: latestSteps,
        visits: latestVisits,
        journal,
        activities: ran,
        agentLaunches,
        childLaunches,
        waits,
        verifyLaunches,
        deployLaunches,
        versionsLaunches,
        compareLaunches,
        profileChangeLaunches,
        releaseBuildLaunches,
        trainLaunches,
        surfacesLaunches,
        captureLaunches,
        capturedFiles,
        commandLaunches,
        questions,
        answers,
        questionMessages: runEvents.questionMessages,
        askerWriting: runEvents.askerWriting,
        conversations,
        stopped,
        childRuns: [...runEvents.children.values()],
        startedRuns: [...runEvents.started.values()],
        hostRequests,
        openedQuestions: [...runEvents.questions.values()].map(({ questionId, step, request, settled }) => ({
          questionId,
          step,
          request,
          settled
        })),
        openedDecisions: [...runEvents.decisions.values()].map(({ questionId, asked, settled }) => ({
          questionId,
          step: asked.step,
          prompt: asked.prompt,
          decision: asked.decision,
          ...(asked.humanOnly === true ? { humanOnly: true as const } : undefined),
          ...(asked.to === undefined ? undefined : { to: asked.to }),
          ...(asked.pm === undefined ? undefined : { pm: asked.pm }),
          settled
        }))
      }
    })

    return Effect.scoped(
      Effect.flatMap(Effect.scope, scope =>
        Effect.provide(run, workflow.toLayer(executeIn(scope)).pipe(Layer.provideMerge(WorkflowEngine.layerMemory)))
      )
    )
  }
