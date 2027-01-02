import * as Cause from 'effect/Cause'
import * as Context from 'effect/Context'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { Activity, DurableDeferred, Workflow, WorkflowEngine } from 'effect/workflow'
import {
  type QuestionAdvice,
  questionAdvice,
  type QuestionOption,
  recommendationProblem,
  splitQuestionOptions
} from '@kitman/core/question-recommendation'
import { QuestionClosedReason, questionTextProblem, type QuestionEvidence, recommendedDefault } from '@kitman/core/loop'
import {
  answerProblem,
  type AnswerSchema,
  type AnswerSchemaOf,
  answerValue,
  decodeAnswerSchema
} from '@kitman/core/question-answer'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { decisionNeeded, type QuestionsPolicy } from '@kitman/core/needs-decision'
import type { WorkDomain } from '@kitman/core'
import type { BuildPlatform } from '@kitman/core/build-platform'
import type { RunSandbox } from '@kitman/core/execution-backend'
import type { ResourceClass } from '@kitman/core/resource-class'
import type { ReleaseCommandSpec, VerifyTier } from '@kitman/core/work-unit'
import { agentRoundName, refusedRoundName } from '@kitman/core/agent-round'
import { currentDate } from '@kitman/core/time'
import type {
  DecisionDeclaration,
  DecisionOption,
  OptionDraft,
  PmQuestionRequest
} from '@kitman/core/decision-question'
import type { AskerWritingState, DecisionRef } from '@kitman/core/decision-ref'
import { questionRepliedEvent } from '@kitman/core/event-reads'
import { stepFailureMessage } from '@kitman/core/program-failure'
import { retriedChildStep, retriesFollowed } from '@kitman/core/run-journal'
import {
  isAddressRef,
  surfaceAddressRefused,
  type CapturedRef,
  type CaptureRequest,
  type SurfaceRef
} from '@kitman/core/surface'
import { StepTime } from '@kitman/core/step-time'
import type { PlatformDigests } from '@kitman/core/build-digests'
import type { MeasurePlan } from '@kitman/core/work-unit'
import {
  type AnyDecision,
  declaredDecision,
  type DecisionDrafts,
  DraftedDecision,
  type DraftedWith,
  type OptionsDecision,
  type StructuredDecision
} from './decision'
import { VerifyResult } from './evidence'
import { LoopCapabilities } from '@kitman/core/kit-declarations'
import type { HostStepKind } from './activities'
import { jsonSchemaOf, type EventFilter, type LoopCapability, type LoopDefinition, type LoopSchema } from './define'
import {
  fallbackReplyWords,
  formatReplyPrompt,
  ReplyOutput,
  ReplyOutputWithDraft,
  type ReplyConversationEntry
} from './question-reply-prompt'
import { LoopRunContext } from './run-context'
import { isUnfinished, journalLoss, ParkSinks, type ParkSink } from './unfinished'

export class StepFailed extends Schema.TaggedError<StepFailed>()('StepFailed', {
  step: Schema.String,
  reason: Schema.String,
  /** Kitman's code for a refused request, to tell one refusal from another without reading its text. */
  code: Schema.optional(Schema.String),
  /** How an agent Step that ran past its time budget spent its time, when it waited on an answer. */
  time: Schema.optional(StepTime)
}) {
  override get message() {
    return stepFailureMessage(this.step, this.reason)
  }
}

/** A Step that may ask nobody needed a decision: Kitman refused the Question that would have asked it. */
export class NeedsDecision extends Schema.TaggedError<NeedsDecision>()('NeedsDecision', {
  step: Schema.String,
  decision: Schema.String
}) {
  override get message() {
    return `Step "${this.step}" needs a decision nobody may be asked: ${this.decision}`
  }
}

/** The NeedsDecision a Step failed with, when Kitman refused its Question because it may ask nobody. */
export const needsDecisionOf = (failed: StepFailed) => {
  const decision = decisionNeeded(failed.reason)

  return decision === undefined ? undefined : new NeedsDecision({ step: failed.step, decision })
}

export { effectUnconfirmed } from '@kitman/core/run-journal'

export class OutputInvalid extends Schema.TaggedError<OutputInvalid>()('OutputInvalid', {
  step: Schema.String,
  message: Schema.String
}) {}

export class QuestionRefused extends Schema.TaggedError<QuestionRefused>()('QuestionRefused', {
  step: Schema.String,
  answer: Schema.String,
  options: Schema.Array(Schema.String)
}) {}

export class QuestionClosed extends Schema.TaggedError<QuestionClosed>()('QuestionClosed', {
  step: Schema.String,
  closedBecause: QuestionClosedReason
}) {}

export class WaitTimedOut extends Schema.TaggedError<WaitTimedOut>()('WaitTimedOut', {
  step: Schema.String,
  event: Schema.String
}) {}

/** The ChangeRequest a wait was on was closed or merged before the Event it waited for came. */
export class ChangeRequestClosed extends Schema.TaggedError<ChangeRequestClosed>()('ChangeRequestClosed', {
  step: Schema.String,
  merged: Schema.Boolean
}) {}

export class ChildFailed extends Schema.TaggedError<ChildFailed>()('ChildFailed', {
  step: Schema.String,
  loop: Schema.String,
  reason: Schema.String,
  /** The Child Run that failed, which a person may retry; none when Kitman admitted none. */
  runId: Schema.optionalKey(Schema.String)
}) {
  override get message() {
    return `Child Run of "${this.loop}" for Step "${this.step}" failed: ${this.reason}`
  }
}

export class CapabilityDenied extends Schema.TaggedError<CapabilityDenied>()('CapabilityDenied', {
  step: Schema.String,
  capability: Schema.Literals(LoopCapabilities),
  /** A Secret the Step names that its Loop does not declare. */
  secret: Schema.optionalKey(Schema.String)
}) {
  override get message() {
    return this.secret === undefined
      ? `Step "${this.step}" needs the "${this.capability}" capability, which this Run was not granted`
      : `Step "${this.step}" names the Secret "${this.secret}", which its Loop does not declare`
  }
}

export class DuplicateStep extends Schema.TaggedError<DuplicateStep>()('DuplicateStep', {
  step: Schema.String
}) {}

export class InputInvalid extends Schema.TaggedError<InputInvalid>()('InputInvalid', {
  loop: Schema.String,
  message: Schema.String
}) {}

export const LoopEvent = Schema.Struct({ type: Schema.String, payload: Schema.Record(Schema.String, Schema.Json) })

export type LoopEvent = typeof LoopEvent.Type

/** The kinds of Step a program takes: those the SDK lends and each host Step's. */
export type StepKind =
  | 'agent_work'
  | 'ask'
  | 'call'
  | 'wait_for'
  | 'verify'
  | 'command'
  | 'measure'
  | 'claim'
  | 'let_go'
  | 'first'
  | 'converse'
  | 'capture'
  | 'action'
  | HostStepKind

/** A Step a Run took, as its program saw it. */
export type StepRecord =
  | { readonly name: string; readonly kind: StepKind; readonly status: 'succeeded'; readonly result: unknown }
  | { readonly name: string; readonly kind: StepKind; readonly status: 'failed'; readonly error: unknown }

/** A defined Step's outcome given in place of running it, as JSON its `success` or `error` Schema decodes. */
export type ScriptedVisit = { readonly success: Schema.Json } | { readonly error: Schema.Json }

/** A visit of a defined Step, as its program saw it: its payload, and the tag of its result or error as `outcome`. */
export type VisitRecord = {
  /** The visit's own name, under which its Steps are named, such as `green#2`. */
  readonly name: string
  /** The defined Step's name. */
  readonly step: string
  readonly payload: Schema.Json
  readonly outcome: string
  /** Its outcome was scripted, so none of its Steps ran. */
  readonly scripted?: true
} & (
  | { readonly status: 'succeeded'; readonly result: Schema.Json }
  | { readonly status: 'failed'; readonly error: Schema.Json }
)

export type RefusedOutput = { readonly round: number; readonly output: Schema.Json; readonly message: string }

/** What an agent call that failed with its Output refused goes on from: only the same call, in the same entry, does. */
export type RefusedCall = RefusedOutput & { readonly call: symbol; readonly entry: string }

/** One execution of a Run's program; a replay starts a fresh one. */
export class LoopRun extends Context.Service<
  LoopRun,
  {
    readonly loop: string
    readonly agents: { readonly [role: string]: string }
    readonly granted: ReadonlySet<LoopCapability>
    /** The Secrets the Loop declares. */
    readonly secrets: ReadonlySet<string>
    readonly names: Set<string>
    readonly steps: StepRecord[]
    readonly visits: VisitRecord[]
    /** How many times each defined Step's name, under its scope, was visited. */
    readonly visitCounts: Map<string, number>
    readonly refused: Map<string, RefusedCall>
    /** The outcome a test scripts for a visit, by its name or its defined Step's name. */
    readonly scriptedVisit?: (visit: string, step: string) => ScriptedVisit | undefined
    /** The entry a test scripts to win a `first`, by its Step name, and the host its other entries launch on. */
    readonly scriptedFirst?: {
      readonly winner: (step: string) => string | undefined
      /** Takes every launch and settles none until `settleKept` names it. */
      readonly holding: LoopHost['Service']
      /** Settles what a kept entry launched as the script says, as it would once it ended. */
      readonly settleKept: (launches: readonly StoppedLaunch[]) => Effect.Effect<void>
    }
  }
>()('@kitman-sh/sdk/loop/LoopRun') {}

/** Inside an entry a test scripted to lose a `first`: a scripted visit there settles nothing. */
export const ScriptedToLose = Context.Reference<boolean>('@kitman-sh/sdk/loop/ScriptedToLose', {
  defaultValue: () => false
})

type Launch = { readonly step: string; readonly token: DurableDeferred.Token }

