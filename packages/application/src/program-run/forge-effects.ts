import {
  CatchUp,
  createId,
  durableTextLimit,
  parallelFailuresHeader,
  runActorId,
  type ActorType,
  type ForgeKind
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import {
  approvedVerifications,
  changeRequestReviews,
  changeRequests,
  repoBindings,
  runs,
  runVerifications,
  stepAttempts,
  tasks
} from '@kitman/db'
import { and, asc, desc, eq, inArray, isNull, lte, ne, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { ApplicationError } from '../errors'
import { linkBySignal, linkedTaskIds, tasksOf } from '../change-request-tasks'
import { observedChangeRequest, runMilestone, type RunWriteBackMilestone } from '../notifications'
import type { Transaction } from '../program-journal'
import { latestReportedPipeline, type ReportedPipeline } from '../reported-pipeline'
import { type ProgramLease, type StoreContext, requireGranted, rootRunOf } from './shared'
import { verificationChecks } from './verifications'

export type RunChangeRequestTarget = {
  readonly workspaceId: string
  readonly teamId: string | null
  readonly runId: string
  readonly rootRunId: string
  readonly repository: ChangeRequestRepository
  readonly sourceBranch: string
  readonly targetBranch: string
  /** The Run whose marker the ChangeRequest carries: the earlier Run a continuing Run took the branch over from. */
  readonly openedByRunId: string
  /** The open ChangeRequest a fresh start replaces, closed once this Run's own is open. */
  readonly supersedes?: { readonly number: string; readonly url: string }
}

/** A Run, for the external-effect ledger. */
export type RunTarget = {
  readonly workspaceId: string
  readonly teamId: string
  readonly runId: string
  readonly rootRunId: string
}

export type RunReleaseTarget = Omit<
  RunChangeRequestTarget,
  'sourceBranch' | 'targetBranch' | 'openedByRunId' | 'supersedes'
> & {
  readonly baseBranch: string
}

export type HostEffectTarget = {
  readonly workspaceId: string
  readonly teamId: string | null
  readonly runId: string
  readonly rootRunId: string
  readonly repository: ChangeRequestRepository
  readonly changeRequestNumber: string
  /** The ChangeRequest's branch. */
  readonly sourceBranch: string
  /** The branch the ChangeRequest merges into. */
  readonly targetBranch: string
}

/** Where a ChangeRequest lives on its forge. */
export type ChangeRequestRepository = {
  readonly workspaceId: string
  readonly repoBindingId: string
  readonly provider: ForgeKind
  readonly host: string
  readonly owner: string
  readonly name: string
  readonly providerRepositoryId: string
}

/** A Run's approval of a ChangeRequest's head, or why it was refused. */
export type RecordedApproval =
  | {
      readonly approved: true
      readonly reviewId: string
      readonly workspaceId: string
      readonly teamId: string | null
      readonly changeRequestId: string
      readonly head: string
      readonly reviewerActorType: ActorType
      readonly reviewerActorId: string
      /** The approval it carries across a catch-up merge. */
      readonly carries?: string
    }
  | { readonly approved: false; readonly reason: string }

export interface ForgeEffectsStore {
  /** Checks the lease and `capability`, and finds the ChangeRequest in the Run's Team a host effect writes to. */
  readonly hostEffectTarget: (
    lease: ProgramLease,
    target: { readonly capability: string; readonly changeRequestId: string }
  ) => Effect.Effect<HostEffectTarget, Error>
  /**
   * Checks the lease and `change_request`, and finds where the Run's ChangeRequest goes: its branch to its base, or,
   * given a RepoBinding, the Run's integration branch on it to that repository's base.
   */
  readonly changeRequestTarget: (
    lease: ProgramLease,
    integration?: string
  ) => Effect.Effect<RunChangeRequestTarget, Error>
  /** Records a ChangeRequest the Run opened at `target` with the Run's Task, once. */
  readonly recordChangeRequest: (
    lease: ProgramLease,
    target: RunChangeRequestTarget,
    opened: { readonly number: string; readonly url: string; readonly title: string }
  ) => Effect.Effect<{ readonly id: string; readonly number: string; readonly url: string }, Error>
  /** Checks the lease and `capability`, and names the Run's repository and its base branch. */
  readonly repositoryTarget: (lease: ProgramLease, capability: string) => Effect.Effect<RunReleaseTarget, Error>
  /**
   * Checks the lease and `merge_change_request`, and names the Run's integration branch on a repository (the Run's
   * own when left out) and the base branch it is made from. With `base`, it checks `change_request` and names the
   * Run's own base branch, such as an epic branch, made from the repository's default branch.
   */
  readonly integrationTarget: (
    lease: ProgramLease,
    repoBindingId?: string,
    base?: boolean
  ) => Effect.Effect<RunChangeRequestTarget, Error>
  /**
   * Checks the lease and `read_change_request`, and lists the open ChangeRequests that Runs of this Run's Loop in its
   * Team opened on its repository, newest first; a scheduled Loop finds the one its last Run left open.
   */
  readonly ownChangeRequests: (lease: ProgramLease) => Effect.Effect<readonly OwnChangeRequest[], Error>
  /**
   * Checks the lease and `approve_change_request`, and records the approval of a ChangeRequest's head in the Run's Team,
   * once per Step: the Run's own, or with `review` that of the Review Child Run its `review` Step called, which must
   * have passed on `head`. Refused when the approving Run opened the ChangeRequest or pushed to its branch. With
   * `carries`, it carries an approval across the catch-up merge that base sync Step of the Run made instead: refused
   * unless the Runner found the merge clean, left the branch's own diff as it was and pushed `head`, and the head it
   * merged from was approved. A Review of only some files approves only with `carries` too, when the merge changed the
   * branch's own diff in no other file and the head it merged from was approved. A Review of only what changed since an
   * `approved` head approves only while that head's approval stands. With `reuses`, it is that of a Review Run any Run
   * in the ChangeRequest's Team called on its repository, which must have passed the whole change at `head`, diffed
   * against a commit of its target branch, with no request for changes on `head` since.
   */
  readonly recordApproval: (
    lease: ProgramLease,
    request: {
      readonly step: string
      readonly changeRequestId: string
      readonly head: string
      readonly summary: string
      readonly review?: string | undefined
      readonly carries?: string | undefined
      readonly reuses?: string | undefined
    }
  ) => Effect.Effect<RecordedApproval, Error>
  /** The newest head of a ChangeRequest an approval covers, with no request for changes on that head since. */
  readonly approvedHead: (input: {
    readonly workspaceId: string
    readonly changeRequestId: string
  }) => Effect.Effect<string | undefined, Error>
  /**
   * The newest Review Run in the ChangeRequest's Team and repository, whichever Run called it, that passed the whole
   * change at `head`, diffed against a commit of its target branch, with no request for changes on `head` since, and the
   * tests it was told verify never ran.
   */
  readonly passedReview: (input: {
    readonly workspaceId: string
    readonly changeRequestId: string
    readonly head: string
  }) => Effect.Effect<PassedReview | undefined, Error>
  /** The latest pipeline result reported through the API for a ChangeRequest's head, if any. */
  readonly reportedPipeline: (input: {
    readonly workspaceId: string
    readonly changeRequestId: string
    readonly head: string
  }) => Effect.Effect<ReportedPipeline | undefined, Error>
  /** The names of the checks approved as a repository's pipeline, which a Runner runs where its forge runs none. */
  readonly runnerPipeline: (repoBindingId: string) => Effect.Effect<readonly string[], Error>
  /** The names of a repository's approved checks that read its target branch. */
  readonly targetChecks: (repoBindingId: string) => Effect.Effect<readonly string[], Error>
  /**
   * Checks the lease and `verify`, and reads the Run's completed `verify` Step `step` on `repoBindingId` as a pipeline
   * at the commit it checked: one job per check, with the end of its output.
   */
  readonly verifiedPipeline: (
    lease: ProgramLease,
    request: { readonly step: string; readonly repoBindingId: string }
  ) => Effect.Effect<{ readonly head: string; readonly result: ReportedPipeline }, Error>
  /**
   * Checks the lease and `merge_change_request`, and records that the Run merged a ChangeRequest, so the Tasks it
   * delivers move on now rather than once the forge's own report of the merge arrives.
   */
  readonly recordMerged: (lease: ProgramLease, changeRequestId: string) => Effect.Effect<void, Error>
  /** Checks the lease and `write_back`, and gives the Run's Task the Run's milestone. */
  readonly recordWriteBack: (
    lease: ProgramLease,
    milestone: RunWriteBackMilestone | undefined
  ) => Effect.Effect<void, Error>
}

export type PassedReview = { readonly review: string; readonly notRun?: readonly string[] }

export type OwnChangeRequest = {
  readonly id: string
  readonly number: string
  readonly url: string
  readonly title: string
  readonly sourceBranch: string
}

export const forgeEffectsStore = ({ db, noticed }: StoreContext): ForgeEffectsStore => ({
  ownChangeRequests: lease =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, 'read_change_request')
        const repository = yield* runRepository(tx, run)

        return yield* tx
          .select({
            id: changeRequests.id,
            number: changeRequests.externalId,
            url: changeRequests.url,
            title: changeRequests.title,
            sourceBranch: changeRequests.sourceBranch
          })
          .from(changeRequests)
          .innerJoin(runs, eq(changeRequests.createdByActorId, sql`'run:' || ${runs.id}`))
          .where(
            and(
              eq(changeRequests.repoBindingId, repository.row.id),
              eq(changeRequests.status, 'open'),
              eq(runs.loopId, run.loopId),
              run.teamId === null ? isNull(runs.teamId) : eq(runs.teamId, run.teamId)
            )
          )
          .orderBy(desc(changeRequests.createdAt))
      })
    ),
  hostEffectTarget: (lease, target) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, target.capability)

        const [changeRequest] = yield* tx
          .select()
          .from(changeRequests)
          .where(
            and(
              eq(changeRequests.id, target.changeRequestId),
              eq(changeRequests.workspaceId, run.workspaceId),
              run.teamId === null ? isNull(changeRequests.teamId) : eq(changeRequests.teamId, run.teamId)
            )
          )
          .limit(1)

        if (changeRequest === undefined)
          return yield* new ApplicationError(
            'step_refused',
            `ChangeRequest "${target.changeRequestId}" is not in this Run's Team`
          )

        const { provider } = changeRequest

        if (provider === 'generic_git')
          return yield* new ApplicationError('step_refused', 'A plain git remote has no ChangeRequest comments')

        return {
          workspaceId: run.workspaceId,
          teamId: changeRequest.teamId,
          runId: run.id,
          rootRunId: yield* rootRunOf(tx, run),
          repository: {
            workspaceId: changeRequest.workspaceId,
            repoBindingId: changeRequest.repoBindingId,
            provider,
            host: changeRequest.host,
            owner: changeRequest.owner,
            name: changeRequest.repositoryName,
            providerRepositoryId: changeRequest.providerRepositoryId
          },
          changeRequestNumber: changeRequest.externalId,
          sourceBranch: changeRequest.sourceBranch,
          targetBranch: changeRequest.targetBranch
        }
      })
    ),
  changeRequestTarget: (lease, integration) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, 'change_request')

        if (integration !== undefined) return yield* integrationTargetIn(tx, run, integration)
        const repository = yield* runRepository(tx, run)

        if (run.branch === null)
          return yield* new ApplicationError('step_refused', 'The Run has no branch to open a ChangeRequest from')

        const [superseded] =
          run.supersedesChangeRequestId === null
            ? []
            : yield* tx
                .select({ number: changeRequests.externalId, url: changeRequests.url, status: changeRequests.status })
                .from(changeRequests)
                .where(eq(changeRequests.id, run.supersedesChangeRequestId))
                .limit(1)

        return {
          workspaceId: run.workspaceId,
          teamId: run.teamId ?? repository.row.teamId,
          runId: run.id,
          rootRunId: yield* rootRunOf(tx, run),
          repository: repository.target,
          sourceBranch: run.branch,
          targetBranch: run.baseBranch ?? repository.row.defaultTargetBranch,
          openedByRunId: run.continuesRunId ?? run.id,
          ...(superseded?.status === 'open'
            ? { supersedes: { number: superseded.number, url: superseded.url } }
            : undefined)
        }
      })
    ),
  recordApproval: (lease, request) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, 'approve_change_request')
        const head = request.head.toLowerCase()

        if (!fullRevision.test(head))
          return yield* new ApplicationError('invalid_input', 'An approval names the full head revision it reviewed')

        const [changeRequest] = yield* tx
          .select()
          .from(changeRequests)
          .where(
            and(
              eq(changeRequests.id, request.changeRequestId),
              eq(changeRequests.workspaceId, run.workspaceId),
              run.teamId === null ? isNull(changeRequests.teamId) : eq(changeRequests.teamId, run.teamId)
            )
          )
          .limit(1)

        if (changeRequest === undefined)
          return yield* new ApplicationError(
            'step_refused',
            `ChangeRequest "${request.changeRequestId}" is not in this Run's Team`
          )

        if (request.reuses !== undefined && (request.review !== undefined || request.carries !== undefined))
          return yield* new ApplicationError('invalid_input', 'An approval that reuses a Review names no other review')

        if (request.carries !== undefined && request.review === undefined)
          return yield* carriedApproval(tx, run, changeRequest, {
            step: request.step,
            sync: request.carries,
            head,
            summary: request.summary
          })

        const reviewId = `run-approval:${run.id}:${request.step}`

        const passed =
          request.reuses !== undefined
            ? yield* reusableReview(tx, changeRequest, request.reuses, head)
            : request.review === undefined
              ? { reviewer: run }
              : yield* passingReview(tx, run, `call/${request.review}`, head)

        if ('refused' in passed) return { approved: false, reason: passed.refused } as const
        const { reviewer } = passed

        if (!(yield* waiversDelivered(tx, changeRequest, reviewer)))
          return { approved: false, reason: undelivered(reviewer, changeRequest) } as const

        const reviewerActorId = runActorId(reviewer.id)

        const covered =
          request.review === undefined
            ? undefined
            : yield* restCovered(tx, run, changeRequest, reviewer, request.carries)

        if (covered !== undefined && 'refused' in covered) return { approved: false, reason: covered.refused } as const

        const delta =
          request.review === undefined || covered !== undefined
            ? undefined
            : yield* deltaCovered(tx, changeRequest, reviewer)

        if (delta !== undefined && 'refused' in delta) return { approved: false, reason: delta.refused } as const

        const unread =
          reviewer.loopId === 'review'
            ? yield* unreadRest(tx, changeRequest, reviewer, { caller: run.id, tried: new Set() })
            : undefined

        if (unread !== undefined) return { approved: false, reason: unread.refused } as const
        const carries = covered?.carried.id ?? delta?.carried.id

        const approved = {
          approved: true,
          reviewId,
          workspaceId: changeRequest.workspaceId,
          teamId: changeRequest.teamId,
          changeRequestId: changeRequest.id,
          head,
          reviewerActorType: 'agent',
          reviewerActorId,
          ...(carries === undefined ? undefined : { carries })
        } as const

        const [recorded] = yield* tx
          .select({ id: changeRequestReviews.id })
          .from(changeRequestReviews)
          .where(eq(changeRequestReviews.id, reviewId))
          .limit(1)

        if (recorded !== undefined) return approved

        const wrote =
          changeRequest.createdByActorId === reviewerActorId ||
          (reviewer.repoBindingId === changeRequest.repoBindingId && reviewer.branch === changeRequest.sourceBranch)

        if (wrote)
          return {
            approved: false,
            reason: `A Run cannot approve its own work: Run ${reviewer.id} opened this ChangeRequest or pushed to its branch`
          } as const

        const now = yield* currentDate

        yield* tx.insert(changeRequestReviews).values({
          id: reviewId,
          workspaceId: changeRequest.workspaceId,
          teamId: changeRequest.teamId,
          changeRequestId: changeRequest.id,
          reviewerActorType: 'agent',
          reviewerActorId,
          outcome: 'approved',
          headCommitSha: head,
          summary:
            (covered !== undefined
              ? `Carries approval ${covered.carried.id} of ${covered.catchUp.from} for the files a review did not cover. ${request.summary}`
              : delta !== undefined
                ? `Carries approval ${delta.carried.id} of ${delta.approved} for what did not change since. ${request.summary}`
                : request.summary
            ).slice(0, 4_000) || 'Approved by a Kitman Review',
          providerActionRefsJson: [],
          createdAt: now,
          updatedAt: now
        })

        return approved
      })
    ),
  approvedHead: input =>
    Effect.map(
      db
        .select()
        .from(changeRequestReviews)
        .where(
          and(
            eq(changeRequestReviews.workspaceId, input.workspaceId),
            eq(changeRequestReviews.changeRequestId, input.changeRequestId)
          )
        )
        .orderBy(desc(changeRequestReviews.createdAt), desc(changeRequestReviews.id))
        .limit(200),
      reviews =>
        reviews.find(
          review =>
            isKitmanApproval(review) &&
            review.headCommitSha !== null &&
            standingApproval(reviews.filter(other => other.headCommitSha === review.headCommitSha)) !== undefined
        )?.headCommitSha ?? undefined
    ),
  passedReview: input =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const head = input.head.toLowerCase()

        const [changeRequest] = yield* tx
          .select()
          .from(changeRequests)
          .where(and(eq(changeRequests.id, input.changeRequestId), eq(changeRequests.workspaceId, input.workspaceId)))
          .limit(1)

        if (changeRequest?.repoBindingId === null || changeRequest?.repoBindingId === undefined) return undefined

        const candidates = yield* tx
          .select()
          .from(runs)
          .where(
            and(
              ...reviewsOf(changeRequest),
              eq(runs.status, 'completed'),
              sql`lower(${runs.inputJson}->>'head') = ${head}`,
              sql`${runs.inputJson}->>'files' is null`,
              sql`${runs.inputJson}->>'approved' is null`,
              sql`${runs.inputJson}->>'since' is null`,
              sql`${runs.outputJson}->'blocking' = 'false'::jsonb`,
              sql`coalesce(${runs.inputJson}->'failing', '[]'::jsonb) = '[]'::jsonb`,
              sql`coalesce(${runs.outputJson}->'failing', '[]'::jsonb) = '[]'::jsonb`,
              sql`coalesce(${runs.outputJson}#>'{scope,met}', 'true'::jsonb) <> 'false'::jsonb`
            )
          )
          .orderBy(desc(runs.completedAt), desc(runs.id))

        for (const candidate of candidates) {
          const passed = yield* reusable(tx, changeRequest, candidate, head)

          if ('refused' in passed) continue
          const input = RuntimeType.isJsonObject(candidate.inputJson) ? candidate.inputJson : {}
          const notRun = Array.isArray(input.notRun) ? input.notRun.filter(RuntimeType.isString) : []

          return { review: candidate.id, ...(notRun.length === 0 ? undefined : { notRun }) } satisfies PassedReview
        }

        return undefined
      })
    ),
  reportedPipeline: input =>
    Effect.map(latestReportedPipeline(db, input), reported =>
      reported === undefined ? undefined : { status: reported.status, jobs: reported.jobs }
    ),
  runnerPipeline: repoBindingId =>
    db
      .select({ name: approvedVerifications.name })
      .from(approvedVerifications)
      .where(and(eq(approvedVerifications.repoBindingId, repoBindingId), eq(approvedVerifications.pipeline, true)))
      .orderBy(asc(approvedVerifications.name))
      .pipe(Effect.map(rows => rows.map(row => row.name))),
  targetChecks: repoBindingId =>
    db
      .select({ name: approvedVerifications.name })
      .from(approvedVerifications)
      .where(and(eq(approvedVerifications.repoBindingId, repoBindingId), eq(approvedVerifications.readsTarget, true)))
      .orderBy(asc(approvedVerifications.name))
      .pipe(Effect.map(rows => rows.map(row => row.name))),
  verifiedPipeline: (lease, request) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, 'verify')

        const [verification] = yield* tx
          .select()
          .from(runVerifications)
          .where(and(eq(runVerifications.runId, run.id), eq(runVerifications.step, request.step)))
          .limit(1)

        const result = RuntimeType.isJsonObject(verification?.resultJson) ? verification.resultJson : undefined

        if (
          verification === undefined ||
          verification.status !== 'completed' ||
          verification.measureJson !== null ||
          verification.resolveJson !== null ||
          verification.deployJson !== null ||
          verification.treeFingerprint === null ||
          result === undefined ||
          !RuntimeType.isString(result.revision)
        )
          return yield* new ApplicationError('step_refused', `The Run has no completed verify Step "${request.step}"`)

        if (verification.repoBindingId !== request.repoBindingId)
          return yield* new ApplicationError(
            'step_refused',
            `The verify Step "${request.step}" checked another repository than the ChangeRequest's`
          )

        const pipeline = yield* tx
          .select()
          .from(approvedVerifications)
          .where(
            and(
              eq(approvedVerifications.repoBindingId, request.repoBindingId),
              eq(approvedVerifications.pipeline, true)
            )
          )

        const ranPipeline =
          pipeline.length > 0 &&
          verification.checksJson.length === pipeline.length &&
          pipeline.every(approved =>
            verification.checksJson.some(
              check =>
                check.suggested !== true &&
                check.name === approved.name &&
                check.command === approved.command &&
                (check.workingDirectory ?? null) === approved.workingDirectory
            )
          )

        if (!ranPipeline)
          return yield* new ApplicationError(
            'step_refused',
            `The verify Step "${request.step}" did not run exactly the repository's approved pipeline checks`
          )

        const checks = yield* verificationChecks(tx, verification, verification.treeFingerprint, undefined)

        const jobs = checks.flatMap(({ check, head }) =>
          head === undefined
            ? []
            : [
                {
                  name: check.name,
                  status: head.status === 'passed' ? ('success' as const) : ('failed' as const),
                  // The command, which only Kitman knows, so whoever fixes a failure can run it again.
                  ...(head.status === 'passed'
                    ? undefined
                    : {
                        logTail: failedJobLogTail(
                          `$ ${check.command}${check.workingDirectory === undefined ? '' : ` (in ${check.workingDirectory})`}\n`,
                          head.outputTail
                        )
                      })
                }
              ]
        )

        if (jobs.length !== checks.length)
          return yield* new ApplicationError('evidence_missing', `The verify Step "${request.step}" has no evidence`)

        return {
          head: result.revision.toLowerCase(),
          result: { status: jobs.every(job => job.status === 'success') ? 'success' : 'failed', jobs }
        } as const
      })
    ),
  repositoryTarget: (lease, capability) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, capability)
        const repository = yield* runRepository(tx, run)

        return {
          workspaceId: run.workspaceId,
          teamId: run.teamId ?? repository.row.teamId,
          runId: run.id,
          rootRunId: yield* rootRunOf(tx, run),
          repository: repository.target,
          baseBranch: run.baseBranch ?? repository.row.defaultTargetBranch
        }
      })
    ),
  integrationTarget: (lease, repoBindingId, base) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        if (base === true) return yield* baseTargetIn(tx, yield* requireGranted(tx, lease, 'change_request'))

        const run = yield* requireGranted(tx, lease, 'merge_change_request')

        return yield* integrationTargetIn(tx, run, repoBindingId ?? run.repoBindingId)
      })
    ),
  recordChangeRequest: (lease, target, opened) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, 'change_request')
        const now = yield* currentDate
        const { repository } = target

        const [before] = yield* tx
          .select({ status: changeRequests.status, providerMetadataJson: changeRequests.providerMetadataJson })
          .from(changeRequests)
          .where(
            and(
              eq(changeRequests.repoBindingId, repository.repoBindingId),
              eq(changeRequests.provider, repository.provider),
              eq(changeRequests.host, repository.host),
              eq(changeRequests.providerRepositoryId, repository.providerRepositoryId),
              eq(changeRequests.externalId, opened.number)
            )
          )
          .limit(1)

        const [recorded] = yield* tx
          .insert(changeRequests)
          .values({
            id: createId(),
            workspaceId: run.workspaceId,
            teamId: target.teamId,
            repoBindingId: repository.repoBindingId,
            provider: repository.provider,
            host: repository.host,
            owner: repository.owner,
            repositoryName: repository.name,
            providerRepositoryId: repository.providerRepositoryId,
            url: opened.url,
            externalId: opened.number,
            title: opened.title,
            sourceBranch: target.sourceBranch,
            targetBranch: target.targetBranch,
            status: 'open',
            lastObservedAt: now,
            createdByActorType: 'agent',
            createdByActorId: `run:${run.id}`,
            createdAt: now,
            updatedAt: now
          })
          .onConflictDoUpdate({
            target: [
              changeRequests.repoBindingId,
              changeRequests.provider,
              changeRequests.host,
              changeRequests.providerRepositoryId,
              changeRequests.externalId
            ],
            set: {
              title: opened.title,
              url: opened.url,
              lastObservedAt: now,
              updatedAt: now,
              // A webhook can record it first; continuing a Run's ChangeRequest finds it by the Run that opened it.
              createdByActorType: sql`CASE WHEN ${changeRequests.createdByActorId} LIKE 'run:%' THEN ${changeRequests.createdByActorType} ELSE 'agent' END`,
              createdByActorId: sql`CASE WHEN ${changeRequests.createdByActorId} LIKE 'run:%' THEN ${changeRequests.createdByActorId} ELSE ${`run:${run.id}`} END`
            }
          })
          .returning()

        if (recorded === undefined) return yield* Effect.die(new Error('ChangeRequest upsert did not return a row'))

        // A taskless Run's, such as a scheduled Sweep's, delivers no Task and is recorded all the same.
        if (run.taskId !== null)
          yield* linkBySignal(tx, {
            changeRequestId: recorded.id,
            teamId: recorded.teamId,
            taskId: run.taskId,
            workspaceId: run.workspaceId,
            actor: { type: 'agent', id: `run:${run.id}` }
          })

        for (const taskId of yield* carriedTasks(tx, run.id, recorded))
          yield* linkBySignal(tx, {
            changeRequestId: recorded.id,
            teamId: recorded.teamId,
            taskId,
            workspaceId: run.workspaceId,
            actor: { type: 'agent', id: `run:${run.id}` }
          })

        yield* noticed(
          observedChangeRequest({
            tx,
            ...(before === undefined ? undefined : { before }),
            after: recorded,
            taskIds: yield* tasksOf(tx, recorded.id),
            observationId: `run:${run.id}`
          })
        )

        return { id: recorded.id, number: opened.number, url: opened.url }
      })
    ),
  recordMerged: (lease, changeRequestId) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          const run = yield* requireGranted(tx, lease, 'merge_change_request')

          yield* recordMergeIn(tx, {
            workspaceId: run.workspaceId,
            changeRequestId,
            observationId: `run:${run.id}:merged`
          })
        })
      )
      .pipe(noticed),
  recordWriteBack: (lease, milestone) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          const run = yield* requireGranted(tx, lease, 'write_back')

          if (milestone !== undefined) yield* runMilestone(tx, run, milestone)
        })
      )
      .pipe(noticed)
})

