import {
  DecisionChoice,
  DecisionKind,
  MissionPrecedentPart,
  MissionPrecedentParts,
  MissionScope,
  PmAnswerKind,
  PmAnswerKinds,
  PmLevel,
  Precedent,
  RecordedWriteBack,
  WriteBackItem
} from '@kitman/core/decision'
import { DraftedAnswer, PmQuestionKind, PmQuestionKinds } from '@kitman/core/decision-question'
import {
  DeliveryMode,
  FindingFatesRequest,
  FindingFatesResult,
  SimilarDefaultLimit,
  SimilarInput,
  SimilarResult,
  SuggestRelationsRequest,
  SuggestRelationsResult,
  WorkDomain
} from '@kitman/core'
import {
  DeployedByRelease,
  DeployRef,
  DeployStatus,
  DeployTargetName,
  DeployTargetRunning,
  runsDeployedTag,
  UnusableSshAgent
} from '@kitman/core/deploy'
import { encodeJsonStringSync } from '@kitman/core/json'
import { MissionDeliveryCeiling } from '@kitman/core/mission-delivery-ceiling'
import { ReleaseTrigger, ResolvedReleaseTrigger } from '@kitman/core/release-trigger'
import { ClaimOffer, ResourceName } from '@kitman/core/resource-claim'
import { MergedChangeRequest, RecordedRevert } from '@kitman/core/revert'
import * as Clock from 'effect/Clock'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as SchemaTransformation from 'effect/SchemaTransformation'
import { DurableDeferred } from 'effect/workflow'
import { CallableLoop } from '@kitman/core/kit-declarations'
import { LoopOutcome } from './define'
import { PlanTicket } from './plan'
import type * as Duration from 'effect/Duration'
import { deployTargetOrder } from './deploy-target-order'
import { fitActivity, newestFirst } from './fit-activity'
import { fitCatchUp } from './fit-catch-up'
import { defineStep } from './host-step'
import { profileDeferred } from './profile'
import { launch, type ProfileLaunch, stepName, takeStep, waitFor } from './steps'
import { testPages } from './test-pages'
import {
  ChildRunsStep,
  PauseChildStep,
  ResumeChildStep,
  settleScriptedChildren,
  StartChildStep,
  StopChildStep,
  testRunEvents
} from './child-runs'
import { RunArtifactStep, RunResultStep, StartRunStep } from './started-runs'
import { OpenConversationStep } from './converse'
import { AskerReplyStep, AskerWritingStep } from './question-reply'
import {
  nextDecisionDue,
  OpenQuestionStep,
  questionSettledEvent,
  settleScriptedQuestions,
  WithdrawStep,
  WithdrawQuestionStep
} from './open-question'

import { ProposalStep } from './mission-proposal'
import {
  ProposalCommentsStep,
  ProposeMissionStep,
  ReplyToProposalStep,
  ReviseMissionProposalStep,
  ProposalGroundsStep,
  RecordProposalRoundStep,
  WithdrawMissionProposalStep
} from './pm-proposals'
import { PmConversationGroundsStep } from './pm-conversation'
import {
  DiagnosisGroundsStep,
  LandingGroundsStep,
  NarrowTaskStep,
  ProposeLessonStep,
  StopIdleRunStep
} from './pm-nonconvergence'
import { MissionHealth, MissionStandingStep, MissionWorkStep } from './mission-standing'
import { MoveTargetDateStep } from './target-date'
import {
  BlockOnFeedbackStep,
  ConfirmKitmanBugStep,
  FileKitmanBugStep,
  SendKitmanBugStep,
  UnparkTasksStep
} from './kitman-bugs'

export { childRuns, pauseChild, resumeChild, startChild, stopChild } from './child-runs'

export { openQuestion, withdraw, withdrawQuestion } from './open-question'

export { runArtifact, runResult, startRun } from './started-runs'

export { MissionProposalRead, proposal, ProposalStep } from './mission-proposal'

export {
  ProposedMission,
  proposeMission,
  ProposeMissionStep,
  reviseMissionProposal,
  ReviseMissionProposalStep,
  GroundsMeasure,
  GroundsMission,
  GroundsProposal,
  proposalGrounds,
  ProposalGroundsStep,
  ProposalGrounds,
  VisionRecordKinds,
  type VisionRecordKind,
  recordProposalRound,
  RecordProposalRoundStep,
  withdrawMissionProposal,
  WithdrawMissionProposalStep,
  ProposalCommentEntry,
  ProposalComments,
  proposalComments,
  ProposalCommentsStep,
  proposalRepliedEvent,
  replyToProposal,
  ReplyToProposalStep
} from './pm-proposals'

export {
  ConversationMemory,
  ConversationPm,
  MissionConversation,
  PmConversationGrounds,
  pmConversationGrounds,
  PmConversationGroundsStep,
  PmConversationSubject,
  VisionConversation
} from './pm-conversation'

export {
  MissionHealth,
  missionStanding,
  MissionStanding,
  MissionStandingStep,
  missionWork,
  MissionWork,
  MissionWorkStep,
  MissionWorkTask
} from './mission-standing'

export {
  moveTargetDate,
  moveTargetDateOption,
  moveTargetDateOptionId,
  MoveTargetDateRequest,
  MoveTargetDateStep,
  TargetDateMove,
  TargetDateMoved,
  TargetDateNotMoved
} from './target-date'

export {
  diagnosisGrounds,
  DiagnosisGrounds,
  DiagnosisGroundsStep,
  IdleRunStop,
  landingGrounds,
  LandingGrounds,
  LandingGroundsRequest,
  LandingGroundsStep,
  Lesson,
  LessonProposed,
  narrowTask,
  NarrowTaskRequest,
  NarrowTaskStep,
  proposeLesson,
  ProposeLessonRequest,
  ProposeLessonStep,
  PurposedRun,
  stopIdleRun,
  StopIdleRunStep,
  TaskNarrowed
} from './pm-nonconvergence'

export {
  fileKitmanBug,
  FileKitmanBugRequest,
  FileKitmanBugStep,
  KitmanBugFiled,
  KitmanBugSending,
  sendKitmanBug,
  SendKitmanBugRequest,
  SendKitmanBugStep,
  BlockedOnFeedback,
  confirmKitmanBug,
  ConfirmKitmanBugRequest,
  ConfirmKitmanBugStep,
  blockOnFeedback,
  BlockOnFeedbackRequest,
  BlockOnFeedbackStep,
  unparkTasks,
  UnparkTasksRequest,
  UnparkTasksStep,
  TasksUnparked
} from './kitman-bugs'

/** The Run's ChangeRequest, from its branch to its base branch. */
export const ChangeRequestRequest = Schema.Struct({
  title: Schema.String,
  body: Schema.String,
  /** A RepoBinding: opens from the Run's integration branch on it, into its base branch, instead. */
  integration: Schema.optional(Schema.String)
})

export const ChangeRequestResult = Schema.Struct({ id: Schema.String, number: Schema.String, url: Schema.String })

export type ChangeRequestResult = typeof ChangeRequestResult.Type

/** The open ChangeRequest from `source` into `target` on a repository, which need not be the Run's own. */
export const BranchChangeRequestRequest = Schema.Struct({
  title: Schema.String,
  body: Schema.String,
  source: Schema.String,
  /** When left out, the branch the Run's integration branch on the repository is made from. */
  target: Schema.optional(Schema.String),
  /** The Run's repository when left out. */
  repoBindingId: Schema.optional(Schema.String)
})

export const BranchChangeRequest = Schema.Union([
  /** `opened` says this Run opened it. */
  Schema.Struct({
    status: Schema.Literal('open'),
    ...ChangeRequestResult.fields,
    opened: Schema.Boolean
  }),
  /** `target` already has every commit of `source`. */
  Schema.Struct({ status: Schema.Literal('nothing') }),
  /** A Run of another Team holds it, so this Run leaves it alone. */
  Schema.Struct({ status: Schema.Literal('elsewhere'), team: Schema.String })
])

export type BranchChangeRequest = typeof BranchChangeRequest.Type

export const WriteBackMilestones = ['started', 'change_request_opened', 'merged', 'failed', 'blocked'] as const

/** A Run milestone for the Run's Task, which moves it to the state its Team maps the milestone to. */
export const WriteBackRequest = Schema.Struct({
  milestone: Schema.optional(Schema.Literals(WriteBackMilestones)),
  changeRequestUrl: Schema.optional(Schema.String)
})

/** A file kept on the Run, by id. */
export const RunFile = Schema.Struct({ runFile: Schema.String }).pipe(
  Schema.decodeTo(
    Schema.Struct({ id: Schema.String }),
    SchemaTransformation.transform({
      decode: ({ runFile }) => ({ id: runFile }),
      encode: ({ id }) => ({ runFile: id })
    })
  )
)

export type RunFile = typeof RunFile.Type

export const PageSectionsRequest = Schema.Struct({ file: RunFile })

/**
 * The ids of a page's `section` elements in document order, repeats kept, and of those with `data-changed` on
 * themselves or anything inside; a section with no id is left out. A file that is not HTML is no page.
 */
export const PageSections = Schema.Union([
  Schema.Struct({
    page: Schema.Literal(true),
    ids: Schema.Array(Schema.String),
    changed: Schema.Array(Schema.String)
  }),
  Schema.Struct({ page: Schema.Literal(false) })
])

export type PageSections = typeof PageSections.Type

/** A file the program wrote, by its path from the program's working directory. */
export const FileRequest = Schema.Struct({ path: Schema.String, caption: Schema.optional(Schema.String) })

/** A document stored in Kitman with the Run, such as a plan, findings or a conclusion; later Runs retrieve it. */
export const ArtifactRequest = Schema.Struct({
  kind: Schema.String,
  title: Schema.String,
  text: Schema.String,
  data: Schema.optional(Schema.Json),
  /** Run Files the artifact shows. */
  files: Schema.optional(Schema.Array(RunFile))
})

export const ArtifactResult = Schema.Struct({ artifactId: Schema.String })

/** A thread entry on the Run's Task; given an artifact, it links to it. A `blocker` records what the Task waits on. */
export const NoteRequest = Schema.Struct({
  text: Schema.String,
  artifactId: Schema.optional(Schema.String),
  kind: Schema.optional(Schema.Literals(['note', 'blocker']))
})

/** A plan ticket to file; `hold` files its Task in the Team's first Backlog state with agent pickup off, never built. */
export const CreateTasksTicket = Schema.Struct({ ...PlanTicket.fields, hold: Schema.optionalKey(Schema.Boolean) })

export const CreateTasksRequest = Schema.Struct({
  /** The ticket keyed `gate` is the Mission's gate Task, filed held, or appended to the gate the Mission has. */
  tickets: Schema.Array(CreateTasksTicket),
  /** The Mission the Tasks land in. */
  missionId: Schema.optionalKey(Schema.String),
  /** The Team the Tasks are filed for; the Team of the Run's Task, else the Run's, else its requester's when left out. */
  teamId: Schema.optionalKey(Schema.String),
  /** The calling Loop builds the Tasks as its own Child Runs, so none is picked up for agents. */
  builds: Schema.optionalKey(Schema.Boolean),
  /** Picks up the Tasks the calling Loop made of these tickets with `builds`, which it will not build after all. */
  releases: Schema.optionalKey(Schema.Boolean),
  /**
   * Holds every ticket, as each ticket's `hold` does; a Team with no Backlog state with agent pickup off refuses with
   * the code `team_cannot_hold_tickets`.
   */
  hold: Schema.optionalKey(Schema.Boolean),
  /** Plan review passed the tickets, or a person approved them, which each Task made of one records. */
  planReviewed: Schema.optionalKey(Schema.Boolean),
  /** Outcomes only visible once the work merges, which the Mission's gate Task gains as criteria. */
  afterMerge: Schema.optionalKey(Schema.Array(Schema.String))
})

/** The Task made for each ticket, by ticket key. */
export const CreateTasksResult = Schema.Struct({
  tasks: Schema.Array(Schema.Struct({ key: Schema.String, taskId: Schema.String }))
})

/** An alert's Bug Task, found by fingerprint or made. */
export const AlertTaskRequest = Schema.Struct({
  /** Names the alert across repeats: its fingerprint, else its title. */
  fingerprint: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(400)),
  title: Schema.String,
  /** How long a conclusion counts as recent: a repeat within it joins instead of investigating again. */
  windowHours: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(720)),
  /** The alert reports it resolved: it is folded in as such, lowers its Task to low, and makes no Task when there is none. */
  resolved: Schema.optionalKey(Schema.Boolean),
  /** The alert's priority: its Task takes it when made and when the alert fires again. */
  priority: Schema.optionalKey(Schema.Literals(['urgent', 'high', 'medium', 'low']))
})

/**
 * The Bug Task the Run now works on; none for a resolve with no Task. `joined` names the open Run of the same alert,
 * or the Run whose conclusion is recent, that this alert was folded into as another occurrence. `resolved` says a
 * resolve of the alert was folded into the Run since it took the Task.
 */
export const AlertTaskResult = Schema.Struct({
  taskId: Schema.optionalKey(Schema.String),
  created: Schema.Boolean,
  resolved: Schema.optionalKey(Schema.Boolean),
  joined: Schema.optionalKey(Schema.Struct({ kind: Schema.Literals(['run', 'recent']), runId: Schema.String }))
})

export type AlertTaskResult = typeof AlertTaskResult.Type

/** A Task that follows up the Run's Task, filed once per kind and subject while it is open. */
export const FollowUpRequest = Schema.Struct({
  /** What sort of follow-up it is, such as `show` or `minors`; `split` is the splitOff Step's and refused. */
  kind: Schema.String.check(Schema.isPattern(/^[a-z0-9-]{1,40}$/)),
  /** What it follows up, such as a criterion; with `kind`, it names the follow-up among its source Task's. */
  subject: Schema.optionalKey(Schema.Array(Schema.String)),
  title: Schema.String,
  body: Schema.String,
  acceptanceCriteria: Schema.Array(Schema.String),
  promise: Schema.optionalKey(Schema.String),
  outOfScope: Schema.optionalKey(Schema.Array(Schema.String)),
  domain: Schema.optionalKey(WorkDomain),
  outcome: Schema.optionalKey(LoopOutcome),
  /** What a call does with an open follow-up of its identity: `keep` it as it is, or `add_criteria` it lacks. */
  existing: Schema.optionalKey(Schema.Literals(['keep', 'add_criteria']))
})

/** The follow-up Task; `added` counts the acceptance criteria appended to one that was open, else 0. */
export const FollowUpResult = Schema.Struct({
  taskId: Schema.String,
  taskKey: Schema.String,
  created: Schema.Boolean,
  added: Schema.Int
})

export type FollowUpResult = typeof FollowUpResult.Type

/** Files a split-off Task for one entry of the split proposal a person approved in the Run: its criteria, in any order. */
export const SplitOffRequest = Schema.Struct({
  criteria: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
  /** The new Task's description. */
  body: Schema.String,
  outcome: Schema.optionalKey(LoopOutcome)
})

/**
 * The split-off Task: `taskId` and `taskKey` are left out for one in a Team Kitman may not name to the Run. `criteria`
 * are those it holds, `dropped` those given that the source Task no longer lists, and `pickup` whether it sits in a
 * pickup state.
 */
export const SplitOffResult = Schema.Struct({
  taskId: Schema.optionalKey(Schema.String),
  taskKey: Schema.optionalKey(Schema.String),
  created: Schema.Boolean,
  pickup: Schema.Boolean,
  criteria: Schema.Array(Schema.String),
  dropped: Schema.Array(Schema.String)
})

export type SplitOffResult = typeof SplitOffResult.Type

/** The longest `followUp` Step name in UTF-8 bytes, so its journal entry's key fits Postgres's index uncompressed. */
export const followUpStepNameMaxBytes = 1024

const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

/** Why neither the Run's journal nor Kitman can record a `followUp` call under `name`; undefined when both can. */
export const followUpStepNameRefusal = (name: string) => {
  const reason = name.includes('\u0000')
    ? 'holds a NUL character'
    : loneSurrogate.test(name)
      ? 'holds a lone surrogate'
      : new TextEncoder().encode(name).length > followUpStepNameMaxBytes
        ? `is longer than ${followUpStepNameMaxBytes} bytes`
        : undefined

  return reason === undefined
    ? undefined
    : { code: 'follow_up_step_name_invalid', reason: `A followUp Step name ${reason}` }
}

export const BranchRequest = Schema.Struct({
  branch: Schema.String,
  /** A branch name or exact commit SHA; the repository's default branch when left out. */
  from: Schema.optional(Schema.String),
  /** The Run's repository when left out. */
  repoBindingId: Schema.optional(Schema.String)
})

export const Branch = Schema.Struct({
  repoBindingId: Schema.String,
  branch: Schema.String,
  /** The branch head now. */
  revision: Schema.String,
  /** This Step made it; false when it was there already. */
  created: Schema.Boolean
})

export type Branch = typeof Branch.Type

/** The Team's default RepoBinding when left out. */
export const IntegrationBranchRequest = Schema.Struct({
  repoBindingId: Schema.optional(Schema.String),
  /** The Run's base branch instead, such as an epic branch, made from the repository's default branch the first time. */
  base: Schema.optional(Schema.Boolean)
})