export type AgentWorkLaunch = Launch & {
  /** The journal name its Output resolves; a base sync's starts with `sync/`. */
  readonly deferredName: string
  readonly role: string
  readonly agent: string
  readonly prompt: string
  /** The skill the Step runs, whose body Kitman puts ahead of the prompt. */
  readonly skill?: string
  /** JSON Schema the Output must match. */
  readonly output: Schema.Json
  /** Secrets for the agent's sandbox environment. */
  readonly secrets?: readonly string[]
  /** The Step's time budget across its attempts. */
  readonly timeoutMillis?: number
  /** The branch whose head the Runner merges into the checkout before the agent starts. */
  readonly mergeTarget?: string
  /** The Runner drops a merge an agent would have to settle, and starts none. */
  readonly leavesConflicts?: true
  /** The merged ChangeRequest whose change the Runner applies to the checkout, or reverts, before any agent starts. */
  readonly applyChange?: ChangeToApply
  /** The Surfaces its Runner brings up for it before the agent starts. */
  readonly surfaces?: readonly SurfaceRef[]
  /** The agent may ask nobody: Kitman refuses its every Question with NeedsDecision and fails the Step. */
  readonly questions?: QuestionsPolicy
  /** The agent is handed no steers: they wait for the Run's next agent Step that takes them. */
  readonly steers?: 'leave'
  /** Explicit work domain override for dynamic model routing. */
  readonly domain?: WorkDomain
  /** `io` when left out. */
  readonly resourceClass?: ResourceClass
  /** The Loop's round number for this Step (positive integer), when declared. */
  readonly round?: number
}

/** A merged ChangeRequest whose change an `applyChange` Step applies, or with `revert` takes back out. */
export type ChangeToApply = { readonly changeRequestId: string; readonly revert?: boolean }

/** A check an agent suggests, which `verify`'s `suggested` and `extra` run labelled as suggested. */
export type SuggestedVerification = {
  readonly name: string
  readonly command: string
  readonly workingDirectory?: string
  /** The repository's check it runs a part of, such as one test: it gets that check's services, never its Secrets. */
  readonly partOf?: string
}

export type QuestionLaunch = Launch &
  QuestionAdvice & {
    readonly prompt: string
    readonly options?: readonly string[]
    /** The schema a structured answer is checked against. */
    readonly answerSchema?: AnswerSchema
    /** Taken when the Run is unattended, or when nobody answers within `timeoutMillis`. */
    readonly default?: string
    /** Taken at once, with nobody asked, when the Run's Team delivers in full auto. */
    readonly auto?: string
    /** Taken at once, with nobody asked, when the Run's Team delivers in full auto and nobody attends the Run. */
    readonly unattendedAuto?: string
    /** What a full-auto answer relies on, recorded with it when full auto takes it. */
    readonly evidence?: QuestionEvidence
    readonly timeoutMillis?: number
    /** Only a person may answer it. */
    readonly humanOnly?: true
    /** The Run may ask nobody: Kitman refuses the Question with NeedsDecision before storing it. */
    readonly questions?: QuestionsPolicy
    /** The one person, who can see the Run, it is addressed to, who alone is told and may answer, besides admins. */
    readonly to?: string
  }

/** A decision as the host puts it to a person, in the decision schema. */
export type DecisionAsked = {
  readonly step: string
  readonly prompt: string
  readonly decision: DecisionDeclaration
  /** Only a person may answer it. */
  readonly humanOnly?: true
  /** The Run may ask nobody: Kitman refuses the Question with NeedsDecision before storing it. */
  readonly questions?: QuestionsPolicy
  /** The one person, who can see the Run, it is addressed to, who alone is told and may answer, besides admins. */
  readonly to?: string
  /** A PM's Question metadata, which only a PM's own Run may ask. */
  readonly pm?: PmQuestionRequest
}

export type DecisionLaunch = Launch & DecisionAsked

export type VerificationLaunch = Launch & {
  /** The Run's head when left out. */
  readonly revision?: string
  /** Another repository of the Workspace to check `revision` in; the Run's when left out. */
  readonly repoBindingId?: string
  /** The repository's checks by name; all of them when left out. */
  readonly checks?: readonly string[]
  /** The tier to run when no checks are named; every check when left out. */
  readonly tier?: VerifyTier
  /** Run in place of the repository's checks when it has none, labelled as suggested. */
  readonly suggested?: readonly SuggestedVerification[]
  /** Run besides the repository's checks, labelled as suggested, such as the test that reproduces a bug. */
  readonly extra?: readonly SuggestedVerification[]
  /** Runs a check again whose evidence at the tree failed, rather than reusing that failure; passed evidence is still reused. */
  readonly rerunFailed?: boolean
  /** Takes a pipeline that passed on the tree lately as proof of its checks, save those that read the target. */
  readonly reuseProof?: boolean
  /**
   * `compute` when left out; a profile read, resolve, versions, compare, profile change, release build read or train
   * only does git work, and is always `io`.
   */
  readonly resourceClass?: ResourceClass
  /**
   * Runs only the checks whose `paths` match a file changed between this full commit SHA and the revision, those with
   * none and those it names.
   */
  readonly changedSince?: string
  /** Benchmarks the revision against `base` (the Run's base branch head when left out) in place of checks. */
  readonly measure?: MeasureLaunch
  /** Only reads the Repository Profile at the head of a branch, in place of checks. */
  readonly profile?: ProfileLaunch
  /** Resolves revisions to the commits they name now, in place of checks. */
  readonly resolve?: ResolveLaunch
  /** Deploys a release tag with the repository's `deploy` command, in place of checks. */
  readonly deploy?: DeployLaunch
  /** Reads the repository's tags for the next version, in place of checks. */
  readonly versions?: VersionsLaunch
  /** Compares two revisions' histories, in place of checks. */
  readonly compare?: CompareLaunch
  /** Reads the repository's Surfaces, or which of them a change touches, in place of checks. */
  readonly surfaces?: SurfacesLaunch
  /** Reads how the Repository Profile differs between two revisions, in place of checks. */
  readonly profileChange?: ProfileChangeLaunch
  /** Reads what a release tag builds, in place of checks. */
  readonly releaseBuild?: ReleaseBuildLaunch
  /** Merges heads onto their target and pushes them as one train branch, in place of checks. */
  readonly train?: TrainLaunch
  /** Runs one of the repository's commands, in place of checks. */
  readonly command?: CommandLaunch
}

/** A `command` Step's request; the Runner looks `run` up among the repository's commands. */
export type CommandLaunch = {
  readonly run: string
  readonly args?: readonly string[]
  /** The Run's head when left out. */
  readonly revision?: string
  readonly env?: { readonly [name: string]: string }
  readonly secrets?: readonly string[]
  readonly timeoutMillis?: number
  readonly platform?: BuildPlatform
  readonly emulate?: boolean
  readonly tag?: string
  readonly digests?: PlatformDigests
  readonly release?: ReleaseCommandSpec
}

export type ProfileLaunch = { readonly branch: string }

export type ResolveLaunch = { readonly revisions: readonly string[] }

export type ReleaseBuildLaunch = { readonly tag: string }

export type CompareLaunch = { readonly base: string; readonly head: string }

/** What `surfaces`, `changedSurfaces` and `deletedFiles` ask a Runner to read. */
export type SurfacesLaunch =
  | { readonly kind: 'describe' }
  | {
      readonly kind: 'changed'
      readonly from: string
      readonly to: string
      readonly surfaces: readonly { readonly name: string; readonly paths: readonly string[] }[]
    }
  | { readonly kind: 'deleted'; readonly from: string; readonly to: string; readonly files: readonly string[] }

export type ProfileChangeLaunch = { readonly base: string; readonly head: string }

/** `branch` starts with `kitman/train/`; what it held is replaced. */
export type TrainLaunch = {
  readonly branch: string
  readonly target: string
  readonly heads: readonly string[]
}

export type DeployLaunch = { readonly tag: string; readonly previousTag?: string }

export type VersionsLaunch = {
  readonly revision?: string
  readonly prerelease?: string
  readonly prefix?: string
  readonly series?: readonly string[]
  /** Reads `previous` as the latest ancestor tag of this CalVer format, and gives no `next`. */
  readonly calver?: string
}

export type MeasureLaunch = {
  readonly base?: string
  readonly plan: MeasurePlan
  readonly samples: number
  readonly calibrate: boolean
}

export type CaptureLaunch = Launch & CaptureRequest

export type ClaimLaunch = Launch & {
  readonly resource: string
  readonly action: 'claim' | 'take_over' | 'let_go'
  readonly changeRequestId?: string
  /** The journal name it settles; the claim's or let-go's own when left out. */
  readonly deferredName?: string
  /** The claim Steps a let-go ends. */
  readonly claims?: readonly string[]
  /** What a claim shows the Run holding the resource. */
  readonly offer?: Schema.Json
  /** What a let-go gives the Run granted the resource next. */
  readonly hand?: Schema.Json
}

export type ChildLaunch = Launch & {
  readonly loop: string
  readonly input: Schema.Json
  readonly byId?: true
  /** Constraints the Child Run's Intent starts with besides its parent's, spelled as a person spells one. */
  readonly constraints?: readonly string[]
  readonly sandbox?: RunSandbox
}

/** An Event that settles a wait besides its own, with its own filter and `since`. */
export type OtherEvent = { readonly event: string; readonly filter?: EventFilter; readonly since?: string }

export type EventWaitLaunch = Launch & {
  readonly event: string
  readonly filter?: EventFilter
  readonly timeoutMillis: number
  readonly since?: string
  readonly or?: readonly OtherEvent[]
}

export type ConversationLaunch = Launch & {
  readonly deferredName: string
  readonly role: string
  readonly agent: string
  readonly prompt: string
  /** JSON Schema the Output must match. */
  readonly output: Schema.Json
  /** What the session may write besides its Output. */
  readonly grants?: readonly string[]
}