/**
 * Records a ChangeRequest as merged and applies that to the Tasks it delivers, unless it is merged already: whichever of
 * a Run's merge and the forge's report of it comes first applies it, once.
 */
export const recordMergeIn = (
  tx: Transaction,
  merge: { readonly workspaceId: string; readonly changeRequestId: string; readonly observationId: string }
) =>
  Effect.gen(function* () {
    const now = yield* currentDate

    const [before] = yield* tx
      .select()
      .from(changeRequests)
      .where(and(eq(changeRequests.id, merge.changeRequestId), eq(changeRequests.workspaceId, merge.workspaceId)))
      .for('update')

    if (before === undefined || before.status === 'merged') return

    const [after] = yield* tx
      .update(changeRequests)
      .set({ status: 'merged', lastObservedAt: now, updatedAt: now })
      .where(and(eq(changeRequests.id, before.id), ne(changeRequests.status, 'merged')))
      .returning()

    if (after === undefined) return

    yield* observedChangeRequest({
      tx,
      before,
      after,
      taskIds: yield* tasksOf(tx, after.id),
      observationId: merge.observationId
    })
  })

/**
 * Ingest refuses Event text over durableTextLimit: the command line and the line naming the parallel commands that
 * failed stay, and the output loses its start.
 */
const failedJobLogTail = (commandLine: string, outputTail: string) => {
  const header = parallelFailuresHeader(outputTail)
  const kept = `${commandLine}${header === undefined ? '' : `${header.slice(0, durableTextLimit / 2)}\n`}`
  const output = header === undefined ? outputTail : outputTail.slice(header.length + 1)

  return `${kept}${output.slice(-Math.max(0, durableTextLimit - kept.length))}`.slice(0, durableTextLimit)
}

