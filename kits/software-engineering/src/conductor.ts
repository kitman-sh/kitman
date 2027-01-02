import {
  approveChangeRequest,
  artifact,
  ask,
  blocks,
  branchPipeline,
  call,
  type CalledLoop,
  claim,
  claimOffers,
  ClaimResult,
  Conflict,
  comment,
  defineLoop,
  deployTarget,
  dequeueChangeRequest,
  enqueueChangeRequest,
  EpicDelivery,
  first,
  green,
  isBlocking,
  isUnansweredQuestion,
  landed,
  letGo,
  level,
  liveBranches,
  LoopEvent,
  mergeChangeRequest,
  MergedFinding,
  mergeQueue,
  type MergeQueue,
  mergeTurnResource,
  note,
  notRunBeyond,
  PipelineCanceled,
  PipelineFailed,
  pipelineMoved,
  PipelineNotRun,
  PipelineStatus,
  pipelineStatus,
  pmStanding,
  releasesOn,
  reportPipeline,
  rerunPipeline,
  ResolvedDeliveryTarget,
  ResolvedReleaseTrigger,
  reviewThreads,
  runContext,
  step,
  Unapproved,
  verify,
  waitFor,
  writeBack,
  ChangeRequestClosed,
  compare,
  followUp,
  resolveRevisions,
  StepFailed,
  StepTime,
  timeWords,
  WaitTimedOut,
  type LoopServices,
  type ReviewThreads,
  type StepError,
  type VerifyResult
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { implementer } from './agents'
import backport from './backport'
import { BackportInput, BackportOutput } from './backport-schemas'
import { approved } from './approved'
import { landingTier } from './change-request-body'
import { ConductorInput, SettledFinding } from './conductor-input'
import { clipDecisionText, decisionTable, maxDecisionActionLength } from './decision-table'
import { SurfaceLook } from './look'
import { epicOf, ownDeliveryTarget } from './delivery'
import { isGrantRefusal, mergeGrantFallback } from './delivery-grant-refusal'
import { defaultTarget } from './deploy'
import { deployedByLine } from './deployed-by'
import landEpic, { LandEpicInput, LandEpicOutput } from './land-epic'
import { OutOfScopeFinding } from './out-of-scope'
import release, { approvalRef } from './release'
import review from './review'
import { ReviewedScope } from './reviewed-scope'
import { BackportOffer, BackportStarted, HandBack, ConductorOutput } from './conductor-output'
import {
  failuresJudged,
  infrastructureReason,
  newFailures,
  RunnerStopped,
  settledPastOverload,
  stoppedAmong,
  verifyPastOverload
} from './runner-stopped'
import { OneSentence } from './text-limits'
import {
  Baton,
  batonSays,
  canRide,
  type Car,
  emptyBaton,
  Offer,
  sameCar,
  trainCap,
  trainGateOf,
  trainTested,
  withoutTrain
} from './train'
import {
  asRequired,
  signOffWanted,
  Unrequired,
  unrequiredAt,
  unrequiredWords,
  withoutSignOff,
  withTrain
} from './unrequired'

/** Land epic, by its schemas: it calls this Loop, so its definition may not be ready yet. */
const landEpicLoop = () => ({ id: 'land-epic', input: LandEpicInput, output: LandEpicOutput })

/** Backport, by its schemas: it calls this Loop, so its definition may not be ready yet. */
const backportLoop = () => ({ id: 'backport', input: BackportInput, output: BackportOutput })

/** How often a merge into an epic branch calls Land epic while another Run works that branch, and how far apart. */
const landingCalls = 6

const landingRetry = '10 minutes'

/** Kitman's refusals of a Land epic: another Run lands the epic already, or works the epic branch for now. */
const landingStatus = (code: string | undefined) =>
  code === 'epic_landing' ? 'landing' : code === 'task_branch_busy' ? 'busy' : 'refused'

/** The model time one fix or round of replies may take before a person looks. */
const stepBudget = '45 minutes'

/** About one pipeline run: the longest it waits on a red target before it reads it again, for a push no Event announces. */
const pipelineRun = '10 minutes' as const

/** The reads of a red target one look takes, about an hour of them. */
const targetLooks = 6

/** The reads of a red target before which its failing checks run there again: about 10, 20 and 40 minutes in. */
const targetRechecks: readonly number[] = [2, 3, 5]

/** A steer queued for the Run's next agent Step, which wakes a wait on the target. */
const steered = { event: 'run.steered' } as const

/** How long one look waits, left for a person to merge, for the target to move before it reads the ChangeRequest again. */
const watchLook = '6 hours' as const

/** The looks it takes, about a week of them, before it leaves the merge to a person for good. */
const watchLooks = 28

/**
 * How long a look at the forge's merge queue waits for an Event before it reads the queue, as GitLab sends none when it
 * drops an entry and a webhook may be lost.
 */
const queueLook = '30 minutes' as const

/** The same while the entry is younger than `freshEntryMillis`. */
const freshQueueLook = '2 minutes' as const

/** The longest GitHub lets a merge queue wait for an entry's checks: 6 hours. */
const freshEntryMillis = 6 * 60 * 60 * 1000

/** The looks at the forge's merge queue, a week of silent ones, before a person looks why it does not move. */
const queueLooks = 504

/** Looks in a row that could not read the forge's merge queue, before a person looks why. */
const unreadQueueLooks = 5

/** Times a train or the forge's merge queue may throw a ChangeRequest out, at whatever heads, before a person looks. */
const evictionLimit = 3

/**
 * The looks, half an hour each at most, it waits after each time the forge's merge queue took a head out for a conflict
 * with an entry ahead, before it tries the queue again: about 2 hours, 6 hours, a day and 3 days, then a person looks.
 */
const queueConflictLooks = [4, 12, 48, 144] as const

/** How soon it reads the ChangeRequest again while the forge works out whether it conflicts with a target that moved. */
const undecidedLook = '1 minute' as const

/** Waits between tries while the forge refuses to queue a head, before a person looks. */
const refusalWaits = ['1 minute', '2 minutes', '5 minutes', '10 minutes'] as const

/** Rounds of each kind a Run takes before it asks whether to hand the ChangeRequest back to Build. */
const roundLimits = { 'ci-fix': 1, 'head-fix': 2 } as const

/** Bounds ci-fixes that change nothing, which no round limit counts; a person cannot extend it. */
const ciFixRunLimit = 3

type RoundKind = keyof typeof roundLimits

/** How long a stop waits for a person before it asks them anew. */
const stopLook = '30 days' as const

const layerWords = { run: 'this Run', mission: 'its Mission', team: 'its Team', workspace: 'the Workspace' } as const

const releaseWhenWords = {
  milestone: 'when its Milestone is done',
  mission: 'when its Mission is done',
  drain: 'once for all that merges, when no Run is landing work here any more',
  manual: 'when a person, a Schedule or a Loop starts it'
} as const

export { ConductorOutput }

const Output = ConductorOutput

type Output = typeof Output.Type

export const CiFix = Schema.Struct({
  /**
   * fixed: a commit fixes the branch's own failure; pre_existing: it fails on the target branch too; flaky: it passed on
   * its rerun; infrastructure: the Runner stopped the job before its tests, so no rerun there can pass.
   */
  verdict: Schema.Literals(['fixed', 'pre_existing', 'flaky', 'infrastructure']),
  summary: OneSentence,
  /** With flaky: the commit `git rev-parse HEAD` named where the failing jobs ran again, and each job that passed there. */
  reran: Schema.optionalKey(Schema.Struct({ revision: Schema.String, passed: Schema.Array(Schema.String) }))
})

const Replies = Schema.Struct({
  replies: Schema.Array(
    Schema.Struct({
      threadId: Schema.String,
      /** What changed, why not, or the answer to a question; posted on the thread. */
      reply: Schema.String,
      /** Whether a commit changed the code for it. */
      changed: Schema.Boolean
    })
  )
})

const failedJobs = (pipeline: PipelineStatus) =>
  pipeline.jobs.flatMap(job =>
    job.status === 'failed'
      ? [`### ${job.name}${job.url === undefined ? '' : ` (${job.url})`}\n\n${job.logTail ?? 'No log was served.'}`]
      : []
  )

const failingJobs = (pipeline: PipelineStatus) =>
  pipeline.jobs.flatMap(job => (job.status === 'failed' ? [job.name] : []))

/** A failed report from no Runner whose every failing job a ci-fix ran again at this head and saw pass. */
const passedWhenRerun = (passed: Conducting['passedOnRerun'], pipeline: PipelineStatus) => {
  if (pipeline.source !== 'reported' || pipeline.runnerChecks !== undefined || pipeline.status !== 'failed')
    return false
  const failing = failingJobs(pipeline)

  return (
    failing.length > 0 &&
    (passed ?? []).some(rerun => rerun.head === pipeline.head && failing.every(job => rerun.jobs.includes(job)))
  )
}

/**
 * The failing checks the head of the target branch fails too, those it passes, and those the Runner stopped there; any
 * other is not known.
 */
const OnTarget = Schema.Struct({
  failed: Schema.Array(Schema.String),
  passed: Schema.Array(Schema.String),
  stopped: Schema.optional(RunnerStopped)
})

type OnTarget = typeof OnTarget.Type

const listed = (names: readonly string[]) => names.join(', ')

/** Why a target that fails every failing check is waited out rather than fixed. */
const redTargetWhy = (target: string, failing: readonly string[], onTarget: OnTarget) =>
  `${target} fails ${listed(failing.filter(name => onTarget.failed.includes(name)))} at its own head too, so no fix here can mend it`

/** A failing check and the tests it fails, as far as its run or log names them. */
const FailingCheck = Schema.Struct({ name: Schema.String, failedTests: Schema.Array(Schema.String) })

type FailingCheck = typeof FailingCheck.Type

/** `FAIL` counts only before a path or a suite, since gitlab-ci-local prints it before the name of a failed job. */
const failedTestLine = /^\s*(?:(?:\(fail\)|✗|×)\s+|FAIL\s+(?=\S*[./]|.* > ))(.+?)\s*$/u

/** The tests a job's log tail names as failing. */
const failedTestsIn = (logTail: string | undefined) =>
  (logTail ?? '').split('\n').flatMap(line => {
    const test = failedTestLine.exec(line)?.[1]

    return test === undefined ? [] : [test]
  })

const failingChecksOf = (pipeline: PipelineStatus): readonly FailingCheck[] =>
  pipeline.jobs.flatMap(job =>
    job.status === 'failed' ? [{ name: job.name, failedTests: failedTestsIn(job.logTail) }] : []
  )

const checkWords = (checks: readonly FailingCheck[]) =>
  checks
    .map(check =>
      check.failedTests.length === 0
        ? `${check.name} (no failing test named)`
        : `${check.name} (${check.failedTests.slice(0, 10).join('; ')}${check.failedTests.length > 10 ? `; and ${check.failedTests.length - 10} more` : ''})`
    )
    .join(', ')

/** The pipeline's failing jobs are all checks Kitman can run on the Runner at its head. */
const failingOnRunner = (pipeline: PipelineStatus) => {
  const failing = failingJobs(pipeline)

  return (
    pipeline.source === 'reported' &&
    pipeline.runnerChecks !== undefined &&
    failing.length > 0 &&
    failing.every(name => pipeline.runnerChecks?.includes(name) === true)
  )
}

const ciFixPrompt = (
  pipeline: PipelineStatus,
  target: string,
  onTarget: OnTarget,
  failedAgain: readonly FailingCheck[] | undefined,
  stoppedAgain: RunnerStopped | undefined
) => {
  const stoppedOnTarget = onTarget.stopped?.stopped ?? []

  const unknown = failingJobs(pipeline).filter(
    name => !onTarget.failed.includes(name) && !onTarget.passed.includes(name) && !stoppedOnTarget.includes(name)
  )

  return [
    `The pipeline at ${pipeline.head} failed. These jobs failed, with the end of each log:`,
    ...failedJobs(pipeline),
    "A failing job shows a failure of its own when its log above, Kitman's rerun or your own run names what failed in it. If none does, because the Runner's own machinery stopped each before its tests, such as its Docker removing the job's containers, change nothing and answer infrastructure, saying in summary what stopped them. Do not answer flaky or pre_existing for that, or suggest another Runner: the Workspace may have only this one. If the Runner stopped only some, leave those and go on with the others.",
    failedAgain === undefined
      ? `Run each failing job once more here to rule out a flake. If every one passes, change nothing, answer flaky and give in reran the commit \`git rev-parse HEAD\` names and the name of each job that passed; Conductor lands on that only at ${pipeline.head}.`
      : `Kitman ran them again at ${pipeline.head} on the Runner and they failed again, so this is no flake: ${checkWords(failedAgain)}. Do not run a whole failing job to see it fail; run only its failing tests while you fix them, and the whole job once at the end.`,
    ...(stoppedAgain === undefined
      ? []
      : [
          `The Runner itself stopped ${listed(stoppedAgain.stopped)} when Kitman ran the jobs again (${stoppedAgain.summary}), so leave ${stoppedAgain.stopped.length === 1 ? 'it' : 'them'} and do not run ${stoppedAgain.stopped.length === 1 ? 'it' : 'them'}.`
        ]),
    ...(onTarget.passed.length === 0
      ? []
      : [
          `Kitman ran ${onTarget.passed.join(', ')} at the head of \`origin/${target}\` and they passed there, so do not run them on the target branch.`
        ]),
    ...(onTarget.failed.length === 0
      ? []
      : [
          `${onTarget.failed.join(', ')} fail at the head of \`origin/${target}\` too: they are the target's to fix, so leave them as they are.`
        ]),
    ...(onTarget.stopped === undefined
      ? []
      : [
          `The Runner itself stopped ${listed(stoppedOnTarget)} at the head of \`origin/${target}\` (${onTarget.stopped.summary}), so whether the target fails there is not known: do not run ${stoppedOnTarget.length === 1 ? 'it' : 'them'} on the target branch.`
        ]),
    ...(unknown.length === 0
      ? []
      : [
          `Run ${unknown.join(', ')} on the target branch (a worktree of \`origin/${target}\`, which Kitman fetched just before this Step; do not fetch). If every failing job shows a failure of its own there too, the branch did not cause it: change nothing and answer pre_existing.`
        ]),
    "Otherwise it is this branch's own failure: write or fix a test that shows it first, then fix it, and answer fixed. Kitman pushes what you leave."
  ].join('\n\n')
}

/** Asks for a fix of what failed in the forge's merge queue; `pipeline` has the queue's failed jobs, at the branch's head. */
const queueFixPrompt = (pipeline: PipelineStatus, target: string) =>
  [
    `The merge queue of ${target} took this ChangeRequest out, though its own pipeline passes at ${pipeline.head}, which has ${target} merged in. The queue may run more than the branch's pipeline does. These jobs failed on the commit the queue tested, with the end of each log:`,
    ...failedJobs(pipeline),
    'Find what failed in the logs, and run that here, not a whole job. Where a log names no failure, look for what this branch changes that the job could fail on, and run that.',
    `If it fails here and passes on \`origin/${target}\`, which Kitman fetched just before this Step (do not fetch), it is this branch's own failure: write or fix a test that shows it first, unless the failing test does, then fix it, and answer fixed. Kitman pushes what you leave.`,
    `Otherwise nothing here is at fault, and Conductor queues the ChangeRequest again: change nothing, and say in summary what you ran and saw. Answer pre_existing when it fails on \`origin/${target}\` too, infrastructure when the machine stopped the job before its tests, and flaky for anything else, such as a test that passes here or a failure that came from another ChangeRequest in the queue.`
  ].join('\n\n')

const threadLine = (thread: ReviewThreads['threads'][number]) =>
  [
    `### Thread ${thread.id}${thread.path === undefined ? '' : ` on ${thread.path}${thread.line === undefined ? '' : `:${thread.line}`}`}`,
    ...thread.comments.map(entry => `${entry.author ?? 'someone'}: ${entry.body}`)
  ].join('\n')

const ReviewFix = Schema.Struct({
  summary: OneSentence,
  /** Whether it left a change for Kitman to push. */
  changed: Schema.Boolean
})

const findingLines = (findings: readonly MergedFinding[]) =>
  findings.map(finding => `- ${finding.id} (${finding.severity}): ${finding.detail}`).join('\n')

const reviewFixPrompt = (reviewed: string, findings: readonly MergedFinding[]) =>
  [
    `A review of ${reviewed} found these. Fix each blocker and major finding, with a test that shows it where one can. Kitman pushes what you leave; answer changed with whether you left anything.`,
    findingLines(findings)
  ].join('\n')

const repliesPrompt = (threads: ReviewThreads['threads']) =>
  [
    'Reviewers left these comments on the ChangeRequest. For each thread, apply what you agree with and give the reply to post on it: what you changed, or why you did not. A comment that asks a question gets an answer and no change.',
    "Never mark a thread resolved: whether a disputed point is settled is the reviewer's call.",
    ...threads.map(threadLine)
  ].join('\n\n')

/** A thread's key changes when someone adds to it, so a new comment on an answered thread is answered again. */
const threadKey = (thread: ReviewThreads['threads'][number]) => `${thread.id}:${thread.comments.length}`

/** What a Run sees through, the same at every look. */
export const Charge = Schema.Struct({
  changeRequestId: Schema.String,
  /** The forge's number for the ChangeRequest, when the caller or `runContext` gave one. */
  changeRequestNumber: Schema.optionalKey(Schema.String),
  /** The head revision built by the calling Build, gating `look` pairs and `findings` in the merge decision. */
  builtHead: Schema.optionalKey(Schema.String),
  /** Look results from the calling Build, shown only while `pipeline.head` matches `builtHead`. */
  look: Schema.optionalKey(Schema.Array(SurfaceLook)),
  /** Settled Look + review findings from the calling Build, shown only while `pipeline.head` matches `builtHead`. */
  findings: Schema.optionalKey(Schema.Array(SettledFinding)),
  /** The ChangeRequest's own target: an offer's `branch` may be the offering Run's branch, which is this one. */
  target: Schema.String,
  hold: Schema.Boolean,
  merge: Schema.Boolean,
  level: Schema.optionalKey(Schema.Boolean),
  head: Schema.optionalKey(Schema.String),
  taskId: Schema.optional(Schema.String),
  notRun: Schema.optional(Schema.Array(Schema.String)),
  notRunAccepted: Schema.optionalKey(Schema.Boolean),
  unattended: Schema.optionalKey(Schema.Boolean),
  maxCycles: Schema.Int,
  releaseWhen: ResolvedReleaseTrigger,
  deliversTo: Schema.optional(ResolvedDeliveryTarget)
})

type Charge = typeof Charge.Type

type Rounds = Record<RoundKind, number>

const noRounds: Rounds = { 'ci-fix': 0, 'head-fix': 0 }

const withCount = (rounds: Rounds, kind: RoundKind, count: number): Rounds => ({ ...rounds, [kind]: count })

/** The files a catch-up merge settled or changed, still to review at the head it pushed or a later one. */
const Unreviewed = Schema.Struct({
  files: Schema.Array(Schema.String),
  synced: Schema.String,
  /** The base sync whose merged-from head's approval covers the rest of the change. */
  sync: Schema.String,
  /** The head that base sync merged from, when the Runner said. */
  from: Schema.optional(Schema.String),
  earlier: Schema.Array(MergedFinding),
  /** The head the review that found `earlier` read. */
  reviewed: Schema.optional(Schema.String)
})

type Unreviewed = typeof Unreviewed.Type

/** A passing review of a head with tests verify never ran: Conductor's own `review` Step, or another Run's it `reuses`. */
const UnranReview = Schema.Struct({
  head: Schema.String,
  notRun: Schema.Array(Schema.String),
  review: Schema.optional(Schema.String),
  reuses: Schema.optional(Schema.String)
})

/** The target's turn: held from the sync before the merge until the merge. */
const Turn = ClaimResult.members[0]

const FixedFrom = Schema.Struct({ head: Schema.String, changed: Schema.Boolean, looks: Schema.Int })

const HeadCount = Schema.Struct({ head: Schema.String, times: Schema.Int })

/** What Conductor learned of the ChangeRequest so far, which each Step hands the next. */
export const Conducting = Schema.Struct({
  repository: Schema.optional(Schema.String),
  answered: Schema.Array(Schema.String),
  reranHeads: Schema.Array(Schema.String),
  ranOnRunner: Schema.Array(Schema.String),
  /** Heads nobody approved whose approval was left to a person, so they are not asked about again. */
  leftToPerson: Schema.Array(Schema.String),
  /** The last review of an unapproved head's open findings, for the review of the head that fixes them. */
  headFindings: Schema.Array(MergedFinding),
  /** The head that review read. */
  headFindingsAt: Schema.optional(Schema.String),
  /** That review's scope judgement. */
  headScope: Schema.optional(ReviewedScope),
  /** The last review's findings kept apart as out of scope, for the next review and a Build handed the ChangeRequest. */
  outOfScopeFindings: Schema.Array(OutOfScopeFinding),
  /** Each head a review passed but left unapproved, as verify never ran these of its tests. */
  unranAt: Schema.Array(UnranReview),
  replies: Schema.Int,
  stalledAt: Schema.optional(Schema.String),
  stalls: Schema.Int,
  unreviewed: Schema.optional(Unreviewed),
  /** The head the last catch-up pushed, to review as soon as the forge shows it rather than once its pipeline passes. */
  reviewOnceShown: Schema.optional(Schema.String),
  /** The head the last catch-up pushed, whose pipeline runs before Conductor catches up again. */
  pipelineFirst: Schema.optional(Schema.String),
  /**
   * Heads Conductor's own review passed, approved or left to a person for tests verify never ran, it reused a Review of,
   * or a clean catch-up carried the approval to, so only a change to the branch's own diff is reviewed again.
   */
  reviewedHeads: Schema.Array(Schema.String),
  /** Each passed Review another Run recorded that stood for a review of a head here. */
  reused: Schema.Array(Schema.Struct({ review: Schema.String, head: Schema.String })),
  /** Heads it tried to approve with a Review another Run recorded, so a refusal is not asked again. */
  reuseTried: Schema.Array(Schema.String),
  /** The id of the approval Conductor's own review recorded, by the head it approved. */
  approvalOf: Schema.Array(Schema.Struct({ head: Schema.String, approval: Schema.String })),
  /** Why an approval of the head is still needed after a catch-up merge, for a person who is left to give it. */
  notCarried: Schema.optional(Schema.String),
  /** What failed that its target does not require: at the last head read, and on the train it landed with. */
  unrequired: Schema.optional(Schema.Array(Unrequired)),
  /** The last merge did not go in as the ChangeRequest is: its target moved on, or it conflicts. */
  behind: Schema.Boolean,
  /** It was told to merge its target in first, and has not yet. */
  freshMergeDue: Schema.optionalKey(Schema.Literal(true)),
  /** The head a catch-up merge or a fix pushed, until the forge shows it, how many reads showed another, and who pushed it. */
  pushed: Schema.optional(Schema.Struct({ head: Schema.String, stale: Schema.Int, by: Schema.String })),
  /**
   * The head the last fix round started from, until a read shows another or the round is known to have pushed
   * nothing; whether the round says it left a change, and how many looks found no pipeline on its push.
   */
  fixedFrom: Schema.optional(FixedFrom),
  /**
   * Each head a sync pushed or a sync for the forge's conflict or needed rebase started from, with the target's head
   * it took in, where the forge gave it; a blocker the forge shows again at both means the sync could not settle it.
   */
  syncedFor: Schema.Array(Schema.String),
  /** The heads a sync for the forge's blocker started from or pushed, judged by when the target's head is unknown. */
  blockerSynced: Schema.Array(Schema.String),
  /** How often the forge's blocker has been looked at again at a head a sync settled it for. */
  blockerRechecks: Schema.Array(Schema.Struct({ head: Schema.String, rechecks: Schema.Int })),
  /** How the last catch-up's base sync ended. */
  lastSync: Schema.optional(Schema.Literals(['up_to_date', 'merged'])),
  /** The head the checks that read the target last ran at, and the target's head they read then. */
  targetChecked: Schema.optional(Schema.Struct({ head: Schema.String, targetHead: Schema.String })),
  turn: Schema.optional(Turn),
  /** What the turn came with, and what it goes on with: the train being landed, and what broke one. */
  baton: Schema.optional(Baton),
  /** Each head a train or the forge's merge queue threw out, newest last. */
  evictions: Schema.optionalKey(Schema.Array(Schema.Struct({ head: Schema.String, why: Schema.String }))),
  /** The checks that failed in the forge's merge queue when it last threw the ChangeRequest out, until they are weighed. */
  queueFailed: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The head the forge's merge queue last took out for a conflict, which is no eviction, and how often. */
  queueConflicts: Schema.optionalKey(HeadCount),
  /** The head the forge last would not put in its merge queue, and how often since it last did. */
  queueRefused: Schema.optionalKey(HeadCount),
  /** Heads a catch-up pushed from the Charge's `head` or from another of these, each of which merges in its place. */
  caughtUpFrom: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Jobs of a reported pipeline that failed at `head` and passed when a ci-fix ran them again there, changing nothing. */
  passedOnRerun: Schema.optionalKey(
    Schema.Array(Schema.Struct({ head: Schema.String, jobs: Schema.Array(Schema.String) }))
  ),
  /** Heads whose failing Runner checks were already rechecked at `head`. */
  recheckedHeads: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * The head whose failure the target branch shares, the target's head then, and whether anything merged into the
   * target since.
   */
  redTarget: Schema.optional(
    Schema.Struct({ head: Schema.String, targetHead: Schema.optional(Schema.String), moved: Schema.Boolean })
  ),
  /** Each red target Conductor traced and raised, by `redTargetKey`, so a wait that goes round raises it once. */
  redRaised: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The head a person said to merge once the Mission's delivery grant no longer covered it. */
  mergeAgreed: Schema.optionalKey(Schema.String)
})

type Conducting = typeof Conducting.Type

const unconducted: Conducting = {
  answered: [],
  reranHeads: [],
  ranOnRunner: [],
  leftToPerson: [],
  headFindings: [],
  outOfScopeFindings: [],
  unranAt: [],
  replies: 0,
  stalls: 0,
  reviewedHeads: [],
  reused: [],
  reuseTried: [],
  approvalOf: [],
  behind: false,
  syncedFor: [],
  blockerSynced: [],
  blockerRechecks: []
}

/** The look ends here, and the next starts from `at`, and from `read` when it read the pipeline already. */
export class Again extends Schema.TaggedClass<Again>()('Again', {
  at: Conducting,
  read: Schema.optional(PipelineStatus)
}) {}

/** The look goes on from `at`. */
export class Onward extends Schema.TaggedClass<Onward>()('Onward', { at: Conducting }) {}

/** A person made the Run stop, as by closing the ChangeRequest or answering so, and is not asked about it. */
const ByPerson = { byPerson: Schema.optionalKey(Schema.Literal(true)) }

/** The look ended before it read the ChangeRequest, so it is no pass. */
const Unread = { unread: Schema.optionalKey(Schema.Literal(true)) }

/** The Run stops for a person, for `reason`; held, with the files a catch-up could not settle in `conflicts`. */
export class NeedsYou extends Schema.TaggedClass<NeedsYou>()('NeedsYou', {
  at: Conducting,
  reason: Schema.String,
  conflicts: Schema.optional(Schema.Array(Schema.String)),
  ...ByPerson,
  ...Unread
}) {}

/** The ChangeRequest is ready: held, or left for a person to merge. */
export class Ready extends Schema.TaggedClass<Ready>()('Ready', { at: Conducting, reason: Schema.String }) {}

/** Someone else merged the ChangeRequest. */
export class MergedElsewhere extends Schema.TaggedClass<MergedElsewhere>()('MergedElsewhere', {
  at: Conducting,
  reason: Schema.String,
  ...Unread
}) {}

/** The ChangeRequest goes back to Build with what still stands. */
export class HandedBack extends Schema.TaggedClass<HandedBack>()('HandedBack', {
  at: Conducting,
  reason: Schema.String,
  handBack: HandBack,
  ...ByPerson
}) {}

/** Each way the Run stops short of its own merge. */
const Ended = [NeedsYou, Ready, MergedElsewhere, HandedBack] as const

type Ended = NeedsYou | Ready | MergedElsewhere | HandedBack

/** It merged at `revision`, approved by `review` where Kitman knows the approval. */
export class Landed extends Schema.TaggedClass<Landed>()('Landed', {
  at: Conducting,
  revision: Schema.String,
  review: Schema.optional(Schema.String)
}) {}

/** What a round of fixes leaves standing: the hand-back's reason, without its rounds, and what is open. */
const Standing = Schema.Struct({
  reason: Schema.String,
  open: Schema.String,
  review: Schema.optional(
    Schema.Struct({
      reviewed: Schema.String,
      earlier: Schema.Array(MergedFinding),
      scope: Schema.optional(ReviewedScope)
    })
  )
})

/** Exponential backoff starting at 15s (15s -> 30s -> 60s -> 2m), capped at `maxSeconds`. */
const backoffWait = (attempt: number, maxSeconds: number): '15 seconds' | '30 seconds' | '60 seconds' | '2 minutes' => {
  const seconds = Math.min(maxSeconds, 15 * 2 ** Math.max(0, attempt - 1))

  return seconds <= 15 ? '15 seconds' : seconds <= 30 ? '30 seconds' : seconds <= 60 ? '60 seconds' : '2 minutes'
}

/** The pipeline at `pipeline`'s head fails on the branch's own account: a ci-fix round is due. */
export class CiFixDue extends Schema.TaggedClass<CiFixDue>()('CiFixDue', {
  at: Conducting,
  pipeline: PipelineStatus,
  onTarget: OnTarget,
  handBack: Standing,
  rechecked: Schema.optionalKey(Schema.Boolean),
  failedAgain: Schema.optionalKey(Schema.Array(FailingCheck)),
  stoppedAgain: Schema.optionalKey(RunnerStopped),
  /** The failure is the forge's merge queue's, whose failed jobs `pipeline` has: the branch's own pipeline passes. */
  inQueue: Schema.optionalKey(Schema.Literal(true))
}) {}

/** A review found what blocks `head`: a head-fix round fixes it, or the hand-back carries it to Build. */
export class Wanted extends Schema.TaggedClass<Wanted>()('Wanted', {
  at: Conducting,
  head: Schema.String,
  findings: Schema.Array(MergedFinding),
  /** What the fix is asked to fix, as the prompt names it. */
  subject: Schema.String,
  /** The catch-up's files it reviewed, when it reviewed only those. */
  files: Schema.optional(Unreviewed),
  scope: Schema.optional(ReviewedScope),
  handBack: Standing
}) {}

/** The review passed; `approved` when it approved the head. */
export class Passed extends Schema.TaggedClass<Passed>()('Passed', { at: Conducting, approved: Schema.Boolean }) {}

/** The head's approval is left to a person. */
export class Left extends Schema.TaggedClass<Left>()('Left', { at: Conducting }) {}

/** Another round may run, within `limit`, which a person may have raised by one. */
export class RoundTaken extends Schema.TaggedClass<RoundTaken>()('RoundTaken', { limit: Schema.Int }) {}

/** The rounds ran out, and nobody allowed another. */
export class RoundsSpent extends Schema.TaggedClass<RoundsSpent>()('RoundsSpent', ByPerson) {}

/** A person has the stopped Run look at the ChangeRequest afresh. */
export class TryAgain extends Schema.TaggedClass<TryAgain>()('TryAgain', {}) {}

/** A person leaves the Run stopped. */
export class LeftStopped extends Schema.TaggedClass<LeftStopped>()('LeftStopped', {}) {}

/** Nobody has answered yet whether a stopped Run tries again. */
export class Unanswered extends Schema.TaggedClass<Unanswered>()('Unanswered', {}) {}

/** The checks that read the target passed against it. */
export class TargetPassed extends Schema.TaggedClass<TargetPassed>()('TargetPassed', { at: Conducting }) {}

/** A read of a red target showed the ChangeRequest or the target moved. */
export class TargetMoved extends Schema.TaggedClass<TargetMoved>()('TargetMoved', {}) {}

/** A wait, for the target to move or the forge to read mergeable, and the Event that ended it, when one did. */
export class Waited extends Schema.TaggedClass<Waited>()('Waited', { woke: Schema.optional(LoopEvent) }) {}

/** The failing checks run again at a red target that never moved, and those of them that passed there. */
export class Rechecked extends Schema.TaggedClass<Rechecked>()('Rechecked', { passing: Schema.Array(Schema.String) }) {}

const withAdded = (list: readonly string[], item: string) => (list.includes(item) ? list : [...list, item])

const approvalAt = (at: Conducting, head: string) => at.approvalOf.find(entry => entry.head === head)?.approval

const unranOf = (at: Conducting, head: string) => at.unranAt.find(entry => entry.head === head)

const goalOf = (charge: Charge) => (charge.hold ? 'getting it level, green and approved' : 'landing it')

/** Why a look a person stopped after `looks` looks ended the Run. */
const stoppedReason = (charge: Charge, looks: number) => `Stopped after ${looks} looks without ${goalOf(charge)}`

const done = (
  charge: Charge,
  at: Conducting,
  fixRounds: number,
  status: Output['status'],
  reason: string,
  revision?: string
): Output => ({
  status,
  reason: at.unrequired?.length ? `${reason}. ${unrequiredWords(at.unrequired, charge.target)}` : reason,
  fixRounds,
  replies: at.replies,
  ...(revision === undefined ? undefined : { revision }),
  ...(at.reused.length === 0 ? undefined : { reused: at.reused }),
  ...(at.unrequired?.length ? { unrequired: at.unrequired } : undefined),
  releaseWhen: charge.releaseWhen,
  ...(charge.deliversTo === undefined ? undefined : { deliversTo: charge.deliversTo }),
  ...(status === 'needs_you' || status === 'handed_back' ? { unsettled: [reason] } : undefined)
})

/** The Output of a Run that stopped short of its own merge. */
const outputOf = (charge: Charge, end: Ended, fixRounds: number): Output =>
  end._tag === 'HandedBack'
    ? { ...done(charge, end.at, fixRounds, 'handed_back', end.reason), handBack: end.handBack }
    : end._tag === 'Ready'
      ? done(charge, end.at, fixRounds, 'ready', end.reason)
      : end._tag === 'MergedElsewhere'
        ? done(charge, end.at, fixRounds, 'merged', end.reason)
        : {
            ...done(charge, end.at, fixRounds, 'needs_you', end.reason),
            ...(end.conflicts === undefined ? undefined : { conflicts: end.conflicts })
          }

// Only a held Run, or one that merges only level, acts on `behind`, which costs forge calls.
const readsBehind = (charge: Charge) => (charge.hold || charge.level === true ? { behind: true as const } : undefined)

/** Whether `head` is the one the Charge approved to merge, or a catch-up of it. */
const approvedToMerge = (charge: Charge, at: Conducting, head: string) =>
  charge.head === undefined || charge.head === head || (at.caughtUpFrom ?? []).includes(head)

const providerOf = (context: Effect.Success<typeof runContext>) =>
  Object.keys(context).includes('repository') ? context.repository?.repoBinding.provider : undefined

/** Formats a ChangeRequest reference (`!N` on GitLab, `#N` on GitHub) for decision copy and action labels. */
const changeRequestRef = (provider: string | undefined, number: string | undefined, fallbackId: string): string => {
  if (number === undefined) return fallbackId

  return provider === 'github' ? `#${number}` : `!${number}`
}

const sameHead = (a: string | undefined, b: string) => a !== undefined && a.toLowerCase() === b.toLowerCase()

const mergeDecisionBlocks = ({
  charge,
  asking,
  pipeline,
  approvalId,
  unapproved,
  notRun,
  target
}: {
  readonly charge: Charge
  readonly asking: Conducting
  readonly pipeline: PipelineStatus
  readonly approvalId: string | undefined
  readonly unapproved: typeof UnranReview.Type | undefined
  readonly notRun: readonly string[]
  readonly target: string
}) => {
  const { head } = pipeline
  const headMatchesBuilt = sameHead(charge.builtHead, head)

  const checksTable = decisionTable(
    ['Check', 'Result'],
    [
      ...pipeline.jobs.map(job => [job.name, job.status] as const),
      ['Head', head],
      ...(notRun.length === 0 ? [] : [['Not verified', notRun.join('; ')] as const]),
      ...(asking.unrequired?.length
        ? [['Unrequired failures', unrequiredWords(asking.unrequired, target)] as const]
        : [])
    ]
  )

  const verdict =
    unapproved === undefined
      ? notRun.length === 0
        ? 'Approved'
        : 'Approved (with unverified tests)'
      : 'Reviewed with nothing blocking, not approved'

  const reviewTable = decisionTable(
    ['Field', 'Value'],
    [
      ['Verdict', verdict],
      ...(approvalId === undefined ? [] : [['Approval', approvalId] as const]),
      ['Head', head],
      ['Target', target]
    ]
  )

  const lookPairs = headMatchesBuilt
    ? (charge.look ?? []).flatMap(entry =>
        entry.pairs.map(pair => ({
          target: clipDecisionText(pair.target, 240),
          variant: clipDecisionText(pair.variant, 240),
          ...(pair.before === undefined ? undefined : { before: { id: pair.before } }),
          ...(pair.after === undefined ? undefined : { after: { id: pair.after } }),
          ...(pair.cause === undefined ? undefined : { note: pair.cause })
        }))
      )
    : []

  const seenFindings = new Set<string>()
  const findingRows: (readonly string[])[] = []

  const addFindingRow = (id: string, source: string, severity: string, detail: string, settlement: string) => {
    if (seenFindings.has(id)) return
    seenFindings.add(id)
    findingRows.push([`${id}: ${detail}`, source, severity, settlement])
  }

  if (headMatchesBuilt) {
    for (const finding of charge.findings ?? [])
      addFindingRow(finding.id, finding.source, finding.severity, finding.detail, finding.settlement)
  }

  for (const finding of asking.headFindings)
    addFindingRow(
      finding.id,
      finding.subject?.kind === 'surface' ? 'look' : 'review',
      finding.severity,
      finding.detail,
      'open'
    )

  for (const finding of asking.outOfScopeFindings)
    addFindingRow(finding.id, 'review', finding.severity, finding.detail, 'out of scope')

  return [
    checksTable,
    reviewTable,
    ...(lookPairs.length === 0 ? [] : [blocks.beforeAfter(lookPairs)]),
    ...(findingRows.length === 0 ? [] : [decisionTable(['Finding', 'Source', 'Severity', 'Settlement'], findingRows)])
  ]
}

const syncedKey = (head: string, targetHead: string) => `${head}@${targetHead}`

/** Whether a person keeps the ChangeRequest as a draft now, which any wait or check since the last read may have changed. */
const isDraft = (changeRequestId: string) =>
  Effect.map(mergeQueue('draft', { changeRequestId }), ({ draft }) => draft === true)

/** `isDraft` where nothing merges next, so an unreadable forge counts as no draft: the next turn reads it again. */
const isKnownDraft = (changeRequestId: string) =>
  isDraft(changeRequestId).pipe(Effect.catchTag('StepFailed', () => Effect.succeed(false)))

/** Ends on a ChangeRequest a person keeps as a draft: whoever made it one says when it may land. */
const leftDraft = (at: Conducting) =>
  Effect.map(
    passTurn(at),
    passed =>
      new NeedsYou({
        at: passed,
        reason: 'The ChangeRequest is a draft, so it was not merged. A person marks it ready'
      })
  )

/**
 * Takes the target's turn, waiting for any Run ahead, held until passed or the Run ends; why not, when refused. While it
 * waits, the Run holding the turn sees `head`, which is ready to land, and may take it into its train.
 */
const takeTurn = (charge: Charge, at: Conducting, head: string) =>
  at.turn !== undefined
    ? Effect.succeed({ at })
    : claim('turn', {
        resource: mergeTurnResource(at.repository, charge.target),
        changeRequestId: charge.changeRequestId,
        keep: 'run',
        // Level, it merges nothing but its own catch-up, so it rides no train.
        ...(charge.level === true ? undefined : { offer: { head } })
      }).pipe(
        Effect.map(({ handed, ...turn }) => ({
          at: { ...at, turn, baton: Option.getOrUndefined(Schema.decodeUnknownOption(Baton)(handed)) }
        })),
        Effect.catchTag('StepFailed', error => Effect.succeed({ refused: error.reason }))
      )

/** Gives the target's turn, and what it came with, to the next Run waiting, before work that takes a while or once merged. */
const passTurn = (at: Conducting) =>
  at.turn === undefined
    ? Effect.succeed(at)
    : Effect.as(
        letGo(
          'pass-turn',
          at.turn,
          at.baton === undefined || !batonSays(at.baton) ? undefined : { hand: Schema.encodeSync(Baton)(at.baton) }
        ),
        { ...at, turn: undefined, baton: undefined }
      )

/** Gives the turn to the next Run before a Question a person may take an hour over; a full-auto Team answers one with an `auto` answer at once. */
const passTurnToAsk = (at: Conducting, answersAuto: boolean) =>
  Effect.flatMap(runContext, ({ team }) =>
    team?.delivery === 'auto' && answersAuto ? Effect.succeed(at) : passTurn(at)
  )

/** Runs the pipeline at `pipeline`'s head on the Runner or waits for it once: the read after, or why it could not run. */
const lookOnce = (charge: Charge, pipeline: PipelineStatus) =>
  green({ changeRequestId: charge.changeRequestId, read: pipeline, looks: 1, ...readsBehind(charge) }).pipe(
    Effect.map(looked => ({ pipeline: looked.pipeline })),
    Effect.catchTags({
      PipelineFailed: failed => Effect.succeed({ pipeline: failed.pipeline }),
      PipelineCanceled: canceled => Effect.succeed({ pipeline: canceled.pipeline }),
      PipelineNotRun: notRun => Effect.succeed({ failed: notRun.reason })
    })
  )

/**
 * Runs the repository's pipeline on a Runner at `head`, the Run's own head when left out, and reports it: the revision
 * it ran at, or the reason it could not run.
 */
const runOnRunner = (
  changeRequestId: string,
  kind: 'fix' | 'rerun',
  head: string | undefined,
  checks: readonly string[]
) =>
  Effect.gen(function* () {
    const verification = kind === 'fix' ? 'pipeline-fix' : 'pipeline-rerun'

    const ran = yield* verify(verification, {
      ...(head === undefined ? undefined : { revision: head }),
      checks
    }).pipe(
      Effect.map(result => ({ revision: result.revision })),
      Effect.catchTag('StepFailed', error => Effect.succeed({ failed: error.reason }))
    )

    if ('revision' in ran)
      yield* reportPipeline(kind === 'fix' ? 'pipeline-fix-report' : 'pipeline-rereport', {
        changeRequestId,
        verification
      })

    return ran
  })

/** The wait for a merge into the target, or for this ChangeRequest to close, since `since`. */
const mergedInto = (charge: Charge, repository: string | undefined, since: string | undefined) => ({
  event: 'change_request.closed',
  filter: {
    merged: true,
    ...(charge.target === 'HEAD' ? undefined : { targetBranch: charge.target }),
    ...(repository === undefined ? undefined : { repository })
  },
  or: [{ event: 'change_request.closed', filter: { changeRequestId: charge.changeRequestId } }],
  ...(since === undefined ? undefined : { since })
})

/**
 * A wait on a red target: a merge into it, this ChangeRequest closing, or a steer sent since `since` that nobody else
 * would read.
 */
const redTargetWait = (charge: Charge, repository: string | undefined, since: string | undefined) => {
  const merged = mergedInto(charge, repository, since)

  return { ...merged, or: [...merged.or, { ...steered, ...(since === undefined ? undefined : { since }) }] }
}

const closedByPerson = (at: Conducting) => new NeedsYou({ at, reason: 'The ChangeRequest was closed', byPerson: true })

/** How a wait for the target ended this ChangeRequest, when the Event that woke it closed this one. */
const closedBy = (charge: Charge, at: Conducting, woke: LoopEvent | undefined, mergedBy: string) =>
  woke?.payload.changeRequestId !== charge.changeRequestId
    ? undefined
    : woke.payload.merged === true
      ? new MergedElsewhere({ at, reason: `${mergedBy} merged the ChangeRequest` })
      : closedByPerson(at)

/**
 * Whether only a person can take this Run's stop on: no PM drives its Task, and no Loop waits on the Run to hear of it,
 * as one does that holds it or runs it unattended. When Kitman cannot tell, a person is asked.
 */
export const stopLeftToPerson = step('stopLeftToPerson', {
  payload: { charge: Charge },
  success: Schema.Boolean,
  run: ({ charge }) =>
    charge.hold || charge.unattended === true
      ? Effect.succeed(false)
      : pmStanding('pm').pipe(
          Effect.map(({ driven }) => !driven),
          Effect.catchTag('StepFailed', () => Effect.succeed(true))
        )
})

/**
 * Waits for a person's answer to a Question without a default until the ChangeRequest closes: the answer, or how the
 * ChangeRequest ended; `Unanswered` when neither came in 30 days.
 */
const answeredOrClosed = <Answer, E, R>(charge: Charge, at: Conducting, answered: Effect.Effect<Answer, E, R>) =>
  Effect.gen(function* () {
    const closed = waitFor('closed', {
      event: 'change_request.closed',
      filter: { changeRequestId: charge.changeRequestId },
      timeout: stopLook
    }).pipe(Effect.catchTag('WaitTimedOut', () => Effect.undefined))

    const settled = yield* first('answeredOrClosed', { answered, closed })

    return settled._tag === 'answered'
      ? { answer: settled.value }
      : (closedBy(charge, at, settled.value, 'Someone else') ?? new Unanswered())
  })

/** Asks a person how a Run that stopped for `reason` goes on, until they answer or the ChangeRequest closes. */
export const stopAsked = step('stopAsked', {
  payload: { charge: Charge, at: Conducting, reason: Schema.String, handsBack: Schema.Boolean },
  success: Schema.Union([TryAgain, LeftStopped, Unanswered, NeedsYou, MergedElsewhere]),
  run: ({ charge, at, reason, handsBack }) =>
    Effect.gen(function* () {
      const answered = ask('stopped', {
        question: `Conductor stopped on this ChangeRequest: ${reason}\n\nNo PM drives its Task, so nothing goes on until you say how.`,
        body: [
          decisionTable(
            ['Field', 'Value'],
            [
              ['ChangeRequest', charge.changeRequestId],
              ['Target', charge.target],
              ['Reason', reason],
              ['Hands back to Build', handsBack ? 'yes' : 'no']
            ]
          )
        ],
        options: [
          {
            id: 'try_again',
            label: 'Try again',
            action: 'Look afresh',
            consequence: 'Looks at the ChangeRequest afresh, with new fix rounds.'
          },
          {
            id: 'stop',
            label: 'Stop here',
            consequence: handsBack
              ? 'Ends the Run; the ChangeRequest stays open, with a Build offer that carries what is open.'
              : 'Ends the Run; the ChangeRequest stays open.'
          }
        ],
        recommendation: {
          option: handsBack ? 'stop' : 'try_again',
          why: handsBack
            ? 'Conductor could not settle it here, and Build fixes and reviews the change as a whole.'
            : 'Once what stopped it is settled, a new look takes the ChangeRequest on to merge.'
        },
        // No default: one is taken at once in a Run nobody attends, so nobody would be asked.
        unanswered: { waits: true }
      })

      const settled = yield* answeredOrClosed(charge, at, answered)

      if (!('answer' in settled)) return settled

      switch (settled.answer) {
        case 'try_again':
          return new TryAgain()
        case 'stop':
          return new LeftStopped()
      }
    })
})

/**
 * What a Run a person has try again starts from: what it learned of the ChangeRequest's reviews, threads and heads,
 * without the counts and heads that made it give up.
 */
const startedAfresh = (at: Conducting): Conducting => ({
  ...unconducted,
  repository: at.repository,
  answered: at.answered,
  replies: at.replies,
  headFindings: at.headFindings,
  headFindingsAt: at.headFindingsAt,
  headScope: at.headScope,
  outOfScopeFindings: at.outOfScopeFindings,
  unranAt: at.unranAt,
  unreviewed: at.unreviewed,
  reviewedHeads: at.reviewedHeads,
  reused: at.reused,
  approvalOf: at.approvalOf,
  ...(at.freshMergeDue === undefined ? undefined : { freshMergeDue: at.freshMergeDue }),
  ...(at.caughtUpFrom === undefined ? undefined : { caughtUpFrom: at.caughtUpFrom }),
  ...(at.redRaised === undefined ? undefined : { redRaised: at.redRaised })
})

/**
 * How a stop goes on: asked of a person when only a person can take it on, it looks at the ChangeRequest again when they
 * say so. Any other stop, and one a person made, stands. The turn goes to the next Run before a person is asked.
 */
const stopSettled = (charge: Charge, end: NeedsYou | HandedBack) =>
  Effect.gen(function* () {
    if (end.byPerson === true) return end

    let { at } = end

    while (yield* stopLeftToPerson({ charge })) {
      at = yield* passTurn(at)

      const answer = yield* stopAsked({ charge, at, reason: end.reason, handsBack: end._tag === 'HandedBack' })

      if (answer._tag === 'LeftStopped') return end

      if (answer._tag === 'TryAgain') return new Again({ at: startedAfresh(at) })

      if (answer._tag !== 'Unanswered') return answer
    }

    return end
  })

/** Stops the Run with what still stands, for Build to fix forward: the hand-back. */
export const handedBack = step('handedBack', {
  payload: { charge: Charge, at: Conducting, ...Standing.fields, ...ByPerson },
  success: HandedBack,
  run: ({ charge, at, reason, open, review: reviewed, byPerson }) =>
    Effect.succeed(
      new HandedBack({
        at,
        reason,
        ...(byPerson === undefined ? undefined : { byPerson }),
        handBack: {
          changeRequestId: charge.changeRequestId,
          words: `Conductor handed ChangeRequest ${charge.changeRequestId} back: ${reason}. Fix it forward on its branch:\n${open}`,
          ...(charge.taskId === undefined ? undefined : { taskId: charge.taskId }),
          // Build's target, over the offer's default of this Run's branch, which is the ChangeRequest's own.
          ...(charge.target === 'HEAD' ? undefined : { branch: charge.target }),
          ...reviewed,
          ...(at.outOfScopeFindings.length === 0 ? undefined : { outOfScopeFindings: at.outOfScopeFindings })
        }
      })
    )
})

/** How long a Step that ran past its budget had an agent on it, telling its waits on answers apart. */
const agentTime = (time: StepTime | undefined) => {
  if (time === undefined) return stepBudget
  const { workedMillis, waitedMillis, otherWaitMillis = 0 } = time

  return [
    timeWords(workedMillis),
    ...(waitedMillis === 0 ? [] : [`waiting on a person for ${timeWords(waitedMillis)}`]),
    ...(otherWaitMillis === 0 ? [] : [`waiting on other answers for ${timeWords(otherWaitMillis)}`])
  ].join(' and ')
}

/** An agent Step ran past its budget; an unanswered Question's reason may mention a time budget in the agent's words. */
const ranPastBudget = (error: unknown): error is StepFailed =>
  error instanceof StepFailed && !isUnansweredQuestion(error.reason) && error.reason.includes('time budget')

/**
 * Ends a look, or a round, that failed past what its Steps settle, with what it knew when the failing Step began: a
 * Question nobody answers in full auto hands the ChangeRequest back, and a budget, a wait or a closed ChangeRequest
 * stops the Run.
 */
const endedOn =
  (charge: Charge, at: Conducting) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | Ended, E | StepError, R | LoopServices> =>
    effect.pipe(
      Effect.catch((error): Effect.Effect<Ended, E | StepError, LoopServices> => {
        // An unanswered Question's reason carries the agent's own words, which may mention a time budget.
        if (error instanceof StepFailed && isUnansweredQuestion(error.reason))
          return handedBack({
            charge,
            at,
            reason: `Step "${error.step}" stopped on a Question nobody answers in full auto`,
            open: error.reason
          })

        if (error instanceof StepFailed && error.reason.includes('time budget'))
          return Effect.succeed(
            new NeedsYou({
              at,
              reason: `Step "${error.step}" ran past its ${stepBudget} budget${
                error.time === undefined ? '' : ` after an agent working on it for ${agentTime(error.time)}`
              }`
            })
          )

        if (error instanceof WaitTimedOut)
          return Effect.succeed(
            new NeedsYou({
              at,
              reason:
                error.event === 'change_request.approval' && at.notCarried !== undefined
                  ? `Nobody approved the head after ${at.notCarried}`
                  : `Nothing happened on the ChangeRequest while waiting for ${error.event}`
            })
          )

        if (error instanceof ChangeRequestClosed)
          return Effect.succeed(
            error.merged
              ? new MergedElsewhere({ at, reason: 'Someone else merged the ChangeRequest' })
              : closedByPerson(at)
          )

        return Effect.fail(error)
      })
    )

/** Whether another round of `kind` may run, `taken` of them having run: past `limit`, only when a person says so. */
export const roundAllowed = step('roundAllowed', {
  payload: {
    kind: Schema.Literals(['ci-fix', 'head-fix']),
    taken: Schema.Int,
    limit: Schema.Int,
    /** What still stands, as the Question names it. */
    standing: Schema.String,
    /** Nobody but a person takes a hand-back on, so the Question waits for one until this ChangeRequest closes. */
    waits: Schema.optional(Schema.Struct({ charge: Charge, at: Conducting }))
  },
  success: Schema.Union([RoundTaken, RoundsSpent, NeedsYou, MergedElsewhere]),
  run: ({ kind, taken, limit, standing, waits }) =>
    Effect.gen(function* () {
      if (taken < limit) return new RoundTaken({ limit })

      const answered = ask('rounds', {
        question: `Conductor has run ${taken} ${kind} rounds, its limit, and ${standing} still stands. Hand the ChangeRequest back to Build?`,
        body: [
          decisionTable(
            ['Field', 'Value'],
            [
              ['Round kind', kind],
              ['Taken', String(taken)],
              ['Limit', String(limit)],
              ['Still standing', standing]
            ]
          )
        ],
        options: [
          {
            id: 'hand_back',
            label: 'Hand back to Build',
            action: 'Hand back',
            consequence: 'Stops here; the ChangeRequest stays open, with a Build offer that carries what is open.'
          },
          {
            id: 'one_more_round',
            label: 'One more round',
            action: 'Run one more',
            consequence: `Runs one more ${kind} round here.`
          }
        ],
        recommendation: {
          option: 'hand_back',
          why: 'More rounds here have not settled it, and Build fixes and reviews the change as a whole.'
        },
        // A full-auto Team stops the loop rather than going round again.
        ...(waits === undefined
          ? { unanswered: { applies: 'hand_back', on: '1 hour' }, auto: 'hand_back' }
          : { unanswered: { waits: true } })
      })

      const settled =
        waits === undefined ? { answer: yield* answered } : yield* answeredOrClosed(waits.charge, waits.at, answered)

      if (!('answer' in settled)) return settled._tag === 'Unanswered' ? new RoundsSpent() : settled

      switch (settled.answer) {
        case 'hand_back':
          return new RoundsSpent(waits === undefined ? {} : { byPerson: true })
        case 'one_more_round':
          return new RoundTaken({ limit: limit + 1 })
      }
    })
})

/**
 * What the last fix round pushed from `pipeline`, the head it started from, which the forge can show for a while after
 * the push: on a Runner it runs the pipeline at the Run's own head, which is what the round pushed; otherwise the head
 * of the forge's next pipeline says. A round that left a change but has no such pipeline yet is looked at again, three
 * times at most.
 */
export const pushSeen = step('pushSeen', {
  payload: { charge: Charge, at: Conducting, pipeline: PipelineStatus, fixedFrom: FixedFrom },
  success: Schema.Union([Again, Onward, ...Ended]),
  run: ({ charge, at, pipeline, fixedFrom }) =>
    Effect.gen(function* () {
      const nothing = new Onward({ at: { ...at, fixedFrom: undefined } })

      if (pipeline.runnerChecks === undefined) {
        if (!fixedFrom.changed) return nothing

        const woke = yield* pipelineMoved('fix-pushed', charge.changeRequestId, pipeline, '5 minutes').pipe(
          Effect.catchTag('WaitTimedOut', () => Effect.undefined)
        )

        const head = woke?.payload.head

        if (Schema.is(Schema.String)(head) && head !== pipeline.head)
          return new Again({ at: { ...at, pushed: { head, stale: 0, by: 'the fix' } } })

        const looks = fixedFrom.looks + 1

        if (looks < 3) return new Again({ at: { ...at, fixedFrom: { ...fixedFrom, looks } } })

        return new NeedsYou({
          at,
          reason: `The fix from ${fixedFrom.head} left a change, but the forge showed no pipeline on a new head after three looks`
        })
      }

      const ran = yield* runOnRunner(charge.changeRequestId, 'fix', undefined, pipeline.runnerChecks)

      if ('failed' in ran)
        return new NeedsYou({ at, reason: `The pipeline could not run on the Runner: ${ran.failed}` })

      if (ran.revision === pipeline.head) return nothing

      return new Again({
        at: {
          ...at,
          ranOnRunner: withAdded(at.ranOnRunner, ran.revision),
          pushed: { head: ran.revision, stale: 0, by: 'the fix' }
        }
      })
    })
})

/**
 * Approves the head of `pipeline` with the passed Review of the whole change at it that another Run recorded, such as
 * the Build that shipped it, rather than reviewing it again; later heads are reviewed only since it. Like its own review,
 * it leaves a head with tests verify never ran unapproved until a person chooses to merge it. `Again` once it stands for
 * the head's review, so the next read shows its approval.
 */
export const reviewReused = step('reviewReused', {
  payload: {
    charge: Charge,
    at: Conducting,
    pipeline: PipelineStatus,
    reviewed: Schema.Struct({ review: Schema.String, notRun: Schema.optional(Schema.Array(Schema.String)) })
  },
  success: Schema.Union([Again, Onward]),
  run: ({ charge, at: before, pipeline, reviewed }) =>
    Effect.gen(function* () {
      const { head } = pipeline
      const at = { ...before, reuseTried: withAdded(before.reuseTried, head) }
      const notRun = [...new Set([...(charge.notRun ?? []), ...(reviewed.notRun ?? [])])]
      const reused = [...at.reused, { review: reviewed.review, head }]

      if (notRun.length > 0)
        return new Again({
          at: {
            ...at,
            unranAt: [...at.unranAt, { head, notRun, reuses: reviewed.review }],
            reviewedHeads: withAdded(at.reviewedHeads, head),
            reused
          }
        })

      const recorded = yield* approveChangeRequest('reuse', {
        changeRequestId: charge.changeRequestId,
        head,
        summary: `Review ${reviewed.review} passed the whole change at ${head}, so Conductor approves it without reviewing it again.`,
        reuses: reviewed.review
      }).pipe(
        Effect.catchTag('StepFailed', error => Effect.succeed({ approved: false as const, reason: error.reason }))
      )

      if (!recorded.approved) return new Onward({ at })

      return new Onward({
        at: {
          ...at,
          approvalOf: [...at.approvalOf, { head, approval: recorded.reviewId }],
          reviewedHeads: withAdded(at.reviewedHeads, head),
          reused
        }
      })
    })
})

/**
 * Merges the target branch in, holding the target's turn only when it has it already, and carries the approval to the head it pushes when the merge
 * left the branch's own change as it was. A conflict it cannot settle hands the ChangeRequest back to Build, or stops a
 * held Run for a person.
 */
export const caughtUp = step('caughtUp', {
  payload: {
    charge: Charge,
    at: Conducting,
    head: Schema.String,
    targetHead: Schema.optional(Schema.String),
    forBlocker: Schema.optional(Schema.Boolean)
  },
  success: Schema.Union([Again, ...Ended]),
  run: ({ charge, at: before, head, targetHead, forBlocker }) =>
    Effect.gen(function* () {
      const { changeRequestId, target, hold } = charge

      const synced = yield* level({
        changeRequestId,
        head,
        agent: 'implementer',
        target,
        ...(before.unreviewed === undefined ? undefined : { unreviewed: before.unreviewed.files })
      }).pipe(Effect.catchTag('Conflict', conflict => Effect.succeed(conflict)))

      if (synced._tag === 'Conflict') {
        const reason = `Merging ${target} in conflicts on ${synced.files.join(', ')}: ${synced.reason}`

        if (hold) return new NeedsYou({ at: before, reason, conflicts: synced.files })

        return yield* handedBack({
          charge,
          at: before,
          reason,
          open: synced.files.map(file => `- ${file}`).join('\n')
        })
      }

      if (synced._tag === 'Level') return new Again({ at: { ...before, lastSync: 'up_to_date' } })
      const merged = { ...before, lastSync: 'merged' as const }
      const caught = synced.head === undefined ? undefined : { head: synced.head, from: synced.from }
      const { unreviewed } = merged

      const reviewing =
        synced.unreviewed.length === 0
          ? { unreviewed: undefined, notCarried: synced.carried ? undefined : synced.why }
          : caught !== undefined && unreviewed !== undefined
            ? {
                // With no fix since the files' merge, the review need not cover this merge's target commits; otherwise
                // `since` keeps covering the fixes, and this merge with them.
                unreviewed:
                  caught.from === unreviewed.synced
                    ? { ...unreviewed, files: synced.unreviewed, synced: caught.head }
                    : { ...unreviewed, files: synced.unreviewed }
              }
            : caught !== undefined
              ? {
                  notCarried: undefined,
                  unreviewed: {
                    files: synced.unreviewed,
                    synced: caught.head,
                    sync: synced.sync,
                    from: caught.from,
                    earlier: []
                  }
                }
              : undefined

      const at = { ...merged, ...reviewing }

      if (caught === undefined) return new Again({ at })

      const pushedAt = {
        ...at,
        pushed: { head: caught.head, stale: 0, by: 'the catch-up' },
        reviewOnceShown: caught.head,
        pipelineFirst: caught.head,
        syncedFor:
          targetHead === undefined ? at.syncedFor : withAdded(at.syncedFor, syncedKey(caught.head, targetHead)),
        blockerSynced: forBlocker === true ? withAdded(at.blockerSynced, caught.head) : at.blockerSynced,
        reviewedHeads: synced.carried ? withAdded(at.reviewedHeads, caught.head) : at.reviewedHeads,
        approvalOf:
          synced.carried && synced.approval !== undefined
            ? [...at.approvalOf, { head: caught.head, approval: synced.approval }]
            : at.approvalOf,
        ...(charge.head !== undefined && approvedToMerge(charge, at, head)
          ? { caughtUpFrom: withAdded(at.caughtUpFrom ?? [], caught.head) }
          : undefined)
      }

      // The forge can show the old head for a moment after the push; the next look reads it once it shows this one.
      const ended = yield* waitFor('pushed', {
        event: 'change_request.mergeable',
        filter: { changeRequestId, head: caught.head },
        timeout: '5 minutes'
      }).pipe(
        Effect.asVoid,
        Effect.catchTag('WaitTimedOut', () => Effect.void),
        // Ends with the turn it holds, for the Run to let go.
        endedOn(charge, pushedAt)
      )

      return ended ?? new Again({ at: pushedAt })
    })
})

/** Why the Runner could run none of the pipeline's failing checks; `undefined` once one shows a failure of its own. */
const runnerFailure = (pipeline: PipelineStatus) =>
  Effect.gen(function* () {
    if (!failingOnRunner(pipeline)) return undefined

    const failed = pipeline.jobs.filter(job => job.status === 'failed')

    const logs = failed.flatMap(({ name, logTail }) =>
      logTail === undefined || failedTestsIn(logTail).length > 0 ? [] : [{ name, log: logTail }]
    )

    if (logs.length < failed.length) return undefined

    const { stopped, summary } = yield* stoppedAmong(pipeline.head, logs)

    return failed.every(({ name }) => stopped.includes(name)) ? summary : undefined
  })

/**
 * How the head of the target branch does on the failing checks: the forge's own checks on it, and the rest of the
 * repository's Runner checks run there on a Runner. One the Runner stopped there is neither failed nor passed.
 */
export const targetChecked = step('targetChecked', {
  payload: { charge: Charge, pipeline: PipelineStatus },
  success: OnTarget,
  run: ({ charge, pipeline }) =>
    Effect.gen(function* () {
      const failing = failingJobs(pipeline)
      const onForge = (pipeline.target?.jobs ?? []).filter(job => failing.includes(job.name))
      const failed = onForge.flatMap(job => (job.status === 'failed' ? [job.name] : []))
      const passed = onForge.flatMap(job => (job.status === 'success' ? [job.name] : []))

      const onRunner = failing.filter(
        name => !failed.includes(name) && !passed.includes(name) && (pipeline.runnerChecks ?? []).includes(name)
      )

      if (onRunner.length === 0) return { failed, passed }

      // A failure at the target's tree is run again, not reused: a red target holds the Run until it passes.
      const atTarget = yield* verify('target-check', {
        revision: `origin/${charge.target}`,
        checks: onRunner,
        rerunFailed: true
      }).pipe(Effect.catchTag('StepFailed', () => Effect.undefined))

      const ran = atTarget?.checks.filter(check => onRunner.includes(check.name)) ?? []

      const { own, stopped, summary } = yield* failuresJudged(
        atTarget ?? { revision: charge.target },
        ran.filter(check => check.status === 'failed')
      )

      return {
        failed: [...failed, ...own.map(check => check.name)],
        passed: [...passed, ...ran.flatMap(check => (check.status === 'passed' ? [check.name] : []))],
        ...(stopped.length === 0 ? undefined : { stopped: { stopped, summary } })
      }
    })
})

/**
 * Reads a red target again, a pipeline run after the last wait. While nothing moved it runs the failing checks there
 * again when `recheck` asks, and waits once more unless one passed.
 */
export const targetReread = step('targetReread', {
  payload: {
    charge: Charge,
    repository: Schema.optional(Schema.String),
    pipeline: PipelineStatus,
    recheck: Schema.optional(Schema.Boolean)
  },
  success: Schema.Union([TargetMoved, Rechecked, Waited]),
  run: ({ charge, repository, pipeline, recheck }) =>
    Effect.gen(function* () {
      const again = yield* pipelineStatus('target-read', { changeRequestId: charge.changeRequestId })

      if (again.head !== pipeline.head || again.target?.head !== pipeline.target?.head) return new TargetMoved()

      if (recheck === true) {
        const onTarget = yield* targetChecked({
          charge,
          pipeline: again.target === undefined ? pipeline : { ...pipeline, target: again.target }
        })

        const passing = failingJobs(pipeline).filter(name => onTarget.passed.includes(name))

        if (passing.length > 0) return new Rechecked({ passing })
      }

      const woke = yield* waitFor('target-moved', {
        ...redTargetWait(charge, repository, pipeline.readAt),
        timeout: pipelineRun
      }).pipe(Effect.catchTag('WaitTimedOut', () => Effect.undefined))

      return new Waited({ woke })
    })
})

/** How many commits down the target's first-parent line Conductor runs a red target's failing checks. */
const redTraceDepth = 3

/**
 * Runs the red target's failing checks at `revision`, its head or a commit below it; none when they could not run, and
 * `stopped`, with why, for one the Runner stopped.
 */
export const belowChecked = step('belowChecked', {
  payload: { revision: Schema.String, checks: Schema.Array(Schema.String) },
  success: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      status: Schema.Literals(['passed', 'failed', 'stopped']),
      why: Schema.optional(Schema.String)
    })
  ),
  run: ({ revision, checks }) =>
    Effect.gen(function* () {
      const checked = yield* verify('below', { revision, checks }).pipe(
        Effect.catchTag('StepFailed', () => Effect.undefined)
      )

      const ran = checked?.checks.filter(check => checks.includes(check.name)) ?? []

      const { stopped, summary } = yield* failuresJudged(
        checked ?? { revision },
        ran.filter(check => check.status === 'failed')
      )

      return ran.map(({ name, status }) =>
        stopped.includes(name) ? { name, status: 'stopped' as const, why: summary } : { name, status }
      )
    })
})

