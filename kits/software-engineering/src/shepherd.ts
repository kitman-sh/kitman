import {
  agentWork,
  approveChangeRequest,
  ask,
  call,
  type CalledLoop,
  claim,
  type Claim,
  comment,
  Continuing,
  defineLoop,
  letGo,
  mergeChangeRequest,
  note,
  pipelineMoved,
  pipelineStatus,
  ReleaseTrigger,
  ResolvedReleaseTrigger,
  reportPipeline,
  rerunPipeline,
  reviewThreads,
  syncBase,
  verify,
  waitFor,
  type EpicDelivery,
  writeBack,
  isBlocking,
  isUnansweredQuestion,
  type BaseSync,
  type MergedFinding,
  type PipelineStatus,
  type ReviewThreads
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import release, { approvalRef } from './release'
import landEpic, { LandEpicInput, LandEpicOutput } from './land-epic'
import { DeliveryFields, epicOf, ownDeliveryTarget } from './delivery'
import { verifyHead } from './change-request-body'
import type { OutOfScopeFinding } from './out-of-scope'
import type { ReviewedScope } from './reviewed-scope'
import review, { ReviewInput, ReviewOutput } from './review'
import { ShepherdOutput } from './shepherd-output'
import { OneSentence } from './text-limits'

/** Review, by its schemas: Build calls this Loop and Review calls Build, so Review's definition may not be ready yet. */
const reviewLoop = () => ({ id: 'review', input: ReviewInput, output: ReviewOutput })

/** Land epic, by its schemas: it calls this Loop, so its definition may not be ready yet. */
const landEpicLoop = () => ({ id: 'land-epic', input: LandEpicInput, output: LandEpicOutput })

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

/** How long one look waits, left for a person to merge, for the target to move before it reads the ChangeRequest again. */
const watchLook = '6 hours' as const

/** The looks it takes, about a week of them, before it leaves the merge to a person for good. */
const watchLooks = 28

/** Rounds of each kind a Run takes before it asks whether to hand the ChangeRequest back to Build. */
const roundLimits = { 'ci-fix': 1, 'head-fix': 2 } as const

type RoundKind = keyof typeof roundLimits

const handBackAnswer = 'Hand back to Build'

const Input = Schema.Struct({
  /** The open ChangeRequest to see through to merge; the Run works on its branch. */
  changeRequestId: Schema.String,
  taskId: Schema.optional(Schema.String),
  /** Merges once it is approved, green and mergeable, without asking. */
  merge: Schema.optional(Schema.Boolean),
  /** Why each test verify never ran is unverified, for the person asked whether to merge. */
  notRun: Schema.optional(Schema.Array(Schema.String)),
  /** The target branch, for merging it in on a conflict, when Kitman does not say the ChangeRequest's own. */
  branch: Schema.optional(Schema.String),
  /** The ChangeRequest's branch and target, as Kitman puts the Run on it. */
  continuing: Schema.optional(Continuing),
  /** Times it looks at the ChangeRequest before asking whether to go on; 20 when left out. */
  maxCycles: Schema.optional(Schema.Int),
  /** This Run's own release trigger, over its Project's, Team's and Workspace's; `merge` releases this merge, as for a hotfix. */
  releaseTrigger: Schema.optional(ReleaseTrigger),
  /** The release trigger the Run uses and the layer it came from; Kitman sets it when the Run starts. */
  releaseWhen: Schema.optional(ResolvedReleaseTrigger),
  ...DeliveryFields
})

const layerWords = { run: 'this Run', project: 'its Project', team: 'its Team', workspace: 'the Workspace' } as const

export { ShepherdOutput }

const Output = ShepherdOutput

type Output = typeof Output.Type

const CiFix = Schema.Struct({
  /** fixed: a commit fixes the branch's own failure; pre_existing: it fails on the target branch too; flaky: it passed on its rerun. */
  verdict: Schema.Literals(['fixed', 'pre_existing', 'flaky']),
  summary: OneSentence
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

/** The failing checks the head of the target branch fails too, and those it passes; any other is not known. */
type OnTarget = { readonly failed: readonly string[]; readonly passed: readonly string[] }

const ciFixPrompt = (pipeline: PipelineStatus, target: string, onTarget: OnTarget) => {
  const unknown = failingJobs(pipeline).filter(
    name => !onTarget.failed.includes(name) && !onTarget.passed.includes(name)
  )

  return [
    `The pipeline at ${pipeline.head} failed. These jobs failed, with the end of each log:`,
    ...failedJobs(pipeline),
    'Run the failing job once more here to rule out a flake; if it passes, change nothing and answer flaky.',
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
    ...(unknown.length === 0
      ? []
      : [
          `Run ${unknown.join(', ')} on the target branch (a worktree of \`origin/${target}\`, which Kitman fetched just before this Step; do not fetch). If every failing job fails there too, the branch did not cause it: change nothing and answer pre_existing.`
        ]),
    "Otherwise it is this branch's own failure: write or fix a test that shows it first, then fix it, and answer fixed. Kitman pushes what you leave."
  ].join('\n\n')
}

/** A claim's resource name for the turn to merge into `target`, on `repository` when the read named it. */
const turnResource = (target: string, repository: string | undefined) =>
  `merge:${repository === undefined ? '' : `${repository}:`}${target}`
    .toLowerCase()
    .replace(/[^a-z0-9._:-]+/g, '-')
    .slice(0, 128)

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

type CatchUp = NonNullable<Extract<BaseSync, { readonly status: 'merged' }>['catchUp']>

/**
 * What a catch-up merge leaves to approve: nothing new, so the approval carries; only the files it settled or changed
 * after the merge, to review; or a change to the branch's own diff elsewhere, which only a fresh approval covers.
 */
const catchUpVerdict = (
  catchUp: CatchUp
):
  | { readonly kind: 'carry' }
  | { readonly kind: 'review'; readonly files: readonly string[] }
  | { readonly kind: 'changed'; readonly why: string } => {
  if (catchUp.truncated) return { kind: 'changed', why: 'it changed more files than the Runner compares' }
  const files = [...new Set([...catchUp.conflicted, ...catchUp.rewritten])]
  const elsewhere = catchUp.changed.filter(file => !files.includes(file))

  if (elsewhere.length > 0) return { kind: 'changed', why: `the branch's own diff changed in ${elsewhere.join(', ')}` }

  return files.length === 0 ? { kind: 'carry' } : { kind: 'review', files }
}

const repliesPrompt = (threads: ReviewThreads['threads']) =>
  [
    'Reviewers left these comments on the ChangeRequest. For each thread, apply what you agree with and give the reply to post on it: what you changed, or why you did not. A comment that asks a question gets an answer and no change.',
    "Never mark a thread resolved: whether a disputed point is settled is the reviewer's call.",
    ...threads.map(threadLine)
  ].join('\n\n')

/** A thread's key changes when someone adds to it, so a new comment on an answered thread is answered again. */
const threadKey = (thread: ReviewThreads['threads'][number]) => `${thread.id}:${thread.comments.length}`

/** A passing review of a head with tests verify never ran: Shepherd's own `review` Step, or another Run's it `reuses`. */
type UnranReview = { readonly notRun: readonly string[] } & ({ readonly review: string } | { readonly reuses: string })

/**
 * Takes an open ChangeRequest to merge: it waits on its Events with no model time between them, fixes a pipeline the
 * branch broke (after ruling out a flake and a target branch that fails the same check, which it waits out), answers
 * each new review thread on the thread, merges the target branch in when it is behind, and merges once approved, green
 * and mergeable when told to or when a person says so. A branch the forge says conflicts, or is behind with a failing
 * pipeline, merges its target in before any pipeline is run or fixed; one that is only behind catches up when its merge
 * finds it behind, on its turn. One whose merge Shepherd cannot settle goes back to Build. It merges the
 * target in and merges only while it holds the target's turn, so ChangeRequests for one target land one at a time, in
 * order. A head with a passed Review of the whole change that any Run recorded, such as the Build that shipped it, is
 * approved with that Review instead of being reviewed again. A head nobody approved gets a review of what changed since the last approved head, and the head a catch-up
 * pushed gets its pipeline started and its review as soon as the forge shows it, not once its pipeline passes. It runs one ci-fix and two
 * head-fix rounds, each judged by the pipeline at the head the last fix pushed, then hands the ChangeRequest back to
 * Build, and stops as needs you, with why, instead of spinning. Left for a person to merge, it watches the target for up to
 * a week, runs the repository's checks that read the target again at the head each time the target moves, and catches
 * up when they fail, as when the target gained a migration the head's own does not build on. After merging it starts Release only when its release
 * trigger is `merge`; under a Milestone or Project trigger that completion starts Release instead. A Team can turn on
 * starting it when the forge fails the pipeline of a ChangeRequest that delivers a Task.
 */
export default defineLoop({
  id: 'shepherd',
  version: '1.11.0',
  title: 'Shepherd',
  input: Input,
  output: Output,
  agents: { implementer: 'implementer' },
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
    'claim'
  ],
  calls: (): readonly CalledLoop[] => [review, release, landEpic],
  offers: [{ id: 'build', title: 'Hand back to Build', loop: 'build', from: 'handBack' }],
  run: input => {
    const changeRequestId = input.changeRequestId
    // The ChangeRequest's own target: an offer's `branch` may be the offering Run's branch, which is this one.
    const target = input.continuing?.targetBranch ?? input.branch ?? 'HEAD'
    const answered = new Set<string>()
    const reranHeads = new Set<string>()
    const ranOnRunner = new Set<string>()
    /** Heads nobody approved whose approval was left to a person, so they are not asked about again. */
    const leftToPerson = new Set<string>()
    /** The last review of an unapproved head's open findings, for the review of the head that fixes them. */
    let headFindings: readonly MergedFinding[] = []
    /** The head that review read. */
    let headFindingsAt: string | undefined
    /** The last review's findings kept apart as out of scope, for the next review and a Build handed the ChangeRequest. */
    let outOfScopeFindings: readonly OutOfScopeFinding[] = []
    /** That review's scope judgement. */
    let headScope: ReviewedScope | undefined
    /** Each head a review passed but left unapproved, as verify never ran these of its tests. */
    const unranAt = new Map<string, UnranReview>()
    const rounds: Record<RoundKind, number> = { 'ci-fix': 0, 'head-fix': 0 }
    /** Rounds past the limit a person allowed. */
    const allowed: Record<RoundKind, number> = { 'ci-fix': 0, 'head-fix': 0 }
    let replies = 0
    let stalledAt: string | undefined
    let stalls = 0

    /** The files a catch-up merge settled or changed, still to review at the head it pushed or a later one. */
    let unreviewed:
      | {
          readonly files: readonly string[]
          readonly synced: string
          /** The base sync whose merged-from head's approval covers the rest of the change. */
          readonly sync: string
          /** The head that base sync merged from. */
          readonly from: string
          readonly earlier: readonly MergedFinding[]
          /** The head the review that found `earlier` read. */
          readonly reviewed?: string
        }
      | undefined

    /** The head the last catch-up pushed, to review as soon as the forge shows it rather than once its pipeline passes. */
    let reviewOnceShown: string | undefined
    /** The head the last catch-up pushed, whose pipeline runs before Shepherd catches up again. */
    let pipelineFirst: string | undefined
    /** Heads Shepherd's own review passed, approved or left to a person for tests verify never ran, or it reused a Review of. */
    const reviewedHeads = new Set<string>()
    /** Each passed Review another Run recorded that stood for a review of a head here. */
    const reused: { readonly review: string; readonly head: string }[] = []
    /** Heads it tried to approve with a Review another Run recorded, so a refusal is not asked again. */
    const reuseTried = new Set<string>()
    /** The id of the approval Shepherd's own review recorded, by the head it approved. */
    const approvalOf = new Map<string, string>()

    /** Why an approval of the head is still needed after a catch-up merge, for a person who is left to give it. */
    let notCarried: string | undefined
    // The last merge did not go in as the ChangeRequest is: its target moved on, or it conflicts.
    let behind = false
    /** The head a catch-up merge or a fix pushed, until the forge shows it, how many reads showed another, and who pushed it. */
    let pushed: { readonly head: string; stale: number; readonly by: string } | undefined

    /**
     * The head the last fix round started from, until a read shows another or the round is known to have pushed
     * nothing; whether the round says it left a change, and how many looks found no pipeline on its push.
     */
    let fixedFrom: { readonly head: string; readonly changed: boolean; looks: number } | undefined

    /**
     * Each head a sync pushed or a sync for the forge's conflict or needed rebase started from, with the target's head
     * it took in, where the forge gave it; a blocker the forge shows again at both means the sync could not settle it.
     */
    const syncedFor = new Set<string>()
    const syncedKey = (head: string, targetHead: string) => `${head}@${targetHead}`
    /** The heads a sync for the forge's blocker started from or pushed, judged by when the target's head is unknown. */
    const blockerSynced = new Set<string>()
    /** How often the forge's blocker has been looked at again at a head a sync settled it for. */
    const blockerRechecks = new Map<string, number>()

    /** How the last catch-up's base sync ended. */
    let lastSync: BaseSync['status'] | undefined

    /** The head the checks that read the target last ran at, and the target's head they read then. */
    let targetChecked: { readonly head: string; readonly targetHead: string } | undefined

    /** The target's turn: held from the sync before the merge until the merge, so one ChangeRequest merges at a time. */
    let turn: Claim | undefined
    let turns = 0
    let passes = 0
    let repository: string | undefined

    /**
     * The head whose failure the target branch shares, the target's head then, and whether anything merged into the
     * target since.
     */
    let redTarget: { readonly head: string; readonly targetHead: string | undefined; moved: boolean } | undefined

    const fixRounds = () => rounds['ci-fix'] + rounds['head-fix']

    const done = (status: Output['status'], reason: string): Output => ({
      status,
      reason,
      fixRounds: fixRounds(),
      replies,
      ...(reused.length === 0 ? undefined : { reused }),
      ...(input.releaseWhen === undefined ? undefined : { releaseWhen: input.releaseWhen }),
      ...(input.deliversTo === undefined ? undefined : { deliversTo: input.deliversTo }),
      ...(status === 'needs_you' || status === 'handed_back' ? { unsettled: [reason] } : undefined)
    })

    const releaseWhen = input.releaseWhen
    const epic = epicOf(input)

    /**
     * Calls Land epic once this merge is in the epic branch: it takes in the default branch, and opens the epic's
     * ChangeRequest once every sub-task is done. While another Run works the epic branch Kitman refuses it, so it calls
     * again once that Run can have ended: a landing that started before this merge saw this sub-task still open. One
     * that saw every sub-task done, as epic.ready starts when this merge closes the last, lands the epic itself.
     */
    const landEpicAfter = (landing: EpicDelivery) =>
      Effect.gen(function* () {
        for (let attempt = 1; ; attempt++) {
          const step = attempt === 1 ? 'land-epic' : `land-epic:${attempt}`

          const called = yield* call(step, landEpicLoop(), {
            taskId: landing.taskId,
            ...ownDeliveryTarget(input)
          }).pipe(
            Effect.map(landed => ({ status: landed.status, reason: landed.reason })),
            Effect.catchTags({
              ChildFailed: failed => Effect.succeed({ status: 'failed', reason: failed.reason }),
              StepFailed: refused => Effect.succeed({ status: landingStatus(refused.code), reason: refused.reason })
            })
          )

          if (called.status !== 'busy') return called

          if (attempt === landingCalls) return { status: 'refused', reason: called.reason }

          yield* waitFor(`land-epic-busy:${attempt}`, {
            event: 'change_request.closed',
            filter: {
              merged: true,
              targetBranch: landing.branch,
              ...(repository === undefined ? undefined : { repository })
            },
            timeout: landingRetry
          }).pipe(Effect.catchTag('WaitTimedOut', () => Effect.void))
        }
      })

    const handBack = (
      reason: string,
      open: string,
      review?: {
        readonly reviewed: string
        readonly earlier: readonly MergedFinding[]
        readonly scope?: ReviewedScope
      }
    ): Output => ({
      ...done('handed_back', reason),
      handBack: {
        changeRequestId,
        words: `Shepherd handed ChangeRequest ${changeRequestId} back: ${reason}. Fix it forward on its branch:\n${open}`,
        ...(input.taskId === undefined ? undefined : { taskId: input.taskId }),
        // Build's target, over the offer's default of this Run's branch, which is the ChangeRequest's own.
        ...(target === 'HEAD' ? undefined : { branch: target }),
        ...review,
        ...(outOfScopeFindings.length === 0 ? undefined : { outOfScopeFindings })
      }
    })

    /** Takes the target's turn, waiting for any Run ahead; why not, when it was left to another. */
    const takeTurn = () =>
      Effect.gen(function* () {
        if (turn !== undefined) return undefined

        return yield* claim(`turn:${++turns}`, { resource: turnResource(target, repository) }).pipe(
          Effect.map(granted => {
            turn = granted

            return undefined
          }),
          Effect.catchTag('StepFailed', error => Effect.succeed(error.reason))
        )
      })

    /** Gives the target's turn to the next Run waiting, before work that takes a while or once merged. */
    const passTurn = () =>
      Effect.gen(function* () {
        if (turn === undefined) return
        const held = turn

        turn = undefined
        yield* letGo(`pass-turn:${++passes}`, held)
      })

    /** Whether another round of `kind` may run: past its limit, only when a person says so. */
    const mayFix = (kind: RoundKind, cycle: number, open: string) =>
      Effect.gen(function* () {
        if (rounds[kind] < roundLimits[kind] + allowed[kind]) return true

        const answer = yield* ask(`rounds:${cycle}`, {
          prompt: `Shepherd has run ${rounds[kind]} ${kind} rounds, its limit, and ${open} still stands. Hand the ChangeRequest back to Build?`,
          options: [
            {
              value: handBackAnswer,
              description: 'Stops here; the ChangeRequest stays open, with a Build offer that carries what is open.'
            },
            { value: 'One more round', description: `Runs one more ${kind} round here.` }
          ],
          recommended: handBackAnswer,
          recommendationReason:
            'More rounds here have not settled it, and Build fixes and reviews the change as a whole.',
          default: handBackAnswer,
          // A full-auto Team stops the loop rather than going round again.
          auto: handBackAnswer,
          timeout: '1 hour'
        })

        if (answer !== handBackAnswer) allowed[kind]++

        return answer !== handBackAnswer
      })

    const reportSteps = { run: 'pipeline-report', rerun: 'pipeline-rereport', fix: 'pipeline-fix-report' } as const

    /**
     * Runs the repository's pipeline on a Runner at `head`, the Run's own head when left out, and reports it: the
     * revision it ran at, or the reason it could not run.
     */
    const runOnRunner = (
      step: keyof typeof reportSteps,
      cycle: number,
      head: string | undefined,
      checks: readonly string[]
    ) =>
      Effect.gen(function* () {
        const verification = `pipeline-${step}:${cycle}`

        const ran = yield* verify(verification, {
          ...(head === undefined ? undefined : { revision: head }),
          checks
        }).pipe(
          Effect.map(result => ({ revision: result.revision })),
          Effect.catchTag('StepFailed', error => Effect.succeed({ failed: error.reason }))
        )

        if ('revision' in ran) yield* reportPipeline(`${reportSteps[step]}:${cycle}`, { changeRequestId, verification })

        return ran
      })

    /**
     * What the last fix round pushed from `pipeline`, the head it started from, which the forge can show for a while
     * after the push: on a Runner it runs the pipeline at the Run's own head, which is what the round pushed; otherwise
     * the head of the forge's next pipeline says, and a round that left a change but has no such pipeline yet is
     * `unknown`. The Output to stop with, when the pipeline cannot run.
     */
    const pushedByFix = (cycle: number, pipeline: PipelineStatus, changed: boolean) =>
      Effect.gen(function* () {
        if (pipeline.runnerChecks === undefined) {
          if (!changed) return 'nothing' as const

          const woke = yield* pipelineMoved(`fix-pushed:${cycle}`, changeRequestId, pipeline, '5 minutes').pipe(
            Effect.catchTag('WaitTimedOut', () => Effect.undefined)
          )

          const head = woke?.payload.head

          if (!Schema.is(Schema.String)(head) || head === pipeline.head) return 'unknown' as const
          pushed = { head, stale: 0, by: 'the fix' }

          return 'pushed' as const
        }

        const ran = yield* runOnRunner('fix', cycle, undefined, pipeline.runnerChecks)

        if ('failed' in ran) return done('needs_you', `The pipeline could not run on the Runner: ${ran.failed}`)

        if (ran.revision === pipeline.head) return 'nothing' as const
        ranOnRunner.add(ran.revision)
        pushed = { head: ran.revision, stale: 0, by: 'the fix' }

        return 'pushed' as const
      })

    /**
     * How the head of the target branch does on the failing checks: the forge's own checks on it, and the rest of the
     * repository's Runner checks run there on a Runner.
     */
    const checkTarget = (cycle: number, pipeline: PipelineStatus) =>
      Effect.gen(function* () {
        const failing = failingJobs(pipeline)
        const onForge = (pipeline.target?.jobs ?? []).filter(job => failing.includes(job.name))
        const failed = onForge.flatMap(job => (job.status === 'failed' ? [job.name] : []))
        const passed = onForge.flatMap(job => (job.status === 'success' ? [job.name] : []))

        const onRunner = failing.filter(
          name => !failed.includes(name) && !passed.includes(name) && (pipeline.runnerChecks ?? []).includes(name)
        )

        if (onRunner.length === 0) return { failed, passed }

        const atTarget = yield* verify(`target-check:${cycle}`, {
          revision: `origin/${target}`,
          checks: onRunner
        }).pipe(Effect.catchTag('StepFailed', () => Effect.undefined))

        const ran = atTarget?.checks.filter(check => onRunner.includes(check.name)) ?? []

        return {
          failed: [...failed, ...ran.flatMap(check => (check.status === 'failed' ? [check.name] : []))],
          passed: [...passed, ...ran.flatMap(check => (check.status === 'passed' ? [check.name] : []))]
        }
      })

    /** Records why it waits rather than fixing, then waits for something to merge into the target. */
    const waitOutTarget = (cycle: number, pipeline: PipelineStatus, why: string) =>
      Effect.gen(function* () {
        yield* passTurn()
        yield* note(`target-red:${cycle}`, {
          text: `Shepherd is waiting for ${target} to change instead of fixing ${pipeline.head}: ${why}`
        }).pipe(Effect.catchTag('StepFailed', () => Effect.void))

        // Only a read that names the target's head can tell a push straight to it, which makes no Event.
        const targetHead = pipeline.target?.head

        const mergedInto = {
          event: 'change_request.closed',
          filter: {
            merged: true,
            ...(target === 'HEAD' ? undefined : { targetBranch: target }),
            ...(repository === undefined ? undefined : { repository })
          },
          or: [{ event: 'change_request.closed', filter: { changeRequestId } }],
          timeout: targetHead === undefined ? ('1 hour' as const) : pipelineRun,
          ...(pipeline.readAt === undefined ? undefined : { since: pipeline.readAt })
        }

        let woke = yield* waitFor(`target-moved:${cycle}`, mergedInto).pipe(
          Effect.catchTag('WaitTimedOut', () => Effect.undefined)
        )

        // Reading again each pipeline run is part of this one look, so it costs no look of its own.
        for (let look = 2; woke === undefined && targetHead !== undefined && look <= targetLooks; look++) {
          const again = yield* pipelineStatus(`target-read:${cycle}:${look}`, { changeRequestId })

          if (again.head !== pipeline.head || again.target?.head !== targetHead) break

          woke = yield* waitFor(`target-moved:${cycle}:${look}`, mergedInto).pipe(
            Effect.catchTag('WaitTimedOut', () => Effect.undefined)
          )
        }

        if (woke?.payload.changeRequestId === changeRequestId)
          return woke.payload.merged === true
            ? done('merged', 'Someone else merged the ChangeRequest')
            : done('needs_you', 'The ChangeRequest was closed')

        redTarget = { head: pipeline.head, targetHead, moved: woke !== undefined }

        return undefined
      })

    /**
     * Merges the target branch in while holding its turn, and carries the approval to the head it pushes when the merge
     * left the branch's own change as it was; the Output to stop with, when it cannot.
     */
    const catchUp = (cycle: number, targetHead: string | undefined, forBlocker = false) =>
      Effect.gen(function* () {
        const refused = yield* takeTurn()

        if (refused !== undefined) return done('needs_you', `The turn to merge into ${target} was refused: ${refused}`)

        const synced = yield* syncBase(`sync:${cycle}`, { agent: 'implementer', target })

        lastSync = synced.status

        if (synced.status === 'conflict')
          return handBack(
            `Merging ${target} in conflicts on ${synced.files.join(', ')}: ${synced.reason}`,
            synced.files.map(file => `- ${file}`).join('\n')
          )

        if (synced.status !== 'merged') return undefined
        const caught = synced.catchUp

        const verdict =
          caught === undefined
            ? ({ kind: 'changed', why: 'its Runner did not report what it did to the branch' } as const)
            : catchUpVerdict(caught)

        if (verdict.kind === 'changed') {
          unreviewed = undefined
          notCarried = `merging ${target} in changed it: ${verdict.why}`
        } else if (caught !== undefined && unreviewed !== undefined) {
          const files = [...new Set([...unreviewed.files, ...(verdict.kind === 'review' ? verdict.files : [])])]

          // With no fix since the files' merge, the review need not cover this merge's target commits; otherwise
          // `since` keeps covering the fixes, and this merge with them.
          unreviewed =
            caught.from === unreviewed.synced ? { ...unreviewed, files, synced: caught.head } : { ...unreviewed, files }
        } else if (caught !== undefined && verdict.kind === 'review') {
          notCarried = undefined
          unreviewed = {
            files: verdict.files,
            synced: caught.head,
            sync: `sync:${cycle}`,
            from: caught.from,
            earlier: []
          }
        } else if (caught !== undefined) {
          notCarried = undefined

          const carried = yield* approveChangeRequest(`carry:${cycle}`, {
            changeRequestId,
            head: caught.head,
            summary: `Merging ${target} in left the branch's own diff as it was approved.`,
            carries: `sync:${cycle}`
          }).pipe(
            Effect.catchTag('StepFailed', error => Effect.succeed({ approved: false as const, reason: error.reason }))
          )

          if (!carried.approved) notCarried = `the approval was not carried: ${carried.reason}`
        }

        // The forge can show the old head for a moment after the push; the next look reads it once it shows this one.
        if (caught !== undefined) {
          pushed = { head: caught.head, stale: 0, by: 'the catch-up' }
          reviewOnceShown = caught.head
          pipelineFirst = caught.head

          if (targetHead !== undefined) syncedFor.add(syncedKey(caught.head, targetHead))

          if (forBlocker) blockerSynced.add(caught.head)

          yield* waitFor(`pushed:${cycle}`, {
            event: 'change_request.mergeable',
            filter: { changeRequestId, head: caught.head },
            timeout: '5 minutes'
          }).pipe(Effect.catchTag('WaitTimedOut', () => Effect.void))
        }

        return undefined
      })

    const stop = (output: Output) => ({ kind: 'stop', output }) as const

    /**
     * Left for a person to merge: watches the target and runs the checks that read it again at `pipeline`'s head each
     * time it moves, and catches up when they fail, so the person merges a head that builds on the target. `again` when
     * the ChangeRequest goes round once more, or `stop` with the Output: `ready` once the looks run out.
     */
    const watchTarget = (cycle: number, pipeline: PipelineStatus, ready: Output) =>
      Effect.gen(function* () {
        const checks = pipeline.targetChecks ?? []

        if (checks.length === 0) return stop(ready)

        yield* passTurn()

        /** Runs the checks against the target as it is now; `again` or `stop` when they fail, else undefined. */
        const runChecks = (step: string, targetHead: string | undefined) =>
          Effect.gen(function* () {
            const checked = yield* verify(step, { revision: pipeline.head, checks }).pipe(
              Effect.catchTag('StepFailed', error => Effect.succeed({ failed: error.reason }))
            )

            if ('failed' in checked)
              return stop(
                done('needs_you', `${checks.join(', ')} could not run against ${target} as it moved: ${checked.failed}`)
              )

            if (targetHead !== undefined) targetChecked = { head: pipeline.head, targetHead }

            if (checked.passed) return undefined

            const stopped = yield* catchUp(cycle, targetHead)

            if (stopped !== undefined) return stop(stopped)

            if (lastSync === 'up_to_date')
              return stop(
                done(
                  'needs_you',
                  `${checks.join(', ')} failed at ${pipeline.head} against ${target}, which has nothing new to merge in`
                )
              )

            return { kind: 'again' } as const
          })

        const isChecked = (targetHead: string | undefined) =>
          targetHead !== undefined && targetChecked?.head === pipeline.head && targetChecked.targetHead === targetHead

        // The target may have moved before this read, and the head's own checks need not have read it.
        if (!isChecked(pipeline.target?.head)) {
          const first = yield* runChecks(`target-verify:${cycle}:0`, pipeline.target?.head)

          if (first !== undefined) return first
        }

        let since = pipeline.readAt

        for (let look = 1; look <= watchLooks; look++) {
          const woke = yield* waitFor(`watch:${cycle}:${look}`, {
            event: 'change_request.closed',
            filter: {
              merged: true,
              ...(target === 'HEAD' ? undefined : { targetBranch: target }),
              ...(repository === undefined ? undefined : { repository })
            },
            or: [{ event: 'change_request.closed', filter: { changeRequestId } }],
            timeout: watchLook,
            ...(since === undefined ? undefined : { since })
          }).pipe(Effect.catchTag('WaitTimedOut', () => Effect.undefined))

          if (woke?.payload.changeRequestId === changeRequestId)
            return stop(
              woke.payload.merged === true
                ? done('merged', 'A person merged the ChangeRequest')
                : done('needs_you', 'The ChangeRequest was closed')
            )

          const again = yield* pipelineStatus(`watch-read:${cycle}:${look}`, { changeRequestId })

          since = again.readAt ?? since

          if (again.head !== pipeline.head) return { kind: 'again' } as const

          // A push straight to the target makes no Event: only a read that names its head shows it.
          const targetHead = again.target?.head

          if (woke === undefined && (targetHead === undefined || isChecked(targetHead))) continue

          const ran = yield* runChecks(`target-verify:${cycle}:${look}`, targetHead)

          if (ran !== undefined) return ran
        }

        return stop(ready)
      })

    /**
     * Reviews the files a catch-up merge settled, at `head`, and approves it on a pass: `fixing` when a fix round ran for
     * its findings, `approved` or `unapproved` once the review passed, or `stop` with the Output.
     */
    const reviewMergedFiles = (cycle: number, pipeline: PipelineStatus, files: NonNullable<typeof unreviewed>) =>
      Effect.gen(function* () {
        const { head } = pipeline

        yield* passTurn()

        const reviewed = yield* call(`review:${cycle}`, reviewLoop(), {
          base: `origin/${target}`,
          head,
          deliveredBy: changeRequestId,
          files: files.files,
          ...(head === files.synced ? undefined : { since: files.synced }),
          ...(files.earlier.length === 0 ? undefined : { earlier: files.earlier }),
          ...(files.reviewed === undefined ? undefined : { reviewed: files.reviewed }),
          ...(outOfScopeFindings.length === 0 ? undefined : { outOfScopeFindings })
        })

        outOfScopeFindings = reviewed.outOfScopeFindings ?? []

        if (reviewed.blocking) {
          const blocking = reviewed.findings.filter(isBlocking)

          if (!(yield* mayFix('head-fix', cycle, blocking.map(finding => finding.id).join(', '))))
            return stop(
              handBack(
                `The review of the catch-up merge's files still finds ${blocking.map(finding => finding.id).join(', ')} after ${rounds['head-fix']} head-fix rounds`,
                findingLines(blocking),
                // Nobody read the rest of a change whose merged-from head is not approved, so Build reviews it whole.
                pipeline.approved === files.from ? { reviewed: head, earlier: reviewed.findings } : undefined
              )
            )
          rounds['head-fix']++

          const fix = yield* agentWork(`review-fix:${cycle}`, {
            agent: 'implementer',
            prompt: reviewFixPrompt('the files the catch-up merge changed', blocking),
            output: ReviewFix,
            timeout: stepBudget
          })

          unreviewed = { ...files, earlier: reviewed.findings, reviewed: head }
          fixedFrom = { head, changed: fix.changed, looks: 0 }

          return { kind: 'fixing' } as const
        }

        const approval = yield* approveChangeRequest(`approve:${cycle}`, {
          changeRequestId,
          head,
          summary: `A review of the files merging ${target} in changed (${files.files.join(', ')}) passed with nothing blocking.`,
          review: `review:${cycle}`,
          carries: files.sync
        }).pipe(
          Effect.catchTag('StepFailed', error => Effect.succeed({ approved: false as const, reason: error.reason }))
        )

        unreviewed = undefined

        if (!approval.approved) {
          notCarried = `merging ${target} in, whose files' review passed but did not approve it: ${approval.reason}`

          return { kind: 'unapproved' } as const
        }

        approvalOf.set(head, approval.reviewId)
        reviewedHeads.add(head)

        return { kind: 'approved' } as const
      })

    /**
     * Has Kitman review the head of `pipeline`, which nobody approved, when a person or full auto says so, and approves
     * it on a pass: `fixing` when a fix round ran for its findings, `left` when its approval is left to a person,
     * `reviewed` once the review passed, or `stop` with the Output.
     */
    const reviewHead = (cycle: number, pipeline: PipelineStatus, which: string) =>
      Effect.gen(function* () {
        const head = pipeline.head
        // Only what changed since the last approved head is unreviewed; the rest was approved as it stands.
        const since = pipeline.approved === undefined || pipeline.approved === head ? undefined : pipeline.approved

        const reviewIt = leftToPerson.has(head)
          ? 'Wait'
          : yield* ask(`unapproved:${cycle}`, {
              prompt: `Nobody has approved ${head}, ${which}. Have Kitman review it?`,
              options: [
                {
                  value: 'Review',
                  description:
                    since === undefined
                      ? "Kitman's Review reads the whole change at this head and approves it if nothing blocks."
                      : `Kitman's Review reads what changed since ${since}, the last approved head, and approves it if nothing there blocks.`
                },
                { value: 'Wait', description: 'Waits for a person to approve this head.' }
              ],
              recommended: 'Review',
              recommendationReason: 'A passing Review of the change is what approved the head Build shipped.',
              default: 'Wait',
              // A full-auto Team merges what its Review approved, including heads Shepherd pushed itself.
              auto: 'Review',
              evidence: { head },
              timeout: '1 hour'
            })

        yield* passTurn()

        if (reviewIt === 'Wait') {
          leftToPerson.add(head)

          return { kind: 'left' } as const
        }

        const { notRun: headNotRun } = yield* verifyHead(`head-verify:${cycle}`, head)
        const notRun = [...new Set([...(input.notRun ?? []), ...headNotRun])]

        const reviewed = yield* call(`head-review:${cycle}`, reviewLoop(), {
          base: `origin/${target}`,
          head,
          deliveredBy: changeRequestId,
          ...(notRun.length === 0 ? undefined : { notRun }),
          ...(since === undefined ? undefined : { approved: since }),
          ...(headFindings.length === 0 ? undefined : { earlier: headFindings }),
          ...(headFindingsAt === undefined ? undefined : { reviewed: headFindingsAt }),
          ...(outOfScopeFindings.length === 0 ? undefined : { outOfScopeFindings }),
          ...(headScope === undefined ? undefined : { scope: headScope })
        })

        outOfScopeFindings = reviewed.outOfScopeFindings ?? []

        if (reviewed.blocking) {
          const blocking = reviewed.findings.filter(isBlocking)

          if (!(yield* mayFix('head-fix', cycle, blocking.map(finding => finding.id).join(', '))))
            return stop(
              handBack(
                `The review of ${head} still finds ${blocking.map(finding => finding.id).join(', ')} after ${rounds['head-fix']} head-fix rounds`,
                [findingLines(blocking), ...(reviewed.scope?.unmet ?? []).map(item => `- Not done: ${item}`)].join(
                  '\n'
                ),
                {
                  reviewed: head,
                  earlier: reviewed.findings,
                  ...(reviewed.scope === undefined ? undefined : { scope: reviewed.scope })
                }
              )
            )
          rounds['head-fix']++

          const fix = yield* agentWork(`head-fix:${cycle}`, {
            agent: 'implementer',
            prompt: reviewFixPrompt(
              since === undefined ? `the change at ${head}` : `what changed between ${since} and ${head}`,
              blocking
            ),
            output: ReviewFix,
            timeout: stepBudget
          })

          headFindings = reviewed.findings
          headFindingsAt = head
          headScope = reviewed.scope
          fixedFrom = { head, changed: fix.changed, looks: 0 }

          return { kind: 'fixing' } as const
        }

        headFindings = []
        headFindingsAt = undefined
        headScope = undefined

        if (notRun.length > 0) unranAt.set(head, { notRun, review: `head-review:${cycle}` })
        else {
          const recorded = yield* approveChangeRequest(`head-approve:${cycle}`, {
            changeRequestId,
            head,
            summary:
              since === undefined
                ? `A review of the whole change at ${head} passed with nothing blocking.`
                : `A review of what changed between ${since}, the last approved head, and ${head} passed with nothing blocking.`,
            review: `head-review:${cycle}`
          }).pipe(
            Effect.catchTag('StepFailed', error => Effect.succeed({ approved: false as const, reason: error.reason }))
          )

          if (!recorded.approved)
            return stop(done('needs_you', `The review of ${head} passed, but did not approve it: ${recorded.reason}`))

          approvalOf.set(head, recorded.reviewId)
        }

        reviewedHeads.add(head)

        return { kind: 'reviewed' } as const
      })

    /**
     * Approves the head of `pipeline` with the passed Review of the whole change at it that another Run recorded, such
     * as the Build that shipped it, rather than reviewing it again; later heads are reviewed only since it. Like its own
     * review, it leaves a head with tests verify never ran unapproved until a person chooses to merge it.
     */
    const reuseReview = (cycle: number, pipeline: PipelineStatus, reviewed: NonNullable<PipelineStatus['reviewed']>) =>
      Effect.gen(function* () {
        const { head } = pipeline

        reuseTried.add(head)

        const notRun = [...new Set([...(input.notRun ?? []), ...(reviewed.notRun ?? [])])]

        if (notRun.length > 0) {
          unranAt.set(head, { notRun, reuses: reviewed.review })
          reviewedHeads.add(head)
          reused.push({ review: reviewed.review, head })

          return true
        }

        const recorded = yield* approveChangeRequest(`reuse:${cycle}`, {
          changeRequestId,
          head,
          summary: `Review ${reviewed.review} passed the whole change at ${head}, so Shepherd approves it without reviewing it again.`,
          reuses: reviewed.review
        }).pipe(
          Effect.catchTag('StepFailed', error => Effect.succeed({ approved: false as const, reason: error.reason }))
        )

        if (!recorded.approved) return false

        approvalOf.set(head, recorded.reviewId)
        reviewedHeads.add(head)
        reused.push({ review: reviewed.review, head })

        return true
      })

    /** Reviews the head the last catch-up pushed, if `pipeline` shows it and it still needs a review. */
    const reviewCaughtUp = (cycle: number, pipeline: PipelineStatus) =>
      Effect.gen(function* () {
        const head = reviewOnceShown

        reviewOnceShown = undefined

        if (head !== pipeline.head) return undefined

        if (unreviewed !== undefined) return yield* reviewMergedFiles(cycle, pipeline, unreviewed)

        if (notCarried !== undefined && pipeline.approved !== head)
          return yield* reviewHead(cycle, pipeline, 'the head its catch-up merge pushed')

        return undefined
      })

    return Effect.gen(function* () {
      for (let cycle = 1; ; cycle++) {
        if (cycle > (input.maxCycles ?? 20)) {
          const goOn = yield* ask(`continue:${cycle}`, {
            prompt: `Shepherd has looked at this ChangeRequest ${cycle - 1} times without landing it. Keep going?`,
            options: ['Keep going', 'Stop'],
            recommended: 'Stop',
            recommendationReason: `${cycle - 1} looks have not landed it, so something needs a person rather than another look.`,
            default: 'Stop',
            timeout: '1 hour'
          })

          if (goOn === 'Stop') return done('needs_you', `Stopped after ${cycle - 1} looks without landing it`)
        }

        const pipeline = yield* pipelineStatus(`pipeline:${cycle}`, { changeRequestId })

        repository = pipeline.repository ?? repository

        // The forge can show an older head for a while after a catch-up push: nothing is gated on any head but the
        // pushed one, so look again; a person's push on top of it stops it for them.
        if (pushed !== undefined && pipeline.head !== pushed.head) {
          if (++pushed.stale > 5)
            return done(
              'needs_you',
              `The forge still shows ${pipeline.head}, not ${pushed.head} that ${pushed.by} pushed`
            )

          // Only an Event since this read settles it, so the one that settled the last wait does not end it at once.
          yield* waitFor(`pushed-again:${cycle}`, {
            event: 'change_request.mergeable',
            filter: { changeRequestId, head: pushed.head },
            timeout: '1 minute',
            ...(pipeline.readAt === undefined ? undefined : { since: pipeline.readAt })
          }).pipe(Effect.catchTag('WaitTimedOut', () => Effect.void))

          continue
        }

        pushed = undefined

        // The round limit judges only the pipeline at the head the last fix left, so a push the read misses goes first.
        if (fixedFrom !== undefined && pipeline.head !== fixedFrom.head) fixedFrom = undefined

        if (fixedFrom !== undefined) {
          const found = yield* pushedByFix(cycle, pipeline, fixedFrom.changed)

          if (found === 'unknown') {
            if (++fixedFrom.looks < 3) continue

            return done(
              'needs_you',
              `The fix from ${fixedFrom.head} left a change, but the forge showed no pipeline on a new head after three looks`
            )
          }

          if (found === 'nothing') fixedFrom = undefined
          else if (found === 'pushed') continue
          else return found
        }

        const reviewedElsewhere =
          pipeline.approved === pipeline.head || reviewedHeads.has(pipeline.head) || reuseTried.has(pipeline.head)
            ? undefined
            : pipeline.reviewed

        // Read again, so this head's approval is what the gates below see.
        if (reviewedElsewhere !== undefined && (yield* reuseReview(cycle, pipeline, reviewedElsewhere))) continue

        // Behind alone waits for the merge, which catches up while holding the turn: catching up any sooner is undone
        // by every merge that lands before this one's turn. A failing pipeline catches up first, so a ci-fix never
        // chases what the target already fixed.
        const pipelineFailed = pipeline.status === 'failed' || pipeline.status === 'canceled'
        const blocked = pipeline.conflicts === true || (pipeline.needsRebase === true && pipelineFailed)
        const caughtUpHead = pipeline.head === pipelineFirst
        // The forge runs no pipeline for this repository: its pipeline runs on a Runner and is reported to Kitman.
        const onRunnerDue = pipeline.status === 'none' && pipeline.runnerChecks !== undefined

        // Run this head's pipeline before reviewing it or catching up again.
        if (onRunnerDue && (!blocked || caughtUpHead)) {
          if (ranOnRunner.has(pipeline.head))
            return done('needs_you', `The pipeline ran on the Runner at ${pipeline.head}, but no result was recorded`)
          ranOnRunner.add(pipeline.head)

          const ran = yield* runOnRunner('run', cycle, pipeline.head, pipeline.runnerChecks ?? [])

          if ('failed' in ran) return done('needs_you', `The pipeline could not run on the Runner: ${ran.failed}`)

          continue
        }

        // A catch-up's head is reviewed once the forge shows it, not once the target stops moving, so the next clean
        // catch-up carries its approval. A head that may merge on this read is read again after its approval, which the
        // merge gates would otherwise not see.
        const reviewing = yield* reviewCaughtUp(cycle, pipeline)

        if (reviewing?.kind === 'stop') return reviewing.output

        const approvedHere = reviewing?.kind === 'approved' || reviewing?.kind === 'reviewed'

        if (reviewing?.kind === 'fixing' || (approvedHere && !blocked && pipeline.status === 'success')) continue

        // Wait for this head's running pipeline before catching up again.
        if (blocked && !(pipeline.status === 'running' && caughtUpHead)) {
          const blocker = pipeline.conflicts === true ? `conflicts with ${target}` : `needs ${target} merged in`
          const targetHead = pipeline.target?.head

          const syncedAlready =
            targetHead === undefined
              ? blockerSynced.has(pipeline.head)
              : syncedFor.has(syncedKey(pipeline.head, targetHead))

          if (syncedAlready) {
            // This head already took the target in, so the blocker is most likely the forge's answer for an older head:
            // GitLab works mergeability out after a push and shows the last answer meanwhile. Look again before giving up.
            const rechecks = (blockerRechecks.get(pipeline.head) ?? 0) + 1

            blockerRechecks.set(pipeline.head, rechecks)

            if (rechecks <= 3) {
              yield* waitFor(`recheck:${cycle}`, {
                event: 'change_request.mergeable',
                filter: { changeRequestId, head: pipeline.head },
                timeout: '2 minutes',
                ...(pipeline.readAt === undefined ? undefined : { since: pipeline.readAt })
              }).pipe(Effect.catchTag('WaitTimedOut', () => Effect.void))

              continue
            }

            return handBack(
              `The forge still says ${pipeline.head} ${blocker} after merging it in, and three more looks said the same`,
              `Merge ${target} into the branch and settle what conflicts.`
            )
          }

          if (targetHead !== undefined) syncedFor.add(syncedKey(pipeline.head, targetHead))
          blockerSynced.add(pipeline.head)
          behind = false

          const stopped = yield* catchUp(cycle, targetHead, true)

          if (stopped !== undefined) return stopped

          continue
        }

        if (pipeline.status === 'none' || pipeline.status === 'running') {
          yield* pipelineMoved(`wait:${cycle}`, changeRequestId, pipeline)

          continue
        }

        if (pipeline.status === 'failed' || pipeline.status === 'canceled') {
          // The target moved since its failure was found to be the target's: merge it in, which may mend it. Its head
          // says so where the forge gave it; else a merge into it does.
          const targetMoved =
            redTarget?.head === pipeline.head &&
            (redTarget.targetHead !== undefined && pipeline.target !== undefined
              ? pipeline.target.head !== redTarget.targetHead
              : redTarget.moved)

          if (targetMoved) {
            redTarget = undefined

            const stopped = yield* catchUp(cycle, pipeline.target?.head)

            if (stopped !== undefined) return stopped

            continue
          }

          const onTarget = yield* checkTarget(cycle, pipeline)
          const failing = failingJobs(pipeline)

          if (failing.length > 0 && failing.every(name => onTarget.failed.includes(name))) {
            const stopped = yield* waitOutTarget(
              cycle,
              pipeline,
              `${target} fails ${failing.join(', ')} at its own head too, so no fix here can mend it`
            )

            if (stopped !== undefined) return stopped

            continue
          }

          // The target passes now what it failed, with nothing merged that this read shows: merge it in.
          if (onTarget.passed.length > 0 && redTarget?.head === pipeline.head) {
            redTarget = undefined

            const stopped = yield* catchUp(cycle, pipeline.target?.head)

            if (stopped !== undefined) return stopped

            continue
          }

          // Kitman could not check the target, and a ci-fix found its failure the target's: wait on, fixing nothing.
          if (redTarget?.head === pipeline.head) {
            const stopped = yield* waitOutTarget(cycle, pipeline, `${target} still fails as ${pipeline.head} does`)

            if (stopped !== undefined) return stopped

            continue
          }

          if (stalledAt === pipeline.head) stalls++
          else stalls = 0

          if (stalls >= 2)
            return done('needs_you', `Two fixes pushed nothing new; the pipeline at ${pipeline.head} still fails`)

          if (!(yield* mayFix('ci-fix', cycle, `the failing pipeline at ${pipeline.head}`)))
            return handBack(
              `The pipeline at ${pipeline.head} still fails after ${rounds['ci-fix']} ci-fix rounds`,
              failedJobs(pipeline).join('\n\n')
            )
          stalledAt = pipeline.head
          yield* passTurn()

          const fixed = yield* agentWork(`ci-fix:${cycle}`, {
            agent: 'implementer',
            prompt: ciFixPrompt(pipeline, target, onTarget),
            output: CiFix,
            timeout: stepBudget
          })

          // Only a round that fixed something counts: one that found the target's failure or a flake changed nothing.
          if (fixed.verdict === 'fixed') {
            rounds['ci-fix']++
            fixedFrom = { head: pipeline.head, changed: true, looks: 0 }
          }

          if (fixed.verdict === 'pre_existing') {
            const stopped = yield* waitOutTarget(
              cycle,
              pipeline,
              `the failure is pre-existing on the target branch: ${fixed.summary}`
            )

            if (stopped !== undefined) return stopped

            continue
          }

          if (fixed.verdict === 'flaky') {
            if (pipeline.source === 'reported') {
              // Only a pipeline that runs on the Runner can be run again; nothing on the forge can run a report.
              if (pipeline.runnerChecks === undefined)
                return done('needs_you', `The failing job passed when run again, outside the forge: ${fixed.summary}`)

              if (reranHeads.has(pipeline.head))
                return done('needs_you', `The failing job failed again when run again on the Runner: ${fixed.summary}`)
              reranHeads.add(pipeline.head)

              const ran = yield* runOnRunner('rerun', cycle, pipeline.head, pipeline.runnerChecks)

              if ('failed' in ran) return done('needs_you', `The pipeline could not run on the Runner: ${ran.failed}`)

              continue
            }

            if (reranHeads.has(pipeline.head))
              return done('needs_you', `The failing job failed again when run again on the forge: ${fixed.summary}`)
            reranHeads.add(pipeline.head)
            yield* rerunPipeline(`rerun:${cycle}`, { changeRequestId })
            // Until the forge reports the rerun, a read still shows the failure it reran.
            yield* pipelineMoved(`rerun-wait:${cycle}`, changeRequestId, pipeline).pipe(
              Effect.catchTag('WaitTimedOut', () => Effect.void)
            )
          }

          continue
        }

        redTarget = undefined

        const threads = (yield* reviewThreads(`threads:${cycle}`, { changeRequestId })).threads.filter(
          thread => !answered.has(threadKey(thread))
        )

        if (threads.length > 0) {
          yield* passTurn()

          const answers = yield* agentWork(`comments:${cycle}`, {
            agent: 'implementer',
            prompt: repliesPrompt(threads),
            output: Replies,
            timeout: stepBudget
          })

          for (const answer of answers.replies) {
            yield* comment(`reply:${cycle}:${answer.threadId}`, {
              changeRequestId,
              threadId: answer.threadId,
              body: answer.reply
            })
            replies++
          }

          for (const thread of threads) answered.add(`${thread.id}:${thread.comments.length + 1}`)

          if (answers.replies.some(answer => answer.changed)) continue
        }

        // A review comment posted since this look began goes round again, to be read and answered.
        const commented = {
          event: 'change_request.comment',
          filter: { changeRequestId },
          ...(pipeline.readAt === undefined ? undefined : { since: pipeline.readAt })
        }

        const mergeable = yield* waitFor(`mergeable:${cycle}`, {
          event: 'change_request.mergeable',
          filter: { changeRequestId },
          timeout: '1 hour',
          or: [commented]
        })

        if (mergeable.type === commented.event) continue

        // GitLab says `need_rebase` for a branch behind its target; the merge finds that and catches up on its turn.
        if ((mergeable.payload.mergeable === false && mergeable.payload.mergeState !== 'need_rebase') || behind) {
          behind = false

          const stopped = yield* catchUp(cycle, pipeline.target?.head)

          if (stopped !== undefined) return stopped

          continue
        }

        // Its own review approved a head only while this read still shows the approval: a request for changes takes it back.
        let reviewedHere =
          reviewedHeads.has(pipeline.head) && (pipeline.approved === pipeline.head || unranAt.has(pipeline.head))

        if (unreviewed !== undefined) {
          const reviewing = yield* reviewMergedFiles(cycle, pipeline, unreviewed)

          if (reviewing.kind === 'stop') return reviewing.output

          if (reviewing.kind === 'fixing') continue

          if (reviewing.kind === 'approved') reviewedHere = true
        }

        // A newer head's finished pipeline goes round again, to gate that head and wait for its own approval. A
        // reported pipeline has no forge run to finish on a push, so an approval of a newer head goes round instead.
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

        const approval = {
          event: 'change_request.approval',
          // An approval of an earlier commit does not approve the one whose pipeline passed.
          filter: { changeRequestId, approved: true, head: pipeline.head },
          or: [commented, ...moved]
        }

        // Kitman's approval of the head settles this at once, as Build's of the head it shipped does. A forge approval
        // is no Kitman review, so it waits behind the question below, which a full-auto Team answers with a Review.
        const byKitman = <Wait extends { readonly event: string; readonly filter: object }>(wait: Wait) =>
          wait.event === 'change_request.approval' ? { ...wait, filter: { ...wait.filter, source: 'kitman' } } : wait

        let approved =
          reviewedHere || leftToPerson.has(pipeline.head)
            ? undefined
            : yield* waitFor(`approved:${cycle}`, {
                ...byKitman(approval),
                or: approval.or.map(byKitman),
                timeout: '1 minute'
              }).pipe(
                Effect.map(woke =>
                  woke.type === 'change_request.approval' && woke.payload.source !== 'kitman' ? undefined : woke
                ),
                Effect.catchTag('WaitTimedOut', () => Effect.undefined)
              )

        if (!reviewedHere && approved === undefined) {
          const reviewing = yield* reviewHead(cycle, pipeline, 'the head whose pipeline passed')

          if (reviewing.kind === 'stop') return reviewing.output

          if (reviewing.kind === 'fixing') continue

          if (reviewing.kind === 'left')
            approved = yield* waitFor(`approval:${cycle}`, { ...approval, timeout: '7 days' })
        }

        if (approved !== undefined && approved.type !== 'change_request.approval') continue

        // The approval of a newer head woke a wait on a reported pipeline: that head needs its own pipeline first.
        if (pipeline.source === 'reported' && approved !== undefined && approved.payload.head !== pipeline.head)
          continue

        const unapproved = unranAt.get(pipeline.head)
        const notRun = unapproved?.notRun ?? input.notRun ?? []

        const approvedBy = () => approvalOf.get(pipeline.head) ?? approvalRef(approved)

        /** What full auto relies on to take its answer: the approval of the ChangeRequest head, and `head`. */
        const evidenceAt = (head: string) => {
          const review = approvedBy()

          return { ...(review === undefined ? undefined : { review }), head }
        }

        // A head with tests verify never ran merges only on a person's say.
        const merge =
          input.merge === true && notRun.length === 0
            ? 'Merge'
            : yield* ask(`merge:${cycle}`, {
                prompt:
                  notRun.length === 0
                    ? 'The ChangeRequest is approved, green and mergeable. Merge now?'
                    : `The ChangeRequest is ${unapproved === undefined ? 'approved' : 'reviewed with nothing blocking but not approved'}, green and mergeable, but verify never ran some of its tests:\n${notRun.map(item => `- ${item}`).join('\n')}\n\nMerge now?`,
                options: [
                  { value: 'Merge', description: 'Merges the head whose pipeline passed.' },
                  { value: 'Wait', description: 'Leaves the merge to a person.' }
                ],
                recommended: notRun.length === 0 ? 'Merge' : 'Wait',
                recommendationReason:
                  notRun.length === 0
                    ? 'It is approved, green and mergeable, which is everything a merge waits for.'
                    : 'Nobody has seen those tests pass, so run them by hand before it lands.',
                default: 'Wait',
                // A full-auto Team merges what its Review approved and its checks passed.
                ...(notRun.length === 0 ? { auto: 'Merge', evidence: evidenceAt(pipeline.head) } : undefined),
                timeout: '1 hour'
              })

        if (merge === 'Wait') {
          const watched = yield* watchTarget(
            cycle,
            pipeline,
            done(
              'ready',
              unapproved === undefined
                ? 'Approved, green and mergeable; left for a person to merge'
                : 'Reviewed, green and mergeable, but verify never ran some of its tests; left for a person to merge'
            )
          )

          if (watched.kind === 'stop') return watched.output

          continue
        }

        if (unapproved !== undefined) {
          const recorded = yield* approveChangeRequest(`head-approve:${cycle}`, {
            changeRequestId,
            head: pipeline.head,
            summary: `A review of ${pipeline.head} passed with nothing blocking; a person chose to merge it though verify never ran some of its tests.`,
            ...('reuses' in unapproved ? { reuses: unapproved.reuses } : { review: unapproved.review })
          }).pipe(
            Effect.catchTag('StepFailed', error => Effect.succeed({ approved: false as const, reason: error.reason }))
          )

          if (!recorded.approved)
            return done(
              'needs_you',
              `The review of ${pipeline.head} passed, but did not approve it: ${recorded.reason}`
            )

          approvalOf.set(pipeline.head, recorded.reviewId)
        }

        // A Run ahead of it merges first; its merge moves the target, which this merge then finds and catches up with.
        const refused = yield* takeTurn()

        if (refused !== undefined) return done('needs_you', `The turn to merge into ${target} was refused: ${refused}`)

        // Only the head whose pipeline passed is merged: one pushed while waiting goes round again.
        const merged = yield* mergeChangeRequest(`merge-change-request:${cycle}`, {
          changeRequestId,
          head: pipeline.head
        })

        // Its target moved on, with no Event to say so, or it conflicts: merge the target in, as for a not-mergeable one.
        if (merged.status === 'conflict') behind = true

        if (merged.status !== 'merged') continue
        yield* passTurn()
        yield* writeBack('write-back', { milestone: 'merged' })

        // A sub-task lands on its epic's branch, which only the epic's own ChangeRequest takes to Release.
        if (epic !== undefined && target === epic.branch) {
          const landing = yield* landEpicAfter(epic)

          return {
            ...done(
              'merged',
              `Merged into ${epic.branch} at ${merged.revision}; Release waits for epic ${epic.key} to land on ${epic.defaultBranch}`
            ),
            epicLanding: landing
          }
        }

        const defaultBranch = input.continuing?.defaultBranch

        if (defaultBranch !== undefined && target !== defaultBranch)
          return done(
            'merged',
            `Merged into ${target} at ${merged.revision}, not into ${defaultBranch}: nothing is released until it reaches ${defaultBranch}`
          )

        // A Milestone's or Project's completion starts its Release; this merge does not, unless the Run says so.
        if (releaseWhen !== undefined && releaseWhen.trigger !== 'merge')
          return done(
            'merged',
            `Merged at ${merged.revision}; Release runs when its ${releaseWhen.trigger === 'milestone' ? 'Milestone' : 'Project'} is done, as ${layerWords[releaseWhen.layer]} says`
          )

        const ship = yield* ask('ship', {
          prompt: `Merged at ${merged.revision}. Release it now?`,
          options: [
            { value: 'Release', description: 'Starts Release on the merge: it gates, tags, publishes and deploys it.' },
            { value: 'Not now', description: 'Leaves the release to a person or a later Release.' }
          ],
          recommended: 'Release',
          recommendationReason: 'The merge is approved and green, so it is ready to ship.',
          default: 'Not now',
          auto: 'Release',
          evidence: evidenceAt(merged.revision),
          timeout: '1 hour'
        })

        if (ship === 'Not now') return done('merged', `Merged at ${merged.revision}`)

        const review = approvedBy()

        const released = yield* call('release', release, {
          revision: merged.revision,
          ...(review === undefined ? undefined : { review }),
          // Release resolves the same layers for the same Task; only this Run's own choice needs passing on.
          ...(releaseWhen?.layer === 'run' ? { releaseTrigger: releaseWhen.trigger } : undefined),
          // A sub-task merged straight into the default branch ships past its unlanded epic; the epic's own merge
          // lands the epic, so its Release resolves the same layers.
          ...(epic !== undefined && epic.own !== true
            ? { deliveryTarget: 'default_branch' as const }
            : ownDeliveryTarget(input))
        })

        // A failed gate changed nothing in production, and the next merge's Release gates this revision with its own.
        const handedOn =
          released.status === 'gate_failed' &&
          (yield* ask('release-gate-failed', {
            prompt: `Merged at ${merged.revision}, but its Release gate failed: ${released.reason}`,
            options: [
              {
                value: 'Next Release',
                description: 'Leaves the revision to the next Release, which gates it with the next merge.'
              },
              { value: 'Taken over', description: 'A person looks at the failing checks from here.' }
            ],
            recommended: 'Next Release',
            recommendationReason:
              'Nothing was tagged or deployed, and the gate already ran the failure again in a fresh checkout.',
            // No default: outside full auto a person decides.
            default: null,
            auto: 'Next Release'
          })) === 'Next Release'

        if (handedOn)
          return {
            ...done('merged', `Merged at ${merged.revision}; its Release gate failed, so the next Release ships it`),
            release: { runStatus: released.status, reason: released.reason }
          }

        // It merged either way; a Release that did not deploy needs a person, unless it only published a candidate, was rejected, found it released or a person left it.
        if (
          released.leftUndeployed !== true &&
          released.status !== 'deployed' &&
          released.status !== 'published' &&
          released.status !== 'rejected' &&
          released.status !== 'gate_failed' &&
          released.status !== 'not_due' &&
          released.status !== 'nothing_to_release'
        )
          yield* ask('release-failed', {
            prompt: `Merged at ${merged.revision}, but its Release ended ${released.status}: ${released.reason}`,
            options: [{ value: 'Taken over', description: 'A person looks at the release and production from here.' }],
            recommended: 'Taken over',
            recommendationReason: 'The merge is in, but production may not run it, or may be broken.',
            // No default: full auto runs unattended, and would take it at once and finish as merged.
            default: null
          })

        return {
          ...done('merged', `Merged at ${merged.revision}; Release: ${released.reason}`),
          release: {
            runStatus: released.status,
            reason: released.reason,
            ...(released.tag === undefined ? undefined : { tag: released.tag })
          }
        }
      }
    }).pipe(
      Effect.catchIf(
        (error): error is Extract<typeof error, { readonly _tag: 'StepFailed' }> =>
          error._tag === 'StepFailed' && (isUnansweredQuestion(error.reason) || error.reason.includes('time budget')),
        error =>
          Effect.succeed(
            // An unanswered Question's reason carries the agent's own words, which may mention a time budget.
            isUnansweredQuestion(error.reason)
              ? handBack(`Step "${error.step}" stopped on a Question nobody answers in full auto`, error.reason)
              : done('needs_you', `Step "${error.step}" ran past its ${stepBudget} budget`)
          )
      ),
      Effect.catchTags({
        WaitTimedOut: timedOut =>
          Effect.succeed(
            done(
              'needs_you',
              timedOut.event === 'change_request.approval' && notCarried !== undefined
                ? `Nobody approved the head after ${notCarried}`
                : `Nothing happened on the ChangeRequest while waiting for ${timedOut.event}`
            )
          ),
        ChangeRequestClosed: ended =>
          Effect.succeed(
            ended.merged
              ? done('merged', 'Someone else merged the ChangeRequest')
              : done('needs_you', 'The ChangeRequest was closed')
          )
      })
    )
  }
})