/** Why a catch-up report leaves the branch's own change unproved, or undefined when it proves it unchanged. */
const unchangedProblem = (catchUp: CatchUp) => {
  if (catchUp.truncated) return 'it changed more files than the Runner compares'

  if (catchUp.conflicted.length > 0) return `it settled conflicts in ${catchUp.conflicted.join(', ')}`

  if (catchUp.rewritten.length > 0) return `it changed ${catchUp.rewritten.join(', ')} after the merge`

  if (catchUp.changed.length > 0) return `the branch's own diff changed in ${catchUp.changed.join(', ')}`

  return undefined
}

const decodeCatchUp = Schema.decodeUnknownOption(CatchUp)

/**
 * The catch-up report of the base sync Step `sync` of `run`, and the approval of the head it merged from, which nobody
 * superseded with a request for changes.
 */
const approvedSync = (
  tx: Transaction,
  run: typeof runs.$inferSelect,
  changeRequest: typeof changeRequests.$inferSelect,
  sync: string
) =>
  Effect.gen(function* () {
    const [attempt] = yield* tx
      .select({ output: stepAttempts.submittedOutputJson })
      .from(stepAttempts)
      .where(
        and(
          eq(stepAttempts.runId, run.id),
          eq(stepAttempts.deferredName, `sync/${sync}`),
          eq(stepAttempts.status, 'completed')
        )
      )
      .orderBy(desc(stepAttempts.completedAt))
      .limit(1)

    const output = attempt?.output
    const reported = RuntimeType.isJsonObject(output) ? decodeCatchUp(output.catchUp) : Option.none()

    if (Option.isNone(reported)) return { refused: `The base sync ${sync} has no catch-up report from its Runner` }
    const catchUp = reported.value

    const approval = yield* approvalAt(tx, changeRequest, catchUp.from)

    if ('refused' in approval)
      return {
        refused:
          approval.refused === 'unapproved'
            ? `Nobody approved ${catchUp.from}, the head the catch-up merge started from`
            : `Changes were requested on ${catchUp.from} after it was approved`
      }

    return { catchUp, carried: approval.carried }
  })