/** What turned the target red, as far as Conductor traced it down the target's first-parent line. */
export const RedTarget = Schema.Struct({
  /** The failing checks seen failing at the target's head: run there by Conductor, or read there from the forge. */
  checks: Schema.Array(Schema.String),
  /** The failing checks not seen failing at the target's head: they passed there, or could not be run or read. */
  unconfirmed: Schema.optional(Schema.Array(Schema.String)),
  /** What stopped the unconfirmed checks the Runner could not run at the target's head. */
  stoppedBy: Schema.optional(Schema.String),
  /** The target's head the checks fail at, where Kitman resolved or the forge read it. */
  targetHead: Schema.optional(Schema.String),
  /** The first commit at which the checks fail while its first parent passes them. */
  introduced: Schema.optional(
    Schema.Struct({
      commit: Schema.String,
      subject: Schema.optional(Schema.String),
      changeRequest: Schema.optional(Schema.Struct({ number: Schema.String, title: Schema.String, url: Schema.String }))
    })
  ),
  /** How many commits below the head the checks were seen failing at too. */
  failingBelow: Schema.Int,
  /** The forge ran the checks, which it reads at the target's head alone. */
  onForge: Schema.optional(Schema.Boolean)
})

type RedTarget = typeof RedTarget.Type

const unconfirmedOf = (failing: readonly string[], confirmed: readonly string[]) => {
  const unconfirmed = failing.filter(name => !confirmed.includes(name))

  return unconfirmed.length === 0 ? undefined : { unconfirmed }
}