/** `created` is missing from a Runner older than the `branch` Step. */
export const IntegrationBranch = Schema.Struct({ ...Branch.fields, created: Schema.optional(Schema.Boolean) })

export type IntegrationBranch = typeof IntegrationBranch.Type

export const MergeChangeRequestRequest = Schema.Struct({
  changeRequestId: Schema.String,
  /** The head that was checked; the merge is refused as `moved` when the ChangeRequest's head is another by then. */
  head: Schema.optionalKey(Schema.String),
  /**
   * The forge may rebase it onto its target to land it, for a target whose own ChangeRequest is verified again before
   * it merges, such as a Plan's integration branch; the rebased head is merged unchecked.
   */
  rebase: Schema.optionalKey(Schema.Boolean)
})

export const MergeResult = Schema.Union([
  /**
   * `revision` is the commit the merge left on the target: the merge commit, the squash commit, the last commit a
   * rebase replayed, or the head after a fast-forward. It stays the same once anything else merges.
   */
  Schema.Struct({ status: Schema.Literal('merged'), revision: Schema.String }),
  /**
   * The forge refused it for now: it `conflicts` with its target, is `behind` it, or is `not_ready`, held back as for
   * approvals, discussions or a pipeline that must pass. A source branch the forge rebased stays rebased.
   */
  Schema.Struct({
    status: Schema.Literal('conflict'),
    reason: Schema.optionalKey(Schema.Literals(['conflicts', 'behind', 'not_ready']))
  }),
  /** The ChangeRequest's head is no longer the one asked for; `head` is the one it has now. */
  Schema.Struct({ status: Schema.Literal('moved'), head: Schema.String })
])

export type MergeResult = typeof MergeResult.Type

export const PipelineJob = Schema.Struct({
  name: Schema.String,
  status: Schema.Literals(['running', 'success', 'failed', 'skipped']),
  url: Schema.optional(Schema.String),
  /** The redacted end of a failed job's log up to where it failed, at most 4000 characters unless its read says more, where the forge serves job logs. */
  logTail: Schema.optional(Schema.String)
})

/**
 * Whether the ChangeRequest's target lands through the forge's own merge queue, whether it is in it now, and whether
 * it could be: a forge neither queues nor merges a draft.
 */
export const MergeQueue = Schema.Struct({
  available: Schema.Boolean,
  queued: Schema.Boolean,
  /**
   * It is in the queue, but the forge says it conflicts with what is ahead of it; left out otherwise. GitHub takes such
   * an entry out only on its turn, and GitLab at once.
   */
  unmergeable: Schema.optionalKey(Schema.Boolean),
  /**
   * The numbers of the ChangeRequests ahead of one that is `unmergeable`, or of all in the queue for one not in it, the
   * next to merge first; left out where the forge does not say.
   */
  ahead: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The ChangeRequest is an open draft; left out by a Kitman from before it said. */
  draft: Schema.optionalKey(Schema.Boolean),
  /** The last time the queue let it go, for one not in it, where the forge says: GitHub does, GitLab does not. */
  removed: Schema.optionalKey(
    Schema.Struct({
      /** The forge's own word for why, such as GitHub's `failed_checks`, `merge_conflict`, `manual` or `merged`. */
      reason: Schema.String,
      at: Schema.String,
      /** The checks that failed in the queue; left out where none did or they could not be read. */
      failedChecks: Schema.optionalKey(Schema.Array(Schema.String)),
      /**
       * For a read with `logs`: those checks, each with the end of its log, up to 12000 characters where few failed. Left out where they could not be read, and
       * by a Kitman from before it read them.
       */
      failedJobs: Schema.optionalKey(Schema.Array(PipelineJob)),
      /**
       * For a read with `logs`: those of `failedChecks` that fail on the commit the queue built on too, which is the
       * entry that was ahead, or else the target. One that is not named passed there, had not ended or did not run.
       */
      failedAhead: Schema.optionalKey(Schema.Array(Schema.String))
    })
  ),
  /** When Kitman read it, for a later `waitFor`'s `since`. */
  readAt: Schema.optionalKey(Schema.String)
})

export type MergeQueue = typeof MergeQueue.Type

export const EnqueueChangeRequestRequest = Schema.Struct({
  changeRequestId: Schema.String,
  /** The head that was checked, which the queue is held to. */
  head: Schema.String
})

export const Enqueued = Schema.Union([
  /** `queued`, now or already; `merged` when it was before it could be queued. */
  Schema.Struct({ status: Schema.Literals(['queued', 'merged']) }),
  /** The ChangeRequest's head is no longer the one asked for; `head` is the one it has now. */
  Schema.Struct({ status: Schema.Literal('moved'), head: Schema.String }),
  /** The forge would not take it, such as for a check its queue requires first. */
  Schema.Struct({ status: Schema.Literal('refused'), reason: Schema.String })
])

export type Enqueued = typeof Enqueued.Type

export const DequeueChangeRequestRequest = Schema.Struct({ changeRequestId: Schema.String })

export const Dequeued = Schema.Struct({
  /** `dequeued` when this Step took it out; `left` when it was no longer in the queue, which `mergeQueue` says more of. */
  status: Schema.Literals(['dequeued', 'left'])
})

export type Dequeued = typeof Dequeued.Type

export const ApproveChangeRequestRequest = Schema.Struct({
  changeRequestId: Schema.String,
  /** The full head revision that was reviewed; the approval approves only this commit. */
  head: Schema.String,
  summary: Schema.String,
  /**
   * The Step of a Review Child Run of this Run whose passing review of `head` is the approval, as Build's last round
   * is; the Run approves as itself when left out.
   */
  review: Schema.optionalKey(Schema.String),
  /**
   * The Step of a base sync of this Run that merged with no conflict and left the branch's own diff as it was: the
   * approval of the head it merged from is carried to `head`, the head it pushed. With a `review` of only the files
   * that sync settled or rewrote, it is what covers the rest of `head`.
   */
  carries: Schema.optionalKey(Schema.String),
  /**
   * The id of a Review Run, whichever Run called it, whose passing review of the whole change at `head` is the
   * approval, as `pipelineStatus`'s `reviewed` names one; refused when changes were requested on `head` since. Names no
   * `review` or `carries`.
   */
  reuses: Schema.optionalKey(Schema.String)
})

/** Refused, with the reason, when the approving Run opened the ChangeRequest or pushed to its branch. */
export const ApproveChangeRequestResult = Schema.Union([
  Schema.Struct({ approved: Schema.Literal(true), reviewId: Schema.String }),
  Schema.Struct({ approved: Schema.Literal(false), reason: Schema.String })
])

/**
 * Closes an open ChangeRequest on the Run's repository (or `repoBindingId` in its Workspace) by its number, with one
 * note saying why, while its head is still the `head` the Run checked.
 */
export const CloseChangeRequestRequest = Schema.Struct({
  number: Schema.String,
  head: Schema.String,
  note: Schema.String,
  repoBindingId: Schema.optionalKey(Schema.String)
})

export const CloseChangeRequestResult = Schema.Struct({
  closed: Schema.Boolean,
  /** The head it has now, when it was left open because that is not the head asked for. */
  head: Schema.optionalKey(Schema.String)
})

/** Drops the Run's own change: deletes its branch and tells its Delivery Owner `reason`. */
export const DiscardBranchRequest = Schema.Struct({ reason: Schema.String })

export const DiscardBranchResult = Schema.Struct({
  /** False when the forge had no such branch. */
  deleted: Schema.Boolean
})

/** Deletes a comparison (`compare/...`) or descendant (`kitman/run/<childRunId>`) branch when no open ChangeRequest uses it. */
export const DeleteBranchRequest = Schema.Struct({
  branch: Schema.String,
  repoBindingId: Schema.optionalKey(Schema.String)
})

export const DeleteBranchResult = Schema.Struct({
  /** False when the forge had no such branch. */
  deleted: Schema.Boolean
})

/**
 * The pipeline of a ChangeRequest's head, or of a ref such as a release tag on the Run's repository. With `all`, the
 * ref's newest pipeline runs again in full, as a rollback redeploys an earlier tag; otherwise only its failed jobs do.
 */
export const RerunPipelineRequest = Schema.Union([
  Schema.Struct({ changeRequestId: Schema.String }),
  Schema.Struct({ ref: Schema.String, all: Schema.optionalKey(Schema.Boolean) })
])

/** The head whose failed jobs were run again, and how many pipelines that was; none when nothing had failed. */
export const RerunPipelineResult = Schema.Struct({ head: Schema.String, pipelines: Schema.Int })

/** A ChangeRequest whose pipeline the Run's completed `verify` Step `verification` ran on a Runner. */
export const ReportPipelineRequest = Schema.Struct({ changeRequestId: Schema.String, verification: Schema.String })

/** The commit the verification checked, which the report is for, and the pipeline's result there. */
export const ReportPipelineResult = Schema.Struct({
  head: Schema.String,
  status: Schema.Literals(['success', 'failed'])
})

export type ReportPipelineResult = typeof ReportPipelineResult.Type

/** A comment on a ChangeRequest, which need not be the Run's own. */
export const CommentRequest = Schema.Struct({
  changeRequestId: Schema.String,
  body: Schema.String,
  /** Replies on this open review thread instead of commenting on the ChangeRequest. */
  threadId: Schema.optionalKey(Schema.String),
  /**
   * Keeps one comment per `summary` key on the ChangeRequest: a later post with the same key, from any Run, edits that
   * comment instead of adding another.
   */
  summary: Schema.optionalKey(Schema.String),
  /**
   * Comments on these lines of the ChangeRequest's head instead, each on the new side of the diff, once per Step; `body`
   * is not posted. A line outside the diff fails the Step.
   */
  anchors: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        file: Schema.String,
        line: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
        body: Schema.String.check(Schema.isMinLength(1))
      })
    )
  )
})

/**
 * Tags `revision`, the Run's base branch head when left out, and publishes the release with its notes. Kitman keeps it
 * as a Release record and records `release.published` for it.
 */
export const ReleaseRequest = Schema.Struct({
  tag: Schema.String,
  revision: Schema.optional(Schema.String),
  title: Schema.String,
  notes: Schema.String,
  /**
   * Marks the forge's release a prerelease where the forge has prereleases, as GitHub does; GitLab has none. Left out,
   * a tag with a semver prerelease part, such as `1.2.0-rc.1`, is one.
   */
  prerelease: Schema.optional(Schema.Boolean),
  /**
   * The previous full version's tag, as `versions` gives it, or null for none; what the Release contains is read from
   * it. Left out, Kitman finds it among the repository's tags. For a full version, a tag recorded as a prerelease stands
   * for the full version it follows, found among the tags while that is unknown.
   */
  previousTag: Schema.optional(Schema.NullOr(Schema.String)),
  /** The branch the Release record names it cut on; the Run's base branch when left out, as when it landed elsewhere. */
  branch: Schema.optional(Schema.String),
  /** The forge squashed the branch landed to make `revision`, so the tags on that branch are not its ancestors. */
  squashed: Schema.optional(Schema.Boolean)
})

export const ReleaseResult = Schema.Struct({ tag: Schema.String, revision: Schema.String, url: Schema.String })

export type ReleaseResult = typeof ReleaseResult.Type

/**
 * Records `tag`, which already exists on the Run's repository at `revision`, as a Release, as when a person tagged it
 * by hand. It tags, publishes and deploys nothing; a forge release of the tag gives the Release its URL.
 */
export const RecordReleaseRequest = Schema.Struct({
  tag: Schema.String,
  /** The commit the tag points at; a tag found elsewhere, or not found, fails the Step. */
  revision: Schema.String,
  title: Schema.String,
  /** The Release's notes, unless the forge has a release of the tag, whose notes stand. */
  notes: Schema.String,
  /** Read as `ReleaseRequest.previousTag` is. */
  previousTag: Schema.optional(Schema.NullOr(Schema.String)),
  /** Read as `ReleaseRequest.branch` is. */
  branch: Schema.optional(Schema.String)
})

export const RecordReleaseResult = Schema.Struct({
  tag: Schema.String,
  revision: Schema.String,
  /** The forge's release of the tag; absent for a bare tag. */
  url: Schema.optionalKey(Schema.String)
})

export type RecordReleaseResult = typeof RecordReleaseResult.Type

/** How a Runner release command ended before post-run forge verification ran. */
export const CommandReleaseStatus = Schema.Literals(['succeeded', 'failed', 'interrupted'])

export type CommandReleaseStatus = typeof CommandReleaseStatus.Type

/** A forge-state integrity violation detected after a release command ran. */
export const CommandReleaseViolation = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('wrong-revision'),
    tag: Schema.String,
    expectedRevision: Schema.String,
    actualRevision: Schema.String
  }),
  Schema.Struct({
    kind: Schema.Literal('branch-moved'),
    branch: Schema.String,
    expectedHead: Schema.NullOr(Schema.String),
    actualHead: Schema.NullOr(Schema.String)
  }),
  Schema.Struct({
    kind: Schema.Literal('extra-tag'),
    tags: Schema.Array(Schema.Struct({ name: Schema.String, revision: Schema.String }))
  })
])

export type CommandReleaseViolation = typeof CommandReleaseViolation.Type

/** Post-run forge verification outcome for a command-published release tag. */
export const CommandReleaseVerificationResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal('published'),
    tag: Schema.String,
    revision: Schema.String,
    url: Schema.optionalKey(Schema.String),
    title: Schema.optionalKey(Schema.String),
    notes: Schema.optionalKey(Schema.String),
    prerelease: Schema.optionalKey(Schema.Boolean)
  }),
  Schema.Struct({
    status: Schema.Literal('command-failed-after-push'),
    commandStatus: Schema.Literals(['failed', 'interrupted']),
    tag: Schema.String,
    revision: Schema.String,
    url: Schema.optionalKey(Schema.String),
    title: Schema.optionalKey(Schema.String),
    notes: Schema.optionalKey(Schema.String),
    prerelease: Schema.optionalKey(Schema.Boolean),
    reason: Schema.String
  }),
  Schema.Struct({
    status: Schema.Literal('tag-missing'),
    tag: Schema.String,
    reason: Schema.String
  }),
  Schema.Struct({
    status: Schema.Literal('violation'),
    tag: Schema.String,
    violations: Schema.Array(CommandReleaseViolation),
    reason: Schema.String
  }),
  Schema.Struct({
    status: Schema.Literal('unverifiable'),
    tag: Schema.String,
    reason: Schema.String,
    detail: Schema.String
  })
])

export type CommandReleaseVerificationResult = typeof CommandReleaseVerificationResult.Type

/** Requests a pre-run forge snapshot and tag-availability check before running `commands.release`. */
export const PrepareCommandReleaseRequest = Schema.Struct({
  tag: Schema.String,
  revision: Schema.String,
  branch: Schema.optional(Schema.String)
})

export type PrepareCommandReleaseRequest = typeof PrepareCommandReleaseRequest.Type

/** Result of the pre-run forge snapshot before running `commands.release`. */
export const PrepareCommandReleaseResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal('none') }),
  Schema.Struct({
    status: Schema.Literal('ready'),
    branch: Schema.String,
    preRunBranchHead: Schema.NullOr(Schema.String),
    preRunTags: Schema.Record(Schema.String, Schema.String)
  }),
  Schema.Struct({
    status: Schema.Literal('taken'),
    tag: Schema.String,
    reason: Schema.String,
    releasedByOther: Schema.Boolean
  }),
  Schema.Struct({
    status: Schema.Literal('unverifiable'),
    tag: Schema.String,
    reason: Schema.String,
    detail: Schema.String
  })
])

export type PrepareCommandReleaseResult = typeof PrepareCommandReleaseResult.Type

/** Requests post-run forge verification after `commands.release` exits or is interrupted. */
export const VerifyCommandReleaseRequest = Schema.Struct({
  tag: Schema.String,
  revision: Schema.String,
  branch: Schema.String,
  preRunBranchHead: Schema.NullOr(Schema.String),
  preRunTags: Schema.Record(Schema.String, Schema.String),
  commandStatus: CommandReleaseStatus,
  commandStep: Schema.String,
  title: Schema.String,
  notes: Schema.String,
  prerelease: Schema.optional(Schema.Boolean),
  previousTag: Schema.optional(Schema.NullOr(Schema.String)),
  squashed: Schema.optional(Schema.Boolean)
})

export type VerifyCommandReleaseRequest = typeof VerifyCommandReleaseRequest.Type

/** A ChangeRequest in the Run's Team, which need not be the Run's own. */
export const ChangeRequestReadRequest = Schema.Struct({ changeRequestId: Schema.String })

export const MergeQueueRequest = Schema.Struct({
  changeRequestId: Schema.String,
  /** Reads what the checks that failed in the queue printed too, at the cost of more forge calls. */
  logs: Schema.optionalKey(Schema.Literal(true))
})

export const PipelineStatusRequest = Schema.Struct({
  changeRequestId: Schema.String,
  /** Reads `behind` too, at the cost of more forge calls. */
  behind: Schema.optionalKey(Schema.Literal(true)),
  /** Reads `forgeChecksRequired` too, at the cost of more forge calls. */
  forgeChecksRequired: Schema.optionalKey(Schema.Literal(true))
})