type Review = typeof changeRequestReviews.$inferSelect

/** An approval Kitman can carry; a person's forge approval names no reviewer. */
const isKitmanApproval = (review: Review) =>
  review.outcome === 'approved' && review.reviewerActorType !== null && review.reviewerActorId !== null

/** The approval among one head's reviews, newest first, that no later request for changes superseded. */
const standingApproval = (onHead: readonly Review[]) => {
  const approval = onHead.find(isKitmanApproval)

  if (approval === undefined || approval.reviewerActorType === null || approval.reviewerActorId === null)
    return undefined

  if (onHead.some(review => review.outcome === 'changes_requested' && review.createdAt > approval.createdAt))
    return undefined

  return { ...approval, reviewerActorType: approval.reviewerActorType, reviewerActorId: approval.reviewerActorId }
}

/** The standing approval of a ChangeRequest's `head`, or why there is none. */
const approvalAt = (tx: Transaction, changeRequest: typeof changeRequests.$inferSelect, head: string) =>
  Effect.gen(function* () {
    const onHead = yield* tx
      .select()
      .from(changeRequestReviews)
      .where(
        and(eq(changeRequestReviews.changeRequestId, changeRequest.id), eq(changeRequestReviews.headCommitSha, head))
      )
      .orderBy(desc(changeRequestReviews.createdAt), desc(changeRequestReviews.id))

    const carried = standingApproval(onHead)

    if (carried !== undefined) return { carried }

    return { refused: onHead.some(isKitmanApproval) ? 'superseded' : 'unapproved' } as const
  })