/**
 * Runs the target's failing Runner checks at its pinned head, then down its first-parent line, up to `redTraceDepth`
 * commits, for the commit that turned them red. The forge's checks run at the target's head alone, so they are read
 * there and trace no further.
 */
export const redTargetTraced = step('redTargetTraced', {
  payload: { charge: Charge, pipeline: PipelineStatus },
  success: RedTarget,
  run: ({ charge, pipeline }) =>
    Effect.gen(function* () {
      const failing = failingJobs(pipeline)
      const forgeJobs = pipeline.target?.jobs ?? []

      const onRunner = failing.filter(
        name => !forgeJobs.some(job => job.name === name) && (pipeline.runnerChecks ?? []).includes(name)
      )

      if (onRunner.length === 0) {
        const seenHead = pipeline.target?.head
        const failed = failing.filter(name => forgeJobs.some(job => job.name === name && job.status === 'failed'))

        return {
          checks: failed,
          ...unconfirmedOf(failing, failed),
          failingBelow: 0,
          onForge: true,
          ...(seenHead === undefined ? undefined : { targetHead: seenHead })
        }
      }

      // Pinned, so a merge into the target while it traces does not move the commits it runs.
      const [targetHead] = yield* resolveRevisions('target-head', [`origin/${charge.target}`]).pipe(
        Effect.catchTag('StepFailed', () => Effect.succeed([]))
      )

      if (targetHead === undefined) return { checks: [], unconfirmed: onRunner, failingBelow: 0 }

      // Only a failure seen at the pinned head is the target's to trace: the wait may follow no run there, or an older one.
      const atHead = yield* belowChecked({ revision: targetHead, checks: onRunner })
      const red = atHead.flatMap(check => (check.status === 'failed' ? [check.name] : []))
      const stoppedBy = atHead.find(check => check.status === 'stopped')?.why

      const confirmed = {
        checks: red,
        ...unconfirmedOf(onRunner, red),
        ...(stoppedBy === undefined ? undefined : { stoppedBy }),
        targetHead
      }

      if (red.length === 0) return { ...confirmed, failingBelow: 0 }

      for (let below = 1; below <= redTraceDepth; below++) {
        const ran = yield* belowChecked({ revision: `${targetHead}~${below}`, checks: red })

        // The line ends there, or the checks could not run: what turned it red is out of reach.
        if (ran.length < red.length || ran.some(check => check.status === 'stopped'))
          return { ...confirmed, failingBelow: below - 1 }

        if (ran.some(check => check.status === 'failed')) continue

        const introduced = below === 1 ? targetHead : `${targetHead}~${below - 1}`

        const found = yield* compare('introduced', { base: `${targetHead}~${below}`, head: introduced }).pipe(
          Effect.catchTag('StepFailed', () => Effect.undefined)
        )

        const change = found?.ahead.changeRequests[0]
        const subject = found?.ahead.messages?.[0]?.split('\n')[0]

        return {
          ...confirmed,
          failingBelow: below - 1,
          introduced: {
            commit: found?.head ?? introduced,
            ...(subject === undefined || subject === '' ? undefined : { subject }),
            ...(change === undefined
              ? undefined
              : { changeRequest: { number: change.number, title: change.title, url: change.url } })
          }
        }
      }

      return { ...confirmed, failingBelow: redTraceDepth }
    })
})

const failVerb = (checks: readonly string[]) => (checks.length === 1 ? 'fails' : 'fail')

const wasVerb = (checks: readonly string[]) => (checks.length === 1 ? 'was' : 'were')

/** Where a red target's failure came from, in a sentence. */
const redTargetTold = (target: string, red: RedTarget) => {
  const at = red.targetHead ?? `the head of ${target}`
  const unconfirmed = red.unconfirmed ?? []
  const stopped = red.stoppedBy === undefined ? '' : ` ${infrastructureReason(red.stoppedBy)}`

  if (red.checks.length === 0)
    return red.targetHead === undefined && red.onForge !== true
      ? `Kitman could not resolve the head of ${target} to run ${listed(unconfirmed)} there, so it names no commit that turned it red.`
      : `${listed(unconfirmed)} ${wasVerb(unconfirmed)} not seen failing at ${at}, so Conductor names no commit that turned ${target} red.${stopped}`

  const besides =
    unconfirmed.length === 0 ? '' : ` ${listed(unconfirmed)} ${wasVerb(unconfirmed)} not seen failing at ${at}.`

  return `${redTargetFound(target, red, at)}${besides}${stopped}`
}

const redTargetFound = (target: string, red: RedTarget, at: string) => {
  const checks = listed(red.checks)
  const { introduced } = red

  if (introduced !== undefined) {
    const by =
      introduced.changeRequest !== undefined
        ? ` (${introduced.changeRequest.title}, ${introduced.changeRequest.url})`
        : introduced.subject === undefined
          ? ''
          : ` (${introduced.subject})`

    return `${checks} first ${failVerb(red.checks)} on ${target} at ${introduced.commit}${by}; its parent passes.`
  }

  if (red.failingBelow > 0)
    return `${checks} ${failVerb(red.checks)} at ${at} and the ${red.failingBelow} commits below it, so what turned ${target} red is older.`

  const them = red.checks.length === 1 ? 'it' : 'them'

  if (red.onForge === true)
    return `${checks} ${failVerb(red.checks)} at ${at}, where the forge ran ${them}; Kitman runs the forge's checks at the target's head alone, so it names no earlier commit.`

  return `${checks} ${failVerb(red.checks)} at ${at}; Kitman could not run ${them} below that to find the commit that turned ${target} red.`
}