/**
 * The pipeline at the ChangeRequest's head: the forge's, or else the latest one reported through the API for a
 * pipeline run elsewhere. `none` while neither has a result for the head.
 */
export const PipelineStatus = Schema.Struct({
  head: Schema.String,
  status: Schema.Literals(['none', 'running', 'success', 'failed', 'canceled']),
  source: Schema.Literals(['forge', 'reported']),
  jobs: Schema.Array(PipelineJob),
  /** When Kitman read it; a `waitFor` `since` this time ignores the state Events the read already superseded. */
  readAt: Schema.optionalKey(Schema.String),
  /**
   * The checks approved as the repository's pipeline, where the forge runs none: while it is `none`, a Loop runs these
   * with `verify` on the head and posts the result with `reportPipeline`, and may do so again for a failure it doubts.
   */
  runnerChecks: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * The checks that read the target branch, as a migration history test does: their evidence is never reused,
   * so a `verify` that names them runs them against the target as it is then.
   */
  targetChecks: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * The target branch's head while no Runner has read the repository's `kitman.config.ts` there: `runnerChecks` and
   * `targetChecks` are then those last read at an older head. `pipelineStatus` has it read, so it is left only when
   * that failed.
   */
  profileUnread: Schema.optionalKey(Schema.String),
  /** The newest head of the ChangeRequest an approval in Kitman covers, with no request for changes on it since. */
  approved: Schema.optionalKey(Schema.String),
  /**
   * While no approval covers `head`: the newest Review, whichever Run called it, that passed the whole change at
   * `head`, with the tests it was told verify never ran. `approveChangeRequest` with `reuses` approves `head` with it.
   */
  reviewed: Schema.optionalKey(
    Schema.Struct({ review: Schema.String, notRun: Schema.optionalKey(Schema.Array(Schema.String)) })
  ),
  /** The ChangeRequest's RepoBinding. */
  repository: Schema.optionalKey(Schema.String),
  /** The ChangeRequest's branch; left out by a Kitman from before it said. */
  sourceBranch: Schema.optionalKey(Schema.String),
  /** The branch the ChangeRequest merges into; left out by a Kitman from before it said. */
  targetBranch: Schema.optionalKey(Schema.String),
  /** The ChangeRequest is a draft; left out by a Kitman from before it said. */
  draft: Schema.optionalKey(Schema.Boolean),
  /** The forge says the ChangeRequest conflicts with its target; left out while it has not worked that out. */
  conflicts: Schema.optionalKey(Schema.Boolean),
  /** The forge says the branch must take its target in before it can merge, as a semi-linear project does. */
  needsRebase: Schema.optionalKey(Schema.Boolean),
  /**
   * With the request's `behind`: the branch lacks commits its target has, whether or not the forge would merge it so;
   * left out where that could not be read.
   */
  behind: Schema.optionalKey(Schema.Boolean),
  /**
   * With the request's `forgeChecksRequired`: whether the forge merges into the target only once its own checks pass
   * there, so a landing leaves the whole suite to them; left out where Kitman cannot tell.
   */
  forgeChecksRequired: Schema.optionalKey(Schema.Boolean),
  /**
   * While the forge's pipeline fails: the failing checks its target branch does not require, and the pipeline's status
   * without them, `running` until every required check has a result. Left out when it requires every failing check,
   * names no required checks, or Kitman cannot tell.
   */
  unrequired: Schema.optionalKey(
    Schema.Struct({
      checks: Schema.Array(Schema.String),
      status: Schema.Literals(['running', 'success', 'failed'])
    })
  ),
  /**
   * While a sign-off check such as DCO fails on the forge: its name, and the commits without a sign-off, oldest first,
   * left out where they could not be read. Only their authors can sign them off; no change to the code does.
   */
  missingSignOff: Schema.optionalKey(
    Schema.Struct({ checks: Schema.Array(Schema.String), commits: Schema.optionalKey(Schema.Array(Schema.String)) })
  ),
  /**
   * While the pipeline fails, the branch is behind, or the forge says the ChangeRequest conflicts or needs rebase: the
   * head of its target branch and the forge's checks on it, none where the forge runs no pipeline. Left out when the forge could not say.
   */
  target: Schema.optionalKey(
    Schema.Struct({ branch: Schema.String, head: Schema.String, jobs: Schema.Array(PipelineJob) })
  )
})

export type PipelineStatus = typeof PipelineStatus.Type

export const BranchPipelineRequest = Schema.Struct({
  branch: Schema.String,
  /** The branch whose required checks a failing pipeline is judged by, such as the target a train lands on. */
  requiredBy: Schema.optionalKey(Schema.String)
})

/** The forge's checks at a branch's head; `none` while it has none there, or the repository has no such branch. */
export const BranchPipeline = Schema.Struct({
  /** Left out when there is no such branch. */
  head: Schema.optionalKey(Schema.String),
  status: Schema.Literals(['none', 'running', 'success', 'failed']),
  /** The checks, without their logs. */
  jobs: Schema.Array(PipelineJob),
  /**
   * While it fails, for a read with `requiredBy`: the failing checks that branch does not require, and the status
   * without them. Left out when it requires every failing check, names no required checks, or Kitman cannot tell.
   */
  unrequired: Schema.optionalKey(
    Schema.Struct({
      checks: Schema.Array(Schema.String),
      status: Schema.Literals(['running', 'success', 'failed'])
    })
  ),
  /** When Kitman read it, for a later `waitFor`'s `since`. */
  readAt: Schema.optionalKey(Schema.String)
})

export type BranchPipeline = typeof BranchPipeline.Type

/** A review conversation not yet resolved, with its comments oldest first. */
export const ReviewThread = Schema.Struct({
  id: Schema.String,
  path: Schema.optional(Schema.String),
  line: Schema.optional(Schema.Int),
  /** The code under it has changed since, where the forge says. */
  outdated: Schema.optional(Schema.Boolean),
  comments: Schema.Array(Schema.Struct({ author: Schema.optional(Schema.String), body: Schema.String }))
})

export const ReviewThreads = Schema.Struct({ threads: Schema.Array(ReviewThread) })

export type ReviewThreads = typeof ReviewThreads.Type

/** The open ChangeRequests on the Run's repository that any of `authors` opened, such as a dependency bot's. */
export const OpenChangeRequestsRequest = Schema.Struct({ authors: Schema.NonEmptyArray(Schema.String) })

export const OpenChangeRequest = Schema.Struct({
  number: Schema.String,
  title: Schema.String,
  /** The description, at most 4000 characters. */
  body: Schema.String,
  url: Schema.String,
  author: Schema.String,
  sourceBranch: Schema.String,
  /** The head revision when it was read; a bot can push again before the Run builds on it. */
  head: Schema.String
})

export const OpenChangeRequests = Schema.Struct({ changeRequests: Schema.Array(OpenChangeRequest) })

export type OpenChangeRequests = typeof OpenChangeRequests.Type

/** An open ChangeRequest a Run of this Loop opened; `id` is Kitman's, for `call`ing a Loop on it. */
export const OwnChangeRequest = Schema.Struct({
  id: Schema.String,
  number: Schema.String,
  url: Schema.String,
  title: Schema.String,
  sourceBranch: Schema.String,
  /** Its description on the forge now, such as the list of what a batch supersedes. */
  body: Schema.String
})

export const OwnChangeRequests = Schema.Struct({ changeRequests: Schema.Array(OwnChangeRequest) })

export type OwnChangeRequests = typeof OwnChangeRequests.Type

/** An entry of a Run's Transcript. */
export const TranscriptPoint = Schema.Struct({
  runId: Schema.String,
  stepAttemptId: Schema.String,
  sequence: Schema.Int
})

export type TranscriptPoint = typeof TranscriptPoint.Type

export const TranscriptsRequest = Schema.Struct({
  days: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(31)),
  /** Reads only this Team's Runs. */
  teamId: Schema.optionalKey(Schema.String),
  /** Reads only the Runs of this Mission's Tasks. */
  missionId: Schema.optionalKey(Schema.String),
  /** A Mission the Loop files into, refused before any Run is read when the person it acts for cannot read it. */
  fileIntoMissionId: Schema.optionalKey(Schema.String)
})

/**
 * The Workspace's Runs that settled in the window, other than Runs of the reading Loop, which the person the Run acts
 * for may read: each with its `status`, a failed one with its `failure`, and one with a retried Step marked `retried`.
 * `entries` are a bounded digest of each step attempt from start to end, their tool output cut short, `omitted` the
 * entries it left out; `artifactId` is the artifact that keeps the digest on the reading Run. `findings` are the open findings of
 * earlier Runs, by key, for a recurring problem to reuse.
 */
export const TranscriptsResult = Schema.Struct({
  runs: Schema.Array(
    Schema.Struct({
      runId: Schema.String,
      loopId: Schema.String,
      /** The top-level Run it is part of: a Build's review, land and fix Runs share the Build's. */
      rootRunId: Schema.optional(Schema.String),
      status: Schema.optional(Schema.Literals(['completed', 'failed', 'canceled', 'expired'])),
      teamId: Schema.optional(Schema.String),
      failure: Schema.optional(Schema.String),
      retried: Schema.optional(Schema.Boolean),
      entries: Schema.Array(
        Schema.Struct({ stepAttemptId: Schema.String, sequence: Schema.Int, kind: Schema.String, text: Schema.String })
      ),
      omitted: Schema.optional(Schema.Int)
    })
  ),
  artifactId: Schema.optional(Schema.String),
  findings: Schema.optional(
    Schema.Array(
      Schema.Struct({
        key: Schema.String,
        title: Schema.String,
        /** The open Task it filed; left out while its proposal waits for a decision. */
        taskId: Schema.optional(Schema.String),
        taskKey: Schema.optional(Schema.String)
      })
    )
  )
})

export type TranscriptsResult = typeof TranscriptsResult.Type

export const RunTelemetryRequest = Schema.Struct({
  runIds: Schema.Array(Schema.String)
})

export const RunTelemetryResult = Schema.Struct({
  runs: Schema.Array(
    Schema.Struct({
      runId: Schema.String,
      status: Schema.optional(Schema.Literals(['completed', 'failed', 'canceled', 'expired'])),
      failure: Schema.optional(Schema.String),
      durationMs: Schema.Int,
      tokens: Schema.Int,
      tokensReported: Schema.Boolean,
      networkHostRefused: Schema.Array(Schema.String),
      networkHostsRequested: Schema.Array(Schema.String),
      environmentsLost: Schema.Int
    })
  )
})

export type RunTelemetryResult = typeof RunTelemetryResult.Type

export const ComparisonTasksRequest = Schema.Struct({
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))
})

export const ComparisonTask = Schema.Struct({
  taskId: Schema.String,
  taskKey: Schema.optionalKey(Schema.String),
  title: Schema.String,
  description: Schema.optionalKey(Schema.String),
  acceptanceCriteria: Schema.optionalKey(Schema.Array(Schema.String)),
  repoBindingId: Schema.String,
  baseRevision: Schema.String,
  mergedChangeRequestId: Schema.String,
  reviewPassed: Schema.Boolean,
  completedAt: Schema.optionalKey(Schema.String)
})

export const ComparisonTasksResult = Schema.Struct({
  tasks: Schema.Array(ComparisonTask)
})

export type ComparisonTasksResult = typeof ComparisonTasksResult.Type

const Citations = Schema.NonEmptyArray(TranscriptPoint)

/** Memory for a Team, or a Task, for people to accept; it cites the Transcript points it came from. */
export const ProposeRequest = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('memory'),
    teamId: Schema.String,
    content: Schema.String,
    citations: Citations
  }),
  Schema.Struct({
    kind: Schema.Literal('task'),
    title: Schema.String,
    description: Schema.String,
    /** The Team the approver is offered first. */
    teamId: Schema.optional(Schema.String),
    /** The Mission the Task is filed into once approved. */
    missionId: Schema.optionalKey(Schema.String),
    /**
     * A stable kebab-case name for what it is about. While a proposal with this key waits for a decision it is cited
     * again instead, and while the Task it filed is open the new Runs are commented on that Task.
     */
    key: Schema.optionalKey(
      Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/), Schema.isMaxLength(80))
    ),
    citations: Citations
  })
])

export type ProposeRequest = typeof ProposeRequest.Type

export const ProposeResult = Schema.Struct({
  kind: Schema.Literals(['memory', 'task']),
  id: Schema.String,
  /** Its key matched an earlier proposal or open Task, which it added to instead. */
  matched: Schema.optionalKey(Schema.Boolean),
  /** The open Task it matched, and whether a Run is working on it now. */
  task: Schema.optionalKey(Schema.Struct({ id: Schema.String, active: Schema.Boolean }))
})

export const ProjectActivityRequest = Schema.Struct({ missionId: Schema.String })

/**
 * A Mission's Runs and Task changes since its latest Update, as the person the Run acts for may read them: a Run's
 * Transcript entries only where that person may read its repositories. Runs, their entries and Task changes are newest
 * first, and only as many of the newest as a Mission Update is written from.
 */
export const ProjectActivityResult = Schema.Struct({
  mission: Schema.Struct({ id: Schema.String, name: Schema.String }),
  /** The latest Update's health; left out while the Mission has none. */
  health: Schema.optional(MissionHealth),
  /** When the latest Update was posted; left out while there is none. */
  since: Schema.optional(Schema.String),
  runs: Schema.Array(
    Schema.Struct({
      runId: Schema.String,
      loopId: Schema.String,
      status: Schema.String,
      taskKey: Schema.optional(Schema.String),
      taskTitle: Schema.optional(Schema.String),
      summary: Schema.optional(Schema.String),
      entries: Schema.Array(
        Schema.Struct({ stepAttemptId: Schema.String, sequence: Schema.Int, kind: Schema.String, text: Schema.String })
      )
    })
  ),
  taskChanges: Schema.Array(
    Schema.Struct({ taskKey: Schema.String, title: Schema.String, change: Schema.String, at: Schema.String })
  ),
  /** Runs, entries and Task changes are newest first; left out by a Control Plane that gives them oldest first. */
  newestFirst: Schema.optionalKey(Schema.Literal(true)),
  /** How much older activity it leaves out, `entries` being those of the Runs it has; left out when it has it all. */
  omitted: Schema.optionalKey(Schema.Struct({ runs: Schema.Int, taskChanges: Schema.Int, entries: Schema.Int }))
})

export type ProjectActivityResult = typeof ProjectActivityResult.Type

/**
 * A draft Mission Update for the first of the Mission's lead, its Vision's owner and the person the Run acts for who
 * can see it. The Step's name keys it: called again under that name it is the same draft, posted or not; under a new
 * name it replaces the Run's unposted draft. With `draftKey`, which only the Mission's PM Run or pm-mission Child Run may
 * give, that key keys it in place of the Run and the Step, so a PM Run started later finds the same draft.
 */
export const DraftUpdateRequest = Schema.Struct({
  missionId: Schema.String,
  health: MissionHealth,
  note: Schema.String,
  writtenFrom: Schema.Struct({
    runs: Schema.Int,
    taskChanges: Schema.Int,
    since: Schema.optional(Schema.String)
  }),
  draftKey: Schema.optionalKey(Schema.String)
})

export type DraftUpdateRequest = typeof DraftUpdateRequest.Type

export const DraftUpdateResult = Schema.Struct({ id: Schema.String })

/** A value of a Vision's measure as at `at`, now when left out, recorded for the person the Run acts for. */
export const RecordMeasureRequest = Schema.Struct({
  visionId: Schema.String,
  measureId: Schema.String,
  value: Schema.Finite,
  at: Schema.optional(Schema.String)
})

export type RecordMeasureRequest = typeof RecordMeasureRequest.Type

export const RecordMeasureResult = Schema.Struct({ at: Schema.String, recordedAt: Schema.String })

export type RecordMeasureResult = typeof RecordMeasureResult.Type

/** The Loops a Run may call by id, each with what it takes, gives, needs and how it can end. */
export const CallableLoops = Schema.Struct({ loops: Schema.Array(CallableLoop) })

export type CallableLoops = typeof CallableLoops.Type

export const CallableLoopsRequest = Schema.Struct({
  /** Lists them as they resolve in this Task's Team, where a Child Run for it starts, rather than in the Run's. */
  taskId: Schema.optional(Schema.String)
})

export type CallableLoopsRequest = typeof CallableLoopsRequest.Type

export const RecordDeployRequest = Schema.Struct({
  target: DeployTargetName,
  /** For `rolled_back`, the tag rolled back to. */
  tag: DeployRef,
  /** Left out, the revision of the Release of `tag` Kitman recorded, if any. */
  revision: Schema.optional(DeployRef),
  status: DeployStatus,
  /** A line on how it went. */
  detail: Schema.optional(Schema.String)
})

export const RecordDeployResult = Schema.Struct({
  id: Schema.String,
  target: Schema.String,
  tag: Schema.String,
  revision: Schema.optionalKey(Schema.String),
  status: DeployStatus,
  deployedAt: Schema.String
})

export type RecordDeployResult = typeof RecordDeployResult.Type

export const DeployTargetRequest = Schema.Struct({
  target: DeployTargetName,
  /** When set, checks whether a later Release containing this revision already deployed to the same target. */
  revision: Schema.optionalKey(Schema.String)
})