/**
 * For a Review of only some files, the approval that covers the rest: that of the head base sync `sync` merged from,
 * when the merge changed the branch's own diff only in files the Review read. Undefined for a Review of the whole
 * change, which needs no other.
 */
const restCovered = (
  tx: Transaction,
  run: typeof runs.$inferSelect,
  changeRequest: typeof changeRequests.$inferSelect,
  review: typeof runs.$inferSelect,
  sync: string | undefined
) =>
  Effect.gen(function* () {
    const input = RuntimeType.isJsonObject(review.inputJson) ? review.inputJson : {}
    const files = Array.isArray(input.files) ? input.files.filter(RuntimeType.isString) : undefined

    if (files === undefined)
      return sync === undefined
        ? undefined
        : yield* new ApplicationError('invalid_input', 'Only a Review of some files carries an approval with it')

    if (sync === undefined)
      return { refused: `Review ${review.id} read only some files, and no approval covers the rest` } as const
    const synced = yield* approvedSync(tx, run, changeRequest, sync)

    if ('refused' in synced) return synced
    const { catchUp } = synced

    if (catchUp.truncated) return { refused: 'The catch-up merge changed more files than the Runner compares' } as const
    const settled = [...new Set([...catchUp.conflicted, ...catchUp.rewritten])]
    const elsewhere = catchUp.changed.filter(file => !settled.includes(file))

    if (elsewhere.length > 0)
      return { refused: `The catch-up merge changed the branch's own diff in ${elsewhere.join(', ')}` } as const
    const unread = settled.filter(file => !files.includes(file))

    if (unread.length > 0) return { refused: `Review ${review.id} did not read ${unread.join(', ')}` } as const

    return synced
  })

/**
 * For a Review of only what the change gained or lost since an approved head, the approval of that head, which covers
 * the rest. Undefined for any other Review.
 */
const deltaCovered = (
  tx: Transaction,
  changeRequest: typeof changeRequests.$inferSelect,
  review: typeof runs.$inferSelect
) =>
  Effect.gen(function* () {
    const input = RuntimeType.isJsonObject(review.inputJson) ? review.inputJson : {}

    if (!RuntimeType.isString(input.approved)) return undefined
    const approved = input.approved.toLowerCase()
    const approval = yield* approvalAt(tx, changeRequest, approved)

    if ('refused' in approval)
      return {
        refused:
          approval.refused === 'unapproved'
            ? `Review ${review.id} read only what changed since ${approved}, which nobody approved`
            : `Changes were requested on ${approved} after it was approved`
      } as const

    return { carried: approval.carried, approved }
  })