/** Names a red target Conductor raised: the head that failed, the checks and the target's head it read. */
const redTargetKey = (pipeline: PipelineStatus) =>
  [pipeline.head, listed(failingJobs(pipeline)), pipeline.target?.head ?? ''].join(' ')

/**
 * Traces what turned the target red and raises it as a Task for the checks seen failing at the target's head, filed
 * once per target, introducing commit and checks while open, so the PM and people see what holds every ChangeRequest
 * into the target. What it found, in a sentence, with the Task's key when filed.
 */
export const redTargetRaised = step('redTargetRaised', {
  payload: { charge: Charge, pipeline: PipelineStatus },
  success: Schema.Struct({ told: Schema.String, taskKey: Schema.optional(Schema.String) }),
  run: ({ charge, pipeline }) =>
    Effect.gen(function* () {
      const { target } = charge
      const red = yield* redTargetTraced({ charge, pipeline })
      const told = redTargetTold(target, red)

      // Nothing seen failing at the target's head is the target's to raise.
      if (red.checks.length === 0) return { told }

      const checks = listed(red.checks)
      const commit = red.introduced?.commit

      const filed = yield* followUp('red-target', {
        kind: 'red-target',
        // An untraced failure keeps one Task however often the target moves while it stays red.
        subject: [target, ...(commit === undefined ? [] : [commit]), ...red.checks],
        title: `${target} ${failVerb(red.checks)} ${checks}${commit === undefined ? '' : ` since ${commit.slice(0, 12)}`}`,
        body: [
          `Conductor found ${target} red: ${told}`,
          `It waits for ${target} to change rather than fix ${pipeline.head}, since no fix on a ChangeRequest can mend the target. Every ChangeRequest into ${target} waits on it.`
        ].join('\n\n'),
        acceptanceCriteria: [`${checks} ${red.checks.length === 1 ? 'passes' : 'pass'} at the head of ${target}`],
        promise: `${target} passes ${checks} again, so the ChangeRequests into it can land.`,
        outcome: 'bug',
        existing: 'keep'
      }).pipe(
        Effect.map(result => result.taskKey),
        // A Run with no Task above it, or one not lent `create_tasks`, still says so in its note.
        Effect.catchTags({ StepFailed: () => Effect.undefined, CapabilityDenied: () => Effect.undefined })
      )

      return { told, ...(filed === undefined ? undefined : { taskKey: filed }) }
    })
})

/** Records why it waits rather than fixing, then waits for something to merge into the target. */
export const waitedOut = step('waitedOut', {
  payload: { charge: Charge, at: Conducting, pipeline: PipelineStatus, why: Schema.String },
  success: Schema.Union([Again, ...Ended]),
  run: ({ charge, at: before, pipeline, why }) =>
    Effect.gen(function* () {
      const passed = yield* passTurn(before)
      const key = redTargetKey(pipeline)
      const raised = (passed.redRaised ?? []).includes(key) ? undefined : yield* redTargetRaised({ charge, pipeline })
      const at = raised === undefined ? passed : { ...passed, redRaised: withAdded(passed.redRaised ?? [], key) }

      const told =
        raised === undefined
          ? ''
          : `. ${raised.told}${raised.taskKey === undefined ? '' : ` Raised as ${raised.taskKey}.`}`

      yield* note('target-red', {
        text: `Conductor is waiting for ${charge.target} to change instead of fixing ${pipeline.head}: ${why}${told}`
      }).pipe(Effect.catchTag('StepFailed', () => Effect.void))

      // Only a read that names the target's head can tell a push straight to it, which makes no Event.
      const targetHead = pipeline.target?.head

      const first = yield* waitFor('target-moved', {
        ...redTargetWait(charge, at.repository, pipeline.readAt),
        timeout: pipelineRun
      }).pipe(Effect.catchTag('WaitTimedOut', () => Effect.undefined))

      const failing = failingJobs(pipeline)

      const wokeBy = (woke: LoopEvent | undefined) =>
        closedBy(charge, at, woke, 'Someone else') ??
        new Again({ at: { ...at, redTarget: { head: pipeline.head, targetHead, moved: woke !== undefined } } })

      // Going round with `redTarget` as it stands merges in a target that moved, else checks it there again.
      const steerRead = Effect.as(
        note('steer-read', {
          text: `Conductor read a steer while it waited for ${charge.target}: it weighs the failure at ${pipeline.head} again now, merging in ${charge.target} if it moved, else running ${listed(failing)} there once more. An agent Step reads the steer's words when one runs; while ${charge.target} still fails as ${pipeline.head} does, none does.`
        }).pipe(Effect.catchTag('StepFailed', () => Effect.void)),
        wokeBy(undefined)
      )

      const ended = (woke: LoopEvent | undefined) =>
        woke?.type === steered.event ? steerRead : Effect.succeed(wokeBy(woke))

      if (first !== undefined) return yield* ended(first)

      // Reading again each pipeline run is part of this one look, so it costs no look of its own.
      for (let look = 2; look <= targetLooks; look++) {
        const again = yield* targetReread({
          charge,
          repository: at.repository,
          pipeline,
          recheck: targetRechecks.includes(look)
        })

        if (again._tag === 'TargetMoved') return wokeBy(undefined)

        if (again._tag === 'Rechecked') {
          yield* note('target-rechecked', {
            text: `${charge.target} passes ${listed(again.passing)} now, run again at the same head: Conductor stops waiting and weighs the failure at ${pipeline.head} again`
          }).pipe(Effect.catchTag('StepFailed', () => Effect.void))

          // Going round without `redTarget` weighs the failure afresh, as this branch's own: a ci-fix.
          return new Again({ at: { ...at, redTarget: undefined } })
        }

        if (again.woke !== undefined) return yield* ended(again.woke)
      }

      return wokeBy(undefined)
    })
})

/** The pipeline's failing Runner checks failed again at its head, with the tests each failed, less any the Runner stopped. */
export class FailedAgain extends Schema.TaggedClass<FailedAgain>()('FailedAgain', {
  checks: Schema.Array(FailingCheck),
  stopped: Schema.optional(RunnerStopped)
}) {}

/** Notes `text` on the Task, or comments it on the ChangeRequest when the note fails, as on a Run with no Task. */
const recorded = (name: string, changeRequestId: string, text: string) =>
  note(name, { text }).pipe(
    Effect.catchTag('StepFailed', () =>
      comment(`${name}-comment`, { changeRequestId, body: text }).pipe(Effect.catchTag('StepFailed', () => Effect.void))
    )
  )

const failingAgain = 'failing-again'

/**
 * Runs a ci-fix's failing Runner checks again at the head before any round is spent on it: `Onward` when they pass
 * there now, so the failure was stale, `NeedsYou` when the Runner stopped every one that failed, or `FailedAgain` with
 * what still fails.
 */
/** What `failureRechecked` found when it ran failing checks again at the head: `Onward` when stale. */
export const failureRechecked = step('failureRechecked', {
  payload: {
    charge: Charge,
    at: Conducting,
    pipeline: PipelineStatus,
    recordStale: Schema.optional(Schema.Boolean)
  },
  success: Schema.Union([
    Schema.TaggedStruct('Onward', {
      at: Conducting,
      stale: Schema.optionalKey(Schema.Boolean),
      /** The verify Step they passed in, when that is not `failing-again`. */
      passedIn: Schema.optionalKey(Schema.String)
    }),
    FailedAgain,
    NeedsYou
  ]),
  run: ({ charge, at, pipeline, recordStale = true }) =>
    Effect.gen(function* () {
      const failing = failingJobs(pipeline)
      const isFailing = ({ name }: { readonly name: string }) => failing.includes(name)

      // Once the pipeline's own failures pass, any other new failure is what keeps the head from passing.
      const judged = (failed: VerifyResult['checks']) =>
        failed.some(isFailing) ? failed.filter(isFailing) : newFailures(failed)

      const settled = yield* settledPastOverload(
        failingAgain,
        { revision: pipeline.head, checks: pipeline.runnerChecks ?? [], rerunFailed: true },
        judged
      ).pipe(Effect.catchTag('StepFailed', () => Effect.undefined))

      const again = settled?.result
      const passedIn = settled?.step ?? failingAgain

      const failedAgain = judged((again?.checks ?? []).filter(check => check.status === 'failed'))

      const { own, stopped, summary } = yield* failuresJudged(again ?? { revision: pipeline.head }, failedAgain)

      if (stopped.length > 0 && own.length === 0) return new NeedsYou({ at, reason: infrastructureReason(summary) })

      if (again?.passed !== true || failedAgain.length > 0)
        return new FailedAgain({
          checks: own.filter(isFailing).map(check => ({ name: check.name, failedTests: check.failedTests ?? [] })),
          ...(stopped.length === 0 ? undefined : { stopped: { stopped, summary } })
        })

      if (recordStale) {
        yield* reportPipeline('failing-again-report', {
          changeRequestId: charge.changeRequestId,
          verification: passedIn
        })
        yield* recorded(
          'ci-fix-stale',
          charge.changeRequestId,
          `Conductor ran no ci-fix: ${listed(failing)} passed at ${pipeline.head} when Kitman ran them again there, so the failure was stale`
        )
      }

      return {
        _tag: 'Onward' as const,
        at,
        ...(recordStale ? undefined : { stale: true, ...(passedIn === failingAgain ? undefined : { passedIn }) })
      }
    })
})

/** What a ci-fix at `pipeline`'s head fixes, in words. */
const fixingWords = (pipeline: PipelineStatus, failedAgain: readonly FailingCheck[] | undefined) => {
  const fixing = failedAgain ?? failingChecksOf(pipeline)

  return fixing.length === 0 ? 'a failing pipeline that names no failing job' : checkWords(fixing)
}

/** Records, before the ci-fix agent starts, the failing checks and tests it fixes. */
export const ciFixAimed = step('ciFixAimed', {
  payload: {
    charge: Charge,
    pipeline: PipelineStatus,
    failedAgain: Schema.optional(Schema.Array(FailingCheck)),
    inQueue: Schema.optionalKey(Schema.Literal(true))
  },
  run: ({ charge, pipeline, failedAgain, inQueue }) =>
    recorded(
      'ci-fix-target',
      charge.changeRequestId,
      `Conductor's ci-fix at ${pipeline.head} fixes ${inQueue === true ? 'what failed in the merge queue: ' : ''}${fixingWords(pipeline, failedAgain)}`
    )
})

/** Stops a ci-fix that ran past its budget as needs you, recording what it tried and what still fails. */
export const ciFixOverran = step('ciFixOverran', {
  payload: {
    charge: Charge,
    at: Conducting,
    pipeline: PipelineStatus,
    failedAgain: Schema.optional(Schema.Array(FailingCheck)),
    step: Schema.String,
    time: Schema.optional(StepTime)
  },
  success: NeedsYou,
  run: ({ charge, at, pipeline, failedAgain, step: overran, time }) =>
    Effect.gen(function* () {
      const rerun =
        failedAgain === undefined
          ? ''
          : `running ${listed(failedAgain.map(check => check.name))} again on the Runner, which failed again, then `

      const tried = `${rerun}an agent fixing it for ${agentTime(time)}, which pushed nothing`
      const failing = fixingWords(pipeline, failedAgain)

      yield* recorded(
        'ci-fix-budget',
        charge.changeRequestId,
        `Conductor's ci-fix at ${pipeline.head} ran past its ${stepBudget} budget. It tried ${tried}. Still failing at ${pipeline.head}: ${failing}`
      )

      return new NeedsYou({
        at,
        reason: `Step "${overran}" ran past its ${stepBudget} budget after ${tried}; still failing at ${pipeline.head}: ${failing}`
      })
    })
})

/**
 * Has the implementer fix a failing pipeline, after ruling out a flake and a target branch that fails the same check;
 * `failedAgain` names the checks Kitman found failing again at the head, so it rules out no flake,
 * and `stoppedAgain` those the Runner stopped there. With `inQueue` it fixes what failed in the forge's merge queue.
 */
export const ciFixed = step('ciFixed', {
  payload: {
    target: Schema.String,
    pipeline: PipelineStatus,
    onTarget: OnTarget,
    failedAgain: Schema.optional(Schema.Array(FailingCheck)),
    stoppedAgain: Schema.optional(RunnerStopped),
    inQueue: Schema.optionalKey(Schema.Literal(true))
  },
  success: CiFix,
  run: ({ target, pipeline, onTarget, failedAgain, stoppedAgain, inQueue }) =>
    implementer('ci-fix', {
      prompt:
        inQueue === true
          ? queueFixPrompt(pipeline, target)
          : ciFixPrompt(pipeline, target, onTarget, failedAgain, stoppedAgain),
      output: CiFix,
      timeout: stepBudget
    })
})

/** Runs a failing pipeline again once, on the Runner or the forge, when the ci-fix found its failure a flake. */
export const reran = step('reran', {
  payload: {
    charge: Charge,
    at: Conducting,
    pipeline: PipelineStatus,
    summary: Schema.String,
    rerun: CiFix.fields.reran
  },
  success: Schema.Union([Again, ...Ended]),
  run: ({ charge, at, pipeline, summary, rerun: ranAgain }) =>
    Effect.gen(function* () {
      const { changeRequestId } = charge

      if (pipeline.source === 'reported') {
        // Only a pipeline that runs on the Runner can be run again; nothing on the forge can run a report.
        if (pipeline.runnerChecks === undefined) {
          const passed = [
            ...(at.passedOnRerun ?? []),
            ...(ranAgain?.revision === pipeline.head ? [{ head: pipeline.head, jobs: ranAgain.passed }] : [])
          ]

          if (!passedWhenRerun(passed, pipeline))
            return new NeedsYou({
              at,
              reason: `The ci-fix did not show every failing job of the pipeline at ${pipeline.head} passing there when run again: ${summary}`
            })

          return new Again({ at: { ...at, reranHeads: [...at.reranHeads, pipeline.head], passedOnRerun: passed } })
        }

        if (at.reranHeads.includes(pipeline.head))
          return new NeedsYou({ at, reason: `The failing job failed again when run again on the Runner: ${summary}` })

        const ran = yield* runOnRunner(changeRequestId, 'rerun', pipeline.head, pipeline.runnerChecks)
        const rerun = { ...at, reranHeads: [...at.reranHeads, pipeline.head] }

        if ('failed' in ran)
          return new NeedsYou({ at: rerun, reason: `The pipeline could not run on the Runner: ${ran.failed}` })

        return new Again({ at: rerun })
      }

      if (at.reranHeads.includes(pipeline.head))
        return new NeedsYou({ at, reason: `The failing job failed again when run again on the forge: ${summary}` })

      const refused = yield* rerunPipeline('rerun', { changeRequestId }).pipe(
        Effect.as(undefined),
        Effect.catchTag('StepFailed', error => Effect.succeed(error.reason))
      )

      if (refused !== undefined)
        return new NeedsYou({
          at,
          reason: `The failed jobs passed when the ci-fix ran them, but Conductor could not run them again on the forge. Run them again there, then start Conductor again. ${refused}. The ci-fix said: ${summary}`
        })

      // Read again, as a job that ended before the rerun is no news of it.
      const shown = asRequired(yield* pipelineStatus('rerun-read', { changeRequestId }))

      // Until the forge reports the rerun, a read still shows the failure it reran.
      if (shown.head === pipeline.head && shown.status === 'failed')
        yield* pipelineMoved('rerun-wait', changeRequestId, shown).pipe(
          Effect.catchTag('WaitTimedOut', () => Effect.void)
        )

      return new Again({ at: { ...at, reranHeads: [...at.reranHeads, pipeline.head] } })
    })
})

/** Posts one reply on its review thread. */
export const replied = step('replied', {
  payload: { changeRequestId: Schema.String, threadId: Schema.String, reply: Schema.String },
  key: ({ threadId }) => threadId,
  run: ({ changeRequestId, threadId, reply }) => comment('reply', { changeRequestId, threadId, body: reply })
})

/**
 * Answers each review thread nobody answered since its last comment, on the thread: `Again` when a reply changed the
 * code, so the head it pushed is checked.
 */
export const answered = step('answered', {
  payload: { charge: Charge, at: Conducting },
  success: Schema.Union([Again, Onward]),
  run: ({ charge, at: before }) =>
    Effect.gen(function* () {
      const { changeRequestId } = charge

      const threads = (yield* reviewThreads('threads', { changeRequestId })).threads.filter(
        thread => !before.answered.includes(threadKey(thread))
      )

      if (threads.length === 0) return new Onward({ at: before })

      const at = yield* passTurn(before)

      const answers = yield* implementer('comments', {
        prompt: repliesPrompt(threads),
        output: Replies,
        timeout: stepBudget
      })

      for (const answer of answers.replies)
        yield* replied({ changeRequestId, threadId: answer.threadId, reply: answer.reply })

      const replies = {
        ...at,
        replies: at.replies + answers.replies.length,
        answered: [...at.answered, ...threads.map(thread => `${thread.id}:${thread.comments.length + 1}`)]
      }

      return answers.replies.some(answer => answer.changed) ? new Again({ at: replies }) : new Onward({ at: replies })
    })
})

/** Reviews the files a catch-up merge settled, at the head of `pipeline`, and approves it on a pass. */
export const filesReviewed = step('filesReviewed', {
  payload: { charge: Charge, at: Conducting, pipeline: PipelineStatus, files: Unreviewed },
  success: Schema.Union([Wanted, Passed]),
  run: ({ charge, at: before, pipeline, files }) =>
    Effect.gen(function* () {
      const { head } = pipeline
      const passed = yield* passTurn(before)

      const reviewing = yield* approved({
        changeRequestId: charge.changeRequestId,
        head,
        target: charge.target,
        unreviewed: { files: files.files, caughtUp: files.synced, sync: files.sync },
        ...(files.earlier.length === 0 ? undefined : { earlier: files.earlier }),
        ...(files.reviewed === undefined ? undefined : { reviewed: files.reviewed }),
        ...(passed.outOfScopeFindings.length === 0 ? undefined : { outOfScopeFindings: passed.outOfScopeFindings })
      }).pipe(
        Effect.catchTags({
          ChangesWanted: wanted => Effect.succeed(wanted),
          ApprovalRefused: ({ reason, outOfScopeFindings }) =>
            Effect.succeed({ _tag: 'NotApproved', why: reason, outOfScopeFindings } as const),
          LeftToPerson: ({ why, outOfScopeFindings }) =>
            Effect.succeed({ _tag: 'NotApproved', why, outOfScopeFindings } as const)
        })
      )

      const at = { ...passed, outOfScopeFindings: reviewing.outOfScopeFindings ?? [] }

      if (reviewing._tag === 'ChangesWanted') {
        const blocking = reviewing.findings.filter(isBlocking)

        return new Wanted({
          at,
          head,
          findings: reviewing.findings,
          subject: 'the files the catch-up merge changed',
          files,
          handBack: {
            reason: `The review of the catch-up merge's files still finds ${blocking.map(finding => finding.id).join(', ')}`,
            open: findingLines(blocking),
            // Nobody read the rest of a change whose merged-from head is not approved, so Build reviews it whole.
            review:
              files.from !== undefined && pipeline.approved === files.from
                ? { reviewed: head, earlier: reviewing.findings }
                : undefined
          }
        })
      }

      if (reviewing._tag === 'NotApproved')
        return new Passed({
          at: {
            ...at,
            unreviewed: undefined,
            notCarried: `merging ${charge.target} in, whose files' review passed but did not approve it: ${reviewing.why}`
          },
          approved: false
        })

      return new Passed({
        at: {
          ...at,
          unreviewed: undefined,
          approvalOf:
            reviewing.approval === undefined
              ? at.approvalOf
              : [...at.approvalOf, { head, approval: reviewing.approval }],
          reviewedHeads: withAdded(at.reviewedHeads, head)
        },
        approved: true
      })
    })
})

/**
 * Has Kitman review the head of `pipeline`, which nobody approved, when a person or full auto says so, and approves it
 * on a pass: `Left` when its approval is left to a person.
 */
export const headReviewed = step('headReviewed', {
  payload: {
    charge: Charge,
    at: Conducting,
    pipeline: PipelineStatus,
    which: Schema.String,
    /** Reviews a head with an approved one before it without asking whether to. */
    unasked: Schema.optional(Schema.Boolean)
  },
  success: Schema.Union([Wanted, Passed, Left, NeedsYou]),
  run: ({ charge, at: before, pipeline, which, unasked }) =>
    Effect.gen(function* () {
      const { head } = pipeline
      // Only what changed since the last approved head is unreviewed; the rest was approved as it stands.
      const since = pipeline.approved === undefined || pipeline.approved === head ? undefined : pipeline.approved
      const reviewsUnasked = charge.unattended === true || (since !== undefined && unasked === true)
      const passed = yield* passTurn(before)

      if (passed.leftToPerson.includes(head)) return new Left({ at: passed })

      const reviewing = yield* approved({
        changeRequestId: charge.changeRequestId,
        head,
        target: charge.target,
        which,
        ...(since === undefined ? undefined : { approved: since }),
        ...(reviewsUnasked ? { unasked: true } : undefined),
        ...(charge.notRun === undefined ? undefined : { notRun: charge.notRun }),
        ...(passed.headFindings.length === 0 ? undefined : { earlier: passed.headFindings }),
        ...(passed.headFindingsAt === undefined ? undefined : { reviewed: passed.headFindingsAt }),
        ...(passed.headScope === undefined ? undefined : { scope: passed.headScope }),
        ...(passed.outOfScopeFindings.length === 0 ? undefined : { outOfScopeFindings: passed.outOfScopeFindings })
      }).pipe(
        Effect.catchTags({
          ChangesWanted: wanted => Effect.succeed(wanted),
          ApprovalRefused: refused => Effect.succeed(refused),
          LeftToPerson: left => Effect.succeed(left)
        })
      )

      const at = { ...passed, outOfScopeFindings: reviewing.outOfScopeFindings ?? [] }

      if (reviewing._tag === 'ChangesWanted') {
        const blocking = reviewing.findings.filter(isBlocking)

        return new Wanted({
          at,
          head,
          findings: reviewing.findings,
          subject: since === undefined ? `the change at ${head}` : `what changed between ${since} and ${head}`,
          scope: reviewing.scope,
          handBack: {
            reason: `The review of ${head} still finds ${blocking.map(finding => finding.id).join(', ')}`,
            open: [findingLines(blocking), ...(reviewing.scope?.unmet ?? []).map(item => `- Not done: ${item}`)].join(
              '\n'
            ),
            review: {
              reviewed: head,
              earlier: reviewing.findings,
              ...(reviewing.scope === undefined ? undefined : { scope: reviewing.scope })
            }
          }
        })
      }

      const unran =
        reviewing._tag === 'LeftToPerson' && reviewing.notRun !== undefined && reviewing.review !== undefined
          ? { head, notRun: reviewing.notRun, review: reviewing.review }
          : undefined

      if (reviewing._tag === 'LeftToPerson' && unran === undefined)
        return new Left({ at: { ...at, leftToPerson: [...at.leftToPerson, head] } })

      const cleared = { ...at, headFindings: [], headFindingsAt: undefined, headScope: undefined }

      if (reviewing._tag === 'ApprovalRefused')
        return new NeedsYou({
          at: cleared,
          reason: `The review of ${head} passed, but did not approve it: ${reviewing.reason}`
        })

      return new Passed({
        at: {
          ...cleared,
          unranAt: unran === undefined ? cleared.unranAt : [...cleared.unranAt, unran],
          approvalOf:
            unran === undefined && reviewing._tag === 'Approved' && reviewing.approval !== undefined
              ? [...cleared.approvalOf, { head, approval: reviewing.approval }]
              : cleared.approvalOf,
          reviewedHeads: withAdded(cleared.reviewedHeads, head)
        },
        approved: true
      })
    })
})

/** Has the implementer fix what a review of the head found blocking: a head-fix round. */
export const headFixed = step('headFixed', {
  payload: {
    subject: Schema.String,
    blocking: Schema.Array(MergedFinding),
    files: Schema.Boolean.annotate({ description: 'It fixes what a review of the files a catch-up changed found.' })
  },
  success: ReviewFix,
  run: ({ subject, blocking, files }) =>
    implementer(files ? 'review-fix' : 'head-fix', {
      prompt: reviewFixPrompt(subject, blocking),
      output: ReviewFix,
      timeout: stepBudget
    })
})

/**
 * Runs the checks that read the target against it as it is now, at the head of `pipeline`, and catches up when they
 * fail, or stops for a person when the Runner stopped every one that did.
 */