export const DeployTargetResult = Schema.Struct({
  target: Schema.String,
  /** Absent until a Deploy left it running a tag Kitman knows. */
  running: Schema.optionalKey(DeployTargetRunning),
  /** Set when a later Release containing the requested revision already deployed to the same target. */
  deployedBy: Schema.optionalKey(DeployedByRelease),
  /** The repository's ordered list of Deploy Targets; absent or empty when it lists none. */
  order: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Whether an Input Default has a Deploy this Run calls `promote` where the call does not say; absent when none does. */
  promotes: Schema.optionalKey(Schema.Literal(true)),
  /**
   * The online Runners a deploy to it may run on whose SSH agent is unusable; absent when there are none, or when the
   * repository's `deploy` command does not say it needs one.
   */
  unusableSshAgents: Schema.optionalKey(Schema.Array(UnusableSshAgent)),
  /**
   * The live delivery grant of the Run's Mission; absent when there is none, or when full auto or a person's approval
   * already allows the deploy.
   */
  missionDeliveryGrant: Schema.optionalKey(
    Schema.Struct({ ceiling: MissionDeliveryCeiling, deployTargets: Schema.Array(Schema.String) })
  )
})

export type DeployTargetResult = typeof DeployTargetResult.Type

export const MergedChangeRequestRequest = Schema.Struct({ changeRequestId: Schema.String })

export { MergedChangeRequest, RecordedRevert }

export const RecordRevertRequest = Schema.Struct({
  /** The merged ChangeRequest whose change is out of its branch now. */
  changeRequestId: Schema.String,
  /** The Run's own ChangeRequest that took it out; it must have merged. */
  revertedBy: Schema.String,
  /** Why, for the note on each Task moved back. */
  reason: Schema.optional(Schema.String)
})

/** A resource the Run holds. */
export const ClaimOffersRequest = Schema.Struct({ resource: ResourceName })

/** The Runs waiting for it, in the order it would be granted to them. */
export const ClaimOffers = Schema.Struct({ waiting: Schema.Array(ClaimOffer) })

export type ClaimOffers = typeof ClaimOffers.Type

export const LiveBranchesRequest = Schema.Struct({
  /** A merged ChangeRequest of the Run's repository; its target and source branches are left out. */
  changeRequestId: Schema.String
})

/** Why a branch is live: an open Mission or Milestone merges into it, or a Release was cut from it since it left. */
export const LiveBranchSource = Schema.Literals(['mission', 'milestone', 'release'])

export const LiveBranch = Schema.Struct({
  branch: Schema.String,
  source: LiveBranchSource,
  /** The Project's or Milestone's name, or the newest Release's tag; left out when the Run may not read it. */
  name: Schema.optionalKey(Schema.String)
})

export type LiveBranch = typeof LiveBranch.Type

export const LiveBranches = Schema.Struct({ branches: Schema.Array(LiveBranch) })

export type LiveBranches = typeof LiveBranches.Type

/**
 * The Run's Task's acceptance criteria as the Task has them when the Step runs; absent for a Run without a Task, or whose
 * Task moved to a Team the Workspace cannot see.
 */
export const TaskCriteria = Schema.Struct({ acceptanceCriteria: Schema.optionalKey(Schema.Array(Schema.String)) })

export type TaskCriteria = typeof TaskCriteria.Type

/**
 * What splits did to the Run's Task's acceptance criteria when the Step runs: each split-off Task's share of them, and
 * those a split Question named that no Task took. Absent for a Run without a Task, or whose Task moved to a Team the
 * Workspace cannot see; an entry of a Team Kitman may not name has no id or key.
 */
export const TaskSplit = Schema.Struct({
  taskSplit: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        criteria: Schema.Array(Schema.String),
        taskId: Schema.optionalKey(Schema.String),
        taskKey: Schema.optionalKey(Schema.String)
      })
    )
  ),
  taskSplitAsked: Schema.optionalKey(Schema.Array(Schema.String))
})

export type TaskSplit = typeof TaskSplit.Type

/** A ticket of the Run's plan, read against the Run's integration branch on its repository, the Run's own when left out. */
export const PlannedTicket = Schema.Struct({ taskId: Schema.String, repoBindingId: Schema.optionalKey(Schema.String) })

export const BlockersInBaseRequest = Schema.Struct({
  /** The Run's own Task and base branch when left out. */
  ticket: Schema.optionalKey(PlannedTicket)
})

/**
 * Whether the base has a blocker's change: `landed` when the branch it is made from has it too, or it is made from none;
 * `merged_in` when only the base has it; `behind` when only the branch it is made from has it; `missing` otherwise.
 */
export const BlockerState = Schema.Literals(['landed', 'merged_in', 'behind', 'missing'])

/** A blocker whose change another plan's integration branch took. */
export const DeliveredBlocker = Schema.Struct({
  /** Left out for a Task the Run cannot see. */
  key: Schema.optionalKey(Schema.String),
  /** The other plan's integration branch. */
  integration: Schema.String,
  state: BlockerState
})

export type DeliveredBlocker = typeof DeliveredBlocker.Type

const BranchHead = Schema.Struct({ branch: Schema.String, revision: Schema.String })

export const BlockersInBase = Schema.Union([
  /** No blocker's change is on another plan's integration branch. */
  Schema.Struct({ status: Schema.Literal('none') }),
  Schema.Struct({
    status: Schema.Literal('read'),
    repoBindingId: Schema.String,
    base: BranchHead,
    /** The branch the base is made from, for an integration branch, or merges into, for the Run's own work. */
    madeFrom: Schema.optionalKey(BranchHead),
    /**
     * Where the Run's work starts, when not at the head of its base branch: `own_work` for an earlier Run's branch or a
     * commit, which it may bring up to date with `madeFrom`; `awaited` for a commit of the integration branch of the
     * plan that called it, which waited for the blockers itself.
     */
    start: Schema.optionalKey(Schema.Literals(['own_work', 'awaited'])),
    blockers: Schema.Array(DeliveredBlocker),
    /** When Kitman read it, for a later `waitFor`'s `since`. */
    readAt: Schema.String
  })
])

export type BlockersInBase = typeof BlockersInBase.Type

export const ChangeRequestStep = defineStep({
  id: 'changeRequest',
  kind: 'change_request',
  capability: 'change_request',
  request: ChangeRequestRequest,
  result: ChangeRequestResult,
  double: () => Effect.succeed({ id: 'change-request-1', number: '1', url: 'test://change-requests/1' })
})

export const ChangeRequestBetweenStep = defineStep({
  id: 'changeRequestBetween',
  kind: 'change_request',
  capability: 'change_request',
  request: BranchChangeRequestRequest,
  result: BranchChangeRequest,
  doubleEachRun: () => {
    const numbers = new Map<string, number>()

    return request =>
      Effect.sync(() => {
        const key = `${request.repoBindingId ?? 'repo'}:${request.source}:${request.target ?? 'main'}`
        const opened = !numbers.has(key)

        if (opened) numbers.set(key, numbers.size + 2)
        const number = String(numbers.get(key))

        return {
          status: 'open',
          id: `change-request-${number}`,
          number,
          url: `test://change-requests/${number}`,
          opened
        }
      })
  }
})

/** The branches of a test Run, each made the first time a branch Step asks for it. */
const madeBranches = () => {
  const branches = new Set<string>()

  return (repoBindingId: string, branch: string) => {
    const created = !branches.has(`${repoBindingId}:${branch}`)
    branches.add(`${repoBindingId}:${branch}`)

    return created
  }
}

export const BranchStep = defineStep({
  id: 'branch',
  kind: 'branch',
  capability: 'create_branch',
  request: BranchRequest,
  result: Branch,
  doubleEachRun: shared => {
    const made = shared(madeBranches)

    return request =>
      Effect.sync(() => {
        const repoBindingId = request.repoBindingId ?? 'repo'

        return {
          repoBindingId,
          branch: request.branch,
          revision: `${request.branch}-head`,
          created: made(repoBindingId, request.branch)
        }
      })
  }
})

export const WriteBackStep = defineStep({
  id: 'writeBack',
  kind: 'write_back',
  capability: 'write_back',
  request: WriteBackRequest,
  result: Schema.Void,
  double: () => Effect.void
})

export const ArtifactStep = defineStep({
  id: 'artifact',
  kind: 'artifact',
  capability: undefined,
  request: ArtifactRequest,
  result: ArtifactResult,
  double: request => Effect.succeed({ artifactId: request.title })
})

/** The Run Files a test Run kept, by Step name, so its file room counts them. */
export const keptFiles = () => new Set<string>()

export const FileStep = defineStep({
  id: 'file',
  kind: 'file',
  capability: undefined,
  request: FileRequest,
  result: RunFile,
  doubleEachRun: shared => {
    const kept = shared(keptFiles)

    return (_request, step) =>
      Effect.sync(() => {
        kept.add(step)

        return { id: `file-${step}` }
      })
  }
})

export const PageSectionsStep = defineStep({
  id: 'pageSections',
  kind: 'page_sections',
  capability: undefined,
  request: PageSectionsRequest,
  result: PageSections,
  doubleEachRun: shared => {
    const pages = shared(testPages)

    return ({ file: { id } }) =>
      Effect.sync(() => {
        const page = pages.get(id)

        return page === undefined ? { page: false } : { page: true, ids: [...page.ids], changed: [...page.changed] }
      })
  }
})

export const NoteStep = defineStep({
  id: 'note',
  kind: 'note',
  capability: undefined,
  request: NoteRequest,
  result: Schema.Void,
  double: () => Effect.void
})

export const CommentStep = defineStep({
  id: 'comment',
  kind: 'comment',
  capability: 'post_comment',
  request: CommentRequest,
  result: Schema.Void,
  double: () => Effect.void
})

export const CreateTasksStep = defineStep({
  id: 'createTasks',
  kind: 'create_tasks',
  capability: 'create_tasks',
  request: CreateTasksRequest,
  result: CreateTasksResult,
  double: request =>
    Effect.succeed({ tasks: request.tickets.map(ticket => ({ key: ticket.key, taskId: `task-${ticket.key}` })) })
})

export const AlertTaskStep = defineStep({
  id: 'alertTask',
  kind: 'create_tasks',
  capability: 'create_tasks',
  request: AlertTaskRequest,
  result: AlertTaskResult,
  double: () => Effect.succeed({ taskId: 'task-alert', created: true })
})

export const FollowUpStep = defineStep({
  id: 'followUp',
  kind: 'create_tasks',
  capability: 'create_tasks',
  request: FollowUpRequest,
  result: FollowUpResult,
  refuseName: followUpStepNameRefusal,
  doubleEachRun: () => {
    const filed = new Map<string, number>()

    return request =>
      Effect.sync(() => {
        const identity = encodeJsonStringSync([request.kind, ...(request.subject ?? [])])
        const number = filed.get(identity) ?? filed.size + 1
        filed.set(identity, number)

        return { taskId: `task-follow-up-${number}`, taskKey: `TEST-${number}`, created: true, added: 0 }
      })
  }
})

export const SplitOffStep = defineStep({
  id: 'splitOff',
  kind: 'create_tasks',
  capability: 'create_tasks',
  request: SplitOffRequest,
  result: SplitOffResult,
  refuseName: followUpStepNameRefusal,
  doubleEachRun: () => {
    const filed = new Map<string, number>()

    return request =>
      Effect.sync(() => {
        const criteria = [...new Set(request.criteria.map(criterion => criterion.trim()))]
        const identity = encodeJsonStringSync(criteria.toSorted())
        const number = filed.get(identity) ?? filed.size + 1
        filed.set(identity, number)

        return {
          taskId: `task-split-${number}`,
          taskKey: `TEST-SPLIT-${number}`,
          created: true,
          pickup: true,
          criteria,
          dropped: []
        }
      })
  }
})

export const IntegrationBranchStep = defineStep({
  id: 'integrationBranch',
  kind: 'branch',
  capability: 'create_branch',
  request: IntegrationBranchRequest,
  result: IntegrationBranch,
  doubleEachRun: shared => {
    const made = shared(madeBranches)

    return request =>
      Effect.sync(() => {
        const repoBindingId = request.repoBindingId ?? 'repo'
        const branch = request.base === true ? 'base' : 'kitman/run/integration'

        return { repoBindingId, branch, revision: 'integration-head', created: made(repoBindingId, branch) }
      })
  }
})

export const DeliveryBaseStep = defineStep({
  id: 'deliveryBase',
  kind: 'integration_branch',
  capability: 'change_request',
  request: Schema.Struct({}),
  result: IntegrationBranch,
  doubleEachRun: shared => {
    const made = shared(madeBranches)

    return () =>
      Effect.sync(() => ({
        repoBindingId: 'repo',
        branch: 'base',
        revision: 'integration-head',
        created: made('repo', 'base')
      }))
  }
})

export const MergeChangeRequestStep = defineStep({
  id: 'mergeChangeRequest',
  kind: 'merge_change_request',
  capability: 'merge_change_request',
  request: MergeChangeRequestRequest,
  result: MergeResult,
  double: request => Effect.succeed({ status: 'merged', revision: `merged-${request.changeRequestId}` })
})

export const BranchPipelineStep = defineStep({
  id: 'branchPipeline',
  kind: 'branch_pipeline',
  capability: 'read_change_request',
  request: BranchPipelineRequest,
  result: BranchPipeline,
  double: () => Effect.succeed({ head: 'branch-head', status: 'none' as const, jobs: [] })
})

export const MergeQueueStep = defineStep({
  id: 'mergeQueue',
  kind: 'merge_queue',
  capability: 'read_change_request',
  request: MergeQueueRequest,
  result: MergeQueue,
  double: () => Effect.succeed({ available: false, queued: false })
})

export const EnqueueChangeRequestStep = defineStep({
  id: 'enqueueChangeRequest',
  kind: 'enqueue_change_request',
  capability: 'merge_change_request',
  request: EnqueueChangeRequestRequest,
  result: Enqueued,
  double: () => Effect.succeed({ status: 'queued' as const })
})

export const DequeueChangeRequestStep = defineStep({
  id: 'dequeueChangeRequest',
  kind: 'dequeue_change_request',
  capability: 'merge_change_request',
  request: DequeueChangeRequestRequest,
  result: Dequeued,
  double: () => Effect.succeed({ status: 'dequeued' as const })
})

export const ApproveChangeRequestStep = defineStep({
  id: 'approveChangeRequest',
  kind: 'approve_change_request',
  capability: 'approve_change_request',
  request: ApproveChangeRequestRequest,
  result: ApproveChangeRequestResult,
  double: request => Effect.succeed({ approved: true, reviewId: `review-${request.changeRequestId}` })
})

export const CloseChangeRequestStep = defineStep({
  id: 'closeChangeRequest',
  kind: 'close_change_request',
  capability: 'merge_change_request',
  request: CloseChangeRequestRequest,
  result: CloseChangeRequestResult,
  double: () => Effect.succeed({ closed: true })
})

export const DiscardBranchStep = defineStep({
  id: 'discardBranch',
  kind: 'discard_branch',
  capability: 'change_request',
  request: DiscardBranchRequest,
  result: DiscardBranchResult,
  double: () => Effect.succeed({ deleted: true })
})

export const DeleteBranchStep = defineStep({
  id: 'deleteBranch',
  kind: 'delete_branch',
  capability: 'create_branch',
  request: DeleteBranchRequest,
  result: DeleteBranchResult,
  double: () => Effect.succeed({ deleted: true })
})

export const RerunPipelineStep = defineStep({
  id: 'rerunPipeline',
  kind: 'rerun_pipeline',
  capability: 'merge_change_request',
  request: RerunPipelineRequest,
  result: RerunPipelineResult,
  double: () => Effect.succeed({ head: 'head', pipelines: 1 })
})

export const ReportPipelineStep = defineStep({
  id: 'reportPipeline',
  kind: 'report_pipeline',
  capability: 'verify',
  request: ReportPipelineRequest,
  result: ReportPipelineResult,
  double: () => Effect.succeed({ head: 'head', status: 'success' as const })
})

export const ReleaseStep = defineStep({
  id: 'release',
  kind: 'release',
  capability: 'publish_release',
  request: ReleaseRequest,
  result: ReleaseResult,
  double: request =>
    Effect.succeed({
      tag: request.tag,
      revision: request.revision ?? 'base-head',
      url: `test://releases/${request.tag}`
    })
})

export const RecordReleaseStep = defineStep({
  id: 'recordRelease',
  kind: 'record_release',
  capability: 'publish_release',
  request: RecordReleaseRequest,
  result: RecordReleaseResult,
  double: request => Effect.succeed({ tag: request.tag, revision: request.revision })
})

export const PrepareCommandReleaseStep = defineStep({
  id: 'prepareCommandRelease',
  kind: 'prepare_command_release',
  capability: 'publish_release',
  request: PrepareCommandReleaseRequest,
  result: PrepareCommandReleaseResult,
  double: () => Effect.succeed({ status: 'none' as const })
})

export const VerifyCommandReleaseStep = defineStep({
  id: 'verifyCommandRelease',
  kind: 'verify_command_release',
  capability: 'publish_release',
  request: VerifyCommandReleaseRequest,
  result: CommandReleaseVerificationResult,
  double: request => Effect.succeed({ status: 'published' as const, tag: request.tag, revision: request.revision })
})