/** A launch a `first` stopped, by the Step that launched it and the deferred its result would resolve. */
export type StoppedLaunch = { readonly step: string; readonly deferredName: string }

/**
 * What Kitman lends a program: each launch hands Kitman a deferred token, and Kitman resolves it with the
 * Output, answer, child result or Event.
 */
export class LoopHost extends Context.Service<
  LoopHost,
  {
    readonly startAgentWork: (launch: AgentWorkLaunch) => Effect.Effect<void, StepFailed>
    readonly putQuestion: (launch: QuestionLaunch) => Effect.Effect<void, StepFailed>
    /** Puts a decision whose answer resolves the Step's deferred. */
    readonly putDecision: (
      launch: DecisionLaunch
    ) => Effect.Effect<{ readonly questionId: string; readonly runId: string }, StepFailed>
    /** Records an asker reply on a Question this Run asked. */
    readonly recordAskerReply: (reply: {
      readonly step: string
      readonly questionId: string
      readonly words: string
      readonly draft?: OptionDraft
      readonly idempotencyKey: string
    }) => Effect.Effect<{ readonly messageId: string; readonly draftedOptionId?: string }, StepFailed>
    /** Records live `decision.asker_writing` state for a Question this Run asked. */
    readonly recordAskerWriting: (writing: {
      readonly step: string
      readonly decision: DecisionRef
      readonly state: AskerWritingState
    }) => Effect.Effect<void, StepFailed>
    /** Opens a decision whose settling is recorded as `question.settled`. */
    readonly openDecision: (
      asked: DecisionAsked
    ) => Effect.Effect<{ readonly questionId: string; readonly runId: string }, StepFailed>
    readonly admitChild: (launch: ChildLaunch) => Effect.Effect<void, StepFailed>
    readonly awaitEvent: (launch: EventWaitLaunch) => Effect.Effect<void, StepFailed>
    readonly startVerification: (launch: VerificationLaunch) => Effect.Effect<void, StepFailed>
    readonly startCapture: (launch: CaptureLaunch) => Effect.Effect<void, StepFailed>
    readonly claimResource: (launch: ClaimLaunch) => Effect.Effect<void, StepFailed>
    /** Opens an attended conversation the Run's starter claims; no Runner takes it. */
    readonly openConversation: (launch: ConversationLaunch) => Effect.Effect<void, StepFailed>
    /**
     * Stops what the losing entries of the `first` named `step` launched: drops a wait or a queued claim, withdraws a
     * Question, cancels a Child Run, an agent Step or a verification. One already settled is left as it is.
     */
    readonly stopLaunches: (stop: {
      readonly step: string
      readonly launches: readonly StoppedLaunch[]
    }) => Effect.Effect<void, StepFailed>
  }
>()('@kitman-sh/sdk/loop/LoopHost') {}

/** A claim an entry of a `first` took. */
export const TakenClaim = Schema.Struct({ step: Schema.String, resource: Schema.String })

export type TakenClaim = typeof TakenClaim.Type

/** What an entry of a `first` took while it ran: Step names, defined Step visits, and what it launched. */
export type FirstBranch = {
  readonly names: string[]
  readonly claims: TakenClaim[]
  /** The scoped names of defined Steps it visited, each counted once per visit. */
  readonly visits: string[]
  readonly launches: StoppedLaunch[]
}

/** The entries of every `first` the current Step runs inside, innermost last. */
export const FirstBranches = Context.Reference<readonly FirstBranch[]>('@kitman-sh/sdk/loop/FirstBranches', {
  defaultValue: () => []
})

/** The entry of a `first` the current Step runs inside, the same live and replayed; empty outside one. */
export const FirstEntry = Context.Reference<string>('@kitman-sh/sdk/loop/FirstEntry', { defaultValue: () => '' })

/** Notes `take` in each entry of a `first` the current Step runs inside. */
export const noteInBranches = (take: (branch: FirstBranch) => void) =>
  Effect.map(FirstBranches, branches => branches.forEach(take))

/** Removes one occurrence of `item` from `list`, if it holds one. */
export const forgetOne = <A>(list: A[], item: A) => {
  const at = list.indexOf(item)

  if (at >= 0) list.splice(at, 1)
}

/** The journal entry an agent Step's Output resolves, by its full name. */
export const agentDeferredNamed = (deferredName: string) =>
  DurableDeferred.make(deferredName, { success: Schema.Json, error: StepFailed })

export const agentWorkDeferred = (step: string, round = 1) => agentDeferredNamed(agentRoundName(step, round))

/** A base sync's agent Step, named apart so the host hands it no steers or Corrections meant for the work. */
export const syncDeferred = (step: string) => agentDeferredNamed(`sync/${step}`)

const AskDeferredError = Schema.Union([StepFailed, QuestionClosed])

export const answerDeferred = (step: string) =>
  DurableDeferred.make(`ask/${step}`, { success: Schema.String, error: AskDeferredError })

/** Who gave an answer: a person, the Question's default, full auto, a decision's unanswered rule, or the Mission's PM. */
export const AnswerTakenBy = Schema.Literals(['person', 'default', 'auto', 'unanswered', 'pm'])

const StructuredGiven = Schema.Struct({ answer: Schema.String, by: AnswerTakenBy })

export const structuredAnswerDeferred = (step: string) =>
  DurableDeferred.make(`ask/${step}`, { success: StructuredGiven, error: AskDeferredError })

/** A decision's answer: an option's id, an answer and who gave it when it has an answer schema, or a drafted option. */
export const decisionDeferred = (step: string) =>
  DurableDeferred.make(answerDeferred(step).name, {
    success: Schema.Union([Schema.String, StructuredGiven, DraftedDecision]),
    error: AskDeferredError
  })

export const childDeferred = (step: string) =>
  DurableDeferred.make(`call/${step}`, { success: Schema.Json, error: ChildFailed })

export const eventDeferred = (step: string) =>
  DurableDeferred.make(`wait_for/${step}`, { success: LoopEvent, error: WaitTimedOut })

export const verifyDeferred = (step: string) =>
  DurableDeferred.make(`verify/${step}`, { success: VerifyResult, error: StepFailed })

const recordStep = (name: string, kind: StepKind, exit: Exit.Exit<unknown, unknown>): StepRecord | undefined => {
  if (Exit.isSuccess(exit)) return { name, kind, status: 'succeeded', result: exit.value }

  // A suspended program is interrupted; the Step is taken on replay.
  if (Cause.hasInterruptsOnly(exit.cause)) return undefined

  return { name, kind, status: 'failed', error: Cause.squash(exit.cause) }
}

/** Adds a record, or puts it in place of the one a `first` that kept its Step running took of it before. */
export const recordByName = <Entry extends { readonly name: string }>(records: Entry[], record: Entry) => {
  const at = records.findIndex(({ name }) => name === record.name)

  if (at < 0) records.push(record)
  else records[at] = record
}

/** The visit of the defined Step a Step is asked for in, which names it; empty at the top of a Loop. */
export const StepScope = Context.Reference<string>('@kitman-sh/sdk/loop/StepScope', { defaultValue: () => '' })

/** `name` under the visit of the defined Step it is asked for in. */
export const scopedName = (scope: string, name: string) => (scope === '' ? name : `${scope}/${name}`)

/**
 * The Step `name` refers to, from the visit it is named in: the nearest visit, this one or one it is in, that took a Step
 * of that name, else the Loop's own; under this visit when none took it. A result that leaves the visit, such as
 * `approveChangeRequest`'s `review` asked for in another visit, names the Step with it.
 */
export const stepName = (name: string) =>
  Effect.gen(function* () {
    const run = yield* LoopRun
    const scope = yield* StepScope

    for (let visit = scope; visit !== ''; visit = visit.slice(0, Math.max(visit.lastIndexOf('/'), 0))) {
      if (run.names.has(scopedName(visit, name))) return scopedName(visit, name)
    }

    return run.names.has(name) ? name : scopedName(scope, name)
  })

/** Marks an Activity a lent Step names itself; an Activity an author makes inside a visit is named under it. */
export const ActivityNamed = Context.Reference<boolean>('@kitman-sh/sdk/loop/ActivityNamed', {
  defaultValue: () => false
})

export const namedActivity = <Success extends Schema.Constraint, Error extends Schema.Constraint, R>(
  activity: Activity.Activity<Success, Error, R>
) => activity.annotate(ActivityNamed, true)

/**
 * Claims the Step name, under the visit it is asked for in, for this Run and checks its capability before running the
 * body with that name. A `taken` name is already this Step's. Each Step is a span.
 */
export const takeStep = <A, E, R>(
  name: string,
  kind: StepKind,
  capability: LoopCapability | undefined,
  body: (name: string) => Effect.Effect<A, E, R>,
  taken = false
): Effect.Effect<A, E | DuplicateStep | CapabilityDenied, R | LoopRun> =>
  Effect.gen(function* () {
    const run = yield* LoopRun
    const step = scopedName(yield* StepScope, name)

    if (!taken && run.names.has(step)) return yield* new DuplicateStep({ step })

    if (capability !== undefined && !run.granted.has(capability))
      return yield* new CapabilityDenied({ step, capability })

    if (!taken) {
      run.names.add(step)
      yield* noteInBranches(branch => branch.names.push(step))
    }

    return yield* body(step).pipe(
      Effect.onExit(exit =>
        Effect.sync(() => {
          const record = recordStep(step, kind, exit)

          if (record === undefined) return

          if (taken) run.steps.push(record)
          else recordByName(run.steps, record)
        })
      ),
      Effect.withSpan(step, { attributes: { 'kitman.loop': run.loop, 'kitman.step': step, 'kitman.kind': kind } })
    )
  })

/**
 * An Activity that only launches; its result arrives through the Step's deferred, named `<kind>/<step>` unless `step`
 * is given. Each `first` it runs inside notes it, to stop it if that entry loses.
 */