export const targetVerified = step('targetVerified', {
  payload: { charge: Charge, at: Conducting, pipeline: PipelineStatus, targetHead: Schema.optional(Schema.String) },
  success: Schema.Union([TargetPassed, Again, ...Ended]),
  run: ({ charge, at: before, pipeline, targetHead }) =>
    Effect.gen(function* () {
      const checks = pipeline.targetChecks ?? []

      const tier = yield* landingTier('target-forge-checks', charge.changeRequestId)

      const checked = yield* verifyPastOverload('target-verify', {
        revision: pipeline.head,
        checks,
        ...(tier === undefined ? undefined : { tier })
      }).pipe(Effect.catchTag('StepFailed', error => Effect.succeed({ failed: error.reason })))

      if ('failed' in checked)
        return new NeedsYou({
          at: before,
          reason: `${checks.join(', ')} could not run against ${charge.target} as it moved: ${checked.failed}`
        })

      const at = targetHead === undefined ? before : { ...before, targetChecked: { head: pipeline.head, targetHead } }

      if (checked.passed) return new TargetPassed({ at })

      const { own, stopped, summary } = yield* failuresJudged(
        checked,
        checked.checks.filter(check => check.status === 'failed' && !check.preExisting)
      )

      if (stopped.length > 0 && own.length === 0)
        return new NeedsYou({ at: before, reason: infrastructureReason(summary) })

      const caught = yield* caughtUp({ charge, at, head: pipeline.head, targetHead })

      if (caught._tag === 'Again' && caught.at.lastSync === 'up_to_date')
        return new NeedsYou({
          at: caught.at,
          reason: `${checks.join(', ')} failed at ${pipeline.head} against ${charge.target}, which has nothing new to merge in`
        })

      return caught
    })
})

/** Where a watch of the target left off: what it knew, and when it last read the ChangeRequest. */
export class Watching extends Schema.TaggedClass<Watching>()('Watching', {
  at: Conducting,
  since: Schema.optional(Schema.String)
}) {}

/** Whether the checks that read the target last ran at `head` against `targetHead`. */
const checkedAgainst = (at: Conducting, head: string, targetHead: string | undefined) =>
  targetHead !== undefined && at.targetChecked?.head === head && at.targetChecked.targetHead === targetHead

/**
 * Waits one look for the target to move, left for a person to merge, then reads the ChangeRequest again, and runs the
 * checks that read the target at `pipeline`'s head once more when the target moved. `Watching` while nothing changed.
 */
export const targetLooked = step('targetLooked', {
  payload: { charge: Charge, pipeline: PipelineStatus, watching: Watching },
  success: Schema.Union([Watching, Again, ...Ended]),
  run: ({ charge, pipeline, watching }) =>
    Effect.gen(function* () {
      const { at, since } = watching

      const woke = yield* waitFor('watch', { ...mergedInto(charge, at.repository, since), timeout: watchLook }).pipe(
        Effect.catchTag('WaitTimedOut', () => Effect.undefined)
      )

      const closed = closedBy(charge, at, woke, 'A person')

      if (closed !== undefined) return closed

      const read = yield* pipelineStatus('watch-read', { changeRequestId: charge.changeRequestId })
      const readSince = read.readAt ?? since

      if (read.head !== pipeline.head) return new Again({ at })

      if (read.draft === true) return yield* leftDraft(at)

      // A push straight to the target makes no Event: only a read that names its head shows it.
      const targetHead = read.target?.head

      if (woke === undefined && (targetHead === undefined || checkedAgainst(at, pipeline.head, targetHead)))
        return new Watching({ at, since: readSince })

      // What moved the target may have changed which checks read it.
      const { targetChecks = [] } = read

      if (targetChecks.length === 0) return new Watching({ at, since: readSince })

      const ran = yield* targetVerified({ charge, at, pipeline: { ...pipeline, targetChecks }, targetHead })

      return ran._tag === 'TargetPassed' ? new Watching({ at: ran.at, since: readSince }) : ran
    })
})

/**
 * Left for a person to merge: watches the target and runs the checks that read it again at `pipeline`'s head each time
 * it moves, and catches up when they fail, so the person merges a head that builds on the target. `Again` when the
 * ChangeRequest goes round once more; `Ready`, for `ready`, once the looks run out.
 */
export const targetWatched = step('targetWatched', {
  payload: { charge: Charge, at: Conducting, pipeline: PipelineStatus, ready: Schema.String },
  success: Schema.Union([Again, ...Ended]),
  run: ({ charge, at: before, pipeline, ready }) =>
    Effect.gen(function* () {
      if (yield* isKnownDraft(charge.changeRequestId)) return yield* leftDraft(before)

      if ((pipeline.targetChecks ?? []).length === 0) return new Ready({ at: before, reason: ready })

      const at = yield* passTurn(before)

      // The target may have moved before this read, and the head's own checks need not have read it.
      const first = checkedAgainst(at, pipeline.head, pipeline.target?.head)
        ? new TargetPassed({ at })
        : yield* targetVerified({ charge, at, pipeline, targetHead: pipeline.target?.head })

      if (first._tag !== 'TargetPassed') return first

      let watching = new Watching({ at: first.at, since: pipeline.readAt })

      for (let look = 1; look <= watchLooks; look++) {
        const next = yield* targetLooked({ charge, pipeline, watching })

        if (next._tag !== 'Watching') return next
        watching = next
      }

      return new Ready({ at: watching.at, reason: ready })
    })
})

/**
 * Gives the turn on and asks a person about a merge the Mission's delivery grant does not cover. The answer may take
 * days, so on `Merge` the ChangeRequest goes round once more, checked against its target as it is by then.
 */
const mergeUngranted = (charge: Charge, before: Conducting, pipeline: PipelineStatus, refused: StepFailed) =>
  Effect.gen(function* () {
    const { head } = pipeline
    const at = yield* passTurn(before)

    if (at.mergeAgreed === head)
      return new NeedsYou({
        at,
        reason: `A person said to merge ${head}, but Kitman refused it again: ${refused.reason}`
      })

    const context = yield* runContext
    const fallback = mergeGrantFallback(charge.target, head, refused)

    const crRef = changeRequestRef(
      providerOf(context),
      charge.changeRequestNumber ?? context.continuing?.number,
      charge.changeRequestId
    )

    const answer = yield* ask('merge-grant-fallback', {
      question: fallback.prompt,
      body: [
        decisionTable(
          ['Field', 'Value'],
          [
            ['ChangeRequest', crRef],
            ['Target', charge.target],
            ['Head', head],
            ['Refusal', refused.reason]
          ]
        )
      ],
      options: [
        {
          id: 'merge',
          label: 'Merge',
          action: clipDecisionText(`Merge ${crRef}`, maxDecisionActionLength),
          consequence: 'Merges this head, once it still passes against its target.'
        },
        { id: 'wait', label: 'Wait', consequence: 'Leaves the merge to a person.' }
      ],
      recommendation: {
        option: fallback.recommended === 'Merge' ? 'merge' : 'wait',
        why: fallback.recommendationReason
      },
      unanswered: { waits: true },
      humanOnly: true
    })

    switch (answer) {
      case 'merge':
        return new Again({ at: { ...at, mergeAgreed: head } })
      case 'wait':
        return yield* targetWatched({
          charge,
          at,
          pipeline,
          ready: fallback.ready
        })
    }
  })

const EpicLanding = Schema.Struct({ status: Schema.String, reason: Schema.String })

/** Calls Land epic once, and waits for the epic branch to be free when another Run works it, unless this is the last call. */
export const landingTried = step('landingTried', {
  payload: { charge: Charge, landing: EpicDelivery, repository: Schema.optional(Schema.String), last: Schema.Boolean },
  success: EpicLanding,
  run: ({ charge, landing, repository, last }) =>
    Effect.gen(function* () {
      const called = yield* call('land-epic', landEpicLoop(), {
        taskId: landing.taskId,
        ...ownDeliveryTarget(charge)
      }).pipe(
        Effect.map(landed => ({ status: landed.status, reason: landed.reason })),
        Effect.catchTags({
          ChildFailed: failed => Effect.succeed({ status: 'failed', reason: failed.reason }),
          StepFailed: refused => Effect.succeed({ status: landingStatus(refused.code), reason: refused.reason })
        })
      )

      if (called.status !== 'busy' || last) return called

      yield* waitFor('busy', {
        event: 'change_request.closed',
        filter: {
          merged: true,
          targetBranch: landing.branch,
          ...(repository === undefined ? undefined : { repository })
        },
        timeout: landingRetry
      }).pipe(Effect.catchTag('WaitTimedOut', () => Effect.void))

      return called
    })
})

/**
 * Calls Land epic once this merge is in the epic branch: it takes in the default branch, and opens the epic's
 * ChangeRequest once every sub-task is done. While another Run works the epic branch Kitman refuses it, so it calls
 * again once that Run can have ended: a landing that started before this merge saw this sub-task still open. One that
 * saw every sub-task done, as epic.ready starts when this merge closes the last, lands the epic itself.
 */
export const epicLanded = step('epicLanded', {
  payload: { charge: Charge, landing: EpicDelivery, repository: Schema.optional(Schema.String) },
  success: EpicLanding,
  run: ({ charge, landing, repository }) =>
    Effect.gen(function* () {
      for (let attempt = 1; ; attempt++) {
        const called = yield* landingTried({ charge, landing, repository, last: attempt === landingCalls })

        if (called.status !== 'busy') return called

        if (attempt === landingCalls) return { status: 'refused', reason: called.reason }
      }
    })
})

/** Starts Release on the merge, once a person or full auto says so, and reports what it did. */
export const released = step('released', {
  payload: {
    charge: Charge,
    at: Conducting,
    fixRounds: Schema.Int,
    revision: Schema.String,
    review: Schema.optional(Schema.String),
    epic: Schema.optional(EpicDelivery)
  },
  success: ConductorOutput,
  run: ({ charge, at, fixRounds, revision, review: approval, epic }) =>
    Effect.gen(function* () {
      const { releaseWhen } = charge

      const ship = yield* ask('ship', {
        question: `Merged at ${revision}. Release it now?`,
        body: [
          decisionTable(
            ['Field', 'Value'],
            [
              ['Revision', revision],
              ['Target', charge.target],
              ...(approval === undefined ? [] : [['Approval', approval] as const])
            ]
          )
        ],
        options: [
          {
            id: 'release',
            label: 'Release',
            action: 'Release',
            consequence: 'Starts Release on the merge: it gates, tags, publishes and deploys it.'
          },
          {
            id: 'not_now',
            label: 'Not now',
            consequence: 'Leaves the release to a person or a later Release.'
          }
        ],
        recommendation: {
          option: 'release',
          why: 'The merge is approved and green, so it is ready to ship.'
        },
        unanswered: { waits: true },
        auto: 'release'
      })

      switch (ship) {
        case 'not_now':
          return done(charge, at, fixRounds, 'merged', `Merged at ${revision}`, revision)
        case 'release':
          break
      }

      const releasing = yield* call('release', release, {
        revision,
        ...(approval === undefined ? undefined : { review: approval }),
        // Release resolves the same layers for the same Task; only this Run's own choice needs passing on.
        ...(releaseWhen.layer === 'run' ? { releaseTrigger: releaseWhen.trigger } : undefined),
        // A sub-task merged straight into the default branch ships past its unlanded epic; the epic's own merge
        // lands the epic, so its Release resolves the same layers.
        ...(epic !== undefined && epic.own !== true
          ? { deliveryTarget: 'default_branch' as const }
          : ownDeliveryTarget(charge))
      })

      // A failed gate changed nothing in production, and the next merge's Release gates this revision with its own.
      const handedOn =
        releasing.status === 'gate_failed' &&
        (yield* ask('release-gate-failed', {
          question: `Merged at ${revision}, but its Release gate failed: ${releasing.reason}`,
          body: [
            decisionTable(
              ['Field', 'Value'],
              [
                ['Revision', revision],
                ['Release status', releasing.status],
                ['Reason', releasing.reason]
              ]
            )
          ],
          options: [
            {
              id: 'next_release',
              label: 'Next Release',
              action: 'Next Release',
              consequence: 'Leaves the revision to the next Release, which gates it with the next merge.'
            },
            {
              id: 'taken_over',
              label: 'Taken over',
              consequence: 'A person looks at the failing checks from here.'
            }
          ],
          recommendation: {
            option: 'next_release',
            why: 'Nothing was tagged or deployed, and the gate already ran the failure again in a fresh checkout.'
          },
          // No default: outside full auto a person decides.
          unanswered: { waits: true },
          auto: 'next_release'
        })) === 'next_release'

      if (handedOn)
        return {
          ...done(
            charge,
            at,
            fixRounds,
            'merged',
            `Merged at ${revision}; its Release gate failed, so the next Release ships it`,
            revision
          ),
          release: { runStatus: releasing.status, reason: releasing.reason }
        }

      // It merged either way; a Release that did not deploy needs a person, unless it only published a candidate, was rejected, found it released or a person left it.
      if (
        releasing.leftUndeployed !== true &&
        releasing.status !== 'deployed' &&
        releasing.status !== 'published' &&
        releasing.status !== 'already_released' &&
        releasing.status !== 'rejected' &&
        releasing.status !== 'gate_failed' &&
        releasing.status !== 'not_due' &&
        releasing.status !== 'nothing_to_release'
      ) {
        const deployed = yield* deployTarget('release-failed-target', { target: defaultTarget, revision }).pipe(
          Effect.catchTag('StepFailed', () => Effect.undefined)
        )

        const later = deployed?.deployedBy

        yield* ask('release-failed', {
          question: [
            `Merged at ${revision}, but its Release ended ${releasing.status}: ${releasing.reason}`,
            ...(later === undefined ? [] : [deployedByLine(later)])
          ].join('\n\n'),
          body: [
            decisionTable(
              ['Field', 'Value'],
              [
                ['Revision', revision],
                ['Release status', releasing.status],
                ['Reason', releasing.reason],
                ...(later === undefined ? [] : [['Already deployed by', deployedByLine(later)]])
              ]
            )
          ],
          options: [
            {
              id: 'taken_over',
              label: 'Taken over',
              consequence: 'A person looks at the release and production from here.'
            }
          ],
          recommendation: {
            option: 'taken_over',
            why:
              later === undefined
                ? 'The merge is in, but production may not run it, or may be broken.'
                : `${deployedByLine(later)} No retry is needed unless you want to inspect it.`
          },
          // No default: full auto runs unattended, and would take it at once and finish as merged.
          unanswered: { waits: true }
        })
      }

      return {
        ...done(charge, at, fixRounds, 'merged', `Merged at ${revision}; Release: ${releasing.reason}`, revision),
        release: {
          runStatus: releasing.status,
          reason: releasing.reason,
          ...(releasing.tag === undefined ? undefined : { tag: releasing.tag })
        }
      }
    })
})

/** Starts a Backport of the merge to `branch`, and reports how it ended. */
export const backportStarted = step('backportStarted', {
  payload: { charge: Charge, branch: Schema.String, auto: Schema.Boolean },
  key: ({ branch }) => branch,
  success: BackportStarted,
  run: ({ charge, branch, auto }) =>
    call('backport', backportLoop(), {
      mergedChangeRequestId: charge.changeRequestId,
      branch,
      ...(charge.merge
        ? { merge: true }
        : // Left for a person to merge, it stops once ready, so this Run and its offers do not wait on them.
          auto
          ? undefined
          : { hold: true })
    }).pipe(
      Effect.map(ended => ({ branch, status: ended.status, reason: ended.reason })),
      Effect.catchTags({
        ChildFailed: failed => Effect.succeed({ branch, status: 'failed', reason: failed.reason }),
        StepFailed: refused => Effect.succeed({ branch, status: 'refused', reason: refused.reason })
      })
    )
})

const Backported = Schema.Struct({
  backports: Schema.optional(Schema.Array(BackportOffer)),
  backportsUnread: Schema.optional(Schema.String),
  backported: Schema.optional(Schema.Array(BackportStarted))
})

/**
 * After a merge, a Backport for each other live branch of the repository: started, all at once, for those `backportTo`
 * names, and offered for the rest, so none starts unless a person takes it.
 */
export const backported = step('backported', {
  payload: { charge: Charge, backportTo: Schema.Array(Schema.String) },
  success: Backported,
  run: ({ charge, backportTo }) =>
    Effect.gen(function* () {
      const { changeRequestId } = charge

      const live = yield* liveBranches('live-branches', { changeRequestId }).pipe(
        Effect.map(read => ({ branches: read.branches, unread: undefined })),
        Effect.catchTag('StepFailed', refused => Effect.succeed({ branches: [], unread: refused.reason }))
      )

      if (live.unread !== undefined) return { backportsUnread: live.unread }

      const automatic = new Set(backportTo)
      const offered = live.branches.filter(live => !automatic.has(live.branch))

      const started = live.branches.filter(live => automatic.has(live.branch))
      const delivery = started.length === 0 || charge.merge ? undefined : (yield* runContext).team?.delivery

      const backports = yield* Effect.forEach(
        started,
        ({ branch }) => backportStarted({ charge, branch, auto: delivery === 'auto' }),
        { concurrency: 'unbounded' }
      )

      return {
        ...(offered.length === 0
          ? undefined
          : {
              backports: offered.map((live): BackportOffer => ({
                mergedChangeRequestId: changeRequestId,
                branch: live.branch,
                title: `Backport to ${live.branch}`,
                source: live.source
              }))
            }),
        ...(backports.length === 0 ? undefined : { backported: backports })
      }
    })
})

/**
 * The forge still shows an older head than the one a catch-up or a fix pushed, as it can for a while after the push:
 * nothing is gated on any head but the pushed one, so it looks again, and a person's push on top of it stops it for them.
 */
export const pushShown = step('pushShown', {
  payload: {
    charge: Charge,
    at: Conducting,
    pipeline: PipelineStatus,
    pushed: Schema.Struct({ head: Schema.String, stale: Schema.Int, by: Schema.String })
  },
  success: Schema.Union([Again, NeedsYou]),
  run: ({ charge, at, pipeline, pushed }) =>
    Effect.gen(function* () {
      const stale = pushed.stale + 1

      if (stale > 5)
        return new NeedsYou({
          at,
          reason: `The forge still shows ${pipeline.head}, not ${pushed.head} that ${pushed.by} pushed`
        })

      // Only an Event since this read settles it, so the one that settled the last wait does not end it at once.
      yield* waitFor('pushed-again', {
        event: 'change_request.mergeable',
        filter: { changeRequestId: charge.changeRequestId, head: pushed.head },
        timeout: backoffWait(stale, 60),
        ...(pipeline.readAt === undefined ? undefined : { since: pipeline.readAt })
      }).pipe(Effect.catchTag('WaitTimedOut', () => Effect.void))

      return new Again({ at: { ...at, pushed: { ...pushed, stale } } })
    })
})

/** Runs the pipeline at `pipeline`'s head on the Runner, or waits for it, once: `Again` from the read after. */
const lookedOnce = (charge: Charge, at: Conducting, pipeline: PipelineStatus) =>
  Effect.map(lookOnce(charge, pipeline), ran =>
    'failed' in ran
      ? new NeedsYou({ at, reason: `The pipeline could not run on the Runner: ${ran.failed}` })
      : new Again({ at, read: ran.pipeline })
  )

/**
 * The forge says the head conflicts or needs its target merged in, though a sync already took the target in at it:
 * most likely the forge's answer for an older head, as GitLab works mergeability out after a push and shows the last
 * answer meanwhile. It looks again three times, then hands the ChangeRequest back, or stops a held Run for a person.
 */
export const blockerRechecked = step('blockerRechecked', {
  payload: { charge: Charge, at: Conducting, pipeline: PipelineStatus, blocker: Schema.String },
  success: Schema.Union([Again, ...Ended]),
  run: ({ charge, at: before, pipeline, blocker }) =>
    Effect.gen(function* () {
      const { head } = pipeline
      const rechecks = (before.blockerRechecks.find(entry => entry.head === head)?.rechecks ?? 0) + 1

      const at = {
        ...before,
        blockerRechecks: [...before.blockerRechecks.filter(entry => entry.head !== head), { head, rechecks }]
      }

      if (rechecks <= 3) {
        yield* waitFor('recheck', {
          event: 'change_request.mergeable',
          filter: { changeRequestId: charge.changeRequestId, head },
          timeout: backoffWait(rechecks, 120),
          ...(pipeline.readAt === undefined ? undefined : { since: pipeline.readAt })
        }).pipe(Effect.catchTag('WaitTimedOut', () => Effect.void))

        return new Again({ at })
      }

      const still = `The forge still says ${head} ${blocker} after merging it in, and three more looks said the same`

      if (charge.hold)
        return new NeedsYou({
          at,
          reason: `${still}; merging it in named no conflicting files`,
          ...(pipeline.conflicts === true ? { conflicts: [] } : undefined)
        })

      return yield* handedBack({
        charge,
        at,
        reason: still,
        open: `Merge ${charge.target} into the branch and settle what conflicts.`
      })
    })
})

/**
 * A failing pipeline at the head: it merges in a target that moved since the failure was found to be the target's, stops
 * for a person when the Runner could run none of the failing checks, waits out a target that fails the same checks, and
 * otherwise finds a ci-fix due.
 */
const failureWeighed = (charge: Charge, at: Conducting, pipeline: PipelineStatus) =>
  Effect.gen(function* () {
    const { target } = charge
    const { head } = pipeline
    const { redTarget } = at
    const targetHead = pipeline.target?.head

    // The target moved since its failure was found to be the target's: merge it in, which may mend it. Its head says
    // so where the forge gave it; else a merge into it does.
    const targetMoved =
      redTarget?.head === head &&
      (redTarget.targetHead !== undefined && pipeline.target !== undefined
        ? pipeline.target.head !== redTarget.targetHead
        : redTarget.moved)

    if (targetMoved) return yield* caughtUp({ charge, at: { ...at, redTarget: undefined }, head, targetHead })

    // A failure already found to be the target's was judged before.
    const stoppedBy = redTarget?.head === head ? undefined : yield* runnerFailure(pipeline)

    if (stoppedBy !== undefined) return new NeedsYou({ at, reason: infrastructureReason(stoppedBy) })

    const alreadyRechecked = at.recheckedHeads ?? []
    const runRecheck = !alreadyRechecked.includes(head) && failingOnRunner(pipeline)

    const [onTarget, rechecked] = runRecheck
      ? yield* Effect.all(
          [targetChecked({ charge, pipeline }), failureRechecked({ charge, at, pipeline, recordStale: false })],
          { concurrency: 'unbounded' }
        )
      : [yield* targetChecked({ charge, pipeline }), undefined]

    const checkedAt = runRecheck ? { ...at, recheckedHeads: withAdded(alreadyRechecked, head) } : at
    const failing = failingJobs(pipeline)

    if (failing.length > 0 && failing.every(name => onTarget.failed.includes(name)))
      return yield* waitedOut({ charge, at: checkedAt, pipeline, why: redTargetWhy(target, failing, onTarget) })

    if (rechecked?._tag === 'NeedsYou')
      return new NeedsYou({
        at: checkedAt,
        reason: rechecked.reason,
        ...(rechecked.conflicts === undefined ? undefined : { conflicts: rechecked.conflicts })
      })

    if (rechecked?._tag === 'Onward') {
      if (rechecked.stale === true) {
        yield* reportPipeline('failing-again-report', {
          changeRequestId: charge.changeRequestId,
          verification: `looked/failureRechecked/${rechecked.passedIn ?? failingAgain}`
        })
        yield* recorded(
          'ci-fix-stale',
          charge.changeRequestId,
          `Conductor ran no ci-fix: ${listed(failing)} passed at ${pipeline.head} when Kitman ran them again there, so the failure was stale`
        )
      }

      return new Again({ at: { ...rechecked.at, recheckedHeads: withAdded(alreadyRechecked, head) } })
    }

    // The target passes now what it failed, with nothing merged that this read shows: merge it in.
    if (onTarget.passed.length > 0 && redTarget?.head === head)
      return yield* caughtUp({ charge, at: { ...checkedAt, redTarget: undefined }, head, targetHead })

    if (redTarget?.head === head && onTarget.stopped !== undefined)
      return new NeedsYou({ at: checkedAt, reason: infrastructureReason(onTarget.stopped.summary) })

    // Kitman could not check the target, and a ci-fix found its failure the target's: wait on, fixing nothing.
    if (redTarget?.head === head)
      return yield* waitedOut({ charge, at: checkedAt, pipeline, why: `${target} still fails as ${head} does` })

    const stalls = checkedAt.stalledAt === head ? checkedAt.stalls + 1 : 0

    if (stalls >= 2)
      return new NeedsYou({
        at: { ...checkedAt, stalls },
        reason: `Two fixes pushed nothing new; the pipeline at ${head} still fails`
      })

    // The fix takes a while, so the next Run waiting merges first.
    const fixing = yield* passTurn({ ...checkedAt, stalls, stalledAt: head })

    return new CiFixDue({
      at: fixing,
      pipeline,
      onTarget,
      handBack: { reason: `The pipeline at ${head} still fails`, open: failedJobs(pipeline).join('\n\n') },
      ...(rechecked?._tag === 'FailedAgain'
        ? {
            rechecked: true,
            ...(rechecked.checks.length === 0 ? undefined : { failedAgain: rechecked.checks }),
            ...(rechecked.stopped === undefined ? undefined : { stoppedAgain: rechecked.stopped })
          }
        : undefined)
    })
  })

/** The forge has worked out that the ChangeRequest neither conflicts nor needs its target merged in. */
const forgeMergeable = (read: PipelineStatus) => read.conflicts === false && read.needsRebase === false

/** The forge has worked out that the ChangeRequest conflicts or needs its target merged in. */
const forgeBlocked = (read: PipelineStatus) => read.conflicts === true || read.needsRebase === true