export const TranscriptsStep = defineStep({
  id: 'transcripts',
  kind: 'transcripts',
  capability: 'read_transcripts',
  request: TranscriptsRequest,
  result: TranscriptsResult,
  double: () => Effect.succeed({ runs: [] })
})

export const RunTelemetryStep = defineStep({
  id: 'runTelemetry',
  kind: 'run_telemetry',
  capability: 'read_transcripts',
  request: RunTelemetryRequest,
  result: RunTelemetryResult,
  double: () => Effect.succeed({ runs: [] })
})

export const ComparisonTasksStep = defineStep({
  id: 'comparisonTasks',
  kind: 'comparison_tasks',
  capability: 'read_transcripts',
  request: ComparisonTasksRequest,
  result: ComparisonTasksResult,
  double: () => Effect.succeed({ tasks: [] })
})

export const ProposeStep = defineStep({
  id: 'propose',
  kind: 'propose',
  capability: 'propose',
  request: ProposeRequest,
  result: ProposeResult,
  double: (request, step) => Effect.succeed({ kind: request.kind, id: `${request.kind}-${step}` })
})

export const ProjectActivityStep = defineStep({
  id: 'projectActivity',
  kind: 'project_activity',
  capability: 'read_mission',
  request: ProjectActivityRequest,
  result: ProjectActivityResult,
  fit: read => fitActivity(newestFirst(read)),
  double: request =>
    Effect.succeed({ mission: { id: request.missionId, name: request.missionId }, runs: [], taskChanges: [] })
})

export const PipelineStatusStep = defineStep({
  id: 'pipelineStatus',
  kind: 'pipeline_status',
  capability: 'read_change_request',
  request: PipelineStatusRequest,
  result: PipelineStatus,
  double: () =>
    Effect.succeed({
      head: 'head',
      status: 'success' as const,
      source: 'forge' as const,
      jobs: [],
      sourceBranch: 'change',
      targetBranch: 'main'
    })
})

export const ReviewThreadsStep = defineStep({
  id: 'reviewThreads',
  kind: 'review_threads',
  capability: 'read_change_request',
  request: ChangeRequestReadRequest,
  result: ReviewThreads,
  double: () => Effect.succeed({ threads: [] })
})

export const OpenChangeRequestsStep = defineStep({
  id: 'openChangeRequests',
  kind: 'open_change_requests',
  capability: 'read_change_request',
  request: OpenChangeRequestsRequest,
  result: OpenChangeRequests,
  double: () => Effect.succeed({ changeRequests: [] })
})

export const OwnChangeRequestsStep = defineStep({
  id: 'ownChangeRequests',
  kind: 'own_change_requests',
  capability: 'read_change_request',
  request: Schema.Struct({}),
  result: OwnChangeRequests,
  double: () => Effect.succeed({ changeRequests: [] })
})

export const DraftUpdateStep = defineStep({
  id: 'draftUpdate',
  kind: 'draft_update',
  capability: 'draft_update',
  request: DraftUpdateRequest,
  result: DraftUpdateResult,
  double: (_request, step) => Effect.succeed({ id: `draft-${step}` })
})

export const RecordMeasureStep = defineStep({
  id: 'recordMeasure',
  kind: 'record_measure',
  capability: 'record_measure',
  request: RecordMeasureRequest,
  result: RecordMeasureResult,
  double: request => {
    const at = request.at ?? '1970-01-01T00:00:00.000Z'

    return Effect.succeed({ at, recordedAt: at })
  }
})

export const CallableLoopsStep = defineStep({
  id: 'callableLoops',
  kind: 'callable_loops',
  capability: 'call',
  request: CallableLoopsRequest,
  result: CallableLoops,
  double: () => Effect.succeed({ loops: [] })
})

/** What each Deploy Target of a test Run runs. */
const deployedTargets = () => new Map<string, DeployTargetRunning>()

export const RecordDeployStep = defineStep({
  id: 'recordDeploy',
  kind: 'record_deploy',
  capability: 'publish_release',
  request: RecordDeployRequest,
  result: RecordDeployResult,
  doubleEachRun: shared => {
    const running = shared(deployedTargets)
    let deploys = 0

    return request =>
      Effect.sync(() => {
        deploys += 1
        const deployedAt = DateTime.formatIso(DateTime.makeUnsafe(Date.UTC(2026, 0, 1, 0, deploys)))
        const revision = request.revision === undefined ? undefined : { revision: request.revision }

        if (runsDeployedTag(request.status))
          running.set(request.target, { tag: request.tag, ...revision, since: deployedAt })

        return {
          id: `deploy-${deploys}`,
          target: request.target,
          tag: request.tag,
          ...revision,
          status: request.status,
          deployedAt
        }
      })
  }
})

export const DeployTargetStep = defineStep({
  id: 'deployTarget',
  kind: 'deploy_target',
  capability: undefined,
  request: DeployTargetRequest,
  result: DeployTargetResult,
  doubleEachRun: shared => {
    const running = shared(deployedTargets)
    const order = shared(deployTargetOrder)

    return request =>
      Effect.sync(() => {
        const runs = running.get(request.target)

        return {
          target: request.target,
          ...(runs === undefined ? undefined : { running: runs }),
          ...(order.length === 0 ? undefined : { order: [...order] })
        }
      })
  }
})

export const MergedChangeRequestStep = defineStep({
  id: 'mergedChangeRequest',
  kind: 'merged_change_request',
  capability: 'read_change_request',
  request: MergedChangeRequestRequest,
  result: MergedChangeRequest,
  double: request =>
    Effect.succeed({
      id: request.changeRequestId,
      reference: '!1',
      title: 'Change',
      url: 'test://change-requests/1',
      mergeRevision: `merged-${request.changeRequestId}`,
      status: 'merged' as const,
      targetBranch: 'main',
      tasks: [],
      releases: [],
      later: []
    })
})

export const RecordRevertStep = defineStep({
  id: 'recordRevert',
  kind: 'record_revert',
  capability: 'write_back',
  request: RecordRevertRequest,
  result: RecordedRevert,
  double: request =>
    Effect.succeed({ revertedAt: '2026-01-01T00:00:00.000Z', revision: `merged-${request.revertedBy}`, tasks: [] })
})

export const ClaimOffersStep = defineStep({
  id: 'claimOffers',
  kind: 'claim_offers',
  capability: 'claim',
  request: ClaimOffersRequest,
  result: ClaimOffers,
  double: () => Effect.succeed({ waiting: [] })
})

export const LiveBranchesStep = defineStep({
  id: 'liveBranches',
  kind: 'live_branches',
  capability: 'read_change_request',
  request: LiveBranchesRequest,
  result: LiveBranches,
  double: () => Effect.succeed({ branches: [] })
})

/** A place among a Workspace's recorded Events; 0 is before the first. */
const EventSequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** An Event a Loop read, after its Workspace's Events before it in `sequence`. */
export const RecordedEvent = Schema.Struct({
  sequence: EventSequence,
  id: Schema.String,
  type: Schema.String,
  occurredAt: Schema.String,
  correlation: Schema.Record(Schema.String, Schema.Json),
  data: Schema.Record(Schema.String, Schema.Json)
})

export type RecordedEvent = typeof RecordedEvent.Type

/** Which Events a read narrows to, by the correlation keys they name. */
export const EventCorrelation = Schema.Struct({
  missionId: Schema.optionalKey(Schema.String),
  visionId: Schema.optionalKey(Schema.String),
  parentRunId: Schema.optionalKey(Schema.String),
  startedByRunId: Schema.optionalKey(Schema.String),
  runId: Schema.optionalKey(Schema.String)
})

export const ReadEventsRequest = Schema.Struct({
  types: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
  correlate: Schema.optionalKey(EventCorrelation),
  after: EventSequence,
  max: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  /** The last Event a read on with a batch cut short takes in, as that batch gave it. */
  through: Schema.optionalKey(EventSequence),
  /** An ISO time: a read with `wait` that finds nothing waits until it for the next matching Event. */
  until: Schema.optionalKey(
    // The parser Kitman converts it with, so a deadline accepted here is never read as none.
    Schema.String.check(Schema.makeFilter((until: string) => Option.isSome(DateTime.make(until)) || 'an ISO time'))
  ),
  wait: Schema.optionalKey(Schema.Boolean),
  /** The batch says `steered` while a steer waits for the Run's next agent Step; with `wait`, a steer also ends the wait. */
  steered: Schema.optionalKey(Schema.Boolean)
})

export const EventBatch = Schema.Struct({
  events: Schema.Array(RecordedEvent),
  cursor: EventSequence,
  /** Nothing was recorded after the cursor, and a wait now watches for the next matching Event. */
  waiting: Schema.optionalKey(Schema.Literal(true)),
  /** The batch stopped where one more Event would not fit one journal entry: more follow the cursor. */
  more: Schema.optionalKey(Schema.Literal(true)),
  /** With `more`, the last Event the batch takes in, so reading on adds none recorded since it began. */
  through: Schema.optionalKey(EventSequence),
  /** Asked for with `steered`: a steer waits for the Run's next agent Step. */
  steered: Schema.optionalKey(Schema.Literal(true))
})

export type EventBatch = typeof EventBatch.Type

/** The journal name of the wait a `nextEvents` Step registers when it finds nothing to read. */
export const nextEventsDeferredName = (step: string) => `next_events/${step}`

/**
 * `nextEvents`' read; `testLoop` reads its scripted `recordedEvents` and the `run.settled` of the test Run's Child
 * Runs, which settle as scripted on each read, as Kitman reads recorded Events: matching, after the cursor, in sequence
 * order, at most `max`. With none, a read of `question.settled` waits for the next open decision's unanswered rule due
 * by its `until`.
 */
export const ReadEventsStep = defineStep({
  id: 'nextEvents',
  kind: 'next_events',
  capability: undefined,
  request: ReadEventsRequest,
  result: EventBatch,
  doubleEachRun: shared => request =>
    Effect.gen(function* () {
      const test = shared(testRunEvents)

      const read = Effect.map(Clock.currentTimeMillis, now => {
        settleScriptedChildren(test)
        settleScriptedQuestions(test, now)

        return test.recorded
          .filter(
            event =>
              request.types.includes(event.type) &&
              event.sequence > request.after &&
              event.sequence <= (request.through ?? Number.POSITIVE_INFINITY) &&
              Object.entries(request.correlate ?? {}).every(([key, value]) => event.correlation[key] === value)
          )
          .toSorted((a, b) => a.sequence - b.sequence)
          .slice(0, request.max)
      })

      const until = request.until === undefined ? Number.POSITIVE_INFINITY : Date.parse(request.until)
      let matching = yield* read

      while (matching.length === 0 && request.wait === true && request.types.includes(questionSettledEvent)) {
        const due = nextDecisionDue(test)

        if (due === undefined || due > until) break
        yield* Effect.sleep(due - (yield* Clock.currentTimeMillis))
        matching = yield* read
      }

      return { events: matching, cursor: matching.at(-1)?.sequence ?? request.after }
    })
})

/** A Mission as a PM Loop reads it, for the Run's Delivery Owner. */
export const PmMission = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  status: Schema.String,
  visionId: Schema.optionalKey(Schema.String),
  leadId: Schema.optionalKey(Schema.String),
  targetDate: Schema.optionalKey(Schema.String),
  gateTaskId: Schema.optionalKey(Schema.String),
  gateReady: Schema.Boolean,
  /** The Child Run of the PM driving the Mission now. */
  pmChildRunId: Schema.optionalKey(Schema.String),
  /** The Proposal the Mission was made from. */
  proposalId: Schema.optionalKey(Schema.String),
  /** The revision of that Proposal a person accepted. */
  proposalRevision: Schema.optionalKey(Schema.Int),
  /** The latest top-level Plan Run any PM Run started for the Mission, also before it changed Vision, with purpose `pm:plan`. */
  planRunId: Schema.optionalKey(Schema.String)
})

export type PmMission = typeof PmMission.Type

export const ListMissionsRequest = Schema.Union([
  Schema.Struct({ visionId: Schema.String }),
  Schema.Struct({ missionId: Schema.String })
])

export type ListMissionsRequest = typeof ListMissionsRequest.Type

export const MissionsSnapshot = Schema.Struct({
  missions: Schema.Array(PmMission),
  /** The Workspace's Event sequence as the snapshot was read: `nextEvents` after it misses no later change. */
  cursor: EventSequence
})

export type MissionsSnapshot = typeof MissionsSnapshot.Type

export const ListMissionsStep = defineStep({
  id: 'listMissions',
  kind: 'list_missions',
  capability: undefined,
  request: ListMissionsRequest,
  result: MissionsSnapshot,
  double: () => Effect.succeed({ missions: [], cursor: 0 })
})

export const MissionWithPermissions = Schema.Struct({
  ...PmMission.fields,
  /** The Mission's own branch its Tasks merge into, when it has one. */
  targetBranch: Schema.optionalKey(Schema.String),
  /** Its done Tasks over all of them, canceled and duplicate ones left out. */
  progress: Schema.optionalKey(Schema.Struct({ completed: Schema.Int, total: Schema.Int })),
  /** When Release runs for its work, as the Mission's or else the Workspace's setting says. */
  releaseTrigger: Schema.optionalKey(ReleaseTrigger),
  /**
   * Once every Task is done, the repositories the Run's Delivery Owner may see where its Tasks' work merged into its own
   * branch, directly or through a Milestone's, each with when Release runs there, as those Tasks' Team's setting adds,
   * what already delivers that branch there, a Land Run of it that has not settled, and the open ChangeRequest from it.
   */
  branchRepositories: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        repoBindingId: Schema.String,
        releaseTrigger: Schema.optionalKey(ReleaseTrigger),
        openDelivery: Schema.optionalKey(Schema.String),
        changeRequestId: Schema.optionalKey(Schema.String)
      })
    )
  ),
  /** How far its live delivery grant lets its PM deliver; left out when none is live, and by a Control Plane before it. */
  deliveryGrant: Schema.optionalKey(
    Schema.Struct({
      ceiling: Schema.Literals(['merge', 'tag', 'deploy']),
      /** The Deploy Targets it covers; empty unless `ceiling` is `deploy`. */
      deployTargets: Schema.Array(Schema.String)
    })
  ),
  /**
   * The Deploy Targets, in order, of each repository of its work the Run's Delivery Owner may see; left out by a Control
   * Plane before this field.
   */
  repositoryDeployTargets: Schema.optionalKey(
    Schema.Array(Schema.Struct({ repoBindingId: Schema.String, deployTargets: Schema.Array(Schema.String) }))
  ),
  may: Schema.Struct({ updateTargetDate: Schema.Boolean, moveGateToPickup: Schema.Boolean })
})

export type MissionWithPermissions = typeof MissionWithPermissions.Type

export const GetMissionStep = defineStep({
  id: 'getMission',
  kind: 'get_mission',
  capability: undefined,
  request: Schema.Struct({ missionId: Schema.String }),
  result: MissionWithPermissions,
  double: request =>
    Effect.succeed({
      id: request.missionId,
      name: request.missionId,
      status: 'active',
      gateReady: false,
      may: { updateTargetDate: false, moveGateToPickup: false }
    })
})

export const RecoverRunRequest = Schema.Struct({
  missionId: Schema.String,
  runId: Schema.String,
  reason: Schema.String.check(Schema.isMinLength(1))
})

/**
 * `recovered`: driven again from its last checkpoint; `not_idle`: something occupied it since its report;
 * `already_recovered`: its own record holds a recovery a Run made with this reason, so nothing was done.
 */
export const RunRecoveryOutcome = Schema.Literals(['recovered', 'not_idle', 'already_recovered'])

export const RecoverRunResult = Schema.Struct({ outcome: RunRecoveryOutcome })

export const RecoverRunStep = defineStep({
  id: 'recoverRun',
  kind: 'recover_run',
  capability: undefined,
  request: RecoverRunRequest,
  result: RecoverRunResult,
  double: () => Effect.succeed({ outcome: 'recovered' as const })
})

export const MissionPmRequest = Schema.Struct({ missionId: Schema.String, childRunId: Schema.String })

export const MissionPmClaimed = Schema.TaggedStruct('Claimed', {})

export const MissionPmHeldBy = Schema.TaggedStruct('HeldBy', { runId: Schema.String })

export const MissionPmClaim = Schema.Union([MissionPmClaimed, MissionPmHeldBy])

export type MissionPmClaim = typeof MissionPmClaim.Type

export const ClaimMissionPmStep = defineStep({
  id: 'claimMissionPm',
  kind: 'claim_mission_pm',
  capability: undefined,
  request: MissionPmRequest,
  result: MissionPmClaim,
  double: () => Effect.succeed(MissionPmClaimed.make({}))
})

export const MissionPmRelease = Schema.Struct({ released: Schema.Boolean })

export const ReleaseMissionPmStep = defineStep({
  id: 'releaseMissionPm',
  kind: 'release_mission_pm',
  capability: undefined,
  request: MissionPmRequest,
  result: MissionPmRelease,
  double: () => Effect.succeed({ released: true })
})

export const RetryRunRequest = Schema.Struct({
  runId: Schema.String,
  /** Why, as the Run page shows it: "Retried by <Run>: <reason>". */
  reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  /** The failed attempt it retries; refused once the Run is on another attempt or no longer failed. */
  attempt: Schema.optionalKey(Schema.Int)
})