export const launch = <Success extends Schema.Constraint, Error extends Schema.Constraint>(
  deferred: DurableDeferred.DurableDeferred<Success, Error>,
  start: (host: LoopHost['Service'], token: DurableDeferred.Token) => Effect.Effect<void, StepFailed>,
  step = deferred.name.slice(deferred.name.indexOf('/') + 1)
) =>
  Effect.gen(function* () {
    const branches = yield* FirstBranches
    const noted: StoppedLaunch = { step, deferredName: deferred.name }

    for (const branch of branches) branch.launches.push(noted)

    return yield* namedActivity(
      Activity.make({
        name: deferred.name,
        error: StepFailed,
        execute: Effect.gen(function* () {
          return yield* start(yield* LoopHost, yield* DurableDeferred.token(deferred))
        })
      })
    )
  })

export const toJson = <T>(step: string, schema: LoopSchema<T>, value: T) =>
  Schema.encodeUnknownEffect(Schema.toCodecJson(schema))(value).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
    Effect.mapError(error => new StepFailed({ step, reason: error.message }))
  )

type AgentWork<Out> = {
  readonly prompt: string
  readonly skill?: string
  readonly output: LoopSchema<Out>
  readonly secrets?: readonly string[]
  readonly timeout?: Duration.Input
  /** `refuse`: the agent may ask nobody, so Kitman refuses its every Question with NeedsDecision and fails the Step. */
  readonly questions?: QuestionsPolicy
  /** Explicit work domain override for dynamic model routing. */
  readonly domain?: WorkDomain
  /**
   * `compute` for a Step whose agent keeps the CPU busy itself, or `exclusive` for one that must not share it, such as a
   * benchmark; `io` when left out, since an agent mostly waits on its model.
   */
  readonly resourceClass?: ResourceClass
  /**
   * Surfaces the Runner that takes the Step brings up before the agent starts, each from its own checkout at the
   * reference's commit, so the agent's edits never change what it looks at. Their addresses are in its brief and their
   * `skills` are given to it; they are torn down when the attempt ends, and a retry brings them up anew. The Loop
   * needs the `surfaces` capability.
   */
  readonly surfaces?: readonly SurfaceRef[]
  /** The Loop's round number for this Step (positive integer), kept unchanged across retries and send-back rounds. */
  readonly round?: number
}

/** The `resourceClass` of the defined Step or Loop the current Step runs inside, for a Step that declares none. */
const EnclosingResourceClass = Context.Reference<ResourceClass | undefined>(
  '@kitman-sh/sdk/loop/EnclosingResourceClass',
  { defaultValue: () => undefined }
)

/** Runs `effect` with `resourceClass` for each Step in it that declares none; as it is when undefined. */
export const inResourceClass =
  (resourceClass: ResourceClass | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    resourceClass === undefined ? effect : Effect.provideService(effect, EnclosingResourceClass, resourceClass)

/** What a Step sends of its resource class: its own, else the one it runs inside; nothing leaves Kitman's default. */
export const resourceClassSent = (own?: ResourceClass) =>
  Effect.map(EnclosingResourceClass, enclosing => {
    const resourceClass = own ?? enclosing

    return resourceClass === undefined ? {} : { resourceClass }
  })

/** Set by `askingNobody`: every agent Step and Question inside refuses Questions. */
export const AskingNobody = Context.Reference<boolean>('@kitman-sh/sdk/loop/AskingNobody', {
  defaultValue: () => false
})

/**
 * Runs `effect` with nobody to ask: each agent Step in it gets `questions: 'refuse'`, and each `ask` is refused by
 * Kitman with NeedsDecision before any Question is stored, answered by full auto or a default, or shown to anyone.
 */
export const askingNobody = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, AskingNobody, true)

export const questionsPolicy = (own: QuestionsPolicy | undefined) =>
  Effect.gen(function* () {
    return own ?? ((yield* AskingNobody) ? ('refuse' as const) : undefined)
  })

const LeavingSteers = Context.Reference<boolean>('@kitman-sh/sdk/loop/LeavingSteers', {
  defaultValue: () => false
})

/**
 * Runs `effect` with each agent Step in it handed no steers or Corrections, neither in its prompt nor in its live
 * Session: they wait for the Run's next other agent Step. For a side job of a Loop whose main agent people steer.
 */
export const leavingSteers = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, LeavingSteers, true)

type AgentWorkSent<Out> = AgentWork<Out> & {
  readonly agent: string
  readonly mergeTarget?: string
  readonly leavesConflicts?: true
  readonly applyChange?: ChangeToApply
  /** What the agent is asked to submit, when Kitman adds to it before `output` decodes it. */
  readonly answer?: LoopSchema<unknown>
}

/** Sends an agent its Step, journaled as `deferred`, and gives the Output it submits. */
const submittedBy = <Out>(step: string, deferred: ReturnType<typeof agentDeferredNamed>, options: AgentWorkSent<Out>) =>
  Effect.gen(function* () {
    const run = yield* LoopRun
    const agentId = Object.hasOwn(run.agents, options.agent) ? run.agents[options.agent] : undefined
    const undeclared = options.secrets?.find(secret => !run.secrets.has(secret))

    if (undeclared !== undefined)
      return yield* new CapabilityDenied({ step, capability: 'agent_work', secret: undeclared })

    if (options.surfaces !== undefined && options.surfaces.length > 0 && !run.granted.has('surfaces'))
      return yield* new CapabilityDenied({ step, capability: 'surfaces' })

    const given: readonly CapturedRef[] = options.surfaces ?? []
    const address = given.find(isAddressRef)

    if (address !== undefined)
      return yield* new StepFailed({
        step,
        code: surfaceAddressRefused,
        reason: `Surface ${address.name} at ${address.url} cannot be given to an agent: only capture takes an address. Give the agent a surface().`
      })

    if (agentId === undefined)
      return yield* new StepFailed({ step, reason: `The Loop declares no agent "${options.agent}" in its agents` })

    if (options.round !== undefined && (!Number.isSafeInteger(options.round) || options.round < 1))
      return yield* new StepFailed({
        step,
        reason: `round must be a positive integer; got ${String(options.round)}`
      })

    const output = yield* jsonSchemaOf(run.loop, options.answer ?? options.output).pipe(
      Effect.mapError(error => new StepFailed({ step, reason: error.message }))
    )

    const questions = yield* questionsPolicy(options.questions)
    const inClass = yield* resourceClassSent(options.resourceClass)
    const leavesSteers = yield* LeavingSteers

    yield* launch(
      deferred,
      (host, token) =>
        host.startAgentWork({
          step,
          deferredName: deferred.name,
          role: options.agent,
          agent: agentId,
          prompt: options.prompt,
          ...(options.skill === undefined ? undefined : { skill: options.skill }),
          output,
          ...(options.secrets === undefined ? undefined : { secrets: options.secrets }),
          ...(options.timeout === undefined
            ? undefined
            : { timeoutMillis: Duration.toMillis(Duration.fromInputUnsafe(options.timeout)) }),
          ...(options.mergeTarget === undefined ? undefined : { mergeTarget: options.mergeTarget }),
          ...(options.leavesConflicts === undefined ? undefined : { leavesConflicts: options.leavesConflicts }),
          ...(options.applyChange === undefined ? undefined : { applyChange: options.applyChange }),
          ...(options.surfaces === undefined || options.surfaces.length === 0
            ? undefined
            : { surfaces: options.surfaces }),
          ...(questions === undefined ? undefined : { questions }),
          ...(leavesSteers ? { steers: 'leave' as const } : undefined),
          ...(options.domain === undefined ? undefined : { domain: options.domain }),
          ...inClass,
          ...(options.round === undefined ? undefined : { round: options.round }),
          token
        }),
      step
    )

    return yield* DurableDeferred.await(deferred)
  })

export const decodeOutput = <Out>(step: string, schema: LoopSchema<Out>, submitted: Schema.Json) =>
  Schema.decodeEffect(Schema.toCodecJson(schema))(submitted).pipe(
    Effect.mapError(error => new OutputInvalid({ step, message: error.message }))
  )

/**
 * An agent Step journaled under `deferredOf(name)`, as a base sync and an `applyChange` are; its Output is never sent
 * back.
 */
export const agentWorkAs = <Out>(
  deferredOf: (step: string) => ReturnType<typeof agentDeferredNamed>,
  name: string,
  options: AgentWorkSent<Out>
) =>
  takeStep(name, 'agent_work', 'agent_work', step =>
    Effect.flatMap(submittedBy(step, deferredOf(step), options), submitted =>
      decodeOutput(step, options.output, submitted)
    )
  )

const sentBackPrompt = (prompt: string, refused: RefusedOutput) =>
  `${prompt}\n\nYour last Output was refused: ${refused.message}. Give it again in the right shape. It was:\n\n${JSON.stringify(refused.output)}`

/** Journaled, so Kitman shows the Step failed though its agent submitted an Output. */
const refusedFor = (step: string, { round, message }: RefusedOutput) =>
  namedActivity(
    Activity.make({
      name: refusedRoundName(agentRoundName(step, round)),
      success: Schema.Never,
      error: OutputInvalid,
      execute: new OutputInvalid({ step, message })
    })
  )

/** Takes the refusal `call` left at `step`, so no other call and no second asker goes on from it. */
const takeRefusal = (run: LoopRun['Service'], step: string, call: symbol, entry: string) => {
  const refusal = run.names.has(step) ? run.refused.get(step) : undefined

  if (refusal?.call !== call || refusal.entry !== entry) return undefined
  run.refused.delete(step)

  return refusal
}

/**
 * An agent of the Loop's, by its own name for it: a key of its `agents`. Called with a Step's name, it does that Step
 * and gives its Output, decoded against `output`. An Output that does not decode goes back to it once, with why; a
 * second refusal fails the Step with `OutputInvalid`, and `Effect.retry` on the call gives two further rounds each time.
 * See Agents in docs/loops/authoring.md for the options.
 */