/** The waits, about an hour of them, before an undecided forge fails the wait. */
const forgeDecisionPolls = 30

/**
 * One wait for the forge's mergeability, reading the forge when it times out, as GitLab sends no Event once it finds
 * a conflict: the Event that woke it, `undefined` once mergeable, or the read once blocked or at another head. It
 * fails with the time-out while the forge still checks.
 */
const forgePolled = (charge: Charge, pipeline: PipelineStatus, poll = 1) =>
  waitFor('mergeable', {
    event: 'change_request.mergeable',
    filter: { changeRequestId: charge.changeRequestId },
    timeout: backoffWait(poll, 120),
    or: [commentedSince(charge, pipeline)]
  }).pipe(
    Effect.catchTag('WaitTimedOut', timedOut =>
      pipelineStatus('mergeable-read', { changeRequestId: charge.changeRequestId, ...readsBehind(charge) }).pipe(
        Effect.flatMap(read =>
          read.head !== pipeline.head || forgeBlocked(read)
            ? Effect.succeed(read)
            : forgeMergeable(read)
              ? Effect.undefined
              : Effect.fail(timedOut)
        )
      )
    )
  )

/** What a later wait for the forge's mergeability found: the Event that woke it, or the read it ended on. */
export class ForgePolled extends Schema.TaggedClass<ForgePolled>()('ForgePolled', {
  woke: Schema.optional(LoopEvent),
  read: Schema.optional(PipelineStatus)
}) {}

/** Waits for the forge's mergeability once more, after a wait the forge did not decide. */
export const forgeRechecked = step('forgeRechecked', {
  payload: { charge: Charge, pipeline: PipelineStatus, poll: Schema.optional(Schema.Int) },
  success: ForgePolled,
  run: ({ charge, pipeline, poll = 2 }) =>
    Effect.map(forgePolled(charge, pipeline, poll), found =>
      found === undefined
        ? new ForgePolled({})
        : 'head' in found
          ? new ForgePolled({ read: found })
          : new ForgePolled({ woke: found })
    )
})

/** Polls the forge with backoff (15s -> 30s -> 60s -> 2m), up to ~1 hour, until it decides whether `pipeline`'s head merges. */
const forgeDecided = (charge: Charge, pipeline: PipelineStatus) => {
  const rechecked = (
    poll: number,
    timedOut: WaitTimedOut
  ): Effect.Effect<
    LoopEvent | PipelineStatus | undefined,
    Effect.Error<ReturnType<typeof forgeRechecked>>,
    Effect.Services<ReturnType<typeof forgeRechecked>>
  > =>
    poll > forgeDecisionPolls
      ? Effect.fail(timedOut)
      : forgeRechecked({ charge, pipeline, poll }).pipe(
          Effect.map(found => found.woke ?? found.read),
          Effect.catchTag('WaitTimedOut', again => rechecked(poll + 1, again))
        )

  return forgePolled(charge, pipeline, 1).pipe(Effect.catchTag('WaitTimedOut', timedOut => rechecked(2, timedOut)))
}

/**
 * Reads a read `carried` from the last look again before waiting on the forge, as a state reached before the wait
 * began sends no Event: `undefined` once mergeable, the read once blocked or at another head.
 */
const forgeAwaited = (charge: Charge, pipeline: PipelineStatus, carried: boolean) =>
  carried
    ? pipelineStatus('mergeable-now', { changeRequestId: charge.changeRequestId, ...readsBehind(charge) }).pipe(
        Effect.flatMap(read =>
          read.head !== pipeline.head || forgeBlocked(read)
            ? Effect.succeed(read)
            : forgeMergeable(read)
              ? Effect.undefined
              : forgeDecided(charge, pipeline)
        )
      )
    : forgeDecided(charge, pipeline)

/** A review comment posted since `pipeline` was read, which goes round again to be read and answered. */
const commentedSince = (charge: Charge, pipeline: PipelineStatus) => ({
  event: 'change_request.comment',
  filter: { changeRequestId: charge.changeRequestId },
  ...(pipeline.readAt === undefined ? undefined : { since: pipeline.readAt })
})

/**
 * Held, it stops once level with its target, green and approved, merging nothing: the target may have moved while it
 * answered threads and waited for the approval, so it reads the ChangeRequest again first.
 */
export const heldReady = step('heldReady', {
  payload: { charge: Charge, at: Conducting, head: Schema.String },
  success: Schema.Union([Again, NeedsYou, Ready]),
  run: ({ charge, at, head }) =>
    Effect.gen(function* () {
      const { target } = charge
      const again = yield* pipelineStatus('held', { changeRequestId: charge.changeRequestId, ...readsBehind(charge) })

      if (again.head !== head || again.conflicts === true || again.needsRebase === true || again.behind === true)
        return new Again({ at, read: again })

      const draftSaid = again.draft === true ? '. The ChangeRequest is a draft; a person marks it ready' : ''
      const levelSaid = again.behind === undefined ? `Not known to be level with ${target}` : `Level with ${target}`
      const unapproved = unranOf(at, head)

      if (unapproved !== undefined)
        return new NeedsYou({
          at,
          reason: `${levelSaid} and green at ${head}, reviewed with nothing blocking, but not approved: verify never ran ${unapproved.notRun.join('; ')}${draftSaid}`
        })

      if (again.behind === undefined)
        return new NeedsYou({
          at,
          reason: `Green and approved at ${head}, but the forge could not say whether it is level with ${target}${draftSaid}`
        })

      return new Ready({
        at,
        reason: `Level with ${target}, green and approved at ${head}; held, not merged${draftSaid}`
      })
    })
})

/** What a train or the forge's merge queue threw the ChangeRequest out for, on record for its next look. */
const evictedOut = (charge: Charge, at: Conducting, head: string, why: string) => {
  const before = at.evictions ?? []
  const evicted = { ...at, evictions: [...before, { head, why }] }

  if (before.some(eviction => eviction.head === head) || before.length + 1 >= evictionLimit)
    return new NeedsYou({
      at: evicted,
      reason: `${head} was kept from landing in ${charge.target} again, though its own pipeline passes: ${why}`
    })

  // Merging the target in shows what broke in the ChangeRequest's own pipeline, where a ci-fix can mend it. What that
  // pipeline does not show, `queueFailureWeighed` reads from the queue.
  return new Again({ at: { ...evicted, behind: true } })
}

/** `before` with one more at `head`, or the first there. */
const countedAt = (before: typeof HeadCount.Type | undefined, head: string) => ({
  head,
  times: before?.head === head ? before.times + 1 : 1
})

/** The forge would not queue `head`, which throws nothing out: it tries again once the pipeline passes, or a while later. */
const queueRefused = (
  charge: Charge,
  before: Conducting,
  { head, readAt, reason }: { readonly head: string; readonly readAt: string | undefined; readonly reason: string }
) =>
  Effect.gen(function* () {
    const { changeRequestId, target } = charge
    const refused = countedAt(before.queueRefused, head)
    const at = { ...before, queueRefused: refused }
    const timeout = refusalWaits[refused.times - 1]

    if (timeout === undefined)
      return new NeedsYou({
        at,
        reason: `The forge would not put ${head} in the merge queue of ${target}, asked ${refused.times} times: ${reason}`
      })

    const woke = yield* waitFor('refused', {
      event: 'change_request.pipeline',
      filter: { changeRequestId, status: 'success' },
      timeout,
      or: [{ event: 'change_request.closed', filter: { changeRequestId } }],
      ...(readAt === undefined ? undefined : { since: readAt })
    }).pipe(Effect.catchTag('WaitTimedOut', () => Effect.undefined))

    return (
      (woke?.type === 'change_request.closed' ? closedBy(charge, at, woke, 'Someone else') : undefined) ??
      new Again({ at })
    )
  })

/** The target shows no conflict yet, so what `head` conflicts with is still ahead of it in the forge's merge queue. */
export class StillAhead extends Schema.TaggedClass<StillAhead>()('StillAhead', {
  /** Whether something merged into the target while it waited. */
  moved: Schema.Boolean,
  /** Whether the forge had worked out if the ChangeRequest conflicts with its target. */
  decided: Schema.Boolean,
  since: Schema.optional(Schema.String),
  /** The ChangeRequests still in the queue that were ahead of it, by number, where the forge says. */
  ahead: Schema.optionalKey(Schema.Array(Schema.String))
}) {}

/** The forge's merge queue at a look, for one that waits outside it; undefined while the forge cannot be read. */
const queueWithout = (changeRequestId: string) =>
  mergeQueue('queue', { changeRequestId }).pipe(Effect.catchTag('StepFailed', () => Effect.undefined))

/**
 * Waits one look for the target to move, then reads whether `head` conflicts with it now, which a catch-up settles.
 * When all that was ahead of it left the queue without a conflict showing, there is nothing left to wait for.
 */
export const conflictLooked = step('conflictLooked', {
  payload: {
    charge: Charge,
    at: Conducting,
    head: Schema.String,
    waiting: StillAhead,
    /** When it began to wait, for how often it looks. */
    waitingFrom: Schema.optional(Schema.String)
  },
  success: Schema.Union([StillAhead, Again, NeedsYou, MergedElsewhere]),
  run: ({ charge, at, head, waiting, waitingFrom }) =>
    Effect.gen(function* () {
      const { changeRequestId } = charge

      // No Event tells that an entry ahead left the queue without merging.
      const quietLook =
        waiting.ahead !== undefined && isFreshEntry(waitingFrom, waiting.since) ? freshQueueLook : queueLook

      const woke = yield* waitFor('target-moved', {
        ...mergedInto(charge, at.repository, waiting.since),
        timeout: waiting.decided ? quietLook : undecidedLook
      }).pipe(Effect.catchTag('WaitTimedOut', () => Effect.undefined))

      const closed = closedBy(charge, at, woke, 'Someone else')

      if (closed !== undefined) return closed

      // Before the conflict, so an entry ahead gone by now has merged into what that is read against.
      const queue = waiting.ahead === undefined ? undefined : yield* queueWithout(changeRequestId)
      const read = yield* pipelineStatus('conflict-read', { changeRequestId })

      if (read.head !== head || queue?.queued === true) return new Again({ at })

      if (read.conflicts === true) return new Again({ at: { ...at, behind: true } })

      const moved = waiting.moved || woke !== undefined
      const decided = read.conflicts !== undefined
      const inQueue = queue?.ahead
      const ahead = inQueue === undefined ? waiting.ahead : waiting.ahead?.filter(number => inQueue.includes(number))

      if (decided && ahead?.length === 0) return new Again({ at: { ...at, behind: moved } })

      return new StillAhead({
        moved,
        decided,
        since: read.readAt ?? waiting.since,
        ...(ahead === undefined ? undefined : { ahead })
      })
    })
})

/**
 * `head` left the forge's merge queue for a conflict, which merging the target in settles. When it conflicts with an
 * entry ahead of it instead, the target shows that only once the entry merged. The entry may leave the queue without
 * merging too: given what was `ahead`, it waits until all of that left; else nothing tells, so it tries the queue again
 * now and then.
 */
const queueConflicted = (
  charge: Charge,
  before: Conducting,
  {
    head,
    readAt,
    withTarget,
    ahead
  }: {
    readonly head: string
    readonly readAt: string | undefined
    readonly withTarget: boolean
    readonly ahead?: readonly string[] | undefined
  }
) =>
  Effect.gen(function* () {
    const queueConflicts = countedAt(before.queueConflicts, head)
    const at = { ...before, queueConflicts }
    const looks = queueConflictLooks[queueConflicts.times - 1]

    if (looks === undefined)
      return new NeedsYou({
        at,
        reason: `The merge queue of ${charge.target} took ${head} out for a conflict ${queueConflicts.times} times, though it shows none with ${charge.target}`
      })

    if (withTarget) return new Again({ at: { ...at, behind: true } })

    let waiting = new StillAhead({
      moved: false,
      decided: true,
      since: readAt,
      ...(ahead === undefined ? undefined : { ahead })
    })

    const mostLooks = ahead === undefined ? looks : queueLooks

    for (let look = 1; look <= mostLooks; look++) {
      const next = yield* conflictLooked({ charge, at, head, waiting, waitingFrom: readAt })

      if (next._tag !== 'StillAhead') return next
      waiting = next
    }

    return new Again({ at: { ...at, behind: waiting.moved } })
  })

/** What a look finds once the ChangeRequest left the forge's merge queue still open. */
const takenOut: readonly QueueLooked['status'][] = ['evicted', 'conflicted', 'removed']

/** GitHub's reasons for an entry that left its merge queue because it merged, as its webhook and its API spell them. */
const mergedReasons = ['MERGE', 'MERGED', 'ALREADY_MERGED']

const saysMerged = (reason: string) => mergedReasons.includes(reason.toUpperCase())

const saysManual = (reason: string) => reason.toUpperCase() === 'MANUAL'

/** GitHub's reason for an entry that conflicts, which it spells in either case. */
const isConflictReason = (reason: string | undefined) => reason?.toUpperCase() === 'MERGE_CONFLICT'

const dequeuedFor = ({ payload }: LoopEvent) =>
  Schema.is(Schema.String)(payload.reason) ? payload.reason : 'no reason given'

/** What a look at the forge's merge queue found. */
export class QueueLooked extends Schema.TaggedClass<QueueLooked>()('QueueLooked', {
  /** `unmergeable` is still in the queue, though the forge says it conflicts there. */
  status: Schema.Literals(['queued', 'unmergeable', 'merged', 'closed', 'evicted', 'conflicted', 'removed', 'unread']),
  /** Unmergeable or conflicted, whether the forge shows the conflict with the target itself. */
  withTarget: Schema.optionalKey(Schema.Boolean),
  /** Unmergeable, the numbers of the ChangeRequests ahead of it, where the forge says. */
  ahead: Schema.optionalKey(Schema.Array(Schema.String)),
  revision: Schema.optional(Schema.String),
  why: Schema.optional(Schema.String),
  /** The checks that failed in the queue, where the forge says. */
  failedChecks: Schema.optional(Schema.Array(Schema.String)),
  readAt: Schema.optional(Schema.String)
}) {}

/** The removal `queue` tells of, unless it is of an earlier entry: GitHub dates one in whole seconds. */
const removalOf = ({ removed }: MergeQueue, enteredAt: string | undefined) =>
  removed === undefined || (enteredAt !== undefined && Date.parse(removed.at) + 1000 <= Date.parse(enteredAt))
    ? undefined
    : removed

const isFreshEntry = (enteredAt: string | undefined, now: string | undefined) =>
  enteredAt === undefined || now === undefined || Date.parse(now) - Date.parse(enteredAt) < freshEntryMillis

const evictedFor = (reason: string | undefined, failedChecks: readonly string[] = []) =>
  new QueueLooked({
    status: 'evicted',
    why: [
      `The forge's merge queue took it out${reason === undefined ? ', and did not say why' : `: ${reason}`}`,
      ...(failedChecks.length === 0 ? [] : [`failed there: ${failedChecks.join(', ')}`])
    ].join('; '),
    ...(failedChecks.length === 0 ? undefined : { failedChecks })
  })

const closedFrom = (event: LoopEvent) =>
  event.payload.merged === true
    ? new QueueLooked({
        status: 'merged',
        ...(Schema.is(Schema.String)(event.payload.revision) ? { revision: event.payload.revision } : undefined)
      })
    : new QueueLooked({ status: 'closed' })

/**
 * Waits one look for the forge's merge queue to land the ChangeRequest or throw it out, since `since`. An Event may
 * arrive late and tell of an entry before the one of `enteredAt`, so what the queue says itself goes before it.
 */
export const queueLooked = step('queueLooked', {
  payload: {
    changeRequestId: Schema.String,
    since: Schema.optional(Schema.String),
    enteredAt: Schema.optional(Schema.String)
  },
  success: QueueLooked,
  run: ({ changeRequestId, since, enteredAt = since }) =>
    Effect.gen(function* () {
      const closing = { event: 'change_request.closed', filter: { changeRequestId } }
      const news = { filter: { changeRequestId }, ...(since === undefined ? undefined : { since }) }

      const woke = yield* waitFor('moved', {
        ...closing,
        timeout: isFreshEntry(enteredAt, since) ? freshQueueLook : queueLook,
        or: [
          { event: 'change_request.dequeued', ...news },
          { event: 'change_request.pipeline', ...news },
          { event: 'change_request.mergeable', ...news }
        ]
      }).pipe(Effect.catchTag('WaitTimedOut', () => Effect.undefined))

      if (woke?.type === closing.event) return closedFrom(woke)
      const told = woke?.type === 'change_request.dequeued' ? dequeuedFor(woke) : undefined

      const queue = yield* mergeQueue('queue', { changeRequestId }).pipe(
        Effect.catchTag('StepFailed', ({ reason }) => Effect.succeed({ unread: reason }))
      )

      if ('queued' in queue && queue.queued) {
        if (queue.unmergeable !== true) return new QueueLooked({ status: 'queued', readAt: queue.readAt })
        const { conflicts } = yield* pipelineStatus('unmergeable', { changeRequestId })

        return new QueueLooked({
          status: 'unmergeable',
          withTarget: conflicts === true,
          readAt: queue.readAt,
          ...(queue.ahead === undefined ? undefined : { ahead: queue.ahead })
        })
      }

      const removed = 'queued' in queue ? removalOf(queue, enteredAt) : undefined
      const reason = removed?.reason ?? told

      if (removed === undefined || saysMerged(removed.reason)) {
        // It leaves the queue as it merges too, which its closing says a moment later.
        const closed = yield* waitFor('closed', { ...closing, timeout: '2 minutes' }).pipe(
          Effect.catchTag('WaitTimedOut', () => Effect.undefined)
        )

        if (closed !== undefined) return closedFrom(closed)
      }

      if ('unread' in queue && (reason === undefined || saysMerged(reason)))
        return new QueueLooked({ status: 'unread', why: queue.unread })

      if (reason !== undefined && saysManual(reason)) return new QueueLooked({ status: 'removed' })

      if (reason === undefined || isConflictReason(reason)) {
        const { conflicts } = yield* pipelineStatus('taken-out', { changeRequestId })

        if (conflicts === true || isConflictReason(reason))
          return new QueueLooked({ status: 'conflicted', withTarget: conflicts === true })
      }

      return evictedFor(reason, removed?.failedChecks)
    })
})

/** Shows on the Run what Conductor does about a failure in the forge's merge queue. */
const queueFailureShown = (title: string, text: string) =>
  artifact('queue-failure', { kind: 'merge_queue_failure', title, text }).pipe(
    Effect.catchTag('StepFailed', () => Effect.void)
  )

/**
 * Weighs the checks that failed when the forge's merge queue threw the ChangeRequest out, once its own pipeline passes
 * with the target merged in: `CiFixDue` for those that did not fail on what was ahead in the queue too. `Onward`, to
 * queue it again, when each did, or when the forge gives no output of them.
 */
export const queueFailureWeighed = step('queueFailureWeighed', {
  payload: { charge: Charge, at: Conducting, pipeline: PipelineStatus },
  success: Schema.Union([Onward, CiFixDue, ...Ended]),
  run: ({ charge, at: before, pipeline }) =>
    Effect.gen(function* () {
      const { changeRequestId, target } = charge
      const { queueFailed: _, ...at } = before

      const removed = yield* mergeQueue('failed', { changeRequestId, logs: true }).pipe(
        Effect.map(queue => queue.removed),
        Effect.catchTag('StepFailed', () => Effect.undefined)
      )

      const failed = removed?.failedJobs ?? []
      const ahead = removed?.failedAhead ?? []
      const own = failed.filter(job => !ahead.includes(job.name))

      if (failed.length === 0) return new Onward({ at })

      if (own.length === 0) {
        yield* queueFailureShown(
          `Queued again without a fix: what was ahead in the merge queue fails ${listed(ahead)} too`,
          `The commit the merge queue of ${target} built this ChangeRequest on fails ${listed(ahead)} as well, so the failure is not its own.`
        )

        return new Onward({ at })
      }

      const { runnerChecks: _checks, ...read } = pipeline
      const inQueue = { ...read, status: 'failed' as const, jobs: own }
      const failing = fixingWords(inQueue, undefined)

      yield* queueFailureShown(
        `Fixing what failed in the merge queue: ${listed(own.map(job => job.name))}`,
        `Its own pipeline passes at ${pipeline.head}. Failed in the merge queue of ${target}: ${failing}.`
      )

      return new CiFixDue({
        // The fix takes a while, so the next Run waiting merges first.
        at: yield* passTurn(at),
        pipeline: inQueue,
        onTarget: { failed: [], passed: [] },
        handBack: {
          reason: `The merge queue of ${target} took it out, and what failed there is not fixed: ${listed(own.map(job => job.name))}`,
          open: failedJobs(inQueue).join('\n\n')
        },
        inQueue: true
      })
    })
})

/** Has the ChangeRequest queued again after an agent found nothing here at fault for what failed in the merge queue. */
export const queueFailureCleared = step('queueFailureCleared', {
  payload: { at: Conducting, pipeline: PipelineStatus, summary: Schema.String },
  success: Again,
  run: ({ at, pipeline, summary }) =>
    Effect.as(
      queueFailureShown(
        `Queued again without a fix: ${listed(failingJobs(pipeline))} failed in the merge queue, and nothing here is at fault`,
        summary
      ),
      new Again({ at })
    )
})

/** Takes the ChangeRequest out of the forge's merge queue; `refused` when the forge does not. */
const takenFromQueue = (changeRequestId: string) =>
  dequeueChangeRequest('dequeue', { changeRequestId }).pipe(
    Effect.map(({ status }) => status),
    Effect.catchTag('StepFailed', () => Effect.succeed('refused' as const))
  )

/**
 * Lands the ChangeRequest through the forge's own merge queue: puts `pipeline`'s head in it unless it is `queued`, gives
 * the turn on, and watches until the queue merges it or throws it out. One the forge says conflicts there it takes out
 * itself, and settles without waiting for its turn. The queue tests and orders what is in it, so nothing here batches,
 * merges or checks anything besides.
 */
export const queueLanded = step('queueLanded', {
  payload: {
    charge: Charge,
    at: Conducting,
    pipeline: PipelineStatus,
    queued: Schema.Boolean,
    /** The forge says the head needs its target merged in, and no sync took it in yet. */
    needsTarget: Schema.optionalKey(Schema.Boolean),
    readAt: Schema.optional(Schema.String),
    review: Schema.optional(Schema.String)
  },
  success: Schema.Union([Again, Landed, ...Ended]),
  run: ({ charge, at: before, pipeline, queued, needsTarget, readAt, review }) =>
    Effect.gen(function* () {
      const { changeRequestId, target } = charge
      const { head } = pipeline

      const entered = queued
        ? { status: 'queued' as const }
        : yield* enqueueChangeRequest('enqueue', { changeRequestId, head }).pipe(
            Effect.catchIf(isGrantRefusal, refused => Effect.succeed(refused))
          )

      if (entered instanceof StepFailed) return yield* mergeUngranted(charge, before, pipeline, entered)

      const passed = yield* passTurn(before)

      if (entered.status === 'moved') return new Again({ at: passed })

      if (entered.status === 'refused' && (yield* isKnownDraft(changeRequestId))) return yield* leftDraft(passed)

      if (entered.status === 'refused')
        return needsTarget === true
          ? new Again({ at: { ...passed, behind: true } })
          : yield* queueRefused(charge, passed, { head, readAt, reason: entered.reason })

      const { queueRefused: _, ...at } = passed
      let since = readAt
      let unread = 0

      for (let look = 1; look <= queueLooks; look++) {
        const found = yield* queueLooked({ changeRequestId, since, enteredAt: readAt })
        unread = found.status === 'unread' ? unread + 1 : 0

        if (takenOut.includes(found.status) && (yield* isKnownDraft(changeRequestId))) return yield* leftDraft(at)

        switch (found.status) {
          case 'queued':
            since = found.readAt
            continue

          case 'unmergeable': {
            // The forge would take it out only on its turn, and refuses pushes to its branch until then.
            const status = yield* takenFromQueue(changeRequestId)

            since = found.readAt

            // Someone else took it out, or it could not be: the queue's next read says which.
            if (status !== 'dequeued') continue

            return yield* queueConflicted(charge, at, {
              head,
              readAt: found.readAt,
              withTarget: found.withTarget === true,
              ahead: found.ahead
            })
          }

          case 'unread':
            if (unread < unreadQueueLooks) continue

            return new NeedsYou({
              at,
              reason: `The merge queue of ${target} could not be read ${unread} times in a row: ${found.why}`
            })

          case 'merged':
            return found.revision === undefined
              ? new MergedElsewhere({ at, reason: "The forge's merge queue merged the ChangeRequest" })
              : new Landed({ at, revision: found.revision, review })

          case 'closed':
            return closedByPerson(at)

          case 'removed':
            return new NeedsYou({ at, reason: `Someone took it out of the merge queue of ${target}` })

          case 'conflicted':
            return yield* queueConflicted(charge, at, { head, readAt, withTarget: found.withTarget === true })

          case 'evicted': {
            const why = found.why ?? "The forge's merge queue took it out"

            // A Run shows its artifacts' titles, and not what its Steps gave.
            yield* artifact('evicted', {
              kind: 'merge_queue_removal',
              title: why,
              text: `At ${head}. ${why}.`,
              data: { head, failedChecks: found.failedChecks ?? [] }
            }).pipe(Effect.catchTag('StepFailed', () => Effect.void))

            // The queue got past any conflict to throw it out for something else.
            const { queueConflicts: _, ...evicted } = at

            const failed = found.failedChecks ?? []

            return evictedOut(charge, failed.length === 0 ? evicted : { ...evicted, queueFailed: failed }, head, why)
          }
        }
      }

      return new NeedsYou({ at, reason: `Still in the merge queue of ${target} after ${queueLooks} looks` })
    })
})