/** The retried Run and the attempt the retry started. */
export const RetriedRun = Schema.Struct({ runId: Schema.String, attempt: Schema.Int })

export type RetriedRun = typeof RetriedRun.Type

export const RetryRunStep = defineStep({
  id: 'retryRun',
  kind: 'retry_run',
  capability: undefined,
  request: RetryRunRequest,
  result: RetriedRun,
  double: request => Effect.succeed({ runId: request.runId, attempt: (request.attempt ?? 1) + 1 })
})

export const PmRunOfRequest = Schema.Struct({ runId: Schema.String, missionId: Schema.String })

export const PmRunOf = Schema.Struct({ pm: Schema.Boolean })

export type PmRunOf = typeof PmRunOf.Type

export const PmRunOfStep = defineStep({
  id: 'pmRunOf',
  kind: 'pm_run_of',
  capability: undefined,
  request: PmRunOfRequest,
  result: PmRunOf,
  double: () => Effect.succeed({ pm: false })
})

export {
  MissionPrecedentPart,
  MissionPrecedentParts,
  PmAnswerKind,
  PmAnswerKinds,
  PmQuestionKind,
  PmQuestionKinds,
  Precedent
}

/** Why the PM decided as it did on a work Run's Question, as the Run page shows it. */
const PmDecisionReason = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))

export const PmAnswerRequest = Schema.Struct({
  questionId: Schema.String,
  answer: Schema.String.check(Schema.isMinLength(1)),
  reason: PmDecisionReason,
  kind: PmAnswerKind,
  precedent: Precedent
})

export const HandOnRequest = Schema.Struct({
  questionId: Schema.String,
  kind: PmQuestionKind,
  recommendation: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  reason: PmDecisionReason
})

export const PassTurnRequest = Schema.Struct({ questionId: Schema.String, reason: PmDecisionReason })

/** The Question the PM decided on its turn. */
export const PmTurnDecided = Schema.Struct({ questionId: Schema.String })

export type PmTurnDecided = typeof PmTurnDecided.Type

export const PmAnswerStep = defineStep({
  id: 'pmAnswer',
  kind: 'pm_answer',
  capability: undefined,
  request: PmAnswerRequest,
  result: PmTurnDecided,
  double: request => Effect.succeed({ questionId: request.questionId })
})

export const HandOnStep = defineStep({
  id: 'handOn',
  kind: 'hand_on',
  capability: undefined,
  request: HandOnRequest,
  result: PmTurnDecided,
  double: request => Effect.succeed({ questionId: request.questionId })
})

export const PassTurnStep = defineStep({
  id: 'passTurn',
  kind: 'pass_turn',
  capability: undefined,
  request: PassTurnRequest,
  result: PmTurnDecided,
  double: request => Effect.succeed({ questionId: request.questionId })
})

/** The settings that hold for the work of one Team a Run delivers. */
export const DeliverySettings = Schema.Struct({
  /** Left out when Kitman could not tell which Team the work is of. */
  delivery: Schema.optionalKey(DeliveryMode),
  releaseTrigger: ResolvedReleaseTrigger,
  /** The repository of a Release Set the work ships in. */
  repository: Schema.optionalKey(Schema.String)
})

export type DeliverySettings = typeof DeliverySettings.Type

/** What a person lets the Mission's PM deliver without asking. */
export const DeliveryGrant = Schema.Struct({
  id: Schema.String,
  /** Each includes those before it. */
  ceiling: Schema.Literals(['merge', 'tag', 'deploy']),
  /** The Deploy Targets it covers; empty unless `ceiling` is `deploy`. */
  deployTargets: Schema.Array(Schema.String),
  /** The id of the person who gave it. */
  grantedBy: Schema.String,
  /** When it ends, as an ISO timestamp; left out when it does not expire. */
  expiresAt: Schema.optionalKey(Schema.String)
})

export type DeliveryGrant = typeof DeliveryGrant.Type

/** What the Mission's PM decides a work Run's Question from. */
export const PmQuestionGrounds = Schema.Struct({
  question: Schema.Struct({
    id: Schema.String,
    prompt: Schema.String,
    /** The answers that pick an option: its id for a Question in the decision schema. */
    options: Schema.optionalKey(Schema.Array(Schema.String)),
    /** What each option id of a Question in the decision schema stands for. */
    optionDetails: Schema.optionalKey(
      Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String, consequence: Schema.String }))
    ),
    /** The JSON Schema a structured answer is checked against. */
    answerSchema: Schema.optionalKey(Schema.Json),
    /** The recommended answer, one of `options` when it picks one. */
    recommended: Schema.optionalKey(Schema.String),
    recommendationReason: Schema.optionalKey(Schema.String),
    /** The typed blocks shown beside it. */
    blocks: Schema.optionalKey(Schema.Array(Schema.Json)),
    /** What people and the asker wrote on it so far, oldest first; left out before anyone has. */
    conversation: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          by: Schema.Literals(['person', 'asker']),
          words: Schema.String,
          /** The option the message drafted; its id answers the Question. */
          drafted: Schema.optionalKey(DraftedAnswer)
        })
      )
    )
  }),
  run: Schema.Struct({
    id: Schema.String,
    loop: Schema.String,
    /** It deploys an earlier tag on purpose, as its Input's `rollback` says. */
    rollback: Schema.optionalKey(Schema.Literal(true)),
    /** Its Steps so far, oldest first, each by its latest attempt. */
    steps: Schema.Array(
      Schema.Struct({ name: Schema.String, status: Schema.String, failure: Schema.optionalKey(Schema.String) })
    )
  }),
  task: Schema.optionalKey(
    Schema.Struct({
      id: Schema.String,
      key: Schema.String,
      title: Schema.String,
      promise: Schema.optionalKey(Schema.String),
      description: Schema.optionalKey(Schema.String),
      acceptanceCriteria: Schema.Array(Schema.String)
    })
  ),
  /** The ChangeRequest the asking Run works on, as its Input names it. */
  changeRequest: Schema.optionalKey(
    Schema.Struct({
      id: Schema.String,
      sourceBranch: Schema.String,
      targetBranch: Schema.String,
      defaultBranch: Schema.String
    })
  ),
  mission: Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    problem: Schema.optionalKey(Schema.String),
    promise: Schema.optionalKey(Schema.String),
    scope: Schema.optionalKey(
      Schema.Struct({
        in: Schema.Array(Schema.String),
        out: Schema.Array(Schema.String)
      })
    ),
    releaseTrigger: Schema.optionalKey(ReleaseTrigger),
    /** The integration branch its Tasks merge into; left out when they merge into the default branch. */
    targetBranch: Schema.optionalKey(Schema.String)
  }),
  /** Active Decisions on the Mission visible to the PM Run's Delivery Owner. */
  decisions: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        title: Schema.String,
        decision: Schema.String,
        kind: Schema.optionalKey(Schema.String)
      })
    )
  ),
  /** The Vision the Mission serves, when a Vision PM decides the Question or it is visible. */
  vision: Schema.optionalKey(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      description: Schema.optionalKey(Schema.String)
    })
  ),
  /** Active Decisions on the Vision visible to the PM Run's Delivery Owner. */
  visionDecisions: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        title: Schema.String,
        decision: Schema.String,
        kind: Schema.optionalKey(Schema.String)
      })
    )
  ),
  /** Prior PM hand-ons on this Question, oldest first, carrying each PM's recommendation and reason. */
  handedOn: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        level: PmLevel,
        kind: PmQuestionKind,
        recommendation: Schema.String,
        reason: Schema.String
      })
    )
  ),
  /** Accepted Taste Memories visible to the PM Run's Delivery Owner. */
  tasteMemories: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        content: Schema.String,
        scopeType: Schema.String,
        scopeId: Schema.String
      })
    )
  ),
  /** Declared Surface guides from the base-branch Repository Profile of repositories the Mission works in. */
  guides: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        repoBindingId: Schema.String,
        surface: Schema.String,
        path: Schema.String
      })
    )
  ),
  /** One entry for each Team whose work the Run delivers, as set now; a Control Plane before this field leaves it out. */
  deliverySettings: Schema.optionalKey(Schema.Array(DeliverySettings)),
  /** The Mission's delivery grant that holds now; left out when it has none, and by a Control Plane before this field. */
  deliveryGrant: Schema.optionalKey(DeliveryGrant)
})

export type PmQuestionGrounds = typeof PmQuestionGrounds.Type

export const PmQuestionGroundsStep = defineStep({
  id: 'pmQuestionGrounds',
  kind: 'pm_question_grounds',
  capability: undefined,
  request: Schema.Struct({ questionId: Schema.String }),
  result: PmQuestionGrounds,
  double: request =>
    Effect.succeed({
      question: { id: request.questionId, prompt: request.questionId },
      run: { id: 'run', loop: 'build', steps: [] },
      mission: { id: 'mission', name: 'mission' }
    })
})

export { MissionScope, RecordedWriteBack, WriteBackItem }

/** What the owning PM writes back a person's Decision from. */
export const DecisionWriteBackGrounds = Schema.Struct({
  decision: Schema.Struct({
    id: Schema.String,
    scopeType: Schema.Literals(['mission', 'vision']),
    scopeId: Schema.String,
    title: Schema.String,
    decision: Schema.String,
    rationale: Schema.String,
    choice: Schema.optionalKey(DecisionChoice),
    kind: Schema.optionalKey(DecisionKind),
    questionId: Schema.optionalKey(Schema.String),
    noPm: Schema.Boolean
  }),
  question: Schema.optionalKey(
    Schema.Struct({
      id: Schema.String,
      prompt: Schema.String,
      options: Schema.optionalKey(Schema.Array(Schema.String)),
      optionDetails: Schema.optionalKey(
        Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String, consequence: Schema.String }))
      ),
      blocks: Schema.optionalKey(Schema.Array(Schema.Json))
    })
  ),
  conversation: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        by: Schema.Literals(['person', 'asker']),
        words: Schema.String,
        drafted: Schema.optionalKey(DraftedAnswer)
      })
    )
  ),
  mission: Schema.optionalKey(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      problem: Schema.optionalKey(Schema.String),
      promise: Schema.optionalKey(Schema.String),
      scope: Schema.optionalKey(MissionScope),
      tasks: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          key: Schema.String,
          title: Schema.String,
          description: Schema.optionalKey(Schema.String),
          promise: Schema.optionalKey(Schema.String),
          acceptanceCriteria: Schema.Array(Schema.String),
          outOfScope: Schema.Array(Schema.String),
          domain: Schema.optionalKey(WorkDomain),
          stateCategory: Schema.String,
          stateName: Schema.String
        })
      )
    })
  ),
  vision: Schema.optionalKey(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      description: Schema.optionalKey(Schema.String)
    })
  ),
  tasteMemories: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      content: Schema.String,
      scopeType: Schema.String,
      scopeId: Schema.String,
      scopeLabel: Schema.String
    })
  )
})

export type DecisionWriteBackGrounds = typeof DecisionWriteBackGrounds.Type

export const DecisionWriteBackGroundsStep = defineStep({
  id: 'decisionWriteBackGrounds',
  kind: 'decision_write_back_grounds',
  capability: undefined,
  request: Schema.Struct({ decisionId: Schema.String }),
  result: DecisionWriteBackGrounds,
  double: request =>
    Effect.succeed({
      decision: {
        id: request.decisionId,
        scopeType: 'mission' as const,
        scopeId: 'mission',
        title: request.decisionId,
        decision: request.decisionId,
        rationale: 'Answered by a person.',
        noPm: false
      },
      tasteMemories: []
    })
})

export const ApplyDecisionWriteBacksRequest = Schema.Struct({
  decisionId: Schema.String,
  items: Schema.Array(WriteBackItem),
  reason: Schema.optionalKey(Schema.String)
})

export type ApplyDecisionWriteBacksRequest = typeof ApplyDecisionWriteBacksRequest.Type

export const ApplyDecisionWriteBacksStep = defineStep({
  id: 'applyDecisionWriteBacks',
  kind: 'apply_decision_write_backs',
  capability: undefined,
  request: ApplyDecisionWriteBacksRequest,
  result: Schema.Array(RecordedWriteBack),
  double: request =>
    Effect.succeed(
      request.items.map(item => ({
        kind: item.kind,
        status: 'applied' as const,
        ids: [],
        at: '2026-12-31T00:00:00.000Z'
      }))
    )
})

export const StartGateRequest = Schema.Struct({ missionId: Schema.String })

/** `Started`: the gate moved to its Team's pickup state; `Left`: it was past Backlog and Triage already. */
export const GateStarted = Schema.TaggedStruct('Started', {
  taskId: Schema.String,
  /** The state it left; missing from a server before facts. */
  fromStateId: Schema.optionalKey(Schema.String),
  stateId: Schema.String
})

export const GateLeft = Schema.TaggedStruct('Left', { taskId: Schema.String, stateCategory: Schema.String })

export const GateStart = Schema.Union([GateStarted, GateLeft])

export type GateStart = typeof GateStart.Type

export const StartGateStep = defineStep({
  id: 'startGate',
  kind: 'start_gate',
  capability: undefined,
  request: StartGateRequest,
  result: GateStart,
  double: request => Effect.succeed(GateStarted.make({ taskId: `gate:${request.missionId}`, stateId: 'pickup' }))
})

/** `activated`: it moved from planned to active now; false when it was active already. */
export const MissionActivation = Schema.Struct({ missionId: Schema.String, activated: Schema.Boolean })

export type MissionActivation = typeof MissionActivation.Type

export const ActivateMissionStep = defineStep({
  id: 'activateMission',
  kind: 'activate_mission',
  capability: undefined,
  request: Schema.Struct({ missionId: Schema.String }),
  result: MissionActivation,
  double: request => Effect.succeed({ missionId: request.missionId, activated: true })
})

/** A Task of the Mission to park in Backlog. */
export const ParkTaskRequest = Schema.Struct({
  taskId: Schema.String,
  missionId: Schema.String,
  /** Why it is parked, posted on its thread. */
  note: Schema.optionalKey(Schema.String)
})

/** The Task moved, and the state it is in now. */
export const TaskParked = Schema.Struct({
  taskId: Schema.String,
  /** The state it left; missing from a server before facts. */
  fromStateId: Schema.optionalKey(Schema.String),
  stateId: Schema.String
})

export type TaskParked = typeof TaskParked.Type

export const ParkTaskStep = defineStep({
  id: 'parkTask',
  kind: 'park_task',
  capability: undefined,
  request: ParkTaskRequest,
  result: TaskParked,
  double: request => Effect.succeed({ taskId: request.taskId, stateId: 'backlog' })
})

/** The Mission whose unblocked Backlog Tasks to release. */
export const ReleaseBacklogRequest = Schema.Struct({ missionId: Schema.String })

/** The Tasks released, each with the pickup state it is in now. */
export const BacklogReleased = Schema.Struct({
  released: Schema.Array(TaskParked),
  /** When to release again with no Event, while Tasks nothing blocks wait for room on the Runners. */
  againAt: Schema.optionalKey(Schema.String)
})

export type BacklogReleased = typeof BacklogReleased.Type

export const ReleaseBacklogStep = defineStep({
  id: 'releaseBacklog',
  kind: 'release_backlog',
  capability: undefined,
  request: ReleaseBacklogRequest,
  result: BacklogReleased,
  double: () => Effect.succeed({ released: [] })
})

export const MissionCatchUpRequest = Schema.Struct({ missionId: Schema.String })

/** A Run of the Mission that is failed now, its Task's latest, with what its `run.failed` carried. */
export const CaughtUpFailure = Schema.Struct({
  runId: Schema.String,
  loop: Schema.String,
  taskId: Schema.optionalKey(Schema.String),
  purpose: Schema.optionalKey(Schema.String),
  changeRequestId: Schema.optionalKey(Schema.String),
  attempt: Schema.Int,
  step: Schema.optionalKey(Schema.String),
  stepKind: Schema.String,
  errorClass: Schema.String,
  retriedByRunId: Schema.optionalKey(Schema.String),
  failedChildRunId: Schema.optionalKey(Schema.String),
  failedChildErrorClass: Schema.optionalKey(Schema.String),
  failureSummary: Schema.optionalKey(Schema.String),
  /** The cause on its Runner's own host that failed it, such as `disk_full`, with that Runner. */
  hostCause: Schema.optionalKey(Schema.String),
  runnerId: Schema.optionalKey(Schema.String),
  runnerName: Schema.optionalKey(Schema.String),
  /** Someone who may read the PM's Run may not read this one, so the PM names it nowhere. */
  restricted: Schema.optionalKey(Schema.Literal(true)),
  occurredAt: Schema.String
})

export type CaughtUpFailure = typeof CaughtUpFailure.Type

/** An open Question in a Run of the Mission, with what its `run.question_asked` carried. */
export const CaughtUpQuestion = Schema.Struct({
  runId: Schema.String,
  questionId: Schema.String,
  humanOnly: Schema.Boolean,
  occurredAt: Schema.String,
  /** The asking Run's Loop. */
  loop: Schema.optionalKey(Schema.String),
  /** The Step that asked it, as its `run.question_asked` names it. */
  name: Schema.optionalKey(Schema.String),
  /** Whether the PM has the first turn on it now. */
  pmTurnOpen: Schema.optionalKey(Schema.Boolean)
})

