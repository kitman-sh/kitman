import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import * as SchemaTransformation from 'effect/SchemaTransformation'
import { Activity } from 'effect/workflow'
import type { LoopCapability } from './define'
import { PlanTicket } from './plan'
import type * as Duration from 'effect/Duration'
import { StepFailed, takeStep, waitFor, type StepKind } from './steps'

/** The Run's ChangeRequest, from its branch to its base branch. */
export const ChangeRequestRequest = Schema.Struct({
  title: Schema.String,
  body: Schema.String,
  /** A RepoBinding: opens from the Run's integration branch on it, into its base branch, instead. */
  integration: Schema.optional(Schema.String)
})

export const ChangeRequestResult = Schema.Struct({ id: Schema.String, number: Schema.String, url: Schema.String })

export type ChangeRequestResult = typeof ChangeRequestResult.Type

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

export const CreateTasksRequest = Schema.Struct({
  tickets: Schema.Array(PlanTicket),
  /** The Project the Tasks land in. */
  projectId: Schema.optionalKey(Schema.String),
  /** The calling Loop builds the Tasks as its own Child Runs, so none is picked up for agents. */
  builds: Schema.optionalKey(Schema.Boolean),
  /** Picks up the Tasks the calling Loop made of these tickets with `builds`, which it will not build after all. */
  releases: Schema.optionalKey(Schema.Boolean),
  /** Plan review passed the tickets, or a person approved them, which each Task made of one records. */
  planReviewed: Schema.optionalKey(Schema.Boolean)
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

/** The Team's default RepoBinding when left out. */
export const IntegrationBranchRequest = Schema.Struct({
  repoBindingId: Schema.optional(Schema.String),
  /** The Run's base branch instead, such as an epic branch, made from the repository's default branch the first time. */
  base: Schema.optional(Schema.Boolean)
})

export const IntegrationBranch = Schema.Struct({
  repoBindingId: Schema.String,
  branch: Schema.String,
  /** The branch head now. */
  revision: Schema.String
})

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
 * Closes an open ChangeRequest on the Run's repository by its number, with one note saying why, while its head is still
 * the `head` the Run checked.
 */
export const CloseChangeRequestRequest = Schema.Struct({
  number: Schema.String,
  head: Schema.String,
  note: Schema.String
})

export const CloseChangeRequestResult = Schema.Struct({
  closed: Schema.Boolean,
  /** The head it has now, when it was left open because that is not the head asked for. */
  head: Schema.optionalKey(Schema.String)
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

/** Tags `revision`, the Run's base branch head when left out, and publishes the release with its notes. */
export const ReleaseRequest = Schema.Struct({
  tag: Schema.String,
  revision: Schema.optional(Schema.String),
  title: Schema.String,
  notes: Schema.String
})

export const ReleaseResult = Schema.Struct({ tag: Schema.String, revision: Schema.String, url: Schema.String })

export type ReleaseResult = typeof ReleaseResult.Type

/** A ChangeRequest in the Run's Team, which need not be the Run's own. */
export const ChangeRequestReadRequest = Schema.Struct({ changeRequestId: Schema.String })

export const PipelineJob = Schema.Struct({
  name: Schema.String,
  status: Schema.Literals(['running', 'success', 'failed', 'skipped']),
  url: Schema.optional(Schema.String),
  /** The redacted end of a failed job's log, at most 4000 characters, where the forge serves job logs. */
  logTail: Schema.optional(Schema.String)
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
   * The approved checks that read the target branch, as a migration history test does: their evidence is never reused,
   * so a `verify` that names them runs them against the target as it is then.
   */
  targetChecks: Schema.optionalKey(Schema.Array(Schema.String)),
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
  /** The forge says the ChangeRequest conflicts with its target; left out while it has not worked that out. */
  conflicts: Schema.optionalKey(Schema.Boolean),
  /** The forge says the branch must take its target in before it can merge, as a semi-linear project does. */
  needsRebase: Schema.optionalKey(Schema.Boolean),
  /**
   * While the pipeline fails, or the forge says the ChangeRequest conflicts or needs rebase: the head of its target
   * branch and the forge's checks on it, none where the forge runs no pipeline. Left out when the forge could not say.
   */
  target: Schema.optionalKey(
    Schema.Struct({ branch: Schema.String, head: Schema.String, jobs: Schema.Array(PipelineJob) })
  )
})

export type PipelineStatus = typeof PipelineStatus.Type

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
  /** Reads only the Runs of this Project's Tasks. */
  projectId: Schema.optionalKey(Schema.String),
  /** A Project the Loop files into, refused before any Run is read when the person it acts for cannot read it. */
  fileIntoProjectId: Schema.optionalKey(Schema.String)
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
    /** The Project the Task is filed into once approved. */
    projectId: Schema.optionalKey(Schema.String),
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

const Health = Schema.Literals(['on_track', 'at_risk', 'off_track'])

export const ProjectActivityRequest = Schema.Struct({ projectId: Schema.String })

/**
 * A Project's Runs and Task changes since its latest Update, as the person the Run acts for may read them: a Run's
 * Transcript entries only where that person may read its repositories.
 */
export const ProjectActivityResult = Schema.Struct({
  project: Schema.Struct({ id: Schema.String, name: Schema.String }),
  /** The latest Update's health; left out while the Project has none. */
  health: Schema.optional(Health),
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
  )
})

export type ProjectActivityResult = typeof ProjectActivityResult.Type

/** A draft Project Update for the person the Run acts for, who reviews and posts it. */
export const DraftUpdateRequest = Schema.Struct({
  projectId: Schema.String,
  health: Health,
  note: Schema.String,
  writtenFrom: Schema.Struct({
    runs: Schema.Int,
    taskChanges: Schema.Int,
    since: Schema.optional(Schema.String)
  })
})

export type DraftUpdateRequest = typeof DraftUpdateRequest.Type

export const DraftUpdateResult = Schema.Struct({ id: Schema.String })

/** Opens or updates the Run's ChangeRequest. */
export class ChangeRequestActivity extends Context.Service<
  ChangeRequestActivity,
  {
    /** A Run has one ChangeRequest: it opens once, and a later Step updates it. */
    readonly run: (
      request: typeof ChangeRequestRequest.Type,
      step: string
    ) => Effect.Effect<ChangeRequestResult, StepFailed>
  }
>()('@kitman-sh/sdk/loop/ChangeRequestActivity') {}

/** Gives the Run's Task a milestone of the Run's. */
export class WriteBackActivity extends Context.Service<
  WriteBackActivity,
  { readonly run: (request: typeof WriteBackRequest.Type, step: string) => Effect.Effect<void, StepFailed> }
>()('@kitman-sh/sdk/loop/WriteBackActivity') {}

/** Stores a Run artifact in Kitman, indexed for later Runs' ContextPacks and search. */
export class ArtifactActivity extends Context.Service<
  ArtifactActivity,
  {
    /** `step` names the Step storing it; a Step stores one artifact, however often it runs. */
    readonly run: (
      request: typeof ArtifactRequest.Type,
      step: string
    ) => Effect.Effect<typeof ArtifactResult.Type, StepFailed>
  }
>()('@kitman-sh/sdk/loop/ArtifactActivity') {}

/** Keeps a file on the Run, counted against the Workspace's storage. */
export class FileActivity extends Context.Service<
  FileActivity,
  { readonly run: (request: typeof FileRequest.Type, step: string) => Effect.Effect<RunFile, StepFailed> }
>()('@kitman-sh/sdk/loop/FileActivity') {}

/** Adds an entry to the thread of the Run's Task. */
export class NoteActivity extends Context.Service<
  NoteActivity,
  { readonly run: (request: typeof NoteRequest.Type, step: string) => Effect.Effect<void, StepFailed> }
>()('@kitman-sh/sdk/loop/NoteActivity') {}

/** Posts a comment on a ChangeRequest through Kitman's external-effect ledger; a Step posts once. */
export class CommentActivity extends Context.Service<
  CommentActivity,
  { readonly run: (request: typeof CommentRequest.Type, step: string) => Effect.Effect<void, StepFailed> }
>()('@kitman-sh/sdk/loop/CommentActivity') {}

/** Makes a Task for each plan ticket, with the plan ticket as its origin and its blockers as TaskDependencies. */
export class CreateTasksActivity extends Context.Service<
  CreateTasksActivity,
  {
    /** A Step makes each ticket's Task once. */
    readonly run: (
      request: typeof CreateTasksRequest.Type,
      step: string
    ) => Effect.Effect<typeof CreateTasksResult.Type, StepFailed>
  }
>()('@kitman-sh/sdk/loop/CreateTasksActivity') {}

/** Finds or makes an alert's Bug Task, puts the Run on it, and folds a repeat into earlier work. */
export class AlertTaskActivity extends Context.Service<
  AlertTaskActivity,
  {
    readonly run: (request: typeof AlertTaskRequest.Type, step: string) => Effect.Effect<AlertTaskResult, StepFailed>
  }
>()('@kitman-sh/sdk/loop/AlertTaskActivity') {}

/** The Run's integration branch on a repository, made from its base branch the first time. */
export class IntegrationBranchActivity extends Context.Service<
  IntegrationBranchActivity,
  {
    readonly run: (
      request: typeof IntegrationBranchRequest.Type,
      step: string
    ) => Effect.Effect<IntegrationBranch, StepFailed>
  }
>()('@kitman-sh/sdk/loop/IntegrationBranchActivity') {}

/** Merges a ChangeRequest into its target branch through the external-effect ledger; a Step merges once. */
export class MergeChangeRequestActivity extends Context.Service<
  MergeChangeRequestActivity,
  {
    readonly run: (
      request: typeof MergeChangeRequestRequest.Type,
      step: string
    ) => Effect.Effect<MergeResult, StepFailed>
    readonly close: (
      request: typeof CloseChangeRequestRequest.Type,
      step: string
    ) => Effect.Effect<typeof CloseChangeRequestResult.Type, StepFailed>
    readonly rerun: (
      request: typeof RerunPipelineRequest.Type,
      step: string
    ) => Effect.Effect<typeof RerunPipelineResult.Type, StepFailed>
    readonly report: (
      request: typeof ReportPipelineRequest.Type,
      step: string
    ) => Effect.Effect<ReportPipelineResult, StepFailed>
    readonly approve: (
      request: typeof ApproveChangeRequestRequest.Type,
      step: string
    ) => Effect.Effect<typeof ApproveChangeRequestResult.Type, StepFailed>
  }
>()('@kitman-sh/sdk/loop/MergeChangeRequestActivity') {}

/** Tags and publishes a release on the Run's repository through the external-effect ledger; a Step releases once. */
export class ReleaseActivity extends Context.Service<
  ReleaseActivity,
  { readonly run: (request: typeof ReleaseRequest.Type, step: string) => Effect.Effect<ReleaseResult, StepFailed> }
>()('@kitman-sh/sdk/loop/ReleaseActivity') {}

/** Reads Transcripts through the Transcript access rule, as the person the Run acts for. */
export class TranscriptsActivity extends Context.Service<
  TranscriptsActivity,
  {
    readonly run: (
      request: typeof TranscriptsRequest.Type,
      step: string
    ) => Effect.Effect<TranscriptsResult, StepFailed>
  }
>()('@kitman-sh/sdk/loop/TranscriptsActivity') {}

/** Proposes Memory or a Task; a Step proposes once. */
export class ProposeActivity extends Context.Service<
  ProposeActivity,
  { readonly run: (request: ProposeRequest, step: string) => Effect.Effect<typeof ProposeResult.Type, StepFailed> }
>()('@kitman-sh/sdk/loop/ProposeActivity') {}

/** Reads a Project's activity since its latest Update, as the person the Run acts for. */
export class ProjectActivityActivity extends Context.Service<
  ProjectActivityActivity,
  {
    readonly run: (
      request: typeof ProjectActivityRequest.Type,
      step: string
    ) => Effect.Effect<ProjectActivityResult, StepFailed>
  }
>()('@kitman-sh/sdk/loop/ProjectActivityActivity') {}

/** Drafts a Project Update for the person the Run acts for; a Run drafts once. Nothing a Loop calls posts one. */
export class DraftUpdateActivity extends Context.Service<
  DraftUpdateActivity,
  {
    readonly run: (
      request: DraftUpdateRequest,
      step: string
    ) => Effect.Effect<typeof DraftUpdateResult.Type, StepFailed>
  }
>()('@kitman-sh/sdk/loop/DraftUpdateActivity') {}

/** Reads what a ChangeRequest's Events point at, from its forge. */
export class ChangeRequestReadActivity extends Context.Service<
  ChangeRequestReadActivity,
  {
    readonly pipeline: (
      request: typeof ChangeRequestReadRequest.Type,
      step: string
    ) => Effect.Effect<PipelineStatus, StepFailed>
    readonly reviewThreads: (
      request: typeof ChangeRequestReadRequest.Type,
      step: string
    ) => Effect.Effect<ReviewThreads, StepFailed>
    readonly opened: (
      request: typeof OpenChangeRequestsRequest.Type,
      step: string
    ) => Effect.Effect<OpenChangeRequests, StepFailed>
    readonly own: (step: string) => Effect.Effect<OwnChangeRequests, StepFailed>
  }
>()('@kitman-sh/sdk/loop/ChangeRequestReadActivity') {}

const hostActivity = <Success extends Schema.Top, R>(
  name: string,
  kind: StepKind,
  capability: LoopCapability | undefined,
  success: Success,
  execute: Effect.Effect<Success['Type'], StepFailed, R>
) => takeStep(name, kind, capability, Activity.make({ name: `${kind}/${name}`, success, error: StepFailed, execute }))

export const changeRequest = (name: string, request: typeof ChangeRequestRequest.Type) =>
  hostActivity(
    name,
    'change_request',
    'change_request',
    ChangeRequestResult,
    Effect.gen(function* () {
      return yield* (yield* ChangeRequestActivity).run(request, name)
    })
  )

export const writeBack = (name: string, request: typeof WriteBackRequest.Type) =>
  hostActivity(
    name,
    'write_back',
    'write_back',
    Schema.Void,
    Effect.gen(function* () {
      return yield* (yield* WriteBackActivity).run(request, name)
    })
  )

export const artifact = (name: string, request: typeof ArtifactRequest.Type) =>
  hostActivity(
    name,
    'artifact',
    undefined,
    ArtifactResult,
    Effect.gen(function* () {
      return yield* (yield* ArtifactActivity).run(request, name)
    })
  )

/** The file is uploaded once; a replay returns the Run File it kept. */
export const file = (name: string, request: typeof FileRequest.Type) =>
  hostActivity(
    name,
    'file',
    undefined,
    RunFile,
    Effect.gen(function* () {
      return yield* (yield* FileActivity).run(request, name)
    })
  )

export const note = (name: string, request: typeof NoteRequest.Type) =>
  hostActivity(
    name,
    'note',
    undefined,
    Schema.Void,
    Effect.gen(function* () {
      return yield* (yield* NoteActivity).run(request, name)
    })
  )

export const comment = (name: string, request: typeof CommentRequest.Type) =>
  hostActivity(
    name,
    'comment',
    'post_comment',
    Schema.Void,
    Effect.gen(function* () {
      return yield* (yield* CommentActivity).run(request, name)
    })
  )

export const createTasks = (name: string, request: typeof CreateTasksRequest.Type) =>
  hostActivity(
    name,
    'create_tasks',
    'create_tasks',
    CreateTasksResult,
    Effect.gen(function* () {
      return yield* (yield* CreateTasksActivity).run(request, name)
    })
  )

/**
 * Puts the Run on the Bug Task of the alert's fingerprint, made the first time. A repeat while another Run of it is
 * open, or within `windowHours` of its last conclusion, is recorded on the Task as another occurrence and `joined`.
 */
export const alertTask = (name: string, request: typeof AlertTaskRequest.Type) =>
  hostActivity(
    name,
    'create_tasks',
    'create_tasks',
    AlertTaskResult,
    Effect.gen(function* () {
      return yield* (yield* AlertTaskActivity).run(request, name)
    })
  )

/** Its head is read when the Step runs, so a later Step with another name sees what was merged since. */
export const integrationBranch = (name: string, request: typeof IntegrationBranchRequest.Type) =>
  hostActivity(
    name,
    'integration_branch',
    'merge_change_request',
    IntegrationBranch,
    Effect.gen(function* () {
      return yield* (yield* IntegrationBranchActivity).run(request, name)
    })
  )

/**
 * Makes the Run's base branch on its repository from the default branch the first time, as a sub-task's Build under
 * epic delivery does before it branches from its epic's branch. Its head is read when the Step runs.
 */
export const deliveryBase = (name: string) =>
  hostActivity(
    name,
    'integration_branch',
    'change_request',
    IntegrationBranch,
    Effect.gen(function* () {
      return yield* (yield* IntegrationBranchActivity).run({ base: true }, name)
    })
  )

export const mergeChangeRequest = (name: string, request: typeof MergeChangeRequestRequest.Type) =>
  hostActivity(
    name,
    'merge_change_request',
    'merge_change_request',
    MergeResult,
    Effect.gen(function* () {
      return yield* (yield* MergeChangeRequestActivity).run(request, name)
    })
  )

/**
 * Records Kitman's approval of a ChangeRequest's head, as Shepherd and readiness wait for. A Run cannot approve work it
 * wrote: that is refused, not failed.
 */
export const approveChangeRequest = (name: string, request: typeof ApproveChangeRequestRequest.Type) =>
  hostActivity(
    name,
    'approve_change_request',
    'approve_change_request',
    ApproveChangeRequestResult,
    Effect.gen(function* () {
      return yield* (yield* MergeChangeRequestActivity).approve(request, name)
    })
  )

/**
 * Closes another's open ChangeRequest on the Run's repository, such as one a batch supersedes, after posting `note` on
 * it once. Closing one already closed or merged succeeds with `closed: false`.
 */
export const closeChangeRequest = (name: string, request: typeof CloseChangeRequestRequest.Type) =>
  hostActivity(
    name,
    'close_change_request',
    'merge_change_request',
    CloseChangeRequestResult,
    Effect.gen(function* () {
      return yield* (yield* MergeChangeRequestActivity).close(request, name)
    })
  )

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
 * a person would for a flaky job or a failed deploy; with `all`, that pipeline runs again in full. The journal keeps the result, so a replayed Step runs nothing again.
 */
export const rerunPipeline = (name: string, request: typeof RerunPipelineRequest.Type) =>
  hostActivity(
    name,
    'rerun_pipeline',
    'merge_change_request',
    RerunPipelineResult,
    Effect.gen(function* () {
      return yield* (yield* MergeChangeRequestActivity).rerun(request, name)
    })
  )

/**
 * Reports the Run's completed `verify` Step `verification` as the ChangeRequest's pipeline at the commit it checked:
 * one job per check, a failed one with the end of its output as its log. `pipelineStatus` then reads it for that head,
 * and `change_request.pipeline` fires as for a forge's pipeline.
 */
export const reportPipeline = (name: string, request: typeof ReportPipelineRequest.Type) =>
  hostActivity(
    name,
    'report_pipeline',
    'verify',
    ReportPipelineResult,
    Effect.gen(function* () {
      return yield* (yield* MergeChangeRequestActivity).report(request, name)
    })
  )

export const release = (name: string, request: typeof ReleaseRequest.Type) =>
  hostActivity(
    name,
    'release',
    'publish_release',
    ReleaseResult,
    Effect.gen(function* () {
      return yield* (yield* ReleaseActivity).run(request, name)
    })
  )

export const transcripts = (name: string, request: typeof TranscriptsRequest.Type) =>
  hostActivity(
    name,
    'transcripts',
    'read_transcripts',
    TranscriptsResult,
    Effect.gen(function* () {
      return yield* (yield* TranscriptsActivity).run(request, name)
    })
  )

export const propose = (name: string, request: ProposeRequest) =>
  hostActivity(
    name,
    'propose',
    'propose',
    ProposeResult,
    Effect.gen(function* () {
      return yield* (yield* ProposeActivity).run(request, name)
    })
  )

export const projectActivity = (name: string, request: typeof ProjectActivityRequest.Type) =>
  hostActivity(
    name,
    'project_activity',
    'read_project',
    ProjectActivityResult,
    Effect.gen(function* () {
      return yield* (yield* ProjectActivityActivity).run(request, name)
    })
  )

/**
 * The pipeline at a ChangeRequest's head, with a log tail per failed job. It is read when the Step runs, so read again
 * under another name after waiting for `change_request.pipeline`.
 */
export const pipelineStatus = (name: string, request: typeof ChangeRequestReadRequest.Type) =>
  hostActivity(
    name,
    'pipeline_status',
    'read_change_request',
    PipelineStatus,
    Effect.gen(function* () {
      return yield* (yield* ChangeRequestReadActivity).pipeline(request, name)
    })
  )

/** A ChangeRequest's unresolved review conversations, read when the Step runs. */
export const reviewThreads = (name: string, request: typeof ChangeRequestReadRequest.Type) =>
  hostActivity(
    name,
    'review_threads',
    'read_change_request',
    ReviewThreads,
    Effect.gen(function* () {
      return yield* (yield* ChangeRequestReadActivity).reviewThreads(request, name)
    })
  )

/** The open ChangeRequests on the Run's repository by any of `authors`, read when the Step runs. */
export const openChangeRequests = (name: string, request: typeof OpenChangeRequestsRequest.Type) =>
  hostActivity(
    name,
    'open_change_requests',
    'read_change_request',
    OpenChangeRequests,
    Effect.gen(function* () {
      return yield* (yield* ChangeRequestReadActivity).opened(request, name)
    })
  )

/**
 * The open ChangeRequests that Runs of this Loop in this Team opened on the Run's repository, newest first, read when
 * the Step runs: a scheduled Loop finds the one its last Run left open.
 */
export const ownChangeRequests = (name: string) =>
  hostActivity(
    name,
    'own_change_requests',
    'read_change_request',
    OwnChangeRequests,
    Effect.gen(function* () {
      return yield* (yield* ChangeRequestReadActivity).own(name)
    })
  )

export const draftUpdate = (name: string, request: DraftUpdateRequest) =>
  hostActivity(
    name,
    'draft_update',
    'draft_update',
    DraftUpdateResult,
    Effect.gen(function* () {
      return yield* (yield* DraftUpdateActivity).run(request, name)
    })
  )