export const agent =
  (agentName: string) =>
  <Out>(step: string, work: AgentWork<Out>) => {
    const call = Symbol(step)

    return Effect.gen(function* () {
      const run = yield* LoopRun
      const entry = yield* FirstEntry
      const earlier = takeRefusal(run, scopedName(yield* StepScope, step), call, entry)

      return yield* takeStep(
        step,
        'agent_work',
        'agent_work',
        name =>
          Effect.gen(function* () {
            const sent = (round: number, refused: RefusedOutput | undefined) =>
              Effect.gen(function* () {
                const submitted = yield* submittedBy(name, agentWorkDeferred(name, round), {
                  ...work,
                  agent: agentName,
                  prompt: refused === undefined ? work.prompt : sentBackPrompt(work.prompt, refused)
                })

                return yield* decodeOutput(name, work.output, submitted).pipe(
                  Effect.map(output => ({ accepted: true, output }) as const),
                  Effect.catch(({ message }) =>
                    Effect.succeed({ accepted: false, refused: { round, output: submitted, message } } as const)
                  )
                )
              })

            const round = (earlier?.round ?? 0) + 1
            const first = yield* sent(round, earlier)

            if (first.accepted) return first.output
            const second = yield* sent(round + 1, first.refused)

            if (second.accepted) return second.output
            run.refused.set(name, { ...second.refused, call, entry })

            return yield* refusedFor(name, second.refused)
          }),
        earlier !== undefined
      )
    })
  }

/**
 * What the Run takes when nobody answers: at once when nobody is attending (a Schedule or an Event started it), else
 * once `timeout` passes, never sooner than a minute. With no `default`, that is the recommended answer when it is safe to
 * store; `null` makes the Question wait for a person, as one that only a person may approve should.
 */
type Fallback<Value> = {
  readonly default?: Value | null
  readonly timeout?: Duration.Input
  /**
   * The answer Kitman takes at once, asking nobody, when the Run's Team delivers in full auto. Only for a decision a
   * full-auto Team has handed to the Loop, such as merging a change its Review passed.
   */
  readonly auto?: Value
  /**
   * The answer Kitman takes at once, asking nobody, when the Run's Team delivers in full auto and nobody attends the
   * Run, as when full auto started it. A Run a person started still asks them.
   */
  readonly unattendedAuto?: Value
  /**
   * What a full-auto answer relies on, such as the approval it relied on and the head it acted on, recorded with the
   * answer when full auto takes it.
   */
  readonly evidence?: QuestionEvidence
  /**
   * Only a person may answer it, such as an approval: no agent, default or full-auto answer settles it, so its
   * `default`, `auto` and `unattendedAuto` are never taken.
   */
  readonly humanOnly?: boolean
  /**
   * The user id of one person who can see the Run to address it to: they alone are told and may answer it, besides
   * Workspace admins, and the Run's requester may not unless it is them. Kitman refuses anyone who cannot see the Run,
   * naming why. The Run's Delivery Owner when left out.
   */
  readonly to?: string
}

/** The answer the Loop would pick and why, in one or two sentences. */
type Recommended<Value> = {
  readonly recommended: Value
  readonly recommendationReason: string
}

type InformationOnly = {
  readonly informationOnly: true
  readonly recommendationReason: string
}

type OptionValue<Option> = Option extends { readonly value: infer Value extends string } ? Value : Option

/** Each of a Question's answer modes leaves out the others, so a Question has exactly one. */
type Only<Mode extends 'options' | 'freeText' | 'answer'> = {
  readonly [Other in Exclude<'options' | 'freeText' | 'answer', Mode>]?: never
}

type OptionsQuestion<Options extends readonly QuestionOption[]> = {
  readonly prompt: string
  readonly options: Options
} & Only<'options'> &
  Recommended<OptionValue<Options[number]>> &
  Fallback<OptionValue<Options[number]>>

type FreeTextQuestion = { readonly prompt: string; readonly freeText: true } & Only<'freeText'> &
  (Recommended<string> | InformationOnly) &
  Fallback<string>

type StructuredQuestion<A> = { readonly prompt: string; readonly answer: AnswerSchemaOf<A> } & Only<'answer'> &
  Recommended<A> &
  Fallback<A>

/** A structured Question's answer, and who gave it: a person, the Question's default, or full auto. */
export type StructuredAnswer<A> = { readonly answer: A; readonly by: (typeof AnswerTakenBy)['Type'] }

type AskEffect<A> = Effect.Effect<
  A,
  StepFailed | QuestionRefused | QuestionClosed | DuplicateStep | CapabilityDenied,
  LoopRun | LoopHost | WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance
>

/**
 * A free-text answer: words a Loop hands on as prose, to an agent, into notes or as a reason, and never branches on. A
 * decision is an option or a structured answer, which Kitman checks when it is given.
 */
export class Words {
  constructor(readonly text: string) {}

  /** Nobody gave any words, as when an empty default was taken. */
  get blank() {
    return this.text.trim() === ''
  }

  toString() {
    return this.text
  }
}

/** A Question as the host puts it, every answer in it as the text a person gives. */
type Put = Fallback<string> & {
  readonly prompt: string
  readonly options?: readonly string[]
  readonly optionDescriptions?: QuestionAdvice['optionDescriptions']
  readonly answerSchema?: AnswerSchema
  readonly recommended?: string
  readonly recommendationReason: string
  readonly informationOnly?: true
}

/** Puts the Question, journaled as `deferred`, refusing a declared answer that is not one of its options. */
const putQuestion = <Success extends Schema.Constraint>(
  name: string,
  question: Put,
  deferred: DurableDeferred.DurableDeferred<Success, typeof AskDeferredError>
) =>
  Effect.gen(function* () {
    const { options, recommended, informationOnly } = question

    const advice = questionAdvice({
      ...(question.optionDescriptions === undefined ? undefined : { optionDescriptions: question.optionDescriptions }),
      ...(recommended === undefined ? undefined : { recommended }),
      recommendationReason: question.recommendationReason,
      ...(informationOnly === undefined ? undefined : { informationOnly })
    })

    const refused = recommendationProblem({ ...advice, ...(options === undefined ? undefined : { options }) })

    if (refused !== undefined) return yield* new StepFailed({ step: name, reason: refused })

    const fallback = question.default === undefined ? recommendedDefault(recommended) : (question.default ?? undefined)

    if (fallback !== undefined && options !== undefined && !options.includes(fallback))
      return yield* new QuestionRefused({ step: name, answer: fallback, options })

    if (question.auto !== undefined && options !== undefined && !options.includes(question.auto))
      return yield* new QuestionRefused({ step: name, answer: question.auto, options })

    if (question.unattendedAuto !== undefined && options !== undefined && !options.includes(question.unattendedAuto))
      return yield* new QuestionRefused({ step: name, answer: question.unattendedAuto, options })

    const questions = yield* questionsPolicy(undefined)

    yield* launch(deferred, (host, token) =>
      host.putQuestion({
        step: name,
        prompt: question.prompt,
        ...(options === undefined ? undefined : { options }),
        ...(question.answerSchema === undefined ? undefined : { answerSchema: question.answerSchema }),
        ...advice,
        ...(fallback === undefined ? undefined : { default: fallback }),
        ...(question.auto === undefined ? undefined : { auto: question.auto }),
        ...(question.unattendedAuto === undefined ? undefined : { unattendedAuto: question.unattendedAuto }),
        ...(question.evidence === undefined ? undefined : { evidence: question.evidence }),
        ...(question.humanOnly === true ? { humanOnly: true } : undefined),
        ...(question.timeout === undefined
          ? undefined
          : { timeoutMillis: Duration.toMillis(Duration.fromInputUnsafe(question.timeout)) }),
        ...(questions === undefined ? undefined : { questions }),
        ...(question.to === undefined ? undefined : { to: question.to }),
        token
      })
    )

    return yield* DurableDeferred.await(deferred)
  })

const askOptions = <const Options extends readonly QuestionOption[]>(
  name: string,
  question: OptionsQuestion<Options>
) =>
  Effect.gen(function* () {
    const { options, optionDescriptions } = splitQuestionOptions(question.options)

    const answer = yield* putQuestion(
      name,
      { ...question, options, ...(optionDescriptions === undefined ? undefined : { optionDescriptions }) },
      answerDeferred(name)
    )

    if (!options.includes(answer)) return yield* new QuestionRefused({ step: name, answer, options })

    // SAFETY: the answer is one of the options, whose values `Options` types.
    return answer as OptionValue<Options[number]>
  })

const askStructured = <A>(name: string, question: StructuredQuestion<A>) =>
  Effect.gen(function* () {
    const read = decodeAnswerSchema(question.answer)

    if ('problem' in read) return yield* new StepFailed({ step: name, reason: read.problem })

    const { schema } = read

    /** A declared answer as the text a person would give, refused when its schema or storage would refuse it. */
    const declared = (what: string, value: A, stored: boolean) => {
      const answer = encodeUnknownJsonStringSync(value)

      const problem = (stored ? questionTextProblem(answer, what) : undefined) ?? answerProblem(schema, answer)

      return problem === undefined
        ? Effect.succeed(answer)
        : Effect.fail(new StepFailed({ step: name, reason: `The ${what} is refused: ${problem}` }))
    }

    const taken = yield* putQuestion(
      name,
      {
        prompt: question.prompt,
        answerSchema: schema,
        recommended: yield* declared('recommended answer', question.recommended, false),
        recommendationReason: question.recommendationReason,
        ...(question.default === undefined
          ? undefined
          : { default: question.default === null ? null : yield* declared('default', question.default, true) }),
        ...(question.auto === undefined
          ? undefined
          : { auto: yield* declared('full-auto answer', question.auto, true) }),
        ...(question.unattendedAuto === undefined
          ? undefined
          : { unattendedAuto: yield* declared('full-auto answer', question.unattendedAuto, true) }),
        ...(question.evidence === undefined ? undefined : { evidence: question.evidence }),
        ...(question.humanOnly === undefined ? undefined : { humanOnly: question.humanOnly }),
        ...(question.timeout === undefined ? undefined : { timeout: question.timeout }),
        ...(question.to === undefined ? undefined : { to: question.to })
      },
      structuredAnswerDeferred(name)
    )

    const decoded = answerValue(schema, taken.answer)

    if (decoded === undefined) return yield* new QuestionRefused({ step: name, answer: taken.answer, options: [] })

    // SAFETY: `answerValue` gives only a value the schema takes, as Kitman checked it when the answer was given, which `A` types.
    return { answer: decoded.value as A, by: taken.by } satisfies StructuredAnswer<A>
  })