/**
 * The approval of the head a base sync merged from, recorded again for the head it pushed, by the same reviewer: the
 * target's commits were reviewed as they landed, so a merge that leaves the branch's own diff as it was adds nothing
 * unreviewed.
 */
const carriedApproval = (
  tx: Transaction,
  run: typeof runs.$inferSelect,
  changeRequest: typeof changeRequests.$inferSelect,
  request: { readonly step: string; readonly sync: string; readonly head: string; readonly summary: string }
) =>
  Effect.gen(function* () {
    const refused = (reason: string) => ({ approved: false, reason }) as const
    const synced = yield* approvedSync(tx, run, changeRequest, request.sync)

    if ('refused' in synced) return refused(synced.refused)
    const { catchUp, carried } = synced

    if (catchUp.head !== request.head)
      return refused(`The base sync ${request.sync} pushed ${catchUp.head}, not ${request.head}`)
    const problem = unchangedProblem(catchUp)

    if (problem !== undefined) return refused(`The catch-up merge is not clean: ${problem}`)

    const reviewId = `run-carried:${run.id}:${request.step}`

    const approved = {
      approved: true,
      reviewId,
      workspaceId: changeRequest.workspaceId,
      teamId: changeRequest.teamId,
      changeRequestId: changeRequest.id,
      head: request.head,
      reviewerActorType: carried.reviewerActorType,
      reviewerActorId: carried.reviewerActorId,
      carries: carried.id
    } as const

    const [recorded] = yield* tx
      .select({ id: changeRequestReviews.id })
      .from(changeRequestReviews)
      .where(eq(changeRequestReviews.id, reviewId))
      .limit(1)

    if (recorded !== undefined) return approved
    const now = yield* currentDate

    yield* tx.insert(changeRequestReviews).values({
      id: reviewId,
      workspaceId: changeRequest.workspaceId,
      teamId: changeRequest.teamId,
      changeRequestId: changeRequest.id,
      reviewerActorType: carried.reviewerActorType,
      reviewerActorId: carried.reviewerActorId,
      outcome: 'approved',
      headCommitSha: request.head,
      summary: `Carries approval ${carried.id} of ${catchUp.from}. ${request.summary}`.slice(0, 4_000),
      providerActionRefsJson: [],
      createdAt: now,
      updatedAt: now
    })

    return approved
  })

/**
 * The Review Child Run of `run` that `deferredName` called, if it completed with nothing blocking and no unmet scope on
 * `head`; otherwise why it does not approve.
 */
const passingReview = (tx: Transaction, run: typeof runs.$inferSelect, deferredName: string, head: string) =>
  Effect.gen(function* () {
    const [child] = yield* tx
      .select()
      .from(runs)
      .where(and(eq(runs.parentRunId, run.id), eq(runs.parentDeferredName, deferredName)))
      .limit(1)

    if (child === undefined || child.loopId !== 'review' || child.status !== 'completed')
      return { refused: `No completed Review Child Run answers ${deferredName}` }

    const input = RuntimeType.isJsonObject(child.inputJson) ? child.inputJson : {}
    const output = RuntimeType.isJsonObject(child.outputJson) ? child.outputJson : {}
    const scope = RuntimeType.isJsonObject(output.scope) ? output.scope : {}

    if (!RuntimeType.isString(input.head) || input.head.toLowerCase() !== head)
      return { refused: `Review ${child.id} reviewed another revision than ${head}` }

    if (output.blocking !== false || scope.met === false) return { refused: `Review ${child.id} did not pass` }

    return { reviewer: child }
  })

/** Whether the ChangeRequest delivers the Task whose Out of scope list Kitman gave `review`, when it gave one. */
const waiversDelivered = (
  tx: Transaction,
  changeRequest: typeof changeRequests.$inferSelect,
  review: typeof runs.$inferSelect
) =>
  Effect.gen(function* () {
    const input = RuntimeType.isJsonObject(review.inputJson) ? review.inputJson : {}

    if (!Array.isArray(input.taskOutOfScope) || input.taskOutOfScope.length === 0) return true

    return review.taskId !== null && (yield* tasksOf(tx, changeRequest.id)).includes(review.taskId)
  })

const undelivered = (review: typeof runs.$inferSelect, changeRequest: typeof changeRequests.$inferSelect) =>
  `Review ${review.id} judged by the Out of scope list of a Task ChangeRequest ${changeRequest.id} does not deliver`

/** The Review Runs in a ChangeRequest's Team and on its repository. */
const reviewsOf = (changeRequest: typeof changeRequests.$inferSelect) => [
  eq(runs.workspaceId, changeRequest.workspaceId),
  changeRequest.teamId === null ? isNull(runs.teamId) : eq(runs.teamId, changeRequest.teamId),
  changeRequest.repoBindingId === null ? sql`false` : eq(runs.repoBindingId, changeRequest.repoBindingId),
  eq(runs.loopId, 'review')
]

/**
 * Whether `review`, a Review Run on the ChangeRequest's repository, passed the whole change at `head`, alone or as the
 * last of the Reviews that read it, with no request for changes on `head` since it finished, so any Run may approve `head` with it.
 */
const reusable = (
  tx: Transaction,
  changeRequest: typeof changeRequests.$inferSelect,
  review: typeof runs.$inferSelect,
  head: string
) =>
  Effect.gen(function* () {
    const input = RuntimeType.isJsonObject(review.inputJson) ? review.inputJson : {}
    const output = RuntimeType.isJsonObject(review.outputJson) ? review.outputJson : {}
    const scope = RuntimeType.isJsonObject(output.scope) ? output.scope : {}

    if (review.status !== 'completed') return { refused: `Review ${review.id} has not completed` } as const

    if (!RuntimeType.isString(input.head) || input.head.toLowerCase() !== head)
      return { refused: `Review ${review.id} reviewed another revision than ${head}` } as const

    if (input.files !== undefined || input.approved !== undefined || input.since !== undefined)
      return { refused: `Review ${review.id} read only part of the change` } as const

    const unread = yield* unreadRest(tx, changeRequest, review, { tried: new Set() })

    if (unread !== undefined) return unread

    if (output.blocking !== false || scope.met === false)
      return { refused: `Review ${review.id} did not pass` } as const

    const failing = [input.failing, output.failing].flatMap(checks => (Array.isArray(checks) ? checks : []))

    if (failing.length > 0)
      return { refused: `Review ${review.id} saw ${failing.join(', ')} fail on ${head}, so it did not pass` } as const

    if (!(yield* basedOnTarget(tx, changeRequest, review)))
      return {
        refused: `Review ${review.id} diffed against no commit of ${changeRequest.targetBranch}, so it may not cover the whole change`
      } as const

    const [requested] = yield* tx
      .select({ id: changeRequestReviews.id })
      .from(changeRequestReviews)
      .where(
        and(
          eq(changeRequestReviews.changeRequestId, changeRequest.id),
          eq(changeRequestReviews.headCommitSha, head),
          eq(changeRequestReviews.outcome, 'changes_requested'),
          ...(review.completedAt === null ? [] : [sql`${changeRequestReviews.createdAt} > ${review.completedAt}`])
        )
      )
      .limit(1)

    if (requested !== undefined)
      return { refused: `Changes were requested on ${head} after Review ${review.id} passed it` } as const

    if (!(yield* waiversDelivered(tx, changeRequest, review)))
      return { refused: undelivered(review, changeRequest) } as const

    return { reviewer: review } as const
  })