export type CaughtUpQuestion = typeof CaughtUpQuestion.Type

export const MissionCatchUp = Schema.Struct({
  failedRuns: Schema.Array(CaughtUpFailure),
  openQuestions: Schema.Array(CaughtUpQuestion),
  /** How many older ones it leaves out; left out when it has them all. */
  omitted: Schema.optionalKey(Schema.Struct({ failedRuns: Schema.Int, openQuestions: Schema.Int }))
})

export type MissionCatchUp = typeof MissionCatchUp.Type

export const MissionCatchUpStep = defineStep({
  id: 'missionCatchUp',
  kind: 'mission_catch_up',
  capability: undefined,
  request: MissionCatchUpRequest,
  result: MissionCatchUp,
  fit: fitCatchUp,
  double: () => Effect.succeed({ failedRuns: [], openQuestions: [] })
})

export const FailureStandingRequest = Schema.Struct({
  runId: Schema.String,
  /** Left out for a Release, whose `release.finished` names none. */
  attempt: Schema.optionalKey(Schema.Int),
  /** When that attempt failed, as its `run.failed` or `release.finished` says. */
  failedAt: Schema.String,
  missionId: Schema.String,
  /** The Step the calling Run asks about it under: once it has asked, the failure stays needed, so the answer is carried out. */
  askedAs: Schema.optionalKey(Schema.String),
  /** The `action` Steps the calling Run journals once it dealt with it: once it took one, also on the Loop version before, the failure stays needed, so a replay contradicts none. */
  actedAs: Schema.optionalKey(Schema.Array(Schema.String))
})

/**
 * Why a failure needs nothing of the PM: its Task is Done, or canceled; a later Run took its work on; or it failed
 * before the calling Run moved to the Loop version it runs.
 */
export const FailureSettled = Schema.Literals(['task_done', 'task_canceled', 'superseded', 'before_version'])

export const FailureStanding = Schema.Struct({
  needed: Schema.Boolean,
  why: Schema.optionalKey(FailureSettled),
  /** The later Run that took its work on, when `why` is `superseded`. */
  byRunId: Schema.optionalKey(Schema.String),
  /** The later Release that contains the failed Release's merge revision and deployed to the same target. */
  deployedBy: Schema.optionalKey(DeployedByRelease)
})

export type FailureStanding = typeof FailureStanding.Type

export const FailureStandingStep = defineStep({
  id: 'failureStanding',
  kind: 'failure_standing',
  capability: undefined,
  request: FailureStandingRequest,
  result: FailureStanding,
  double: () => Effect.succeed({ needed: true })
})

/** How many more Run Files the Run may keep under its limit; files refused or rejected leave room. */
export const RunFileRoom = Schema.Struct({ files: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) })

export type RunFileRoom = typeof RunFileRoom.Type

const defaultRunFileLimit = 200

export const RunFileRoomStep = defineStep({
  id: 'runFileRoom',
  kind: 'run_file_room',
  capability: undefined,
  request: Schema.Struct({}),
  result: RunFileRoom,
  doubleEachRun: shared => {
    const kept = shared(keptFiles)

    return () => Effect.sync(() => ({ files: Math.max(0, defaultRunFileLimit - kept.size) }))
  }
})

export const TaskCriteriaStep = defineStep({
  id: 'taskCriteria',
  kind: 'task_criteria',
  capability: undefined,
  request: Schema.Struct({}),
  result: TaskCriteria,
  double: () => Effect.succeed({})
})

export const TaskSplitStep = defineStep({
  id: 'taskSplit',
  kind: 'task_split',
  capability: undefined,
  request: Schema.Struct({}),
  result: TaskSplit,
  double: () => Effect.succeed({})
})

/** Whether a PM drives the Run's work now. */
export const PmStanding = Schema.Struct({ driven: Schema.Boolean })

export type PmStanding = typeof PmStanding.Type

export const PmStandingStep = defineStep({
  id: 'pmStanding',
  kind: 'pm_standing',
  capability: undefined,
  request: Schema.Struct({}),
  result: PmStanding,
  double: () => Effect.succeed({ driven: false })
})

export const BlockersInBaseStep = defineStep({
  id: 'blockersInBase',
  kind: 'blockers_in_base',
  capability: undefined,
  request: BlockersInBaseRequest,
  result: BlockersInBase,
  double: () => Effect.succeed({ status: 'none' as const })
})

/**
 * Searches for ranked references similar to a source or text under the Run's actor.
 * Uses `@kitman/core`'s `SimilarInput` and `SimilarResult` directly so later kinds and filters flow through unchanged.
 */
export const SimilarStep = defineStep({
  id: 'similar',
  kind: 'similar',
  capability: undefined,
  request: SimilarInput,
  result: SimilarResult,
  double: request =>
    Effect.succeed({
      items: [],
      mode: 'lexical_only' as const,
      lexicalReason: 'no_embedder' as const,
      pageInfo: {
        limit: request.limit ?? SimilarDefaultLimit,
        hasNextPage: false as const
      }
    })
})

/**
 * Resolves fates (`dismissed`, `fixed`, `open`, `unknown`, `not-found`) for `review_finding` references returned
 * by a `similar` step of the same Run. Refuses any reference not returned by a `similar` step of this Run.
 */
export const FindingFatesStep = defineStep({
  id: 'findingFates',
  kind: 'finding_fates',
  capability: undefined,
  request: FindingFatesRequest,
  result: FindingFatesResult,
  double: request =>
    Effect.succeed({
      fates: request.refs.map(ref => ({ ref, fate: 'unknown' as const }))
    })
})

/**
 * Records judged `relation_suggestions` (`source: 'run'`, `run_id`, `step`) for candidate Tasks returned by a
 * `similar` step of the same Run. Refuses any candidate not returned by a `similar` step of this Run.
 */
export const SuggestRelationsStep = defineStep({
  id: 'suggestRelations',
  kind: 'suggest_relations',
  capability: undefined,
  request: SuggestRelationsRequest,
  result: SuggestRelationsResult,
  double: request =>
    Effect.succeed({
      suggestions: request.suggestions.map(entry => ({
        candidateTaskId: entry.candidateTaskId,
        verdict: entry.verdict,
        reason: entry.reason,
        state: 'open' as const
      }))
    })
})

/** Every Step Kitman performs for a Loop; a Runner and `testLoop` provide each one's service. */
export const hostSteps = [
  ChangeRequestStep,
  ChangeRequestBetweenStep,
  BranchStep,
  WriteBackStep,
  ArtifactStep,
  FileStep,
  PageSectionsStep,
  NoteStep,
  CommentStep,
  CreateTasksStep,
  AlertTaskStep,
  FollowUpStep,
  SplitOffStep,
  IntegrationBranchStep,
  DeliveryBaseStep,
  MergeChangeRequestStep,
  BranchPipelineStep,
  MergeQueueStep,
  EnqueueChangeRequestStep,
  DequeueChangeRequestStep,
  ApproveChangeRequestStep,
  CloseChangeRequestStep,
  DiscardBranchStep,
  DeleteBranchStep,
  RerunPipelineStep,
  ReportPipelineStep,
  ReleaseStep,
  RecordReleaseStep,
  PrepareCommandReleaseStep,
  VerifyCommandReleaseStep,
  TranscriptsStep,
  RunTelemetryStep,
  ComparisonTasksStep,
  ProposeStep,
  ProjectActivityStep,
  PipelineStatusStep,
  ReviewThreadsStep,
  OpenChangeRequestsStep,
  OwnChangeRequestsStep,
  DraftUpdateStep,
  RecordMeasureStep,
  CallableLoopsStep,
  RecordDeployStep,
  DeployTargetStep,
  MergedChangeRequestStep,
  LiveBranchesStep,
  ClaimOffersStep,
  RecordRevertStep,
  TaskCriteriaStep,
  RunFileRoomStep,
  TaskSplitStep,
  PmStandingStep,
  BlockersInBaseStep,
  SimilarStep,
  FindingFatesStep,
  SuggestRelationsStep,
  ProposalStep,
  ReadEventsStep,
  ListMissionsStep,
  GetMissionStep,
  MissionStandingStep,
  MissionWorkStep,
  MoveTargetDateStep,
  RecoverRunStep,
  ClaimMissionPmStep,
  ReleaseMissionPmStep,
  RetryRunStep,
  PmRunOfStep,
  PmAnswerStep,
  HandOnStep,
  PassTurnStep,
  PmQuestionGroundsStep,
  DecisionWriteBackGroundsStep,
  ApplyDecisionWriteBacksStep,
  MissionCatchUpStep,
  FailureStandingStep,
  ProposalGroundsStep,
  ProposeMissionStep,
  ReviseMissionProposalStep,
  WithdrawMissionProposalStep,
  ProposalCommentsStep,
  ReplyToProposalStep,
  RecordProposalRoundStep,
  PmConversationGroundsStep,
  StartGateStep,
  ActivateMissionStep,
  ParkTaskStep,
  DiagnosisGroundsStep,
  NarrowTaskStep,
  StopIdleRunStep,
  LandingGroundsStep,
  ProposeLessonStep,
  FileKitmanBugStep,
  SendKitmanBugStep,
  ConfirmKitmanBugStep,
  BlockOnFeedbackStep,
  UnparkTasksStep,
  ReleaseBacklogStep,
  OpenQuestionStep,
  WithdrawStep,
  WithdrawQuestionStep,
  StartChildStep,
  StopChildStep,
  PauseChildStep,
  ResumeChildStep,
  ChildRunsStep,
  StartRunStep,
  RunResultStep,
  RunArtifactStep,
  OpenConversationStep,
  AskerReplyStep,
  AskerWritingStep
] as const

/** Host Steps a lent Step takes for the author, who never calls them by name: `converse` opens its conversation so. */
const takenForAuthors: ReadonlySet<string> = new Set([OpenConversationStep.id, AskerReplyStep.id, AskerWritingStep.id])

/** The host Steps an author calls by name. */
export const authorsHostSteps = hostSteps.filter(step => !takenForAuthors.has(step.id))

export type KitmanHostStep = (typeof hostSteps)[number]

export type HostStepKind = KitmanHostStep['kind']

/**
 * The Run's own ChangeRequest, opened once: a later Step updates it. Given `source`, the open ChangeRequest from
 * `source` into `target` instead, opened when there is none.
 */
export function changeRequest(
  name: string,
  request: typeof BranchChangeRequestRequest.Type
): ReturnType<typeof ChangeRequestBetweenStep.step>
export function changeRequest(
  name: string,
  request: typeof ChangeRequestRequest.Type
): ReturnType<typeof ChangeRequestStep.step>
export function changeRequest(
  name: string,
  request: typeof ChangeRequestRequest.Type | typeof BranchChangeRequestRequest.Type
) {
  return 'source' in request ? ChangeRequestBetweenStep.step(name, request) : ChangeRequestStep.step(name, request)
}

/** Makes `branch` from the head of `from` unless it exists; its head is read when the Step runs. */
export const branch = BranchStep.step

/** Gives the Run's Task a milestone of the Run's. */
export const writeBack = WriteBackStep.step

/**
 * Stores a Run artifact in Kitman, indexed for later Runs' ContextPacks and search; a Step stores one, however often it
 * runs.
 */
export const artifact = ArtifactStep.step

/**
 * Keeps a file on the Run, counted against the Workspace's storage. The file is uploaded once; a replay returns the Run
 * File it kept.
 */
export const file = FileStep.step

/**
 * Reads which sections an HTML Run File of this Run or a Run below it has, and which of them are marked as changed.
 * Fails for another Run's file, or one no longer available.
 */
export const pageSections = PageSectionsStep.step

/** Adds an entry to the thread of the Run's Task. */
export const note = NoteStep.step

/** Posts a comment on a ChangeRequest through Kitman's external-effect ledger; a Step posts once. */
export const comment = CommentStep.step

/**
 * Makes a Task for each plan ticket, once per Step, with the plan ticket as its origin and its blockers as
 * TaskDependencies. A ticket's `evidence` links Run Files of this Run to its Task; one that is another Run's, or no
 * longer available, fails the Step with the code `evidence_unavailable` naming it, and files nothing.
 */
export const createTasks = CreateTasksStep.step

/**
 * Puts the Run on the Bug Task of the alert's fingerprint, made the first time. A repeat while another Run of it is
 * open, or within `windowHours` of its last conclusion, is recorded on the Task as another occurrence and `joined`.
 */
export const alertTask = AlertTaskStep.step

/**
 * Files a Task that follows up the Run's Task, or its nearest ancestor Run's, in its Team's first backlog or unstarted
 * state not marked for pickup, outside Triage and its rules, once per kind and subject while it is open. With
 * `existing: 'add_criteria'` it appends to an open one the criteria it lacks. Fails with the code
 * `follow_up_needs_task`, `follow_up_no_parked_state`, `follow_up_kind_reserved`, `follow_up_kind_invalid` or
 * `follow_up_step_name_invalid`.
 */
export const followUp = FollowUpStep.step

/**
 * Files a split-off Task behind the Run's Task for one entry of the split proposal a person last approved in this Run,
 * with that entry's title and Promise and those of its criteria the Task still lists, blocked by the Run's Task and
 * picked up once it completes. Fails with the code `split_not_approved`, `split_not_eligible`,
 * `split_criteria_unknown`, `split_takes_all`, `split_overlaps`, `split_no_state` or `follow_up_step_name_invalid`.
 */
export const splitOff = SplitOffStep.step

/**
 * The `branch` Step for the Run's integration branch on a repository, made from its base branch the first time. Its
 * head is read when the Step runs, so a later Step with another name sees what was merged since.
 */
export const integrationBranch = IntegrationBranchStep.step

/**
 * Makes the Run's base branch on its repository from the default branch the first time, as a sub-task's Build under
 * epic delivery does before it branches from its epic's branch. Its head is read when the Step runs.
 */
export const deliveryBase = (name: string) => DeliveryBaseStep.step(name, {})

/** Merges a ChangeRequest into its target branch through the external-effect ledger; a Step merges once. */
export const mergeChangeRequest = MergeChangeRequestStep.step

/**
 * Records Kitman's approval of a ChangeRequest's head, as Conductor and readiness wait for. A Run cannot approve work it
 * wrote: that is refused, not failed.
 */
export const approveChangeRequest = (name: string, request: typeof ApproveChangeRequestRequest.Type) =>
  Effect.gen(function* () {
    const referred = {
      ...request,
      ...(request.review === undefined ? undefined : { review: yield* stepName(request.review) }),
      ...(request.carries === undefined ? undefined : { carries: yield* stepName(request.carries) })
    }

    return yield* ApproveChangeRequestStep.step(name, referred)
  })

/**
 * Closes another's open ChangeRequest on the Run's repository, such as one a batch supersedes, after posting `note` on
 * it once. Closing one already closed or merged succeeds with `closed: false`.
 */
export const closeChangeRequest = CloseChangeRequestStep.step

/**
 * Drops the change the Run pushed: deletes the Run's own branch, and tells its Delivery Owner `reason` in place of the
 * notice that the Run finished. Refused while a ChangeRequest from that branch is open.
 */
export const discardBranch = DiscardBranchStep.step

/** Deletes a comparison (`compare/...`) or descendant (`kitman/run/<childRunId>`) branch when no open ChangeRequest uses it. */
export const deleteBranch = DeleteBranchStep.step

/**
 * Waits for the ChangeRequest's next pipeline Event after `read`, on any head: a push moves the head, and only the new
 * head's pipeline reports. Events received before the read never settle it. A read with no `readAt` waits on its head.
 */
export const pipelineMoved = (
  name: string,
  changeRequestId: string,
  read: PipelineStatus,
  timeout: Duration.Input = '6 hours'
) =>
  waitFor(name, {
    event: 'change_request.pipeline',
    filter: read.readAt === undefined ? { changeRequestId, head: read.head } : { changeRequestId },
    timeout,
    ...(read.readAt === undefined ? undefined : { since: read.readAt })
  })

/**
 * Runs the failed jobs of the ChangeRequest's head pipeline, or of the newest pipeline of `ref`, again on the forge, as
 * a person would for a flaky job or a failed deploy; with `all`, that pipeline runs again in full. The journal keeps
 * the result, so a replayed Step runs nothing again.
 */
export const rerunPipeline = RerunPipelineStep.step

/**
 * Reports the Run's completed `verify` Step `verification` as the ChangeRequest's pipeline at the commit it checked:
 * one job per check, a failed one with the end of its output as its log. `pipelineStatus` then reads it for that head,
 * and `change_request.pipeline` fires as for a forge's pipeline.
 */
export const reportPipeline = (name: string, request: typeof ReportPipelineRequest.Type) =>
  Effect.flatMap(stepName(request.verification), verification =>
    ReportPipelineStep.step(name, { ...request, verification })
  )

/** Tags and publishes a release on the Run's repository through the external-effect ledger; a Step releases once. */
export const release = ReleaseStep.step

/** Records a tag already on the Run's repository, as one tagged by hand, as a Release, once per Step; it tags nothing. */
export const recordRelease = RecordReleaseStep.step