/** Reads a decision as it opens, a Duration in its `unanswered` rule counted from now. */
export const decisionAsked = (step: string, asked: AnyDecision, questions: QuestionsPolicy | undefined) =>
  Effect.gen(function* () {
    const read = declaredDecision(asked, yield* currentDate)

    if ('rule' in read) return yield* new StepFailed({ step, reason: read.problem, code: read.rule })

    return {
      step,
      prompt: asked.question,
      decision: read.decision,
      ...(asked.humanOnly === true ? { humanOnly: true } : undefined),
      ...(questions === undefined ? undefined : { questions }),
      ...(asked.to === undefined ? undefined : { to: asked.to })
    } satisfies DecisionAsked
  })

const QuestionRepliedPayload = Schema.Struct({
  questionId: Schema.String,
  runId: Schema.String,
  name: Schema.String,
  messageId: Schema.String,
  words: Schema.String,
  userId: Schema.String
})

const DecisionOpened = Schema.Struct({ questionId: Schema.String, runId: Schema.String })

/** Fits comfortably inside a 32-bit signed integer; a timed-out reply wait simply re-registers. */
const replyWaitTimeoutMillis = 7 * 24 * 60 * 60 * 1000

const launchDecision = (
  deferred: ReturnType<typeof decisionDeferred>,
  step: string,
  start: (
    host: LoopHost['Service'],
    token: DurableDeferred.Token
  ) => Effect.Effect<{ readonly questionId: string; readonly runId: string }, StepFailed>
) =>
  Effect.gen(function* () {
    const branches = yield* FirstBranches
    const noted: StoppedLaunch = { step, deferredName: deferred.name }

    for (const branch of branches) branch.launches.push(noted)

    return yield* namedActivity(
      Activity.make({
        name: deferred.name,
        success: Schema.UndefinedOr(DecisionOpened),
        error: StepFailed,
        execute: Effect.gen(function* () {
          return yield* start(yield* LoopHost, yield* DurableDeferred.token(deferred))
        })
      })
    )
  })

const stopReplyWait = (askStep: string, replyStep: string, deferredName: string) =>
  namedActivity(
    Activity.make({
      name: `stop/${replyStep}`,
      error: StepFailed,
      execute: Effect.flatMap(LoopHost, host =>
        host.stopLaunches({ step: askStep, launches: [{ step: replyStep, deferredName }] })
      )
    })
  )

const readTaskForReply = Effect.map(Effect.serviceOption(LoopRunContext), ctx => {
  if (Option.isNone(ctx)) return undefined

  const value = ctx.value
  const desc = Object.getOwnPropertyDescriptor(value, 'task')

  return desc !== undefined && desc.enumerable ? value.task : undefined
})

const recordDecisionWriting = (replyStep: string, decision: DecisionRef, state: AskerWritingState) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(
      namedActivity(
        Activity.make({
          name: `asker_writing/${replyStep}/${state === 'started' ? 'start' : 'end'}`,
          success: Schema.Void,
          error: StepFailed,
          execute: Effect.flatMap(LoopHost, host =>
            host.recordAskerWriting({
              step: replyStep,
              decision,
              state
            })
          )
        })
      )
    )

    if (Exit.isFailure(exit)) {
      const lost = journalLoss(exit.cause)

      if (lost !== undefined) return yield* Effect.die(lost)

      if (isUnfinished(exit))
        return yield* Effect.failCause(Cause.fromReasons<never>(exit.cause.reasons.filter(Cause.isInterruptReason)))
    }
  })

const recordWriting = (replyStep: string, questionId: string, state: AskerWritingState) =>
  recordDecisionWriting(replyStep, { ref: 'question', id: questionId }, state)

/**
 * Records `decision.asker_writing` with ref `proposal` and `proposalId` started before `effect` and ended after it,
 * whatever way it finishes, without ending it early while the Run suspends on an unsettled deferred.
 */