const fullRevision = /^[0-9a-f]{40,64}$/

const jsonObject = (value: JsonValue | undefined) => (RuntimeType.isJsonObject(value) ? value : {})

const jsonObjects = (value: JsonValue | undefined) =>
  Array.isArray(value) ? value.filter(entry => RuntimeType.isJsonObject(entry)) : []

/** Whether `followUp` was told of each blocking finding `earlier` left open, and judged a scope it found unmet. */
const followsUp = (earlier: typeof runs.$inferSelect, followUp: typeof runs.$inferSelect) => {
  const output = jsonObject(earlier.outputJson)
  const told = new Set(jsonObjects(jsonObject(followUp.inputJson).earlier).map(finding => finding.id))

  return (
    jsonObjects(output.findings).every(finding => finding.severity === 'minor' || told.has(finding.id)) &&
    (jsonObject(output.scope).met !== false || jsonObject(followUp.outputJson).scope !== undefined)
  )
}

/**
 * The Review Run whose Fix here Build called `review`, when it read `head` of the ChangeRequest. It is still running, so
 * only the Build it called says which head it read.
 */
const fixedHere = (
  tx: Transaction,
  changeRequest: typeof changeRequests.$inferSelect,
  review: typeof runs.$inferSelect,
  head: string
) =>
  Effect.gen(function* () {
    if (review.parentRunId === null) return undefined
    const [build] = yield* tx.select().from(runs).where(eq(runs.id, review.parentRunId)).limit(1)

    if (build === undefined || build.parentRunId === null || build.parentDeferredName !== 'call/fix') return undefined
    const { reviewed } = jsonObject(build.inputJson)

    if (!RuntimeType.isString(reviewed) || reviewed.toLowerCase() !== head) return undefined

    const [caller] = yield* tx
      .select()
      .from(runs)
      .where(and(eq(runs.id, build.parentRunId), ...reviewsOf(changeRequest)))
      .limit(1)

    return jsonObject(caller?.inputJson).changeRequestId === changeRequest.id ? caller : undefined
  })

/** Whether the base syncs that led to the head a Review of merged files read changed nothing else since an approved head. */
const mergedFilesCovered = (
  tx: Transaction,
  changeRequest: typeof changeRequests.$inferSelect,
  review: typeof runs.$inferSelect
) =>
  Effect.gen(function* () {
    const { files, since, head } = jsonObject(review.inputJson)
    const read = Array.isArray(files) ? files : []
    const merged = since ?? head

    if (review.parentRunId === null || !RuntimeType.isString(merged)) return false

    const attempts = yield* tx
      .select({ output: stepAttempts.submittedOutputJson })
      .from(stepAttempts)
      .where(
        and(
          eq(stepAttempts.runId, review.parentRunId),
          eq(stepAttempts.status, 'completed'),
          sql`${stepAttempts.deferredName} like 'sync/%'`
        )
      )

    const syncs = attempts.flatMap(attempt =>
      Option.toArray(decodeCatchUp(jsonObject(attempt.output).catchUp)).map(catchUp => ({
        ...catchUp,
        from: catchUp.from.toLowerCase(),
        head: catchUp.head.toLowerCase()
      }))
    )

    const passed = new Set<string>()
    let at = merged.toLowerCase()

    while (!passed.has(at)) {
      passed.add(at)
      const sync = syncs.find(candidate => candidate.head === at)

      if (
        sync === undefined ||
        sync.truncated ||
        ![...sync.conflicted, ...sync.rewritten, ...sync.changed].every(file => read.includes(file))
      )
        return false

      if (!('refused' in (yield* approvalAt(tx, changeRequest, sync.from)))) return true
      at = sync.from
    }

    return false
  })

type ReadSearch = {
  /** The Run that approves with its own Reviews, whose base it pinned itself. */
  readonly caller?: string
  readonly tried: Set<string>
}

/**
 * Why nobody read the part of the change `review`, a Review of only a fix, did not: undefined when the head the fix
 * starts from was approved, or a Review whose findings and scope it follows up read the whole change there, itself or
 * after others in turn; and for a Review of more than a fix.
 */
const unreadRest = (
  tx: Transaction,
  changeRequest: typeof changeRequests.$inferSelect,
  review: typeof runs.$inferSelect,
  search: ReadSearch
): Effect.Effect<{ readonly refused: string } | undefined, Effect.Error<ReturnType<typeof approvalAt>>> =>
  Effect.gen(function* () {
    const { reviewed, earlier } = jsonObject(review.inputJson)

    if (reviewed === undefined && jsonObjects(earlier).length === 0) return undefined
    const head = RuntimeType.isString(reviewed) ? reviewed.toLowerCase() : ''

    if (!fullRevision.test(head))
      return { refused: `Review ${review.id} read only a fix, and names no full revision the rest was read at` }

    if (!('refused' in (yield* approvalAt(tx, changeRequest, head)))) return undefined

    const before = yield* tx
      .select()
      .from(runs)
      .where(
        and(
          ...reviewsOf(changeRequest),
          eq(runs.status, 'completed'),
          lte(runs.createdAt, review.createdAt),
          sql`lower(${runs.inputJson}->>'head') = ${head}`
        )
      )
      .orderBy(desc(runs.createdAt), desc(runs.id))

    search.tried.add(review.id)

    for (const candidate of before) {
      if (search.tried.has(candidate.id) || !followsUp(candidate, review)) continue

      if (candidate.parentRunId !== search.caller && !(yield* basedOnTarget(tx, changeRequest, candidate))) continue

      if (yield* readWhole(tx, changeRequest, candidate, search)) return undefined
    }

    const here = yield* fixedHere(tx, changeRequest, review, head)

    if (here !== undefined && !search.tried.has(here.id) && (yield* readWhole(tx, changeRequest, here, search)))
      return undefined

    return {
      refused: `Review ${review.id} read only the fix since ${head}, which nobody approved or reviewed whole with its findings followed up`
    }
  })

/** Whether `review` read the whole change at its head, with the approvals and earlier Reviews that cover the rest. */
const readWhole = (
  tx: Transaction,
  changeRequest: typeof changeRequests.$inferSelect,
  review: typeof runs.$inferSelect,
  search: ReadSearch
) =>
  Effect.gen(function* () {
    if (!(yield* waiversDelivered(tx, changeRequest, review))) return false
    const delta = yield* deltaCovered(tx, changeRequest, review)

    if (delta !== undefined && 'refused' in delta) return false

    if (jsonObject(review.inputJson).files !== undefined && !(yield* mergedFilesCovered(tx, changeRequest, review)))
      return false

    return (yield* unreadRest(tx, changeRequest, review, search)) === undefined
  })