/** Captures a pre-run forge snapshot and checks that the target tag does not exist before running `commands.release`. */
export const prepareCommandRelease = PrepareCommandReleaseStep.step

/** Verifies forge state after `commands.release` exits or is interrupted, recording verified tags without pushing. */
export const verifyCommandRelease = VerifyCommandReleaseStep.step

/** Reads Transcripts through the Transcript access rule, as the person the Run acts for. */
export const transcripts = TranscriptsStep.step

/** Reads real duration, token totals, refused/requested hosts and lost Environments for the named Runs and their descendants. */
export const runTelemetry = RunTelemetryStep.step

/** Selects newest finished Tasks with a merged ChangeRequest, approved Review and known base revision, spread across repositories. */
export const comparisonTasks = ComparisonTasksStep.step

/** Proposes Memory or a Task; a Step proposes once. */
export const propose = ProposeStep.step

/** Reads a Project's activity since its latest Update, as the person the Run acts for. */
export const projectActivity = ProjectActivityStep.step

/**
 * Has a Runner read a repository's `kitman.config.ts` at the head of `branch` and Kitman record its checks, running
 * none.
 */
const profileRead = (
  name: string,
  { repoBindingId, ...profile }: ProfileLaunch & { readonly repoBindingId?: string }
) =>
  takeStep(name, 'pipeline_status', 'read_change_request', name =>
    Effect.gen(function* () {
      const deferred = profileDeferred(name)

      yield* launch(deferred, (host, token) =>
        host.startVerification({
          step: name,
          profile,
          ...(repoBindingId === undefined ? undefined : { repoBindingId }),
          token
        })
      )

      return yield* DurableDeferred.await(deferred)
    })
  )

/**
 * The pipeline at a ChangeRequest's head, with a log tail per failed job. It is read when the Step runs, so read again
 * under another name after waiting for `change_request.pipeline`. While no Runner has read the repository's
 * `kitman.config.ts` at the target's head, it has one read it there, as `<name>:profile`, and reads again, as
 * `<name>:again`; when the file cannot be read, it gives the first read, and the next `pipelineStatus` tries again.
 */
export const pipelineStatus = (name: string, request: typeof PipelineStatusRequest.Type) =>
  Effect.gen(function* () {
    const read = yield* PipelineStatusStep.step(name, request)

    if (read.profileUnread === undefined || read.targetBranch === undefined) return read

    const recorded = yield* profileRead(`${name}:profile`, {
      branch: read.targetBranch,
      ...(read.repository === undefined ? undefined : { repoBindingId: read.repository })
    }).pipe(
      Effect.as(true),
      Effect.catchTag('StepFailed', () => Effect.succeed(false))
    )

    return recorded ? yield* PipelineStatusStep.step(`${name}:again`, request) : read
  })

/** A ChangeRequest's unresolved review conversations, read when the Step runs. */
export const reviewThreads = ReviewThreadsStep.step

/** The open ChangeRequests on the Run's repository by any of `authors`, read when the Step runs. */
export const openChangeRequests = OpenChangeRequestsStep.step

/**
 * The open ChangeRequests that Runs of this Loop in this Team opened on the Run's repository, newest first, read when
 * the Step runs: a scheduled Loop finds the one its last Run left open.
 */
export const ownChangeRequests = (name: string) => OwnChangeRequestsStep.step(name, {})

/** Drafts a Mission Update for the person the Run acts for; a Run drafts once. Nothing a Loop calls posts one. */
export const draftUpdate = DraftUpdateStep.step

/**
 * Records a value of a Vision's measure, once per Step, as the Run's agent for the person it acts for, who must be able
 * to see the Vision. A newest value that differs from the one before it records `vision.measure_moved`.
 */
export const recordMeasure = RecordMeasureStep.step

/** The Loops this Run may call with `call(name, { id }, input)`, in its Team or in `request.taskId`'s. */
export const callableLoops = (name: string, request: CallableLoopsRequest = {}) => CallableLoopsStep.step(name, request)

/**
 * Records a deploy to a Deploy Target of the Run's repository, once per Step, with `deploy.finished`; it deploys
 * nothing itself. `failed` and `rollback_failed` leave what the target runs unchanged.
 */
export const recordDeploy = RecordDeployStep.step

/** What a Deploy Target of the Run's repository runs. */
export const deployTarget = DeployTargetStep.step

/**
 * A ChangeRequest of the Run's Team and repository as Kitman recorded it, read when the Step runs: whether and where it
 * merged, the Tasks it delivers, the Releases that contain it, and the ChangeRequests merged into its branch after it.
 */
export const mergedChangeRequest = MergedChangeRequestStep.step

/**
 * Records that the Run's own merged ChangeRequest `revertedBy` took the merged ChangeRequest `changeRequestId`'s change
 * back out of its branch: Releases and Task deliveries show it reverted, and each Task it delivers moves back to its
 * Team's first started state, with a note on why and for whom. Recorded once; a later Step changes nothing.
 */
export const recordRevert = RecordRevertStep.step

/**
 * The other live branches of the Run's repository, besides the one a merged ChangeRequest merged into and its source,
 * read when the Step runs: the target branch of an open Project or Milestone with Tasks of the Run's Team there, and a
 * branch with a Release cut from it since anything last merged from it into the merged-into branch. By name, each once.
 */
export const liveBranches = LiveBranchesStep.step

/**
 * The head of a branch of the Run's repository and the forge's checks on it, read when the Step runs, for a branch with
 * no ChangeRequest. The Event `branch.pipeline`, with `repository`, `branch`, `head`, `status` and `passed`, says that a
 * pipeline on such a branch ended.
 */
export const branchPipeline = BranchPipelineStep.step

/**
 * Whether the ChangeRequest's target branch lands through its forge's own merge queue, GitHub's or a GitLab project's
 * merge trains, whether the ChangeRequest is in it, and whether it is a draft, read when the Step runs. For one GitHub's
 * queue took out, `removed` says why, when and which checks failed there, and with `logs` what they printed and which of
 * them fail on what was ahead too. `unmergeable` says that GitHub already knows a
 * queued one conflicts, and `ahead` what is ahead of it.
 */
export const mergeQueue = MergeQueueStep.step

/**
 * Puts the ChangeRequest in its forge's merge queue at `head`, which then tests and lands it. It lands or leaves the
 * queue later: `change_request.closed` says it merged, and `change_request.dequeued` that GitHub took it out and why.
 * GitLab sends no such Event, so read `mergeQueue` again on its next pipeline or mergeability.
 */
export const enqueueChangeRequest = EnqueueChangeRequestStep.step

/**
 * Takes the ChangeRequest out of its forge's merge queue, such as to push to its branch, which GitHub refuses while it is
 * queued. GitHub gives the removal the reason it gives a person's, so only this Step's answer tells the two apart. It
 * fails where the forge cannot do it, as GitLab.
 */
export const dequeueChangeRequest = DequeueChangeRequestStep.step

/**
 * The Runs waiting for a resource this Run holds, oldest first, each with the ChangeRequest it claims for and the `offer`
 * its claim made, read when the Step runs. A Run a person's hold keeps waiting, and one of a private Team this Run is not
 * in, is left out. Refused for a resource the Run does not hold.
 */
export const claimOffers = ClaimOffersStep.step

/** The Run's Task's acceptance criteria, read when the Step runs, so they show edits a person made since the Run started. */
export const taskCriteria = (name: string) => TaskCriteriaStep.step(name, {})

/** How many more Run Files the Run may keep, read when the Step runs under its lease; a replay returns the number it read. */
export const runFileRoom = (name: string) => RunFileRoomStep.step(name, {})

/** Reads what splits did to the Run's Task's acceptance criteria now, with any a person approved since the Run started. */
export const taskSplit = (name: string) => TaskSplitStep.step(name, {})

/**
 * Whether a PM drives the Mission of the Run's Task, or of the nearest Run above it that has one, read when the Step
 * runs: a person can turn a PM on, pause it or end it while the Run goes on. A driving PM follows up on a Run that ends
 * partial or failed; with none, only a person does.
 */
export const pmStanding = (name: string) => PmStandingStep.step(name, {})

/**
 * Reads whether the Run's base branch, or its integration branch for a `ticket`, has the change of each blocker of the
 * Task that another plan's integration branch took. A blocker the Run was started over is left out.
 */
export const blockersInBase = BlockersInBaseStep.step

/**
 * Finds ranked references similar to a source or text under the Run's actor, journaled under `(Run, name)`.
 * Returns the `similar()` page with no similarity scores or distances.
 */
export const similar = SimilarStep.step

/**
 * Resolves fates for `review_finding` references returned by a `similar` step of the same Run,
 * journaled under `(Run, name)`.
 */
export const findingFates = FindingFatesStep.step

/**
 * Records judged `relation_suggestions` (`source: 'run'`, `run_id`, `step`) for candidate Tasks returned by a
 * `similar` step of the same Run, journaled under `(Run, name)`.
 */
export const suggestRelations = SuggestRelationsStep.step

/**
 * The Missions of a Vision, or the one Mission, that the Run's Delivery Owner may see, read when the Step runs, with
 * the `cursor` to read every later change after with `nextEvents`.
 */
export const listMissions = (name: string, scope: ListMissionsRequest) => ListMissionsStep.step(name, scope)

/** A Mission the Run's Delivery Owner may see, and what they may do to it, read when the Step runs. */
export const getMission = (name: string, missionId: string) => GetMissionStep.step(name, { missionId })

/**
 * Makes `childRunId` the Run driving the Mission when none does or the one that did has settled; `HeldBy` names the
 * one that still does. Only the Mission's current PM Run may: any other Run's Step fails with code `not_the_pm`.
 * A `childRunId` that is not the calling Run's Child Run fails with `not_found`, and a settled one with `child_run_settled`.
 */
export const claimMissionPm = (name: string, missionId: string, childRunId: string) =>
  ClaimMissionPmStep.step(name, { missionId, childRunId })

/**
 * Recovers a Run of the Mission Kitman reported idle, as `runs.recover` does, with `reason` on its record. Only the
 * Mission's driving Child Run may: any other Run's Step fails with code `not_the_pm`. A Run whose record already holds
 * a Run's recovery with this `reason` is left as it is and answers `already_recovered`.
 */
export const recoverRun = (name: string, request: typeof RecoverRunRequest.Type) => RecoverRunStep.step(name, request)

/**
 * Retries a failed or stopped Run its Delivery Owner may see, resuming it from its checkpoints as runs.resume does. Its
 * new attempt records the calling Run as the one that retried it, with `reason`; it keeps its purpose. Journaled by
 * `name`, so a replay retries nothing twice. A Run in another Workspace or a Team its Delivery Owner cannot see fails
 * with `not_found`, and one that is neither failed nor stopped with `run_not_resumable`. With `attempt`, it retries only
 * that failed attempt: a Run since retried, or no longer failed, fails with `run_not_resumable`.
 */
export const retryRun = (name: string, runId: string, reason: string, options?: { readonly attempt?: number }) =>
  RetryRunStep.step(name, {
    runId,
    reason,
    ...(options?.attempt === undefined ? undefined : { attempt: options.attempt })
  })

/**
 * Whether `runId` is a PM Run of the Mission or of its Vision, any that ever drove it, or a Child Run of one: `{ pm }`.
 */
export const pmRunOf = (name: string, runId: string, missionId: string) => PmRunOfStep.step(name, { runId, missionId })

/**
 * The Mission's PM answers a work Run's Question on its turn, with its reason, kind (`routine` or `taste`), and
 * checked precedent; only the Mission's current PM Run or pm-mission Child Run may. Fails with `not_the_pm` from any
 * other Run, `HumanOnly` for a human-only Question, `pm_turn_not_open` once its turn ended, `question_not_open` once
 * the Question settled, or a `pm_answer_*` rule code when its kind or precedent is refused.
 */
export const pmAnswer = (
  name: string,
  questionId: string,
  answer: string,
  reason: string,
  kind: PmAnswerKind,
  precedent: Precedent
) => PmAnswerStep.step(name, { questionId, answer, reason, kind, precedent })

/**
 * The Mission's PM hands a work Run's Question on to a person, the first who can see its Run of the Mission's lead and
 * the Vision's owner, else that Run's Delivery Owner, with its kind, recommendation and reason, ending its turn and
 * telling them. The same authority and refusals as `pmAnswer`.
 */
export const handOn = (
  name: string,
  questionId: string,
  handOff: { readonly kind: typeof HandOnRequest.Type.kind; readonly recommendation: string; readonly reason: string }
) => HandOnStep.step(name, { questionId, ...handOff })

/**
 * The Mission's PM ends its turn on a work Run's Question with no decision: whoever it would have gone to with no PM is
 * told. The same authority and refusals as `pmAnswer`.
 */
export const passTurn = (name: string, questionId: string, reason: string) =>
  PassTurnStep.step(name, { questionId, reason })

/**
 * What the Mission's PM decides a work Run's Question from: the Question, its asking Run's Steps and Task, and the
 * Mission's Promise. The same authority as `pmAnswer`; a Question it may not decide fails with `not_the_pm`.
 */
export const pmQuestionGrounds = (name: string, questionId: string) => PmQuestionGroundsStep.step(name, { questionId })

/** Reads a person's Decision, its Question, conversation, Mission Tasks, Vision, and visible accepted Taste Memories. */
export const decisionWriteBackGrounds = (name: string, decisionId: string) =>
  DecisionWriteBackGroundsStep.step(name, { decisionId })

/** Applies the owning PM's write-backs for a person's Decision, recording applied and refused entries on it. */
export const applyDecisionWriteBacks = (name: string, request: ApplyDecisionWriteBacksRequest) =>
  ApplyDecisionWriteBacksStep.step(name, request)

/**
 * What of the Mission waits on its PM: each of its Tasks' latest Run that is failed, and each open Question in a Run
 * of one of its Tasks, the Delivery Owner may see. A Mission it may not see fails with `not_found`.
 */
export const missionCatchUp = (name: string, missionId: string) => MissionCatchUpStep.step(name, { missionId })

/**
 * Whether a failed or partial Run of the Mission still needs its PM, read when the Step runs: always once the calling
 * Run asked about it under `askedAs`, or journaled an `action` named in `actedAs`; otherwise not when its Task is Done
 * or canceled, a later Run of its Loop on its Task, or any on its ChangeRequest, is running or succeeded, or it failed
 * before the calling Run moved to the Loop version it runs. A Mission or a Run the Delivery Owner may not see, or a Run
 * whose Task is in another Mission, fails with `not_found`; once that Task is Done or canceled, the Run is answered as
 * `task_done` or `task_canceled` instead.
 */
export const failureStanding = (name: string, failure: typeof FailureStandingRequest.Type) =>
  FailureStandingStep.step(name, failure)

/**
 * Moves the Mission's ready gate Task from Backlog or Triage to its Team's pickup state as an agent of the Run, so the
 * gate's own check decides: it fails with `gate_not_ready` or `gate_start_not_allowed` unless the gate is ready and the
 * Run's Delivery Owner is the Mission's lead, its Vision's owner or a Workspace admin. A gate past Backlog and Triage is
 * left as it is: `{ _tag: 'Left' }`.
 */
export const startGate = (name: string, missionId: string) => StartGateStep.step(name, { missionId })

/**
 * Sets a planned Mission active as the Run's Delivery Owner, recording its `mission.status_changed`; an active one is
 * left (`activated: false`). It fails with `mission_not_planned` in any other status, `mission_has_no_gate` without a
 * gate Task, and not_found when the Delivery Owner cannot see it.
 */
export const activateMission = (name: string, missionId: string) => ActivateMissionStep.step(name, { missionId })

/**
 * Moves a Task of the Mission to its Team's first Backlog state as an agent of the Run, with the Label
 * "Parked by PM", which Kitman takes off once anyone moves the Task out of Backlog, and `note` on its thread; only the
 * Mission's PM Run or pm-mission Child Run may. Fails with `not_the_pm` from any other Run, `not_found` for a Task outside the
 * Mission or one its Delivery Owner cannot see, `task_closed` for a completed, canceled or duplicate Task, and
 * `no_backlog_state` when its Team has none.
 */
export const parkTask = (name: string, taskId: string, missionId: string, note?: string) =>
  ParkTaskStep.step(name, { taskId, missionId, ...(note === undefined ? undefined : { note }) })

/**
 * Moves the Backlog Tasks of the Mission whose blockers are all completed to their Team's pickup state as an agent of
 * the Run, the most urgent first and as many as the Runners that serve them have slots for, with `againAt`, when to call
 * it again with no Event, while it leaves some for want of room; leaving the gate Task, a Task with an active Decision a person approved scoped to it, and a Task moved
 * back to Backlog from a later state; only the Mission's PM Run or
 * pm-mission Child Run may. Fails with `not_the_pm` from any other Run, and `not_found` for a Mission its Delivery
 * Owner cannot see. A Task whose Team has no pickup state stays where it is.
 */
export const releaseBacklog = (name: string, missionId: string) => ReleaseBacklogStep.step(name, { missionId })

/** Stops `childRunId` driving the Mission, when it does; the same authority as `claimMissionPm`. */
export const releaseMissionPm = (name: string, missionId: string, childRunId: string) =>
  ReleaseMissionPmStep.step(name, { missionId, childRunId })