/**
 * Takes a queued ChangeRequest the forge says cannot merge out of its merge queue before a look pushes to it or waits
 * on it, as GitHub refuses pushes to its branch until then. `Onward` when the look may go on: it is not queued, it can
 * merge, or its conflict is with the target, as `conflicts` says, which a catch-up settles.
 */
export const outOfQueue = step('outOfQueue', {
  payload: { charge: Charge, at: Conducting, pipeline: PipelineStatus, conflicts: Schema.Boolean },
  success: Schema.Union([Onward, Again, Landed, ...Ended]),
  run: ({ charge, at, pipeline, conflicts }) =>
    Effect.gen(function* () {
      const { changeRequestId } = charge
      const queue = yield* queueWithout(changeRequestId)
      const unmergeable = queue?.unmergeable === true

      if (queue?.queued !== true || !(unmergeable || conflicts)) return new Onward({ at })
      const status = yield* takenFromQueue(changeRequestId)

      if (conflicts && (status === 'dequeued' || (status === 'refused' && !unmergeable))) return new Onward({ at })
      const passed = yield* passTurn(at)
      const { readAt } = queue

      // Someone else took it out, or it could not be: the queue's next reads say which.
      if (status !== 'dequeued')
        return yield* queueLanded({
          charge,
          at: passed,
          pipeline,
          queued: true,
          ...(readAt === undefined ? undefined : { readAt })
        })

      return yield* queueConflicted(charge, passed, {
        head: pipeline.head,
        readAt,
        withTarget: false,
        ahead: queue.ahead
      })
    })
})

/** Merges the next ChangeRequest of a train that passed, at the head it passed with; the forge may rebase it to do so. */
export const carLanded = step('carLanded', {
  payload: { charge: Charge, at: Conducting, pipeline: PipelineStatus, review: Schema.optional(Schema.String) },
  success: Schema.Union([Again, Landed, ...Ended]),
  run: ({ charge, at, pipeline, review }) =>
    Effect.gen(function* () {
      const { changeRequestId } = charge
      const { head } = pipeline
      const baton = at.baton ?? emptyBaton
      // The rest were checked on top of this one, so without it in the target they need a train of their own.
      const broken = { ...at, baton: withoutTrain(baton) }

      // It may have waited in line, and through the train's checks, since its own look read it.
      const read = yield* pipelineStatus('read', { changeRequestId })

      if (read.draft === true) return yield* leftDraft(broken)

      if (read.head !== head || (pipeline.approved === head && read.approved !== head))
        return new Again({ at: yield* passTurn(broken) })

      const merged = yield* mergeChangeRequest('merge', { changeRequestId, head, rebase: true }).pipe(
        Effect.catchIf(isGrantRefusal, refused => Effect.succeed(refused))
      )

      if (merged instanceof StepFailed) return yield* mergeUngranted(charge, broken, pipeline, merged)

      if (merged.status !== 'merged')
        return new Again({ at: { ...(yield* passTurn(broken)), behind: merged.status === 'conflict' } })

      const passed = yield* passTurn({
        ...at,
        unrequired: withTrain(at.unrequired ?? [], baton.unrequired),
        baton: { ...baton, riders: baton.riders.slice(1), targetHead: merged.revision }
      })

      return new Landed({ at: passed, revision: merged.revision, review })
    })
})

/**
 * Lands `pipeline`'s head with the ChangeRequests waiting behind it, on the target's turn. The next car of a train that
 * passed merges at once; otherwise, when others are ready too, they are checked together and the train goes on to them
 * with the turn. `Onward` when it is to merge alone: nobody else is ready, or no train can be checked here.
 */
export const landedInLine = step('landedInLine', {
  payload: { charge: Charge, at: Conducting, pipeline: PipelineStatus, review: Schema.optional(Schema.String) },
  success: Schema.Union([Onward, Again, Landed, ...Ended]),
  run: ({ charge, at, pipeline, review }) =>
    Effect.gen(function* () {
      const { changeRequestId, target } = charge
      const { head } = pipeline
      const own: Car = { changeRequestId, head }
      const baton = at.baton ?? emptyBaton
      const said = baton.evicted.find(evicted => sameCar(evicted, own))

      const thrownOut = (from: Baton, why: string) =>
        Effect.gen(function* () {
          yield* comment('evicted', { changeRequestId, body: why }).pipe(
            Effect.catchTag('StepFailed', () => Effect.void)
          )

          const others = from.evicted.filter(evicted => evicted.changeRequestId !== changeRequestId)
          const left = { ...at, baton: { ...from, evicted: others } }

          if (yield* isKnownDraft(changeRequestId)) return yield* leftDraft(left)

          return evictedOut(charge, yield* passTurn(left), head, why)
        })

      if (said !== undefined) return yield* thrownOut(baton, said.why)
      const next = baton.riders[0]

      if (next !== undefined && sameCar(next, own)) {
        const on = yield* branchPipeline('target', { branch: target })

        if (on.head !== undefined && on.head === baton.targetHead)
          return yield* carLanded({ charge, at, pipeline, review })
      }

      const cleared = { ...at, baton: withoutTrain(baton) }
      const gate = trainGateOf(pipeline)

      if (at.turn === undefined || gate === undefined || baton.single === true || target === 'HEAD' || !canRide(own))
        return new Onward({ at: cleared })

      const line = yield* claimOffers('line', { resource: at.turn.resource })

      const ready = line.waiting.flatMap(({ changeRequestId: id, offer }) => {
        const offered = Option.getOrUndefined(Schema.decodeUnknownOption(Offer)(offer))

        if (id === undefined || id === changeRequestId || offered === undefined) return []
        const car = { changeRequestId: id, head: offered.head }

        return canRide(car) && !baton.evicted.some(evicted => sameCar(evicted, car)) ? [car] : []
      })

      if (ready.length === 0) return new Onward({ at: cleared })

      // Only on a forge that runs the train's CI do the Runner's checks leave the whole suite to it.
      const tier =
        gate.forge && gate.checks.length > 0 ? yield* landingTier('train-forge-checks', changeRequestId) : undefined

      const tested = yield* trainTested({
        target,
        cars: [own, ...ready].slice(0, trainCap),
        gate: { ...gate, ...(tier === undefined ? undefined : { tier }) }
      })

      if (tested._tag === 'TrainOff') {
        if (tested.rerunRefused === true)
          yield* recorded(
            'train-rerun-refused',
            changeRequestId,
            `Conductor lands this ChangeRequest without a train. ${tested.reason}`
          )

        return new Onward({
          at: { ...cleared, baton: { ...cleared.baton, ...(tested.single === true ? { single: true } : undefined) } }
        })
      }

      if (tested._tag === 'TrainTargetRed') {
        const jobs = tested.checks.map(name => ({ name, status: 'failed' as const }))

        return yield* waitedOut({
          charge,
          at: cleared,
          pipeline: {
            ...pipeline,
            status: 'failed',
            jobs,
            target: { branch: target, head: tested.targetHead, jobs },
            ...(tested.readAt === undefined ? undefined : { readAt: tested.readAt })
          },
          why: `${target} fails ${listed(tested.checks)} at its own head too, as the train did`
        })
      }

      const { evicted } = tested

      if (evicted !== undefined && sameCar(evicted, own)) return yield* thrownOut(cleared.baton, evicted.why)

      return yield* carLanded({
        charge,
        at: {
          ...at,
          baton: {
            riders: tested.riders,
            targetHead: tested.targetHead,
            evicted: [...baton.evicted, ...(evicted === undefined ? [] : [evicted])],
            ...(tested.unrequired === undefined ? undefined : { unrequired: tested.unrequired })
          }
        },
        pipeline,
        review
      })
    })
})

/** Whether a sync took in the target as `pipeline` read it, at its head. */
const tookTargetIn = (at: Conducting, { head, target }: PipelineStatus) =>
  target === undefined ? at.lastSync === 'up_to_date' : at.syncedFor.includes(syncedKey(head, target.head))

/** The checks that read the target which the forge did not run at `pipeline`'s head under the same name. */
const targetChecksDue = (pipeline: PipelineStatus) =>
  (pipeline.targetChecks ?? []).filter(
    name => pipeline.source !== 'forge' || !pipeline.jobs.some(job => job.name === name && job.status === 'success')
  )

/**
 * Merges the head of `pipeline` on its target's turn, once a person chose to merge a head whose review left it
 * unapproved and Kitman recorded that approval. Where the target lands through the forge's own merge queue, that queue
 * lands it; else it lands with those ready behind it as a train, or at once when it is alone. A head pushed meanwhile, or
 * a target that moved on, goes round again.
 */
export const mergedOnTurn = step('mergedOnTurn', {
  payload: {
    charge: Charge,
    at: Conducting,
    pipeline: PipelineStatus,
    approvedBy: Schema.optional(LoopEvent)
  },
  success: Schema.Union([Again, Landed, ...Ended]),
  // What `landed` fails with past the refusals it settles here, as it always failed the Run.
  error: Schema.Union([PipelineFailed, PipelineCanceled, PipelineNotRun, Unapproved, Conflict]),
  run: ({ charge, at: before, pipeline, approvedBy }) =>
    Effect.gen(function* () {
      const { changeRequestId, target } = charge
      const { head } = pipeline
      const unapproved = unranOf(before, head)

      const recorded =
        unapproved === undefined
          ? undefined
          : yield* approveChangeRequest('head-approve', {
              changeRequestId,
              head,
              summary: `A review of ${head} passed with nothing blocking; a person chose to merge it though verify never ran some of its tests.`,
              ...(unapproved.reuses === undefined
                ? unapproved.review === undefined
                  ? undefined
                  : { review: unapproved.review }
                : { reuses: unapproved.reuses })
            }).pipe(
              Effect.catchTag('StepFailed', error => Effect.succeed({ approved: false as const, reason: error.reason }))
            )

      if (recorded !== undefined && !recorded.approved)
        return new NeedsYou({
          at: before,
          reason: `The review of ${head} passed, but did not approve it: ${recorded.reason}`
        })

      const approvedAt =
        recorded === undefined
          ? before
          : { ...before, approvalOf: [...before.approvalOf, { head, approval: recorded.reviewId }] }

      // A Run ahead of it merges first; its merge moves the target, which this merge then finds and catches up with.
      const turn = yield* takeTurn(charge, approvedAt, head)

      if ('refused' in turn)
        return new NeedsYou({ at: approvedAt, reason: `The turn to merge into ${target} was refused: ${turn.refused}` })

      if (!approvedToMerge(charge, turn.at, head))
        return new NeedsYou({
          at: yield* passTurn(turn.at),
          reason: `The head moved to ${head} from ${charge.head ?? head}, the one approved to merge, so it was not merged`
        })

      const review = approvalAt(turn.at, head) ?? approvalRef(approvedBy)

      // On the turn, so a person who holds it keeps the forge's merge queue from taking anything either.
      const queue = yield* mergeQueue('queue', { changeRequestId })

      if (queue.draft === true) return yield* leftDraft(turn.at)

      if (queue.available)
        return yield* queueLanded({
          charge,
          at: turn.at,
          pipeline,
          queued: queue.queued,
          needsTarget: pipeline.needsRebase === true && !tookTargetIn(turn.at, pipeline),
          ...(queue.readAt === undefined ? undefined : { readAt: queue.readAt }),
          review
        })

      // Read on the turn, so nothing merges into the target between this read and the merge.
      if (charge.level === true) {
        const now = yield* pipelineStatus('level', { changeRequestId, behind: true })

        if (now.head !== head) return new Again({ at: turn.at, read: now })

        if (now.behind === undefined)
          return new NeedsYou({
            at: yield* passTurn(turn.at),
            reason: `Green and approved at ${head}, but the forge could not say whether it is level with ${target}`
          })

        if (now.behind || now.conflicts === true || now.needsRebase === true)
          return new Again({ at: { ...turn.at, behind: true } })
      }

      const inLine =
        charge.level === true
          ? new Onward({ at: turn.at })
          : yield* landedInLine({ charge, at: turn.at, pipeline, review })

      if (inLine._tag !== 'Onward') return inLine

      // The forge said it refuses this merge until the target is merged in, which alone on its turn it does now.
      if (pipeline.needsRebase === true && !tookTargetIn(inLine.at, pipeline))
        return new Again({ at: { ...inLine.at, behind: true } })

      const due = targetChecksDue(pipeline)

      const targetHead =
        due.length === 0
          ? undefined
          : target === 'HEAD'
            ? pipeline.target?.head
            : (yield* branchPipeline('target-head', { branch: target })).head

      const against =
        due.length === 0 || checkedAgainst(inLine.at, head, targetHead)
          ? new TargetPassed({ at: inLine.at })
          : yield* targetVerified({
              charge,
              at: inLine.at,
              pipeline: { ...pipeline, targetChecks: due },
              targetHead
            })

      if (against._tag !== 'TargetPassed') return against
      const { at } = against

      if (yield* isDraft(changeRequestId)) return yield* leftDraft(at)

      const merged = yield* landed({
        changeRequestId,
        agent: 'implementer',
        approve: () => Effect.void,
        ...(target === 'HEAD' ? undefined : { target }),
        // A reported failure whose jobs passed when the ci-fix ran them again lands as that run found it.
        read: passedWhenRerun(at.passedOnRerun, pipeline) ? { ...pipeline, status: 'success' } : pipeline,
        catchUp: false,
        ...(at.repository === undefined ? undefined : { repository: at.repository })
      }).pipe(
        Effect.catchTag('MergeRefused', refused => Effect.succeed(refused)),
        Effect.catchIf(isGrantRefusal, refused => Effect.succeed(refused))
      )

      if (merged instanceof StepFailed) return yield* mergeUngranted(charge, at, pipeline, merged)

      if (merged._tag === 'MergeRefused' && merged.cause === 'turn')
        return new NeedsYou({ at: at, reason: `The turn to merge into ${target} was refused: ${merged.reason}` })

      // Its target moved on, with no Event to say so, or it conflicts: merge the target in, as for a not-mergeable one.
      if (merged._tag === 'MergeRefused')
        return new Again({ at: merged.cause === 'moved' ? at : { ...at, behind: true } })

      const passed = yield* passTurn(at)

      return new Landed({
        at: passed,
        revision: merged.revision,
        review
      })
    })
})

/**
 * One look at the ChangeRequest: it reads its pipeline, and does what that read says is next. It runs the pipeline,
 * waits out a target that fails the same check or finds a ci-fix due, catches up with its target, answers its review
 * threads, gets its head approved or finds a head-fix due, and merges it on its target's turn. `Again` goes round once
 * more; a fix that is due goes back to `run`, whose rounds it counts against.
 */