export const withProposalWriting = <A, E, R>(
  step: string,
  proposalId: string,
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E, R | LoopHost | WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance> =>
  Effect.gen(function* () {
    const decision: DecisionRef = { ref: 'proposal', id: proposalId }
    const replySink: ParkSink = { parked: false }
    const outerSinks = yield* ParkSinks

    yield* recordDecisionWriting(step, decision, 'started')

    const exit = yield* Effect.exit(effect.pipe(Effect.provideService(ParkSinks, [...outerSinks, replySink])))

    if (Exit.isFailure(exit)) {
      const lost = journalLoss(exit.cause)

      if (lost !== undefined) return yield* Effect.die(lost)

      if (isUnfinished(exit, replySink.parked))
        return yield* Effect.failCause(Cause.fromReasons<never>(exit.cause.reasons.filter(Cause.isInterruptReason)))
    }

    yield* recordDecisionWriting(step, decision, 'ended')

    return yield* exit
  })

const storeAskerReply = (
  replyStep: string,
  activityName: string,
  input: {
    readonly questionId: string
    readonly words: string
    readonly draft?: OptionDraft
    readonly idempotencyKey: string
  }
) =>
  Effect.exit(
    namedActivity(
      Activity.make({
        name: activityName,
        success: Schema.Struct({
          messageId: Schema.String,
          draftedOptionId: Schema.optionalKey(Schema.String)
        }),
        error: StepFailed,
        execute: Effect.flatMap(LoopHost, host => host.recordAskerReply({ step: replyStep, ...input }))
      })
    )
  )

const runReplyAgentStep = <Out>(
  replyStep: string,
  options: {
    readonly role: string
    readonly agentId: string
    readonly prompt: string
    readonly outputSchema: LoopSchema<Out>
  }
) =>
  takeStep(replyStep, 'agent_work', undefined, step =>
    Effect.gen(function* () {
      const run = yield* LoopRun
      const deferred = agentWorkDeferred(step, 1)

      const output = yield* jsonSchemaOf(run.loop, options.outputSchema).pipe(
        Effect.mapError(error => new StepFailed({ step, reason: error.message }))
      )

      const inClass = yield* resourceClassSent(undefined)

      yield* launch(
        deferred,
        (host, token) =>
          host.startAgentWork({
            step,
            deferredName: deferred.name,
            role: options.role,
            agent: options.agentId,
            prompt: options.prompt,
            output,
            questions: 'refuse',
            steers: 'leave',
            ...inClass,
            token
          }),
        step
      )

      const submitted = yield* DurableDeferred.await(deferred)

      return yield* decodeOutput(step, options.outputSchema, submitted)
    })
  )

const runReplyTurn = (options: {
  readonly replyStep: string
  readonly questionId: string
  readonly prompt: string
  readonly decision: DecisionDeclaration
  readonly replyAgent: string | undefined
  readonly messageId: string
  readonly conversation: ReplyConversationEntry[]
}) =>
  Effect.gen(function* () {
    const run = yield* LoopRun
    const role = options.replyAgent ?? 'replier'
    const agentId = (Object.hasOwn(run.agents, role) ? run.agents[role] : undefined) ?? role
    const task = yield* readTaskForReply
    const allowsDrafts = options.decision.drafts !== undefined

    yield* recordWriting(options.replyStep, options.questionId, 'started')

    const replySink: ParkSink = { parked: false }
    const outerSinks = yield* ParkSinks

    const agentExit = yield* Effect.exit(
      runReplyAgentStep(options.replyStep, {
        role,
        agentId,
        prompt: formatReplyPrompt({
          prompt: options.prompt,
          decision: options.decision,
          conversation: options.conversation,
          ...(task === undefined ? undefined : { task })
        }),
        outputSchema: allowsDrafts ? ReplyOutputWithDraft : ReplyOutput
      }).pipe(Effect.provideService(ParkSinks, [...outerSinks, replySink]))
    )

    if (Exit.isFailure(agentExit)) {
      const lost = journalLoss(agentExit.cause)

      if (lost !== undefined) return yield* Effect.die(lost)

      if (isUnfinished(agentExit, replySink.parked))
        return yield* Effect.failCause(
          Cause.fromReasons<never>(agentExit.cause.reasons.filter(Cause.isInterruptReason))
        )
    }

    const words = Exit.isSuccess(agentExit) ? agentExit.value.words : fallbackReplyWords

    const draft =
      allowsDrafts && Exit.isSuccess(agentExit) && 'draft' in agentExit.value
        ? // SAFETY: `allowsDrafts` runs `ReplyOutputWithDraft`, whose `draft` field is `OptionDraft | undefined`.
          (agentExit.value as { readonly draft?: OptionDraft }).draft
        : undefined

    const storeExit = yield* storeAskerReply(options.replyStep, `asker_reply/${options.replyStep}`, {
      questionId: options.questionId,
      words,
      ...(draft === undefined ? undefined : { draft }),
      idempotencyKey: `reply:${options.messageId}`
    })

    if (Exit.isFailure(storeExit)) {
      const lost = journalLoss(storeExit.cause)

      if (lost !== undefined) return yield* Effect.die(lost)

      if (isUnfinished(storeExit))
        return yield* Effect.failCause(
          Cause.fromReasons<never>(storeExit.cause.reasons.filter(Cause.isInterruptReason))
        )
    }

    let storedWords = words

    let draftedAccepted =
      draft !== undefined && Exit.isSuccess(storeExit) && storeExit.value.draftedOptionId !== undefined

    // If storing the reply failed (e.g., draft limit refusal) on an open Question, record the fallback instead.
    if (Exit.isFailure(storeExit)) {
      const error = Cause.squash(storeExit.cause)
      const isClosed = Schema.is(StepFailed)(error) && error.code === 'question_not_open'

      if (!isClosed) {
        const fallbackExit = yield* storeAskerReply(options.replyStep, `asker_reply_fallback/${options.replyStep}`, {
          questionId: options.questionId,
          words: fallbackReplyWords,
          idempotencyKey: `reply-fallback:${options.messageId}`
        })

        if (Exit.isFailure(fallbackExit)) {
          const lost = journalLoss(fallbackExit.cause)

          if (lost !== undefined) return yield* Effect.die(lost)

          if (isUnfinished(fallbackExit))
            return yield* Effect.failCause(
              Cause.fromReasons<never>(fallbackExit.cause.reasons.filter(Cause.isInterruptReason))
            )
        } else {
          storedWords = fallbackReplyWords
          draftedAccepted = false
        }
      }
    }

    if (Exit.isSuccess(storeExit) || storedWords === fallbackReplyWords)
      options.conversation.push({
        by: 'asker',
        words: storedWords,
        ...(draft === undefined || !draftedAccepted ? undefined : { draft })
      })

    yield* recordWriting(options.replyStep, options.questionId, 'ended')
  })

type DecisionSettled = string | typeof StructuredGiven.Type | DraftedDecision

const settleDecisionAnswer = (name: string, asked: AnyDecision, settled: DecisionSettled) =>
  Effect.gen(function* () {
    if (!RuntimeType.isString(settled) && 'drafted' in settled) return { drafted: settled.drafted }

    const answer = RuntimeType.isString(settled) ? settled : settled.answer
    const optionIds = (asked.options ?? []).map(option => option.id)

    if (optionIds.includes(answer)) return answer

    const read = asked.answer === undefined ? undefined : decodeAnswerSchema(asked.answer)
    const decoded = read !== undefined && 'schema' in read ? answerValue(read.schema, answer) : undefined

    return decoded === undefined
      ? yield* new QuestionRefused({ step: name, answer, options: optionIds })
      : decoded.value
  })

const askDecision = (name: string, asked: AnyDecision) =>
  Effect.gen(function* () {
    const deferred = decisionDeferred(name)
    const questions = yield* questionsPolicy(undefined)
    const decision = yield* decisionAsked(name, asked, questions)
    const opened = yield* launchDecision(deferred, name, (host, token) => host.putDecision({ ...decision, token }))

    if (opened === undefined) return yield* settleDecisionAnswer(name, asked, yield* DurableDeferred.await(deferred))

    const engine = yield* WorkflowEngine.WorkflowEngine
    const instance = yield* WorkflowEngine.WorkflowInstance
    const conversation: ReplyConversationEntry[] = []

    for (let round = 1; ; round++) {
      const replyStep = `${name}/reply:${round}`
      const replyWait = eventDeferred(replyStep)
      const answeredBefore = yield* Effect.provideService(engine.deferredResult(deferred), ParkSinks, [])

      if (Option.isSome(answeredBefore)) {
        const priorReply = yield* Effect.provideService(engine.deferredResult(replyWait), ParkSinks, [])

        if (Option.isSome(priorReply) && Exit.isSuccess(priorReply.value)) {
          const replyAgent = agentWorkDeferred(replyStep, 1)
          const agentDone = yield* Effect.provideService(engine.deferredResult(replyAgent), ParkSinks, [])

          if (Option.isNone(agentDone)) yield* stopReplyWait(name, replyStep, replyAgent.name)
        }

        return yield* settleDecisionAnswer(name, asked, yield* answeredBefore.value)
      }

      yield* launch(
        replyWait,
        (host, token) =>
          host.awaitEvent({
            step: replyStep,
            event: questionRepliedEvent,
            filter: { questionId: opened.questionId },
            timeoutMillis: replyWaitTimeoutMillis,
            token
          }),
        name
      )

      const answered = yield* Effect.provideService(engine.deferredResult(deferred), ParkSinks, [])

      if (Option.isSome(answered)) {
        yield* stopReplyWait(name, replyStep, replyWait.name)

        return yield* settleDecisionAnswer(name, asked, yield* answered.value)
      }

      const replied = yield* Effect.provideService(engine.deferredResult(replyWait), ParkSinks, [])

      if (Option.isNone(replied)) {
        const sinks = yield* ParkSinks

        for (const sink of sinks) sink.parked = true

        return yield* Workflow.suspend(instance)
      }

      if (Exit.isFailure(replied.value)) continue

      const parsed = Schema.decodeUnknownOption(QuestionRepliedPayload)(replied.value.value.payload)

      if (Option.isNone(parsed)) continue

      conversation.push({ by: 'person', words: parsed.value.words })

      yield* runReplyTurn({
        replyStep,
        questionId: opened.questionId,
        prompt: asked.question,
        decision: decision.decision,
        replyAgent: asked.replyAgent,
        messageId: parsed.value.messageId,
        conversation
      })
    }
  })

/**
 * Asks a person to decide, in the decision schema, and gives the id of the option taken, so a Loop switches on it. With
 * `answer`, an `Answer` schema, it gives the value the answer decodes to; with `drafts`, `{ drafted }` when the answer
 * picked an option drafted from a person's reply. `blocks` builds its `body`.
 *
 * Or puts a Question with a `prompt` to a human, declaring exactly one way to answer it. With `options`, an answer outside them is
 * refused. With `answer`, an `Answer` schema, the answer is JSON that schema takes, which Kitman checks when it is
 * given and refuses otherwise; `recommended`, `default` and the full-auto answers are values of it, and the Loop gets
 * the answer with who gave it. With `freeText`, the answer is `Words`, to hand on and never branch on. Keep the
 * prompt to the context and the decision: an option can carry a short `description` of its trade-off, and every
 * Question recommends an answer and says why.
 */
export function ask<
  const Options extends readonly DecisionOption[],
  const Drafts extends DecisionDrafts | undefined = undefined
>(name: string, decision: OptionsDecision<Options, Drafts>): AskEffect<Options[number]['id'] | DraftedWith<Drafts>>
export function ask<
  A,
  const Options extends readonly DecisionOption[] = readonly [],
  const Drafts extends DecisionDrafts | undefined = undefined
>(
  name: string,
  decision: StructuredDecision<A, Options, Drafts>
): AskEffect<A | Options[number]['id'] | DraftedWith<Drafts>>
export function ask<const Options extends readonly QuestionOption[]>(
  name: string,
  question: OptionsQuestion<Options>
): AskEffect<OptionValue<Options[number]>>
export function ask(name: string, question: FreeTextQuestion): AskEffect<Words>
export function ask<A>(name: string, question: StructuredQuestion<A>): AskEffect<StructuredAnswer<A>>
export function ask(
  name: string,
  question: OptionsQuestion<readonly QuestionOption[]> | FreeTextQuestion | StructuredQuestion<unknown> | AnyDecision
): AskEffect<unknown> {
  return takeStep(
    name,
    'ask',
    'ask',
    (
      name
    ): Effect.Effect<
      unknown,
      StepFailed | QuestionRefused | QuestionClosed,
      LoopRun | LoopHost | WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance
    > => {
      if ('question' in question) return askDecision(name, question)

      const modes = [
        'options' in question && question.options !== undefined ? 'options' : [],
        'answer' in question && question.answer !== undefined ? 'answer' : [],
        'freeText' in question && question.freeText !== undefined ? 'freeText' : []
      ].flat()

      if (modes.length === 1) {
        if ('options' in question && question.options !== undefined) return askOptions(name, question)

        if ('answer' in question && question.answer !== undefined) return askStructured(name, question)

        if ('freeText' in question && question.freeText === true)
          return Effect.map(putQuestion(name, question, answerDeferred(name)), text => new Words(text))
      }

      return Effect.fail(
        new StepFailed({
          step: name,
          reason: `A Question declares exactly one of options, answer or freeText: true; this one declares ${modes.length === 0 ? 'none' : modes.join(' and ')}`
        })
      )
    }
  )
}

export type CallOptions = {
  readonly constraints?: readonly string[]
  /**
   * Kitman admits a retry a person starts of this Child Run, once it failed, as this Run's Child Run, which the Run then
   * awaits with `childRetried` or lets go with `childRetryDropped`.
   */
  readonly followsRetries?: boolean
  /**
   * Where the agents and checks of the Child Run and the Runs below it work, whatever their Runner's settings say:
   * `vm`, or `current` for the Runner's other backend. Kitman refuses it, and starts no Child Run, unless a person
   * started the family's top Run, and when this Run has another choice of its own, which its Child Runs keep.
   */
  readonly sandbox?: RunSandbox
}

/** A Loop as a caller names it in code, with the schemas its Input and Output encode and decode by. */
export type TypedLoop<In, Out> = Pick<LoopDefinition<In, Out, unknown>, 'id' | 'input' | 'output'>

/** A Loop named by its id alone, as one read from data. */
export type LoopById = { readonly id: string; readonly input?: never; readonly output?: never }

const followedRetries = (name: string) =>
  namedActivity(Activity.make({ name: retriesFollowed(name), error: StepFailed, execute: Effect.void }))

const admitChild = (name: string, loop: string, input: Schema.Json, byId: boolean, options?: CallOptions) =>
  Effect.gen(function* () {
    // Journaled before the Child Run starts, so a retry of it is this Run's whenever it fails.
    if (options?.followsRetries === true) yield* followedRetries(name)

    return yield* launchedChild(name, loop, input, byId, options)
  })

const launchedChild = (name: string, loop: string, input: Schema.Json, byId: boolean, options?: CallOptions) => {
  const constraints = options?.constraints ?? []

  return launch(childDeferred(name), (host, token) =>
    host.admitChild({
      step: name,
      loop,
      input,
      ...(constraints.length === 0 ? undefined : { constraints }),
      ...(byId ? { byId: true } : undefined),
      ...(options?.sandbox === undefined ? undefined : { sandbox: options.sandbox }),
      token
    })
  )
}

/**
 * Starts a Child Run of `loop` and awaits its Output. Its Intent carries its parent's constraints and any in
 * `options.constraints`. Given a Loop, or its id and schemas, the Input is encoded and the Output decoded by them. Given
 * only `{ id }`, as one read from data, Kitman checks the Input against that Loop's Input schema and refuses before any
 * Child Run starts, and the Output comes back as the JSON that matched its Output schema. A Loop called by id is
 * granted no more than this Run, so the caller declares what that Loop needs in `lends`.
 */
export function call<In, Out>(
  name: string,
  loop: TypedLoop<In, Out>,
  input: In,
  options?: CallOptions
): Effect.Effect<
  Out,
  StepFailed | ChildFailed | DuplicateStep | CapabilityDenied,
  LoopRun | LoopHost | WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance
>
export function call(
  name: string,
  loop: LoopById,
  input: Schema.Json,
  options?: CallOptions
): Effect.Effect<
  Schema.Json,
  StepFailed | ChildFailed | DuplicateStep | CapabilityDenied,
  LoopRun | LoopHost | WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance
>
export function call<In, Out>(
  name: string,
  loop: TypedLoop<In, Out> | LoopById,
  input: In | Schema.Json,
  options?: CallOptions
) {
  return takeStep(name, 'call', 'call', name =>
    Effect.gen(function* () {
      if (!('input' in loop && 'output' in loop)) {
        const json = yield* Schema.decodeUnknownEffect(Schema.Json)(input).pipe(
          Effect.mapError(error => new StepFailed({ step: name, reason: error.message }))
        )

        yield* admitChild(name, loop.id, json, true, options)

        return yield* DurableDeferred.await(childDeferred(name))
      }

      // SAFETY: the first overload pairs a typed Loop with its own Input.
      const encoded = yield* toJson(name, loop.input, input as In)

      yield* admitChild(name, loop.id, encoded, false, options)

      const result = yield* DurableDeferred.await(childDeferred(name))

      return yield* Schema.decodeEffect(Schema.toCodecJson(loop.output))(result).pipe(
        Effect.mapError(error => new ChildFailed({ step: name, loop: loop.id, reason: error.message }))
      )
    })
  )
}

const retryDeferred = (failed: { readonly step: string; readonly runId: string }) =>
  childDeferred(retriedChildStep(failed.step, failed.runId))

/**
 * Awaits the Output of the Run a person starts by retrying `failed`'s Child Run, which Kitman admits as this Run's Child
 * Run from when this Step awaits it, or from the `call` with `followsRetries` that started it, until this Run settles
 * or `childRetryDropped` lets it go; a retry started otherwise runs on its own. Starts nothing, so it waits until
 * someone retries; a retry that fails fails it with ChildFailed naming that retry, which a person may retry in turn.
 */
export const childRetried = (name: string, failed: { readonly step: string; readonly runId: string }) =>
  takeStep(name, 'call', 'call', () =>
    Effect.gen(function* () {
      const deferred = retryDeferred(failed)

      // Journals that this Run awaits the retry, which is how Kitman knows to admit one under it.
      yield* launch(deferred, () => Effect.void)

      return yield* DurableDeferred.await(deferred)
    })
  )

/**
 * Stops awaiting a retry of `failed`'s Child Run that a `first` kept `childRetried` for: a retry Kitman admitted under
 * this Run is canceled, and a later one runs on its own.
 */
export const childRetryDropped = (name: string, failed: { readonly step: string; readonly runId: string }) =>
  takeStep(name, 'call', 'call', step =>
    namedActivity(
      Activity.make({
        name: `stop/${step}`,
        error: StepFailed,
        execute: Effect.flatMap(LoopHost, host =>
          host.stopLaunches({
            step,
            launches: [{ step: retriedChildStep(failed.step, failed.runId), deferredName: retryDeferred(failed).name }]
          })
        )
      })
    )
  )

/**
 * Waits for an Event matching `filter`, which is data the control plane matches. A wait on a ChangeRequest's Event
 * fails with ChangeRequestClosed once that ChangeRequest is closed or merged, rather than waiting out its timeout.
 */
export const waitFor = (
  name: string,
  wait: {
    readonly event: string
    readonly filter?: EventFilter
    readonly timeout: Duration.Input
    /**
     * An ISO time, such as a `pipelineStatus` read's `readAt`: a ChangeRequest state Event received before it does not
     * settle the wait, since the read already superseded it.
     */
    readonly since?: string
    /** Other Events that settle the wait too, as a review comment wakes a wait for approval; read the Event's `type`. */
    readonly or?: readonly OtherEvent[]
  }
) =>
  takeStep(name, 'wait_for', undefined, name =>
    Effect.gen(function* () {
      const deferred = eventDeferred(name)
      const timeoutMillis = Duration.toMillis(Duration.fromInputUnsafe(wait.timeout))

      yield* launch(deferred, (host, token) =>
        host.awaitEvent({
          step: name,
          event: wait.event,
          ...(wait.filter === undefined ? undefined : { filter: wait.filter }),
          ...(wait.since === undefined ? undefined : { since: wait.since }),
          ...(wait.or === undefined ? undefined : { or: wait.or }),
          timeoutMillis,
          token
        })
      )

      const event = yield* DurableDeferred.await(deferred)

      if (
        event.type === 'change_request.closed' &&
        wait.event !== event.type &&
        wait.or?.some(other => other.event === event.type) !== true
      )
        return yield* new ChangeRequestClosed({
          step: name,
          merged: event.payload.merged === true
        })

      return event
    })
  )

/**
 * Runs the repository's checks at `revision`, or by default at the Run's head (what its Steps last
 * pushed, else its base branch), on an eligible Runner, with no agent. The result is evidence bound to the
 * revision's tree; a failure that is also on the baseline is marked pre-existing.
 */
export const verify = (
  name: string,
  request: {
    readonly revision?: string
    /** Another repository of the Workspace to run them in, at `revision`, which it then needs; the Run's when left out. */
    readonly repoBindingId?: string
    readonly checks?: readonly string[]
    /**
     * Which checks to run when `checks` names none. `inner`: those that run in every round, each only on what the change
     * affects when it says how, and never the pipeline. `gate`: those that run once before the change lands. `landing`: both
     * tiers but the pipeline, each on only what the change affects when it says how, for a head whose forge must pass its
     * own checks before the merge. `all`, the default: every one, each whole. With `checks`, only `inner` and `landing`
     * matter: they run a named check's `affected`.
     */
    readonly tier?: VerifyTier
    /**
     * Checks to run, labelled as suggested, when the repository resolves none, so a repository nobody has set up
     * still gets evidence; ignored once it has any.
     */
    readonly suggested?: readonly SuggestedVerification[]
    /**
     * Checks to run besides the repository's own, labelled as suggested, such as the test that reproduces a bug; one
     * the repository declares under the same name and command runs as the repository's.
     */
    readonly extra?: readonly SuggestedVerification[]
    /** Runs a check again whose evidence at the tree failed, rather than reusing that failure; passed evidence is still reused. */
    readonly rerunFailed?: boolean
    /**
     * When `checks` names none, a pipeline that passed on this tree in the last 24 hours, the forge's or the pipeline
     * checks a Runner ran, proves the repository's checks, so only those that read the target run, unless they passed
     * against its head as it is now. The result's `proof` names the pipeline. For a gate over a tree that has landed.
     */
    readonly reuseProof?: boolean
    /**
     * `exclusive`: it runs with no other compute work beside it on its Runner process, which waits for what is running
     * to end first. A check that fails only beside others failed on their contention.
     */
    readonly isolated?: boolean
    /** What the checks mostly use; `exclusive` when `isolated`, else `compute`, when left out. */
    readonly resourceClass?: ResourceClass
    /**
     * Scopes the checks to the change since this full commit SHA, such as the review base a Build pinned: a check whose
     * `paths` match none of the files changed between it and the revision is skipped, and the result names it. A check
     * this names in `checks` or `extra` always runs.
     */
    readonly changedSince?: string
  }
) =>
  takeStep(name, 'verify', 'verify', name =>
    Effect.gen(function* () {
      const deferred = verifyDeferred(name)

      const inClass = yield* resourceClassSent(
        request.resourceClass ?? (request.isolated === true ? 'exclusive' : undefined)
      )

      yield* launch(deferred, (host, token) =>
        host.startVerification({
          step: name,
          ...(request.revision === undefined ? undefined : { revision: request.revision }),
          ...(request.repoBindingId === undefined ? undefined : { repoBindingId: request.repoBindingId }),
          ...(request.checks === undefined ? undefined : { checks: request.checks }),
          ...(request.tier === undefined ? undefined : { tier: request.tier }),
          ...(request.suggested === undefined || request.suggested.length === 0
            ? undefined
            : { suggested: request.suggested }),
          ...(request.extra === undefined || request.extra.length === 0 ? undefined : { extra: request.extra }),
          ...(request.rerunFailed === true ? { rerunFailed: true } : undefined),
          ...(request.reuseProof === true ? { reuseProof: true } : undefined),
          ...(request.changedSince === undefined ? undefined : { changedSince: request.changedSince }),
          ...inClass,
          token
        })
      )

      return yield* DurableDeferred.await(deferred)
    })
  )