/**
 * Whether the base `review` diffed against is a commit of the ChangeRequest's target branch, so `git diff base...head`
 * holds every commit the ChangeRequest merges: the target branch's head itself, or the target commit a base sync of the
 * calling Run, on the ChangeRequest's branch, reported it merged in, as Build pins it.
 */
const basedOnTarget = (
  tx: Transaction,
  changeRequest: typeof changeRequests.$inferSelect,
  review: typeof runs.$inferSelect
) =>
  Effect.gen(function* () {
    const input = RuntimeType.isJsonObject(review.inputJson) ? review.inputJson : {}

    if (input.base === `origin/${changeRequest.targetBranch}`) return true

    if (review.parentRunId === null || !RuntimeType.isString(input.base)) return false

    const [caller] = yield* tx
      .select({
        branch: runs.branch,
        baseBranch: runs.baseBranch,
        defaultTargetBranch: repoBindings.defaultTargetBranch
      })
      .from(runs)
      .leftJoin(repoBindings, eq(repoBindings.id, runs.repoBindingId))
      .where(and(eq(runs.id, review.parentRunId), eq(runs.workspaceId, changeRequest.workspaceId)))
      .limit(1)

    if (
      caller === undefined ||
      caller.branch !== changeRequest.sourceBranch ||
      (caller.baseBranch ?? caller.defaultTargetBranch) !== changeRequest.targetBranch
    )
      return false

    const [synced] = yield* tx
      .select({ id: stepAttempts.id })
      .from(stepAttempts)
      .where(
        and(
          eq(stepAttempts.runId, review.parentRunId),
          eq(stepAttempts.status, 'completed'),
          sql`${stepAttempts.deferredName} like 'sync/%'`,
          sql`lower(${stepAttempts.submittedOutputJson}->>'base') = ${input.base.toLowerCase()}`
        )
      )
      .limit(1)

    return synced !== undefined
  })

/** The Review Run `reviewId` in the ChangeRequest's Team and repository, if it passed the whole change at `head`. */
const reusableReview = (
  tx: Transaction,
  changeRequest: typeof changeRequests.$inferSelect,
  reviewId: string,
  head: string
) =>
  Effect.gen(function* () {
    const [review] = yield* tx
      .select()
      .from(runs)
      .where(and(eq(runs.id, reviewId), ...reviewsOf(changeRequest)))
      .limit(1)

    if (review === undefined)
      return { refused: `Run ${reviewId} is no Review on this ChangeRequest's repository in its Team` } as const

    return yield* reusable(tx, changeRequest, review, head)
  })

/** The Run's repository, as a forge target. */
const runRepository = (
  tx: Transaction,
  run: typeof runs.$inferSelect,
  repoBindingId: string | null = run.repoBindingId
) =>
  Effect.gen(function* () {
    const [row] =
      repoBindingId === null
        ? []
        : yield* tx
            .select()
            .from(repoBindings)
            .where(and(eq(repoBindings.id, repoBindingId), eq(repoBindings.workspaceId, run.workspaceId)))
            .limit(1)

    if (row === undefined) return yield* new ApplicationError('step_refused', 'The Run has no repository')
    const { provider } = row

    if (provider === 'generic_git')
      return yield* new ApplicationError('step_refused', 'A plain git remote has no ChangeRequests')

    return {
      row,
      target: {
        workspaceId: row.workspaceId,
        repoBindingId: row.id,
        provider,
        host: row.host,
        owner: row.owner,
        name: row.name,
        // The path names the repository on both hosts; a ChangeRequest is recorded under the id opening it reads.
        providerRepositoryId: `${row.owner}/${row.name}`
      } satisfies ChangeRequestRepository
    }
  })

/** The Run's base branch, made from its repository's default branch; refused when it is the default branch. */
const baseTargetIn = (tx: Transaction, run: typeof runs.$inferSelect) =>
  Effect.gen(function* () {
    const { row, target } = yield* runRepository(tx, run)

    if (run.baseBranch === null || run.baseBranch === row.defaultTargetBranch)
      return yield* new ApplicationError(
        'step_refused',
        'The Run starts from the default branch, which is there already'
      )

    return {
      workspaceId: run.workspaceId,
      teamId: run.teamId ?? row.teamId,
      runId: run.id,
      rootRunId: yield* rootRunOf(tx, run),
      repository: target,
      sourceBranch: run.baseBranch,
      targetBranch: row.defaultTargetBranch,
      openedByRunId: run.id
    } satisfies RunChangeRequestTarget
  })

/**
 * The Tasks of the ChangeRequests the Run's Child Runs merged into `delivery`'s source branch, as Plan's tickets into its
 * integration branch: `delivery` takes their change on to its target, where it lands.
 */
const carriedTasks = (
  tx: Transaction,
  runId: string,
  delivery: { readonly repoBindingId: string | null; readonly sourceBranch: string }
) =>
  Effect.gen(function* () {
    if (delivery.repoBindingId === null) return []

    const carried = yield* tx
      .select({ id: changeRequests.id })
      .from(changeRequests)
      .where(
        and(
          eq(changeRequests.repoBindingId, delivery.repoBindingId),
          eq(changeRequests.targetBranch, delivery.sourceBranch),
          eq(changeRequests.status, 'merged'),
          inArray(
            changeRequests.createdByActorId,
            tx
              .select({ actorId: sql<string>`'run:' || ${runs.id}` })
              .from(runs)
              .where(eq(runs.parentRunId, runId))
          )
        )
      )

    const of = yield* linkedTaskIds(
      tx,
      carried.map(changeRequest => changeRequest.id)
    )

    return [...new Set(carried.flatMap(changeRequest => of(changeRequest.id)))]
  })

/** The Run's integration branch on a repository, made from the Run's base branch on its own repository. */
const integrationTargetIn = (tx: Transaction, run: typeof runs.$inferSelect, repoBindingId: string | null) =>
  Effect.gen(function* () {
    const { row, target } = yield* runRepository(tx, run, repoBindingId)

    const [task] =
      run.taskId === null
        ? []
        : yield* tx.select({ taskKey: tasks.taskKey }).from(tasks).where(eq(tasks.id, run.taskId)).limit(1)

    return {
      workspaceId: run.workspaceId,
      teamId: run.teamId ?? row.teamId,
      runId: run.id,
      rootRunId: yield* rootRunOf(tx, run),
      repository: target,
      sourceBranch: `kitman/${task === undefined || task.taskKey === '' ? run.id : task.taskKey}/integration`,
      targetBranch: (row.id === run.repoBindingId ? run.baseBranch : null) ?? row.defaultTargetBranch,
      openedByRunId: run.id
    } satisfies RunChangeRequestTarget
  })