export const looked = step('looked', {
  payload: {
    charge: Charge,
    at: Conducting,
    cycle: Schema.Int,
    read: Schema.optional(PipelineStatus).annotate({ description: 'The read the last look ended on.' })
  },
  success: Schema.Union([Again, Landed, CiFixDue, Wanted, ...Ended]),
  error: mergedOnTurn.errorSchema,
  run: ({ charge, at: looking, cycle, read }) =>
    Effect.gen(function* () {
      const { changeRequestId, target, hold } = charge
      const goal = goalOf(charge)
      const looks = cycle - 1
      const pastLimit = cycle > charge.maxCycles
      // A person answers whether to go on, which can take an hour: the next Run takes the turn meanwhile.
      const begun = pastLimit ? yield* passTurn(looking) : looking
      const waits = pastLimit && (yield* stopLeftToPerson({ charge }))

      if (pastLimit) {
        const answered = ask('continue', {
          question: `Conductor has looked at this ChangeRequest ${looks} times without ${goal}. Keep going?`,
          body: [
            decisionTable(
              ['Field', 'Value'],
              [
                ['Looks', String(looks)],
                ['Target', target],
                ['Goal', goal]
              ]
            )
          ],
          options: [
            {
              id: 'keep_going',
              label: 'Keep going',
              action: 'Keep going',
              consequence: `Continues looking at the ChangeRequest until ${goal}.`
            },
            {
              id: 'stop',
              label: 'Stop',
              consequence: 'Stops Conductor here; the ChangeRequest stays open.'
            }
          ],
          recommendation: {
            option: 'stop',
            why: `${looks} looks have not ${hold ? 'held it ready' : 'landed it'}, so something needs a person rather than another look.`
          },
          unanswered: waits ? { waits: true } : { applies: 'stop', on: '1 hour' }
        })

        const settled = waits ? yield* answeredOrClosed(charge, begun, answered) : { answer: yield* answered }

        if (!('answer' in settled) && settled._tag !== 'Unanswered') {
          const ended = { at: settled.at, reason: settled.reason, unread: true as const }

          return settled._tag === 'MergedElsewhere'
            ? new MergedElsewhere(ended)
            : new NeedsYou({ ...ended, byPerson: true })
        }

        if (!('answer' in settled) || settled.answer === 'stop')
          return new NeedsYou({
            at: begun,
            reason: stoppedReason(charge, looks),
            unread: true,
            ...(waits && 'answer' in settled ? { byPerson: true } : undefined)
          })
      }

      // The answer can come an hour later, so the look reads again.
      const carried = pastLimit ? undefined : read
      const reported = carried ?? (yield* pipelineStatus('pipeline', { changeRequestId, ...readsBehind(charge) }))
      const pipeline = asRequired(reported)

      const { head } = pipeline

      const known = {
        ...begun,
        repository: pipeline.repository ?? begun.repository,
        unrequired: unrequiredAt(reported)
      }

      if (known.pushed !== undefined && head !== known.pushed.head)
        return yield* pushShown({ charge, at: known, pipeline, pushed: known.pushed }).pipe(endedOn(charge, known))

      // The round limit judges only the pipeline at the head the last fix left, so a push the read misses goes first.
      const current = {
        ...known,
        pushed: undefined,
        fixedFrom: known.fixedFrom?.head === head ? known.fixedFrom : undefined
      }

      const unqueued = yield* outOfQueue({
        charge,
        at: current,
        pipeline,
        conflicts: pipeline.conflicts === true
      }).pipe(endedOn(charge, current))

      if (unqueued._tag !== 'Onward') return unqueued

      const seen =
        current.fixedFrom === undefined
          ? new Onward({ at: current })
          : yield* pushSeen({ charge, at: current, pipeline, fixedFrom: current.fixedFrom }).pipe(
              endedOn(charge, current)
            )

      if (seen._tag !== 'Onward') return seen

      const reviewedElsewhere =
        pipeline.approved === head || seen.at.reviewedHeads.includes(head) || seen.at.reuseTried.includes(head)
          ? undefined
          : pipeline.reviewed

      // The approval recorded by reviewReused is already known, so the gates below do not need another read.
      const reusing =
        reviewedElsewhere === undefined
          ? seen
          : yield* reviewReused({ charge, at: seen.at, pipeline, reviewed: reviewedElsewhere }).pipe(
              endedOn(charge, seen.at)
            )

      if (reusing._tag !== 'Onward') return reusing

      const reusedApproved = reviewedElsewhere !== undefined && approvalAt(reusing.at, head) !== undefined
      const effectivePipeline = reusedApproved ? { ...pipeline, approved: head } : pipeline

      // Behind alone waits for the merge, which catches up while holding the turn: catching up any sooner is undone by
      // every merge that lands before this one's turn. A held Run, which never merges, catches up at once. A failing
      // pipeline catches up first, so a ci-fix never chases what the target already fixed.
      const pipelineFailed =
        (pipeline.status === 'failed' || pipeline.status === 'canceled') &&
        !passedWhenRerun(reusing.at.passedOnRerun, pipeline)

      const heldBehind = hold && (pipeline.needsRebase === true || pipeline.behind === true)

      const blocked =
        reusing.at.freshMergeDue === true ||
        pipeline.conflicts === true ||
        (pipeline.needsRebase === true && pipelineFailed) ||
        heldBehind

      const caughtUpHead = head === reusing.at.pipelineFirst
      // The forge runs no pipeline for this repository: its pipeline runs on a Runner and is reported to Kitman.
      const onRunnerDue = pipeline.status === 'none' && pipeline.runnerChecks !== undefined

      // Run this head's pipeline before reviewing it or catching up again.
      if (onRunnerDue && (!blocked || caughtUpHead)) {
        if (reusing.at.ranOnRunner.includes(head))
          return new NeedsYou({
            at: reusing.at,
            reason: `The pipeline ran on the Runner at ${head}, but no result was recorded`
          })

        const running = { ...reusing.at, ranOnRunner: [...reusing.at.ranOnRunner, head] }
        const targetChecks = pipeline.targetChecks ?? []

        // The pipeline runs the checks that read the target too, so a merge before the target moves runs none again.
        const reads =
          targetChecks.length > 0 &&
          target !== 'HEAD' &&
          targetChecks.every(name => pipeline.runnerChecks?.includes(name) === true)
            ? yield* branchPipeline('target-head', { branch: target })
            : undefined

        const ran = yield* lookedOnce(charge, running, pipeline).pipe(endedOn(charge, running))

        return ran._tag === 'Again' &&
          ran.read?.head === head &&
          ran.read.status === 'success' &&
          reads?.head !== undefined
          ? new Again({ at: { ...ran.at, targetChecked: { head, targetHead: reads.head } }, read: ran.read })
          : ran
      }

      // A catch-up's head is reviewed once the forge shows it, not once the target stops moving, so the next clean
      // catch-up carries its approval. A head that may merge on this read is read again after its approval, which the
      // merge gates would otherwise not see.
      const shownAt = { ...reusing.at, reviewOnceShown: undefined }

      const shown =
        reusing.at.reviewOnceShown !== head
          ? new Onward({ at: shownAt })
          : shownAt.unreviewed !== undefined
            ? yield* filesReviewed({ charge, at: shownAt, pipeline, files: shownAt.unreviewed }).pipe(
                endedOn(charge, shownAt)
              )
            : shownAt.notCarried !== undefined && pipeline.approved !== head
              ? yield* headReviewed({
                  charge,
                  at: shownAt,
                  pipeline,
                  which: 'the head its catch-up merge pushed',
                  // Told to merge, it reviews the catch-up of an approved head as a person's "Review" would.
                  unasked: charge.merge
                }).pipe(endedOn(charge, shownAt))
              : new Onward({ at: shownAt })

      if (shown._tag !== 'Onward' && shown._tag !== 'Passed' && shown._tag !== 'Left') return shown

      const shownApproved = shown._tag === 'Passed' && shown.approved
      const latestPipeline = shownApproved ? { ...effectivePipeline, approved: head } : effectivePipeline

      // Wait for this head's running pipeline before catching up again.
      if (blocked && !(pipeline.status === 'running' && caughtUpHead)) {
        const blocker = pipeline.conflicts === true ? `conflicts with ${target}` : `needs ${target} merged in`
        const targetHead = pipeline.target?.head

        const syncedAlready =
          targetHead === undefined
            ? shown.at.blockerSynced.includes(head)
            : shown.at.syncedFor.includes(syncedKey(head, targetHead))

        if (syncedAlready)
          return yield* blockerRechecked({ charge, at: shown.at, pipeline, blocker }).pipe(endedOn(charge, shown.at))

        const { freshMergeDue: _, ...takenUp } = shown.at

        const syncing = {
          ...takenUp,
          syncedFor:
            targetHead === undefined ? shown.at.syncedFor : withAdded(shown.at.syncedFor, syncedKey(head, targetHead)),
          blockerSynced: withAdded(shown.at.blockerSynced, head),
          behind: false
        }

        return yield* caughtUp({ charge, at: syncing, head, targetHead, forBlocker: true }).pipe(
          endedOn(charge, syncing)
        )
      }

      if (pipeline.status === 'none' || pipeline.status === 'running')
        return yield* lookedOnce(charge, shown.at, pipeline).pipe(endedOn(charge, shown.at))

      if (pipelineFailed) {
        const unsigned = signOffWanted(latestPipeline)

        if (unsigned !== undefined) return new NeedsYou({ at: shown.at, reason: unsigned })

        return yield* failureWeighed(charge, shown.at, withoutSignOff(latestPipeline)).pipe(endedOn(charge, shown.at))
      }

      const answering = { ...shown.at, redTarget: undefined }
      const replied = yield* answered({ charge, at: answering }).pipe(endedOn(charge, answering))

      if (replied._tag !== 'Onward') return replied

      // Only a read the forge has not worked out has an Event to come. A Run holding the turn waits on no Event while
      // others queue for it: its merge finds whether it is behind.
      const mergeable =
        forgeMergeable(pipeline) || forgeBlocked(pipeline) || replied.at.turn !== undefined
          ? undefined
          : yield* forgeAwaited(charge, pipeline, carried !== undefined).pipe(endedOn(charge, replied.at))

      if (mergeable !== undefined && '_tag' in mergeable) return mergeable

      // The forge decided it conflicts or needs its target merged in, or a new head came: the next look settles that read.
      if (mergeable !== undefined && 'head' in mergeable) return new Again({ at: replied.at, read: mergeable })

      if (mergeable?.type === 'change_request.comment') return new Again({ at: replied.at })

      // A read the forge says conflicts catches up now, as no Event will come, but not again with a target it already took
      // in, or one the last catch-up found nothing to take in from. One only behind lands as it is, in a train or by a
      // merge that finds it behind and catches up on its turn: any sooner, the next merge would undo it.
      const targetHead = pipeline.target?.head

      const takenIn = tookTargetIn(replied.at, pipeline)

      // After an Event saying `need_rebase`, which GitLab says for a branch behind its target, the merge finds that and
      // catches up on its turn, and a held Run catches up now.
      if (
        ((pipeline.conflicts === true || (hold && forgeBlocked(pipeline))) && !takenIn) ||
        (mergeable !== undefined &&
          mergeable.payload.mergeable === false &&
          (hold || mergeable.payload.mergeState !== 'need_rebase')) ||
        replied.at.behind
      ) {
        const catching = {
          ...replied.at,
          behind: false,
          syncedFor:
            targetHead === undefined
              ? replied.at.syncedFor
              : withAdded(replied.at.syncedFor, syncedKey(head, targetHead))
        }

        const conflicts = pipeline.conflicts === true || mergeable?.payload.mergeable === false

        // It may have been queued since this look's first read.
        const pushable = yield* outOfQueue({ charge, at: catching, pipeline, conflicts }).pipe(
          endedOn(charge, catching)
        )

        if (pushable._tag !== 'Onward') return pushable

        return yield* caughtUp({ charge, at: catching, head, targetHead }).pipe(endedOn(charge, catching))
      }

      // Before a review, as a fix makes a new head to review.
      const weighed =
        replied.at.queueFailed === undefined
          ? new Onward({ at: replied.at })
          : yield* queueFailureWeighed({ charge, at: replied.at, pipeline }).pipe(endedOn(charge, replied.at))

      if (weighed._tag !== 'Onward') return weighed

      // Its own review approved a head only while this read still shows the approval: a request for changes takes it
      // back.
      const approvedBefore =
        shownApproved ||
        (weighed.at.reviewedHeads.includes(head) &&
          (latestPipeline.approved === head || unranOf(weighed.at, head) !== undefined))

      const files =
        weighed.at.unreviewed === undefined
          ? new Onward({ at: weighed.at })
          : yield* filesReviewed({ charge, at: weighed.at, pipeline, files: weighed.at.unreviewed }).pipe(
              endedOn(charge, weighed.at)
            )

      if (files._tag !== 'Onward' && files._tag !== 'Passed') return files

      const reviewedHere = approvedBefore || (files._tag === 'Passed' && files.approved)

      // A newer head's finished pipeline goes round again, to gate that head and wait for its own approval. A reported
      // pipeline has no forge run to finish on a push, so an approval of a newer head goes round instead.
      const moved =
        pipeline.readAt === undefined
          ? []
          : [
              { event: 'change_request.pipeline', filter: { changeRequestId }, since: pipeline.readAt },
              ...(pipeline.source === 'reported'
                ? [
                    {
                      event: 'change_request.approval',
                      filter: { changeRequestId, approved: true },
                      since: pipeline.readAt
                    }
                  ]
                : [])
            ]

      // Held, it waits for approval holding the branch, so a conflict Kitman records goes round to settle it here.
      const conflicted = hold ? [{ event: 'delivery.conflicted', filter: { changeRequestId } }] : []

      const approval = {
        event: 'change_request.approval',
        // An approval of an earlier commit does not approve the one whose pipeline passed.
        filter: { changeRequestId, approved: true, head },
        or: [commentedSince(charge, pipeline), ...moved, ...conflicted]
      }

      // Kitman's approval of the head settles this at once, as Build's of the head it shipped does. A forge approval
      // is no Kitman review, so it waits behind the question below, which a full-auto Team answers with a Review.
      const byKitman = <Wait extends { readonly event: string; readonly filter: object }>(wait: Wait) =>
        wait.event === 'change_request.approval' ? { ...wait, filter: { ...wait.filter, source: 'kitman' } } : wait

      // A head left to a person that Kitman approved since reconciles that approval, so its review stays on record.
      const kitmanApproval =
        reviewedHere || (files.at.leftToPerson.includes(head) && latestPipeline.approved !== head)
          ? undefined
          : yield* waitFor('approved', {
              ...byKitman(approval),
              or: approval.or.map(byKitman),
              timeout: latestPipeline.approved === head ? '1 minute' : '2 seconds'
            }).pipe(
              Effect.map(woke =>
                woke.type === 'change_request.approval' && woke.payload.source !== 'kitman' ? undefined : woke
              ),
              Effect.catchTag('WaitTimedOut', () => Effect.undefined),
              endedOn(charge, files.at)
            )

      if (kitmanApproval !== undefined && '_tag' in kitmanApproval) return kitmanApproval

      // A standing approval of the head covers its diff, even when its approval Event is past the wait's reach.
      const headReview =
        !reviewedHere && kitmanApproval === undefined && latestPipeline.approved !== head
          ? yield* headReviewed({
              charge,
              at: files.at,
              pipeline: latestPipeline,
              which: 'the head whose pipeline passed'
            }).pipe(endedOn(charge, files.at))
          : new Onward({ at: files.at })

      if (headReview._tag !== 'Onward' && headReview._tag !== 'Passed' && headReview._tag !== 'Left') return headReview

      const { at } = headReview

      const approvedBy =
        headReview._tag === 'Left'
          ? yield* waitFor('approval', { ...approval, timeout: '7 days' }).pipe(endedOn(charge, at))
          : kitmanApproval

      if (approvedBy !== undefined && '_tag' in approvedBy) return approvedBy

      if (approvedBy !== undefined && approvedBy.type !== 'change_request.approval') return new Again({ at })

      // The approval of a newer head woke a wait on a reported pipeline: that head needs its own pipeline first.
      if (pipeline.source === 'reported' && approvedBy !== undefined && approvedBy.payload.head !== head)
        return new Again({ at })

      if (hold) return yield* heldReady({ charge, at, head }).pipe(endedOn(charge, at))

      const unapproved = unranOf(at, head)
      const notRun = unapproved?.notRun ?? charge.notRun ?? []
      const unaccepted = charge.notRunAccepted === true ? notRunBeyond(notRun, charge.notRun ?? []) : notRun
      const mergesUnasked = at.mergeAgreed === head || (charge.merge && unaccepted.length === 0)

      // Read again, as a person may have changed it since this look began; an unasked merge reads it on its turn.
      const draft = mergesUnasked
        ? pipeline.draft === true && (yield* isDraft(changeRequestId))
        : yield* isKnownDraft(changeRequestId)

      if (draft) return yield* leftDraft(at)

      const rerunFailedOnly = notRun.length > 0 && notRun.every(item => item.includes('and the rerun failed'))

      const unrun = rerunFailedOnly
        ? 'rerunning tests that skipped on the first run failed'
        : 'verify never ran some of its tests'

      if (!mergesUnasked && charge.unattended === true)
        return new NeedsYou({
          at: yield* passTurn(at),
          reason: `Reviewed, green and mergeable at ${head}, but ${unrun}: ${unaccepted.join('; ')}`
        })

      // The merge takes the turn again.
      const asking = mergesUnasked ? at : yield* passTurnToAsk(at, notRun.length === 0)

      const context = yield* runContext

      const crRef = changeRequestRef(
        providerOf(context),
        charge.changeRequestNumber ?? context.continuing?.number,
        charge.changeRequestId
      )

      const approvalId = notRun.length === 0 ? (approvalAt(asking, head) ?? approvalRef(approvedBy)) : undefined

      // A head with tests verify never ran merges only on a person's say.
      const merge = mergesUnasked
        ? ('merge' as const)
        : yield* Effect.map(
            answeredOrClosed(
              charge,
              asking,
              ask('merge', {
                question: `Merge ${crRef} into ${target}?`,
                body: mergeDecisionBlocks({
                  charge,
                  asking,
                  pipeline,
                  approvalId,
                  unapproved,
                  notRun,
                  target
                }),
                options: [
                  {
                    id: 'merge',
                    label: 'Merge',
                    action: clipDecisionText(`Merge ${crRef}`, maxDecisionActionLength),
                    consequence:
                      notRun.length === 0
                        ? `Merges the head whose pipeline passed into ${target}.`
                        : `Merges ${head} into ${target} even though ${unrun}.`
                  },
                  { id: 'wait', label: 'Wait', consequence: 'Leaves the merge to a person.' }
                ],
                // pm-mission hands a merge on to a person unless this is `merge`.
                recommendation: {
                  option: notRun.length === 0 ? 'merge' : 'wait',
                  why:
                    notRun.length === 0
                      ? 'It is approved, green and mergeable, which is everything a merge waits for.'
                      : rerunFailedOnly
                        ? 'The rerun failed tests that skipped on the first run, so check them before it lands.'
                        : 'Nobody has seen those tests pass, so run them by hand before it lands.'
                },
                // Never applies on a merge.
                unanswered: { waits: true },
                // A full-auto Team merges what its Review approved and its checks passed.
                ...(notRun.length === 0 ? { auto: 'merge' } : undefined)
              })
            ),
            settled => {
              if (!('answer' in settled)) return settled._tag === 'Unanswered' ? ('wait' as const) : settled

              return settled.answer
            }
          )

      if (merge !== 'merge' && merge !== 'wait') return merge

      switch (merge) {
        case 'wait':
          return yield* targetWatched({
            charge,
            at: asking,
            pipeline,
            ready:
              unapproved === undefined
                ? 'Approved, green and mergeable; left for a person to merge'
                : 'Reviewed, green and mergeable, but verify never ran some of its tests; left for a person to merge'
          }).pipe(endedOn(charge, asking))
        case 'merge':
          break
      }

      // A head pushed while waiting has passed nothing this look checked, so it goes round again.
      return yield* mergedOnTurn({ charge, at: asking, pipeline, approvedBy }).pipe(endedOn(charge, asking))
    }).pipe(endedOn(charge, looking))
})

/** What a head-fix round leaves the next look: what it fixed, for the review of what it pushed, and its start. */
const headFixedAt = (wanted: Wanted, changed: boolean): Conducting => {
  const { at, head, findings, files, scope } = wanted
  const fixedFrom = { head, changed, looks: 0 }

  return files === undefined
    ? { ...at, headFindings: findings, headFindingsAt: head, headScope: scope, fixedFrom }
    : { ...at, unreviewed: { ...files, earlier: findings, reviewed: head }, fixedFrom }
}

/**
 * Takes an open ChangeRequest to merge, one look at a time: it waits on its Events with no model time between them,
 * fixes a pipeline the branch broke (after ruling out a flake and a target branch that fails the same check, which it
 * waits out), answers each new review thread on the thread, merges the target branch in when it is behind, and merges
 * once approved, green and mergeable when told to or when a person says so. A branch the forge says conflicts, or is
 * behind with a failing pipeline, merges its target in before any pipeline is run or fixed; one that is only behind
 * goes on to its approval and its merge, and catches up when the forge refuses that merge as behind. With `freshMerge` it
 * merges its target in before all of this, once. One whose merge
 * Conductor cannot settle goes back to Build. All of that runs beside the other Conductors of its target. It lands only
 * while it holds the target's turn: through the forge's own merge queue where the branch has one, else in a train with
 * the ChangeRequests ready behind it, else alone, so ChangeRequests for one target land one after another, in order. One
 * a queue or a train threw out catches up and is fixed; the same head thrown out twice, or three in all, needs a person.
 * A head with a passed Review of the whole change that any Run recorded, such as the Build that shipped
 * it, is approved with that Review instead of being reviewed again. A head nobody approved gets a review of what changed
 * since the last approved head, and the head a catch-up pushed gets its pipeline started and its review as soon as the
 * forge shows it, not once its pipeline passes. It runs one ci-fix and two head-fix rounds, each judged by the pipeline
 * at the head the last fix pushed, then hands the ChangeRequest back to Build, and stops as needs you, with why, instead
 * of spinning; past its third ci-fix, whatever each found, it stops as handed back without asking. Left for a person to
 * merge, it watches the target for up to a week, runs the repository's checks that read the target again at the head each time the target moves, and catches up when they fail, as when the target
 * gained a migration the head's own does not build on. After merging it starts Release only when its release trigger is
 * `merge`; under a Milestone or Mission trigger that completion starts Release instead, and under `manual` a person, a
 * Schedule or a Loop does. Then it offers a Backport for each other live branch of the repository, and starts one for
 * each its `backportTo` names. A Team can turn on starting it when the forge fails the pipeline of a ChangeRequest that
 * delivers a Task. With `hold` it does all of this but merge: it catches up a ChangeRequest that is only behind too,
 * and stops as `ready` once level, green and approved, with no merge Question; a conflict it cannot settle stops it as
 * needs you rather than going back to Build. When it stops as needs you or handed back, not held or unattended, and no
 * PM drives its Task, it asks a person, naming why, whether to look afresh or stop there.
 */
export default defineLoop({
  id: 'conductor',
  version: '3.6.0',
  intent: {
    goal: 'See its ChangeRequest through to merge, or stop and say what a person must do.',
    doneWhen: [
      "The Output's `status` is one of `merged`, `ready`, `needs_you` and `handed_back`, and its `reason` says why it stopped there."
    ]
  },
  title: 'Conductor',
  description:
    'Takes an open ChangeRequest to merge: catches it up, fixes its pipeline, gets it approved and merges it.',
  input: ConductorInput,
  output: Output,
  agents: { implementer: 'implementer', reviewer: 'reviewer' },
  checkout: 'write',
  when: [
    {
      event: 'change_request.pipeline',
      filter: { status: 'failed', source: 'forge', linked: true },
      input: { changeRequestId: 'changeRequestId', taskId: 'taskId' },
      optIn: true
    }
  ],
  capabilities: [
    'agent_work',
    'read_change_request',
    'post_comment',
    'merge_change_request',
    'approve_change_request',
    'call',
    'write_back',
    'ask',
    'verify',
    'claim',
    'create_tasks'
  ],
  calls: (): readonly CalledLoop[] => [review, release, landEpic, backport],
  offers: [
    { id: 'build', title: 'Hand back to Build', loop: 'build', from: 'handBack' },
    { id: 'backport', title: 'Backport', loop: 'backport', from: 'backports' }
  ],
  run: input => {
    // The looks the Run took, each a read of the ChangeRequest and what it did on it.
    let passes = 0

    return Effect.gen(function* () {
      const { continuing, releaseTrigger: releaseWhen } = yield* runContext

      const charge: Charge = {
        changeRequestId: input.changeRequestId,
        ...(input.changeRequestNumber === undefined ? undefined : { changeRequestNumber: input.changeRequestNumber }),
        ...(input.builtHead === undefined ? undefined : { builtHead: input.builtHead }),
        ...(input.look === undefined ? undefined : { look: input.look }),
        ...(input.findings === undefined ? undefined : { findings: input.findings }),
        target: continuing?.targetBranch ?? input.branch ?? 'HEAD',
        hold: input.hold === true,
        merge: input.merge === true,
        ...(input.level === true ? { level: true } : undefined),
        ...(input.head === undefined ? undefined : { head: input.head.toLowerCase() }),
        ...(input.notRunAccepted === true ? { notRunAccepted: true } : undefined),
        ...(input.merge === true && input.unattended === true ? { unattended: true } : undefined),
        taskId: input.taskId,
        notRun: input.notRun,
        maxCycles: input.maxCycles ?? 20,
        releaseWhen,
        deliversTo: input.deliversTo
      }

      // The rounds of each kind it took, and how many it may take, which a person raises a round at a time.
      let rounds = noRounds
      let limits: Rounds = roundLimits
      let ciFixRuns = 0
      const recheckedHeads = new Set<string>()

      let next: Again | Landed | Ended = new Again({
        at: input.freshMerge === true ? { ...unconducted, freshMergeDue: true } : unconducted
      })

      // What the looks before a person had it try again came to.
      let roundsBefore = 0
      let looksBefore = 0

      for (let cycle = 1; ; cycle++) {
        if (next._tag === 'NeedsYou' || next._tag === 'HandedBack') {
          next = yield* stopSettled(charge, next)

          if (next._tag === 'Again') {
            roundsBefore += rounds['ci-fix'] + rounds['head-fix']
            looksBefore = passes
            rounds = noRounds
            limits = roundLimits
            ciFixRuns = 0
            recheckedHeads.clear()
            cycle = 1
          }
        }

        if (next._tag !== 'Again') break

        const look: Again | Landed | CiFixDue | Wanted | Ended = yield* looked({
          charge,
          at: next.at,
          cycle,
          read: next.read
        })

        if (!('unread' in look)) passes = looksBefore + cycle

        if (look._tag !== 'CiFixDue' && look._tag !== 'Wanted') {
          next = look
          continue
        }

        // A failure on the Runner is checked once per head before it takes a round, so a stale one spends none.
        let failedAgain: readonly FailingCheck[] | undefined = look._tag === 'CiFixDue' ? look.failedAgain : undefined

        let stoppedAgain: RunnerStopped | undefined = look._tag === 'CiFixDue' ? look.stoppedAgain : undefined

        if (look._tag === 'CiFixDue' && look.rechecked === true) recheckedHeads.add(look.pipeline.head)
        else if (
          look._tag === 'CiFixDue' &&
          look.inQueue !== true &&
          failingOnRunner(look.pipeline) &&
          !recheckedHeads.has(look.pipeline.head) &&
          !(look.at.recheckedHeads ?? []).includes(look.pipeline.head)
        ) {
          recheckedHeads.add(look.pipeline.head)

          const rechecked:
            | { readonly _tag: 'Onward'; readonly at: Conducting; readonly stale?: boolean }
            | FailedAgain
            | Ended = yield* failureRechecked({
            charge,
            at: look.at,
            pipeline: look.pipeline
          }).pipe(endedOn(charge, look.at))

          if (rechecked._tag !== 'FailedAgain') {
            next = rechecked._tag === 'Onward' ? new Again({ at: rechecked.at }) : rechecked
            continue
          }

          failedAgain = rechecked.checks.length === 0 ? undefined : rechecked.checks
          stoppedAgain = rechecked.stopped
        }

        const kind: RoundKind = look._tag === 'CiFixDue' ? 'ci-fix' : 'head-fix'

        const ciFixesSpent: boolean = look._tag === 'CiFixDue' && ciFixRuns >= ciFixRunLimit

        const waits: boolean = !ciFixesSpent && rounds[kind] >= limits[kind] && (yield* stopLeftToPerson({ charge }))

        const round: RoundTaken | RoundsSpent | NeedsYou | MergedElsewhere = ciFixesSpent
          ? new RoundsSpent()
          : yield* roundAllowed({
              kind,
              taken: rounds[kind],
              limit: limits[kind],
              standing:
                look._tag === 'CiFixDue'
                  ? look.inQueue === true
                    ? `what failed in the merge queue of ${charge.target}: ${listed(failingJobs(look.pipeline))}`
                    : `the failing pipeline at ${look.pipeline.head}`
                  : look.findings
                      .filter(isBlocking)
                      .map(finding => finding.id)
                      .join(', '),
              ...(waits ? { waits: { charge, at: look.at } } : undefined)
            })

        if (round._tag === 'NeedsYou' || round._tag === 'MergedElsewhere') {
          next = round
          continue
        }

        if (round._tag === 'RoundsSpent') {
          next = yield* handedBack({
            charge,
            at: look.at,
            ...look.handBack,
            reason: `${look.handBack.reason} after ${ciFixesSpent ? ciFixRuns : rounds[kind]} ${kind} rounds`,
            ...(round.byPerson === undefined ? undefined : { byPerson: round.byPerson })
          })
          continue
        }

        limits = withCount(limits, kind, round.limit)

        // A head-fix round counts once it is allowed.
        if (look._tag === 'Wanted') {
          rounds = withCount(rounds, 'head-fix', rounds['head-fix'] + 1)

          next = yield* headFixed({
            subject: look.subject,
            blocking: look.findings.filter(isBlocking),
            files: look.files !== undefined
          }).pipe(
            Effect.map(fix => new Again({ at: headFixedAt(look, fix.changed) })),
            endedOn(charge, look.at)
          )
          continue
        }

        const { at, pipeline, onTarget, inQueue }: CiFixDue = look
        const ofQueue: { readonly inQueue?: true } = inQueue === true ? { inQueue } : {}

        ciFixRuns++

        yield* ciFixAimed({ charge, pipeline, failedAgain, ...ofQueue })

        const fixed: typeof CiFix.Type | Ended = yield* ciFixed({
          target: charge.target,
          pipeline,
          onTarget,
          failedAgain,
          stoppedAgain,
          ...ofQueue
        }).pipe(
          Effect.catchIf(ranPastBudget, error =>
            ciFixOverran({ charge, at, pipeline, failedAgain, step: error.step, time: error.time })
          ),
          endedOn(charge, at)
        )

        if (!('verdict' in fixed)) {
          next = fixed
          continue
        }

        // A ci-fix round counts only once it fixed something: one that found the target's failure or a flake changed
        // nothing.
        if (fixed.verdict === 'fixed') {
          rounds = withCount(rounds, 'ci-fix', rounds['ci-fix'] + 1)

          // What failed in the queue most likely showed in the branch's own pipeline, and is fixed with it.
          const { queueFailed: _, ...mended } = at

          next = new Again({ at: { ...mended, fixedFrom: { head: pipeline.head, changed: true, looks: 0 } } })
          continue
        }

        if (inQueue === true) {
          next = yield* queueFailureCleared({ at, pipeline, summary: fixed.summary }).pipe(endedOn(charge, at))
          continue
        }

        if (fixed.verdict === 'infrastructure') {
          next = new NeedsYou({
            at,
            reason: infrastructureReason(fixed.summary)
          })
          continue
        }

        next =
          fixed.verdict === 'pre_existing'
            ? yield* waitedOut({
                charge,
                at,
                pipeline,
                why: `the failure is pre-existing on the target branch: ${fixed.summary}`
              }).pipe(endedOn(charge, at))
            : yield* reran({
                charge,
                at,
                pipeline,
                summary: fixed.summary,
                ...(fixed.reran === undefined ? undefined : { rerun: fixed.reran })
              }).pipe(endedOn(charge, at))
      }

      const fixRounds = roundsBefore + rounds['ci-fix'] + rounds['head-fix']

      const { target } = charge
      const epic = epicOf(input)

      // A sub-task's merge into its epic branch, by Conductor or a person, reaches the others with the epic's own.
      const backports =
        input.offersBackports === false || (epic !== undefined && target === epic.branch)
          ? Effect.succeed({})
          : backported({ charge, backportTo: input.backportTo ?? [] })

      if (next._tag !== 'Landed' && next._tag !== 'MergedElsewhere') return outputOf(charge, next, fixRounds)

      if (next._tag === 'MergedElsewhere') {
        yield* passTurn(next.at)

        return { ...(yield* backports), ...done(charge, next.at, fixRounds, 'merged', next.reason) }
      }

      const { at, revision, review: approval } = next

      yield* writeBack('write-back', { milestone: 'merged' })

      // A sub-task lands on its epic's branch, which only the epic's own ChangeRequest takes to Release.
      if (epic !== undefined && target === epic.branch)
        return {
          ...done(
            charge,
            at,
            fixRounds,
            'merged',
            `Merged into ${epic.branch} at ${revision}; Release waits for epic ${epic.key} to land on ${epic.defaultBranch}`,
            revision
          ),
          epicLanding: yield* epicLanded({ charge, landing: epic, repository: at.repository })
        }

      const defaultBranch = continuing?.defaultBranch

      if (defaultBranch !== undefined && target !== defaultBranch)
        return {
          ...(yield* backports),
          ...done(
            charge,
            at,
            fixRounds,
            'merged',
            `Merged into ${target} at ${revision}, not into ${defaultBranch}: nothing is released until it reaches ${defaultBranch}`,
            revision
          )
        }

      // A Milestone's or Mission's completion, or the line going quiet, starts its Release; this merge does not, unless
      // the Run says so.
      const releases = releasesOn(releaseWhen)

      if (releases !== 'merge')
        return {
          ...(yield* backports),
          ...done(
            charge,
            at,
            fixRounds,
            'merged',
            `Merged at ${revision}; Release runs ${releaseWhenWords[releases]}, as ${layerWords[releaseWhen.layer]} says`,
            revision
          )
        }

      const [rel, bp] = yield* Effect.all(
        [released({ charge, at, fixRounds, revision, review: approval, epic }), backports],
        { concurrency: 'unbounded' }
      )

      return { ...rel, ...bp }
    }).pipe(Effect.map((output): Output => ({ ...output, passes })))
  }
})
