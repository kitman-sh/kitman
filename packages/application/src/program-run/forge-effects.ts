import {
  CatchUp,
  changeDiscarded,
  createId,
  durableTextLimit,
  isTargetLayer,
  madeFrom,
  parallelFailuresHeader,
  releaseCommandName,
  runActorId,
  runBranch,
  type ActorType,
  type ForgeKind
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import {
  changeRequestReviews,
  changeRequests,
  repoBindings,
  runIntegrationBranches,
  runs,
  runVerifications,
  stepAttempts,
  tasks,
  teams
} from '@kitman/db'
import { inRunsBelow } from '@kitman/db/runs-below'
import { and, desc, eq, inArray, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import { ApplicationError, ApplicationNotFoundError, DeliveryGrantRequired } from '../errors'
import {
  authorizeDeliveryActIn,
  type CommandReleaseOutcome,
  type DeliveryAuthorization,
  needsShippedCommitsIn,
  settleCommandReleaseTagActIn,
  settleEnqueuedMergeIn,
  settleGrantActIn,
  type ShippedCommits
} from '../mission-delivery-grant'
import { linkBySignal, linkedTaskIds, tasksOf } from '../change-request-tasks'
import { notify, observedChangeRequest, runMilestone, type RunWriteBackMilestone } from '../notifications'
import { keptBranchChain, layerBranches, type LayerBranch } from '../kept-branches'
import type { Transaction } from '../program-journal'
import { latestReportedPipeline, type ReportedPipeline } from '../reported-pipeline'
import {
  type ProgramLease,
  type StoreContext,
  requireGranted,
  requireRunLease,
  rootRunOf,
  unsettledStatuses
} from './shared'
import { taskBranchLayers } from '../target-branch'
import { recordReleaseIn } from '../release-records'
import { announceDelivery } from '../task-delivery'
import { requireVerificationLease, verificationChecks } from './verifications'
import { repositoryProfileChecksAt, repositoryProfileChecksOn } from '../repository-profile-checks'
import { revertLandedIn } from './reverts'
import {
  inheritApproval,
  inheritOnMerge,
  isKitmanApproval,
  mergeParents,
  standingApproval,
  type InheritedApproval,
  type RevisionHistory
} from '../approved-revision'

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
  /**
   * Branches made first when missing, the deepest first, each from the one before, as a Milestone's target branch is
   * from its Project's and that from the default branch.
   */
  readonly madeFirst?: readonly { readonly branch: string; readonly from: string }[]
  /**
   * The branches whose work the source branch starts from, the deepest first, each made from the one before: the Run's
   * base branch last, which is the source branch itself or what that is made from.
   */
  readonly startsFrom?: readonly LayerBranch[]
}

/**
 * The Run's integration branch on a repository and how the Run holds its name: `recorded` as its own; `kept` when it
 * made it before Kitman recorded integration branches, as its Child Runs start from it; `taken` when another Run
 * recorded it; `free` when no Run did, though the forge may still have a branch of that name.
 */
export type IntegrationTarget = RunChangeRequestTarget & {
  readonly held: 'recorded' | 'kept' | 'taken' | 'free'
  /** The name the Run makes its own under when `sourceBranch` is another Run's. */
  readonly ownBranch: string
}

/** The open ChangeRequest Kitman records between two branches, with the Team it is in. */
export type HeldChangeRequest = {
  readonly id: string
  readonly number: string
  readonly url: string
  readonly teamId: string | null
  /** The Team's name as the Run may see it. */
  readonly team: string
  /** The Run opened it. */
  readonly openedByRun: boolean
}

export type BranchChangeRequestTarget = RunChangeRequestTarget & {
  readonly held?: HeldChangeRequest
  /** How many of the Team's ChangeRequests between the branches merged or closed, so the next one is told apart. */
  readonly settled: number
}

/** A repository a Run makes a branch on. */
export type BranchTarget = { readonly repository: ChangeRequestRepository; readonly defaultBranch: string }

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
  readonly defaultTargetBranch?: string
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

/** The ChangeRequest's place on its forge; undefined on a plain git remote, which has none. */
export const forgeRepositoryOf = (
  changeRequest: typeof changeRequests.$inferSelect
): ChangeRequestRepository | undefined => {
  const { provider } = changeRequest

  if (provider === 'generic_git') return undefined

  return {
    workspaceId: changeRequest.workspaceId,
    repoBindingId: changeRequest.repoBindingId,
    provider,
    host: changeRequest.host,
    owner: changeRequest.owner,
    name: changeRequest.repositoryName,
    providerRepositoryId: changeRequest.providerRepositoryId
  }
}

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
  /**
   * Checks the lease and `change_request`, and finds where the ChangeRequest from `source` into `target` goes on a
   * repository, the Run's own when left out, into the branch its integration branch is made from there when `target` is
   * left out, with the open one Kitman records between them.
   */
  readonly branchChangeRequestTarget: (
    lease: ProgramLease,
    request: { readonly source: string; readonly target?: string; readonly repoBindingId?: string }
  ) => Effect.Effect<BranchChangeRequestTarget, Error>
  /** Checks the lease and `create_branch`, and names a repository, the Run's own when left out, and its default branch. */
  readonly branchTarget: (lease: ProgramLease, repoBindingId?: string) => Effect.Effect<BranchTarget, Error>
  /** Records a ChangeRequest the Run opened at `target` with the Run's Task, once; `opened` when this Run opened it. */
  readonly recordChangeRequest: (
    lease: ProgramLease,
    target: RunChangeRequestTarget,
    opened: {
      readonly number: string
      readonly url: string
      readonly title: string
      /** A person opened it on the forge, not this Run; the Run's when left out. */
      readonly by?: 'run' | 'person'
    }
  ) => Effect.Effect<
    { readonly id: string; readonly number: string; readonly url: string; readonly opened: boolean },
    Error
  >
  /** Checks the lease and `capability`, and names the Run's repository (or `repoBindingId` in its Workspace) and its base branch. */
  readonly repositoryTarget: (
    lease: ProgramLease,
    capability: string,
    repoBindingId?: string
  ) => Effect.Effect<RunReleaseTarget, Error>
  /**
   * Checks the lease and `create_branch`, and validates deleting a comparison (`compare/...`) or descendant
   * (`kitman/run/<childRunId>`) branch on the given repository (or the Run's own) when no open ChangeRequest uses it.
   */
  readonly deleteBranchTarget: (
    lease: ProgramLease,
    request: { readonly branch: string; readonly repoBindingId?: string }
  ) => Effect.Effect<{ readonly repository: ChangeRequestRepository; readonly branch: string }, Error>
  /**
   * Checks the lease and `create_branch`, or `merge_change_request` for a Loop from before it, and names the Run's
   * integration branch on a repository (the Run's own when left out) and the base branch it is made from. With `base`,
   * it checks `change_request` and names the Run's own base branch, such as an epic branch, made from the repository's
   * default branch, or from its Project's target branch, which is made first. A Run that starts from its Project's
   * target branch needs no capability.
   */
  readonly integrationTarget: (
    lease: ProgramLease,
    repoBindingId?: string,
    base?: boolean
  ) => Effect.Effect<RunChangeRequestTarget | IntegrationTarget, Error>
  /**
   * Checks the lease and `change_request`, and names the repository and the branch Kitman made for this Run alone;
   * refused for a Task's or an epic's branch, and while a ChangeRequest from it is open.
   */
  readonly discardTarget: (
    lease: ProgramLease
  ) => Effect.Effect<{ readonly repository: ChangeRequestRepository; readonly branch: string }, Error>
  /** Checks the lease as `discardTarget` does, and tells the Run's Delivery Owner once why its change was dropped. */
  readonly changeDiscarded: (lease: ProgramLease, reason: string) => Effect.Effect<void, Error>
  /**
   * Checks the lease as `integrationTarget` does, and records `branch` as the Run's integration branch on the repository
   * once; gives the branch recorded, which an earlier call may have recorded first.
   */
  readonly recordIntegrationBranch: (
    lease: ProgramLease,
    made: {
      readonly repoBindingId: string
      readonly branch: string
      readonly baseBranch: string
      readonly baseRevision: string | null
    }
  ) => Effect.Effect<string, Error>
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
   * against a commit of its target branch, with no request for changes on `head` since. With `gate`, the change is a
   * person's to approve: a Run's approval is refused, and only a person's approval is carried.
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
      /** Why only a person may approve the change, which a Run's approval is refused for. */
      readonly gate?: string | undefined
    }
  ) => Effect.Effect<RecordedApproval, Error>
  /**
   * Checks the lease and `change_request`, and records Kitman's approval of a ChangeRequest's `head` in the Run's Team
   * when it is an approved revision, as `inheritApproval` does.
   */
  readonly inheritApproval: (
    lease: ProgramLease,
    request: { readonly changeRequestId: string; readonly head: string },
    history: RevisionHistory
  ) => Effect.Effect<InheritedApproval | undefined, Error>
  /**
   * Checks the lease and `merge_change_request`, and records Kitman's approval of each open ChangeRequest in the Run's
   * Team whose head is the revision `changeRequestId` merged as, when that is an approved revision, as `inheritOnMerge`
   * does.
   */
  readonly inheritOnMerge: (
    lease: ProgramLease,
    changeRequestId: string,
    history: RevisionHistory
  ) => Effect.Effect<readonly InheritedApproval[], Error>
  /**
   * Checks the lease and `merge_change_request`, and records the standing approval of a ChangeRequest's head `from`
   * again for `to`, the head the forge rebased it to as it merged it, by the same reviewer, naming the one it carries.
   * The merge proved `to` is the commits of `from` replayed on the target, changing each file as they did.
   */
  readonly carryRebased: (
    lease: ProgramLease,
    request: { readonly changeRequestId: string; readonly from: string; readonly to: string }
  ) => Effect.Effect<void, Error>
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
  /** Checks a verification's lease and gives the repository it verifies as a forge target; none on a plain git remote. */
  readonly verifiedRepository: (lease: ProgramLease) => Effect.Effect<ChangeRequestRepository | undefined, Error>
  /**
   * The names of a repository's checks a ChangeRequest into `branch` goes by, as its Repository Profile at `head` gives
   * them. While no Runner has read it there, or `head` is not known, they are those last read on the branch, and
   * `unread` says the first.
   */
  readonly targetProfile: (on: ProfileBranch & { readonly head?: string }) => Effect.Effect<TargetProfile, Error>
  /**
   * Checks the lease and `verify`, and reads the Run's completed `verify` Step `step` on `repoBindingId` as a pipeline
   * at the commit it checked: one job per check, with the end of its output. Refused unless its checks came from the
   * Repository Profile of `branch`.
   */
  readonly verifiedPipeline: (
    lease: ProgramLease,
    request: { readonly step: string } & ProfileBranch
  ) => Effect.Effect<{ readonly head: string; readonly result: ReportedPipeline }, Error>
  /**
   * Checks the lease and `merge_change_request`, and records that the Run merged a ChangeRequest as `revision`, so the
   * Tasks it delivers move on now rather than once the forge's own report of the merge arrives.
   */
  readonly recordMerged: (
    lease: ProgramLease,
    changeRequestId: string,
    revision: string,
    /** The revision's parents, and the ChangeRequest's head, where the forge said. */
    commit?: { readonly parents: readonly string[]; readonly head: string }
  ) => Effect.Effect<void, Error>
  /**
   * Checks the lease and `merge_change_request`, and that a merge in a Mission needs no delivery grant, was approved by
   * a person, or has a live grant and brings that Mission's work alone, whose act it records as started. Fails with
   * `DeliveryGrantRequired` otherwise.
   */
  readonly authorizeMerge: (
    lease: ProgramLease,
    merge: { readonly step: string; readonly changeRequestId: string; readonly head?: string | undefined }
  ) => Effect.Effect<DeliveryAuthorization, Error>
  /** Checks the lease and `publish_release`, and says whether a live grant allows the tag once its commits are known. */
  readonly tagNeedsCommits: (lease: ProgramLease, tag: ReleaseTag) => Effect.Effect<boolean, Error>
  /**
   * Checks the lease and `publish_release`, and that a tag in a Mission needs no delivery grant, was approved by a
   * person, or has a live grant and ships that Mission's work alone, whose act it records as started. Fails with
   * `DeliveryGrantRequired` otherwise; `ships` is what the tag would ship, read where it needs a grant.
   */
  readonly authorizeTag: (
    lease: ProgramLease,
    tag: ReleaseTag & { readonly ships?: Omit<ShippedCommits, 'branches'> | undefined }
  ) => Effect.Effect<DeliveryAuthorization, Error>
  /** Records how a tag a delivery grant allowed ended, whoever holds the Run's lease by then. */
  readonly settleTag: (settled: {
    readonly runId: string
    readonly stepKey: string
    readonly outcome: 'tagged' | 'failed' | 'refused'
    readonly revision?: string | undefined
    readonly detail?: string | undefined
  }) => Effect.Effect<void, Error>
  /**
   * Checks the lease and `publish_release`, and confirms `(runId, stepKey)` is a `release` command verification
   * targeting `(tag, revision)` so callers cannot dodge revocation or settle another step's `act: 'tag'` row.
   */
  readonly requireCommandReleaseStep: (
    lease: ProgramLease,
    step: { readonly stepKey: string; readonly tag: string; readonly revision: string }
  ) => Effect.Effect<void, Error>
  /** Settles a `commands.release` tag act and revokes the authorizing grant on integrity violations. */
  readonly settleCommandReleaseTagAct: (settled: {
    readonly runId: string
    readonly stepKey: string
    readonly outcome: CommandReleaseOutcome
  }) => Effect.Effect<{ readonly settled: boolean; readonly revoked: boolean }, Error>
  /** Records how a merge a delivery grant allowed ended, whoever holds the Run's lease by then. */
  readonly settleMerge: (settled: {
    readonly runId: string
    readonly stepKey: string
    readonly outcome: 'merged' | 'enqueued' | 'failed' | 'refused'
    readonly revision?: string | undefined
    readonly detail?: string | undefined
  }) => Effect.Effect<void, Error>
  /** Records whether a ChangeRequest is in its forge's merge queue, by which the Conductor landing it is claimed. */
  readonly recordMergeQueued: (entry: {
    readonly workspaceId: string
    readonly changeRequestId: string
    readonly queued: boolean
  }) => Effect.Effect<void, Error>
  /**
   * Checks the lease and `publish_release`, and records the Release the Run tagged on its repository, cut from its base
   * branch or the branch it names, once per tag, and gives the record's id.
   */
  readonly recordReleased: (
    lease: ProgramLease,
    release: {
      readonly tag: string
      readonly revision: string
      /** Absent for a tag the forge has no release of. */
      readonly url?: string
      readonly title: string
      readonly notes: string
      readonly prerelease: boolean
      readonly previousTag?: string | null
      /** The branch it was cut on, as the branch a Release landed on; the Run's base branch when left out. */
      readonly branch?: string
      readonly squashed?: boolean
      /**
       * False when the tag was already on the repository: this Run did not publish it, though an earlier one may have, so
       * it is recorded as adopted and an existing forge webhook Release stands.
       */
      readonly takeOver?: boolean
    }
  ) => Effect.Effect<string | undefined, Error>
  /** Checks the lease and `write_back`, and gives the Run's Task the Run's milestone. */
  readonly recordWriteBack: (
    lease: ProgramLease,
    milestone: RunWriteBackMilestone | undefined
  ) => Effect.Effect<void, Error>
}

export type ReleaseTag = {
  readonly step: string
  readonly tag: string
  readonly revision?: string | undefined
  /** The branch it is cut on; the Run's base branch when left out. */
  readonly branch?: string | undefined
}

export type ProfileBranch = { readonly repoBindingId: string; readonly branch: string }

export type TargetProfile = {
  /** The pipeline checks, which a Runner runs where the forge runs none. */
  readonly pipeline: readonly string[]
  readonly readsTarget: readonly string[]
  readonly unread: boolean
}

export type PassedReview = { readonly review: string; readonly notRun?: readonly string[] }

export type OwnChangeRequest = {
  readonly id: string
  readonly number: string
  readonly url: string
  readonly title: string
  readonly sourceBranch: string
}

/** Gives a refusal as a result, so its transaction commits the record of it before the caller fails with it. */
const refusalKept = <A>(authorized: Effect.Effect<A, Error>) =>
  authorized.pipe(
    Effect.map(allowed => Result.succeed(allowed)),
    Effect.catchIf(
      error => error instanceof DeliveryGrantRequired,
      refused => Effect.succeed(Result.fail(refused))
    )
  )

/** The tag as an act to authorize, and the branches work it ships may have been merged into. */
const tagActIn = (tx: Transaction, lease: ProgramLease, { step, tag, revision, branch }: ReleaseTag) =>
  Effect.gen(function* () {
    const run = yield* requireGranted(tx, lease, 'publish_release')
    const { row } = yield* runRepository(tx, run)
    const { defaultTargetBranch } = row

    return {
      request: { run, act: 'tag', stepKey: step, repoBindingId: row.id, tag, revision } as const,
      branches: [branch, run.baseBranch, defaultTargetBranch].filter(name => name !== undefined && name !== null)
    }
  })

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

        const repository = forgeRepositoryOf(changeRequest)

        if (repository === undefined)
          return yield* new ApplicationError('step_refused', 'A plain git remote has no ChangeRequest comments')

        return {
          workspaceId: run.workspaceId,
          teamId: changeRequest.teamId,
          runId: run.id,
          rootRunId: yield* rootRunOf(tx, run),
          repository,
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
            summary: request.summary,
            gate: request.gate
          })

        if (request.gate !== undefined) return { approved: false, reason: request.gate } as const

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
          reviewer.role === 'review'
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
  inheritApproval: (lease, request, history) =>
    Effect.gen(function* () {
      const run = yield* db.transaction(tx => requireGranted(tx, lease, 'change_request'))

      const [changeRequest] = yield* db
        .select({ id: changeRequests.id })
        .from(changeRequests)
        .where(
          and(
            eq(changeRequests.id, request.changeRequestId),
            eq(changeRequests.workspaceId, run.workspaceId),
            run.teamId === null ? isNull(changeRequests.teamId) : eq(changeRequests.teamId, run.teamId)
          )
        )
        .limit(1)

      if (changeRequest === undefined) return undefined

      return yield* inheritApproval(
        db,
        { workspaceId: run.workspaceId, changeRequestId: changeRequest.id, head: request.head },
        history
      )
    }),
  inheritOnMerge: (lease, changeRequestId, history) =>
    Effect.gen(function* () {
      const run = yield* db.transaction(tx => requireGranted(tx, lease, 'merge_change_request'))

      return yield* inheritOnMerge(db, { workspaceId: run.workspaceId, changeRequestId, teamId: run.teamId }, history)
    }),
  carryRebased: (lease, request) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, 'merge_change_request')
        const from = request.from.toLowerCase()
        const to = request.to.toLowerCase()

        if (from === to) return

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

        if (changeRequest === undefined) return
        const approval = yield* approvalAt(tx, changeRequest, from)

        if ('refused' in approval) return
        const now = yield* currentDate

        yield* tx
          .insert(changeRequestReviews)
          .values({
            id: `rebased:${changeRequest.id}:${to}`,
            workspaceId: changeRequest.workspaceId,
            teamId: changeRequest.teamId,
            changeRequestId: changeRequest.id,
            reviewerActorType: approval.carried.reviewerActorType,
            reviewerActorId: approval.carried.reviewerActorId,
            outcome: 'approved',
            headCommitSha: to,
            summary: `Carries approval ${approval.carried.id} of ${from}, which the forge rebased onto its target as ${to} to merge it.`,
            providerActionRefsJson: [],
            createdAt: now,
            updatedAt: now
          })
          .onConflictDoNothing()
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
  verifiedRepository: lease =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { repoBindingId } = yield* requireVerificationLease(tx, lease)
        const [row] = yield* tx.select().from(repoBindings).where(eq(repoBindings.id, repoBindingId)).limit(1)

        return row === undefined ? undefined : forgeTarget(row)
      })
    ),
  targetProfile: ({ head, ...on }) =>
    Effect.gen(function* () {
      const atHead = head === undefined ? undefined : yield* repositoryProfileChecksAt(db, { ...on, revision: head })
      const checks = atHead ?? (yield* repositoryProfileChecksOn(db, on))

      return {
        pipeline: checks.filter(check => check.pipeline === true).map(check => check.name),
        readsTarget: checks.filter(check => check.readsTarget === true).map(check => check.name),
        unread: head !== undefined && atHead === undefined
      }
    }),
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
          verification.versionsJson !== null ||
          verification.compareJson !== null ||
          verification.surfacesJson !== null ||
          verification.profileChangeJson !== null ||
          verification.releaseBuildJson !== null ||
          verification.trainJson !== null ||
          verification.commandJson !== null ||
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

        if (verification.profileBranch !== request.branch)
          return yield* new ApplicationError(
            'step_refused',
            `The verify Step "${request.step}" took its checks from ${verification.profileBranch ?? 'no known branch'}, not from the ChangeRequest's target branch ${request.branch}`
          )

        // The pipeline of the Repository Profile it ran with.
        const pipeline = (verification.profileChecksJson ?? []).filter(check => check.pipeline === true)

        const ranPipeline =
          pipeline.length > 0 &&
          verification.checksJson.length === pipeline.length &&
          pipeline.every(declared =>
            verification.checksJson.some(
              check =>
                check.suggested !== true &&
                check.name === declared.name &&
                check.command === declared.command &&
                check.workingDirectory === declared.workingDirectory
            )
          )

        if (!ranPipeline)
          return yield* new ApplicationError(
            'step_refused',
            `The verify Step "${request.step}" did not run exactly the repository's pipeline checks`
          )

        const checks = yield* verificationChecks(tx, verification, verification.treeFingerprint, undefined, {
          includeTests: 'none'
        })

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
  repositoryTarget: (lease, capability, repoBindingId) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, capability)
        const repository = yield* runRepository(tx, run, repoBindingId ?? run.repoBindingId)

        return {
          workspaceId: run.workspaceId,
          teamId: run.teamId ?? repository.row.teamId,
          runId: run.id,
          rootRunId: yield* rootRunOf(tx, run),
          repository: repository.target,
          baseBranch: run.baseBranch ?? repository.row.defaultTargetBranch,
          defaultTargetBranch: repository.row.defaultTargetBranch
        }
      })
    ),
  deleteBranchTarget: (lease, request) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, 'create_branch')
        const { row, target } = yield* runRepository(tx, run, request.repoBindingId ?? run.repoBindingId)
        const branch = request.branch.trim()

        if (
          branch === '' ||
          branch.includes('..') ||
          branch.startsWith('/') ||
          branch.endsWith('/') ||
          /\s/u.test(branch)
        )
          return yield* new ApplicationError('step_refused', `Refusing to delete unsafe branch "${request.branch}"`)

        const isCompareBranch =
          /^compare\/(?![.]+(?:\/|$))[a-zA-Z0-9._-]+\/(?![.]+(?:\/|$))[a-zA-Z0-9._-]+\/(current|vm)$/u.test(branch)

        if (!isCompareBranch) {
          const match = /^kitman\/run\/([^/\s]+)$/u.exec(branch)

          if (match === null || match[1] === undefined)
            return yield* new ApplicationError(
              'step_refused',
              `Only compare/<comparison>/<task>/<current|vm> or descendant kitman/run/ branches may be deleted (got "${branch}")`
            )

          const targetRunId = match[1]

          const [descendant] = yield* tx
            .select({ id: runs.id })
            .from(runs)
            .where(
              and(eq(runs.id, targetRunId), eq(runs.workspaceId, run.workspaceId), inRunsBelow([run.id], undefined))
            )
            .limit(1)

          if (descendant === undefined)
            return yield* new ApplicationError(
              'step_refused',
              `Branch "${branch}" does not belong to a descendant Run of ${run.id}`
            )
        }

        const [activeRun] = yield* tx
          .select({ id: runs.id })
          .from(runs)
          .where(
            and(
              eq(runs.workspaceId, run.workspaceId),
              eq(runs.repoBindingId, row.id),
              inArray(runs.status, [...unsettledStatuses]),
              or(eq(runs.branch, branch), eq(runs.baseBranch, branch))
            )
          )
          .limit(1)

        if (activeRun !== undefined)
          return yield* new ApplicationError(
            'step_refused',
            `Run ${activeRun.id} is still active on ${branch}, so its branch stays`
          )

        const [open] = yield* tx
          .select({ number: changeRequests.externalId })
          .from(changeRequests)
          .where(
            and(
              eq(changeRequests.repoBindingId, row.id),
              eq(changeRequests.sourceBranch, branch),
              inArray(changeRequests.status, ['draft', 'open'])
            )
          )
          .limit(1)

        if (open !== undefined)
          return yield* new ApplicationError(
            'step_refused',
            `ChangeRequest ${open.number} is open from ${branch}, so its branch stays`
          )

        return { repository: target, branch }
      })
    ),
  discardTarget: lease =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, 'change_request')
        const { row, target } = yield* runRepository(tx, run)

        if (run.branch === null || run.branch !== runBranch(run.id))
          return yield* new ApplicationError('step_refused', 'The Run has no branch of its own to delete')

        const [open] = yield* tx
          .select({ number: changeRequests.externalId })
          .from(changeRequests)
          .where(
            and(
              eq(changeRequests.repoBindingId, row.id),
              eq(changeRequests.sourceBranch, run.branch),
              inArray(changeRequests.status, ['draft', 'open'])
            )
          )
          .limit(1)

        if (open !== undefined)
          return yield* new ApplicationError(
            'step_refused',
            `ChangeRequest ${open.number} is open from ${run.branch}, so its branch stays`
          )

        return { repository: target, branch: run.branch }
      })
    ),
  changeDiscarded: (lease, reason) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, 'change_request')

        yield* noticed(notify(tx, { run, kind: 'run_finished', cause: changeDiscarded, reason }))
      })
    ),
  integrationTarget: (lease, repoBindingId, base) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        if (base === true) {
          const { run } = yield* requireRunLease(tx, lease)

          return yield* baseTargetIn(
            tx,
            isTargetLayer(run.baseBranchLayer) || toldTargetBranch(run.inputJson)
              ? run
              : yield* requireGranted(tx, lease, 'change_request')
          )
        }

        const run = yield* requireIntegrating(tx, lease)
        const target = yield* integrationTargetIn(tx, run, repoBindingId ?? run.repoBindingId)

        return { ...target, ...(yield* integrationHeld(tx, run, target)) } satisfies IntegrationTarget
      })
    ),
  recordIntegrationBranch: (lease, made) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireIntegrating(tx, lease)
        const now = yield* currentDate

        yield* tx
          .insert(runIntegrationBranches)
          .values({
            id: createId(),
            workspaceId: run.workspaceId,
            runId: run.id,
            ...made,
            createdAt: now,
            updatedAt: now
          })
          .onConflictDoNothing({ target: [runIntegrationBranches.runId, runIntegrationBranches.repoBindingId] })

        const recorded = yield* recordedIntegrationBranch(tx, run.id, made.repoBindingId)

        return recorded ?? made.branch
      })
    ),
  branchTarget: (lease, repoBindingId) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, 'create_branch')
        const { row, target } = yield* runRepository(tx, run, repoBindingId ?? run.repoBindingId)

        return { repository: target, defaultBranch: row.defaultTargetBranch }
      })
    ),
  branchChangeRequestTarget: (lease, request) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, 'change_request')
        const { row, target: repository } = yield* runRepository(tx, run, request.repoBindingId ?? run.repoBindingId)

        const targetBranch = request.target ?? runBaseOn(run, row)

        if (request.source === targetBranch)
          return yield* new ApplicationError(
            'step_refused',
            `A ChangeRequest cannot merge "${targetBranch}" into itself`
          )

        const [held] = yield* tx
          .select({
            id: changeRequests.id,
            number: changeRequests.externalId,
            url: changeRequests.url,
            teamId: changeRequests.teamId,
            createdByActorId: changeRequests.createdByActorId,
            teamName: teams.name,
            visibility: teams.visibility
          })
          .from(changeRequests)
          .leftJoin(teams, eq(teams.id, changeRequests.teamId))
          .where(
            and(
              eq(changeRequests.repoBindingId, row.id),
              eq(changeRequests.sourceBranch, request.source),
              eq(changeRequests.targetBranch, targetBranch),
              eq(changeRequests.status, 'open')
            )
          )
          .orderBy(desc(changeRequests.createdAt))
          .limit(1)

        const teamId = run.teamId ?? row.teamId

        const [settled] = yield* tx
          .select({ count: sql<number>`count(*)`.mapWith(Number) })
          .from(changeRequests)
          .where(
            and(
              eq(changeRequests.repoBindingId, row.id),
              eq(changeRequests.sourceBranch, request.source),
              eq(changeRequests.targetBranch, targetBranch),
              inArray(changeRequests.status, ['merged', 'closed']),
              teamId === null ? isNull(changeRequests.teamId) : eq(changeRequests.teamId, teamId)
            )
          )

        return {
          workspaceId: run.workspaceId,
          teamId,
          runId: run.id,
          rootRunId: yield* rootRunOf(tx, run),
          repository,
          sourceBranch: request.source,
          targetBranch,
          openedByRunId: run.id,
          settled: settled?.count ?? 0,
          ...(held === undefined
            ? undefined
            : {
                held: {
                  id: held.id,
                  number: held.number,
                  url: held.url,
                  teamId: held.teamId,
                  team:
                    held.teamName === null
                      ? 'no Team'
                      : held.teamId !== teamId && held.visibility !== 'workspace'
                        ? 'a private Team'
                        : held.teamName,
                  openedByRun: held.createdByActorId === runActorId(run.id)
                }
              })
        } satisfies BranchChangeRequestTarget
      })
    ),
  recordChangeRequest: (lease, target, opened) =>
    db
      .transaction(tx =>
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
              mergedAfter: now,
              lastObservedAt: now,
              ...(opened.by === 'person'
                ? { createdByActorType: 'human' as const, createdByActorId: `provider:${repository.provider}` }
                : { createdByActorType: 'agent' as const, createdByActorId: `run:${run.id}` }),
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
                ...(opened.by === 'person'
                  ? undefined
                  : {
                      createdByActorType: sql`CASE WHEN ${changeRequests.createdByActorId} LIKE 'run:%' THEN ${changeRequests.createdByActorType} ELSE 'agent' END`,
                      createdByActorId: sql`CASE WHEN ${changeRequests.createdByActorId} LIKE 'run:%' THEN ${changeRequests.createdByActorId} ELSE ${`run:${run.id}`} END`
                    })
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

          return {
            id: recorded.id,
            number: opened.number,
            url: opened.url,
            opened: recorded.createdByActorId === runActorId(run.id)
          }
        })
      )
      .pipe(noticed),
  recordMerged: (lease, changeRequestId, revision, commit) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          const run = yield* requireGranted(tx, lease, 'merge_change_request')

          yield* recordMergeIn(tx, {
            workspaceId: run.workspaceId,
            changeRequestId,
            observationId: `run:${run.id}:merged`,
            revision,
            ...(commit === undefined ? undefined : { commit })
          })
          yield* settleEnqueuedMergeIn(tx, { runId: run.id, changeRequestId, revision })
        })
      )
      .pipe(noticed),
  authorizeMerge: (lease, { step, changeRequestId, head }) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          const run = yield* requireGranted(tx, lease, 'merge_change_request')

          const [found] = yield* tx
            .select({ changeRequest: changeRequests, defaultBranch: repoBindings.defaultTargetBranch })
            .from(changeRequests)
            .innerJoin(repoBindings, eq(repoBindings.id, changeRequests.repoBindingId))
            .where(and(eq(changeRequests.id, changeRequestId), eq(changeRequests.workspaceId, run.workspaceId)))
            .limit(1)

          if (found === undefined) return yield* new ApplicationNotFoundError('ChangeRequest not found')
          const { changeRequest, defaultBranch } = found

          return yield* authorizeDeliveryActIn(tx, {
            run,
            act: 'merge',
            stepKey: step,
            changeRequestId,
            head,
            repoBindingId: changeRequest.repoBindingId,
            sourceBranch: changeRequest.sourceBranch,
            targetBranch: changeRequest.targetBranch,
            defaultBranch
          }).pipe(refusalKept)
        })
      )
      .pipe(Effect.flatMap(Effect.fromResult)),
  settleMerge: settled => db.transaction(tx => settleGrantActIn(tx, { act: 'merge', ...settled })),
  recordMergeQueued: ({ workspaceId, changeRequestId, queued }) =>
    Effect.gen(function* () {
      yield* db
        .update(changeRequests)
        .set({ mergeQueuedAt: queued ? yield* currentDate : null })
        .where(
          and(
            eq(changeRequests.id, changeRequestId),
            eq(changeRequests.workspaceId, workspaceId),
            queued ? isNull(changeRequests.mergeQueuedAt) : isNotNull(changeRequests.mergeQueuedAt)
          )
        )
    }),
  tagNeedsCommits: (lease, tag) =>
    db.transaction(tx => Effect.flatMap(tagActIn(tx, lease, tag), ({ request }) => needsShippedCommitsIn(tx, request))),
  authorizeTag: (lease, { ships, ...tag }) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          const { request, branches } = yield* tagActIn(tx, lease, tag)

          return yield* authorizeDeliveryActIn(tx, {
            ...request,
            ...(ships === undefined ? undefined : { ships: { ...ships, branches } })
          }).pipe(refusalKept)
        })
      )
      .pipe(Effect.flatMap(Effect.fromResult)),
  settleTag: settled => db.transaction(tx => settleGrantActIn(tx, { act: 'tag', ...settled })),
  requireCommandReleaseStep: (lease, { stepKey, tag, revision }) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, 'publish_release')

        const [verification] = yield* tx
          .select({ commandJson: runVerifications.commandJson })
          .from(runVerifications)
          .where(and(eq(runVerifications.runId, run.id), eq(runVerifications.step, stepKey)))
          .limit(1)

        const release =
          verification?.commandJson?.run === releaseCommandName ? verification.commandJson.release : undefined

        if (release === undefined || release.tag !== tag || release.revision.toLowerCase() !== revision.toLowerCase())
          return yield* new ApplicationError(
            'step_refused',
            `Step "${stepKey}" is not a "${releaseCommandName}" verification for tag "${tag}" at ${revision}`
          )
      })
    ),
  settleCommandReleaseTagAct: settled => db.transaction(tx => settleCommandReleaseTagActIn(tx, settled)),
  recordReleased: (lease, release) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          const run = yield* requireGranted(tx, lease, 'publish_release')
          const { row } = yield* runRepository(tx, run)

          const recorded = yield* recordReleaseIn(tx, {
            workspaceId: run.workspaceId,
            teamId: run.teamId ?? row.teamId,
            repoBindingId: row.id,
            tag: release.tag,
            revision: release.revision,
            branch: release.branch ?? run.baseBranch ?? row.defaultTargetBranch,
            squashed: release.squashed === true,
            previousTag: release.previousTag,
            prerelease: release.prerelease,
            title: release.title,
            notes: release.notes,
            url: release.url,
            runId: run.id,
            ...(release.takeOver === undefined ? undefined : { takeOver: release.takeOver }),
            publishedAt: yield* currentDate
          })

          return recorded?.id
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
 * Records a ChangeRequest as merged, as `revision` where known, and applies that to the Tasks it delivers, unless it is
 * merged already: whichever of a Run's merge and the forge's report of it comes first applies it, once. The first
 * revision known stands.
 */
export const recordMergeIn = (
  tx: Transaction,
  merge: {
    readonly workspaceId: string
    readonly changeRequestId: string
    readonly observationId: string
    readonly revision?: string
    /** The merge revision's parents, and the head that merged, where read. */
    readonly commit?: { readonly parents: readonly string[]; readonly head: string }
  }
) =>
  Effect.gen(function* () {
    const now = yield* currentDate

    const [before] = yield* tx
      .select()
      .from(changeRequests)
      .where(and(eq(changeRequests.id, merge.changeRequestId), eq(changeRequests.workspaceId, merge.workspaceId)))
      .for('update')

    if (before === undefined) return
    const mergeRevision = before.mergeRevision ?? merge.revision ?? null

    // Parents are only of the revision that stands.
    const parents =
      merge.revision?.toLowerCase() === mergeRevision?.toLowerCase()
        ? mergeParents(merge.commit?.parents, merge.commit?.head)
        : undefined

    const merged = before.mergedOnto === null && parents !== undefined ? parents : {}

    if (before.status === 'merged') {
      if ((before.mergeRevision === null && mergeRevision !== null) || Object.keys(merged).length > 0)
        yield* tx
          .update(changeRequests)
          .set({ mergeRevision, ...merged, updatedAt: now })
          .where(eq(changeRequests.id, before.id))

      if (before.mergeRevision === null && mergeRevision !== null) yield* revertLandedIn(tx, before)

      yield* announceDelivery(tx, before, { ...before, mergeRevision })

      return
    }

    const [after] = yield* tx
      .update(changeRequests)
      .set({
        status: 'merged',
        mergeRevision,
        ...merged,
        lastObservedAt: now,
        updatedAt: now
      })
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
    yield* announceDelivery(tx, before, after)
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

export const decodeCatchUp = Schema.decodeUnknownOption(CatchUp)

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
  request: {
    readonly step: string
    readonly sync: string
    readonly head: string
    readonly summary: string
    readonly gate?: string | undefined
  }
) =>
  Effect.gen(function* () {
    const refused = (reason: string) => ({ approved: false, reason }) as const
    const synced = yield* approvedSync(tx, run, changeRequest, request.sync)

    if ('refused' in synced) return refused(synced.refused)
    const { catchUp, carried } = synced

    if (request.gate !== undefined && carried.reviewerActorType !== 'human') return refused(request.gate)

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

    if (child === undefined || child.role !== 'review' || child.status !== 'completed')
      return { refused: `No completed review-role Child Run answers ${deferredName}` }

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

/** The Runs of the review role in a ChangeRequest's Team and on its repository. */
const reviewsOf = (changeRequest: typeof changeRequests.$inferSelect) => [
  eq(runs.workspaceId, changeRequest.workspaceId),
  changeRequest.teamId === null ? isNull(runs.teamId) : eq(runs.teamId, changeRequest.teamId),
  changeRequest.repoBindingId === null ? sql`false` : eq(runs.repoBindingId, changeRequest.repoBindingId),
  eq(runs.role, 'review')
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

export const fullRevision = /^[0-9a-f]{40,64}$/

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
 * The review-role Run whose Fix here Build called `review`, when it read `head` of the ChangeRequest: a Child Run of
 * it given the head it `reviewed`. It is still running, so only that Build says which head it read.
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

    if (build === undefined || build.parentRunId === null) return undefined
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

/** A repository as its forge names it; none for a plain git remote. */
export const forgeTarget = (row: typeof repoBindings.$inferSelect): ChangeRequestRepository | undefined => {
  const { provider } = row

  return provider === 'generic_git'
    ? undefined
    : {
        workspaceId: row.workspaceId,
        repoBindingId: row.id,
        provider,
        host: row.host,
        owner: row.owner,
        name: row.name,
        // The path names the repository on both hosts; a ChangeRequest is recorded under the id opening it reads.
        providerRepositoryId: `${row.owner}/${row.name}`
      }
}

/** The Run's repository, as a forge target. */
export const runRepository = (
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
    const target = forgeTarget(row)

    if (target === undefined)
      return yield* new ApplicationError('step_refused', 'A plain git remote has no ChangeRequests')

    return { row, target }
  })

/** Whether admission had the Run's base branch made and brought up to date before its first Step. */
const toldTargetBranch = (input: JsonValue | null) =>
  RuntimeType.isJsonObject(input) && RuntimeType.isString(input.targetBranch)

/** The epic Task a sub-task's Run delivers through, as admission gave it. */
const epicTaskOf = (input: JsonValue | null) =>
  RuntimeType.isJsonObject(input) && RuntimeType.isJsonObject(input.epic) && RuntimeType.isString(input.epic.taskId)
    ? input.epic.taskId
    : undefined

/** The Run's base branch on its own repository and the branches beneath it, the deepest first; none for the default. */
const baseBranchChain = (tx: Transaction, run: typeof runs.$inferSelect, row: typeof repoBindings.$inferSelect) =>
  Effect.gen(function* () {
    const { baseBranch: branch, baseBranchLayer: layer } = run

    if (branch === null || branch === row.defaultTargetBranch) return []

    const named = layer === 'epic' || isTargetLayer(layer) ? [] : yield* keptBranchChain(tx, row, branch)

    if (named.length > 0) return named

    const epicTaskId = layer === 'epic' ? epicTaskOf(run.inputJson) : undefined
    const layersOf = epicTaskId ?? run.taskId
    const layers = layersOf === null ? {} : yield* taskBranchLayers(tx, run.workspaceId, layersOf)
    const { from, first } = madeFrom(layers, row.defaultTargetBranch, isTargetLayer(layer) ? layer : undefined)
    const itself = first.findIndex(made => made.branch === branch)
    // Only the layers beneath the base branch are made before it.
    const beneath = layerBranches(layers, itself === -1 ? first : first.slice(0, itself))

    return [
      ...beneath,
      {
        branch,
        from: first[itself]?.from ?? (from === branch ? row.defaultTargetBranch : from),
        ...(epicTaskId === undefined ? undefined : { epicTaskId }),
        kept:
          layer === 'epic' ||
          (isTargetLayer(layer) && layer !== 'task') ||
          layerBranches(layers, first).some(made => made.branch === branch && made.kept)
      } satisfies LayerBranch
    ]
  })

/**
 * The Run's base branch: a target branch made from the next layer's, a Milestone's from its Project's and that from the
 * default branch, or an epic's made from its epic Task's target branch; refused when it is the default branch.
 */
export const baseTargetIn = (tx: Transaction, run: typeof runs.$inferSelect) =>
  Effect.gen(function* () {
    const { row, target } = yield* runRepository(tx, run)

    if (run.baseBranch === null || run.baseBranch === row.defaultTargetBranch)
      return yield* new ApplicationError(
        'step_refused',
        'The Run starts from the default branch, which is there already'
      )

    const chain = yield* baseBranchChain(tx, run, row)
    const madeFirst = chain.slice(0, -1).map(({ branch, from }) => ({ branch, from }))

    return {
      workspaceId: run.workspaceId,
      teamId: run.teamId ?? row.teamId,
      runId: run.id,
      rootRunId: yield* rootRunOf(tx, run),
      repository: target,
      sourceBranch: run.baseBranch,
      targetBranch: chain.at(-1)?.from ?? row.defaultTargetBranch,
      ...(madeFirst.length === 0 ? undefined : { madeFirst }),
      startsFrom: chain,
      openedByRunId: run.id
    } satisfies RunChangeRequestTarget
  })

/**
 * The Tasks of the ChangeRequests the Run's Child Runs merged into `delivery`'s source branch, as Plan's tickets into its
 * integration branch, and of a merged ChangeRequest whose change an `applyChange` Step of the Run applied, as a backport
 * does: `delivery` takes their change on to its target, where it lands.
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

    const applied = yield* tx
      .select({ id: changeRequests.id })
      .from(changeRequests)
      .where(
        and(
          eq(changeRequests.repoBindingId, delivery.repoBindingId),
          eq(changeRequests.status, 'merged'),
          inArray(
            changeRequests.mergeRevision,
            tx
              .select({ revision: sql<string>`${stepAttempts.launchJson} -> 'applyChange' ->> 'revision'` })
              .from(stepAttempts)
              .where(
                and(
                  eq(stepAttempts.runId, runId),
                  sql`${stepAttempts.launchJson} -> 'applyChange' IS NOT NULL`,
                  sql`COALESCE((${stepAttempts.launchJson} -> 'applyChange' ->> 'revert')::boolean, false) = false`
                )
              )
          )
        )
      )

    const delivered = [...carried, ...applied]

    const of = yield* linkedTaskIds(
      tx,
      delivered.map(changeRequest => changeRequest.id)
    )

    return [...new Set(delivered.flatMap(changeRequest => of(changeRequest.id)))]
  })

/** The Run's base branch on its own repository, or on any when it is a Task's, Milestone's or Project's; else the default. */
const runBaseOn = (run: typeof runs.$inferSelect, row: typeof repoBindings.$inferSelect) =>
  row.id === run.repoBindingId || isTargetLayer(run.baseBranchLayer)
    ? (run.baseBranch ?? row.defaultTargetBranch)
    : row.defaultTargetBranch

/** A Run making or delivering its integration branch holds `create_branch`, or `merge_change_request` from before it. */
const requireIntegrating = (tx: Transaction, lease: ProgramLease) =>
  requireGranted(tx, lease, 'create_branch').pipe(
    Effect.catchIf(
      error => error instanceof ApplicationError && error.code === 'capability_denied',
      () => requireGranted(tx, lease, 'merge_change_request')
    )
  )

const recordedIntegrationBranch = (tx: Transaction, runId: string, repoBindingId: string) =>
  Effect.map(
    tx
      .select({ branch: runIntegrationBranches.branch })
      .from(runIntegrationBranches)
      .where(and(eq(runIntegrationBranches.runId, runId), eq(runIntegrationBranches.repoBindingId, repoBindingId)))
      .limit(1),
    ([row]) => row?.branch
  )

/** How the Run holds its integration branch's name on the target's repository, as `IntegrationTarget` says. */
const integrationHeld = (tx: Transaction, run: typeof runs.$inferSelect, target: RunChangeRequestTarget) =>
  Effect.gen(function* () {
    const repoBindingId = target.repository.repoBindingId
    const branch = target.sourceBranch
    const ownBranch = `${integrationBranchName(run, yield* taskKeyOf(tx, run))}-${run.id}`

    if ((yield* recordedIntegrationBranch(tx, run.id, repoBindingId)) === branch)
      return { held: 'recorded' as const, ownBranch }

    const [other] = yield* tx
      .select({ id: runIntegrationBranches.id })
      .from(runIntegrationBranches)
      .where(
        and(
          eq(runIntegrationBranches.repoBindingId, repoBindingId),
          eq(runIntegrationBranches.branch, branch),
          ne(runIntegrationBranches.runId, run.id)
        )
      )
      .limit(1)

    if (other !== undefined) return { held: 'taken' as const, ownBranch }

    const [below] = yield* tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(inRunsBelow([run.id], undefined), eq(runs.repoBindingId, repoBindingId), eq(runs.baseBranch, branch)))
      .limit(1)

    return { held: below === undefined ? ('free' as const) : ('kept' as const), ownBranch }
  })

/** The integration branch a Run is named for: its Task's, else its own. */
const integrationBranchName = (run: typeof runs.$inferSelect, taskKey: string | undefined) =>
  `kitman/${taskKey ?? run.id}/integration`

const taskKeyOf = (tx: Transaction, run: typeof runs.$inferSelect) =>
  run.taskId === null
    ? Effect.undefined
    : Effect.map(tx.select({ taskKey: tasks.taskKey }).from(tasks).where(eq(tasks.id, run.taskId)).limit(1), ([task]) =>
        task === undefined || task.taskKey === '' ? undefined : task.taskKey
      )

/**
 * The Run's integration branch on a repository, made from the Run's base branch on its own repository, and on another
 * from its target branch when the Run starts from one, made first from the layers beneath it and that repository's
 * default branch.
 */
export const integrationTargetIn = (tx: Transaction, run: typeof runs.$inferSelect, repoBindingId: string | null) =>
  Effect.gen(function* () {
    const { row, target } = yield* runRepository(tx, run, repoBindingId)
    const onTarget = isTargetLayer(run.baseBranchLayer) ? run.baseBranchLayer : undefined
    const base = runBaseOn(run, row)

    const layers = run.taskId === null ? {} : yield* taskBranchLayers(tx, run.workspaceId, run.taskId)

    const beneath =
      row.id === run.repoBindingId || onTarget === undefined
        ? undefined
        : madeFrom(layers, row.defaultTargetBranch, onTarget)

    const madeFirst =
      beneath === undefined
        ? []
        : [...beneath.first, { branch: base, from: beneath.from }].filter(made => made.branch !== made.from)

    const startsFrom =
      beneath === undefined
        ? row.id === run.repoBindingId
          ? yield* baseBranchChain(tx, run, row)
          : []
        : layerBranches(onTarget === undefined ? layers : { ...layers, [onTarget]: base }, madeFirst)

    const recorded = yield* recordedIntegrationBranch(tx, run.id, row.id)

    return {
      workspaceId: run.workspaceId,
      teamId: run.teamId ?? row.teamId,
      runId: run.id,
      rootRunId: yield* rootRunOf(tx, run),
      repository: target,
      sourceBranch: recorded ?? integrationBranchName(run, yield* taskKeyOf(tx, run)),
      targetBranch: base,
      ...(madeFirst.length === 0 ? undefined : { madeFirst }),
      startsFrom,
      openedByRunId: run.id
    } satisfies RunChangeRequestTarget
  })

/** How the Runner's release command ended before post-run forge verification ran. */
export type CommandReleaseStatus = 'succeeded' | 'failed' | 'interrupted'

/** A forge-state integrity violation detected after a release command ran. */
export type CommandReleaseViolation =
  | {
      readonly kind: 'wrong-revision'
      readonly tag: string
      readonly expectedRevision: string
      readonly actualRevision: string
    }
  | {
      readonly kind: 'branch-moved'
      readonly branch: string
      readonly expectedHead: string | null
      readonly actualHead: string | null
    }
  | {
      readonly kind: 'extra-tag'
      readonly tags: readonly { readonly name: string; readonly revision: string }[]
    }

export type VerifyCommandReleaseInput = {
  /** Target release tag name expected to have been pushed. */
  readonly tag: string
  /** Commit SHA the target tag must point at (peeled commit SHA). */
  readonly expectedRevision: string
  /** Default/release branch whose head must not have moved. */
  readonly branch: string
  /** Head SHA of `branch` captured before the release command ran (`null` if absent). */
  readonly preRunBranchHead: string | null
  /** Tag name -> peeled commit SHA snapshot captured before the release command ran. */
  readonly preRunTags: Readonly<Record<string, string>>
  /** Whether the release command exited 0 (`succeeded`), exited non-zero (`failed`), or was `interrupted`. */
  readonly commandStatus: CommandReleaseStatus
}

export type CommandReleaseMetadata = {
  readonly url?: string | undefined
  readonly title?: string | undefined
  readonly notes?: string | undefined
  readonly prerelease?: boolean | undefined
}

export type VerifyCommandReleaseResult =
  | ({
      readonly status: 'published'
      readonly tag: string
      readonly revision: string
    } & CommandReleaseMetadata)
  | ({
      readonly status: 'command-failed-after-push'
      readonly commandStatus: 'failed' | 'interrupted'
      readonly tag: string
      readonly revision: string
      readonly reason: string
    } & CommandReleaseMetadata)
  | {
      readonly status: 'tag-missing'
      readonly tag: string
      readonly reason: string
    }
  | {
      readonly status: 'violation'
      readonly tag: string
      readonly violations: readonly CommandReleaseViolation[]
      readonly reason: string
    }
  | {
      readonly status: 'unverifiable'
      readonly tag: string
      readonly reason: string
      readonly detail: string
    }

export type CommandReleaseVerifierDeps = {
  readonly releases: {
    readonly tagged: (input: {
      readonly tag: string
    }) => Effect.Effect<({ readonly revision: string } & CommandReleaseMetadata) | null, Error>
    readonly listTags: () => Effect.Effect<Readonly<Record<string, string>>, Error>
  }
  readonly changeRequests: {
    readonly branchHead: (input: { readonly branch: string }) => Effect.Effect<string | null, Error>
    readonly contains: (input: {
      readonly revision: string
      readonly ancestor: string
    }) => Effect.Effect<boolean, Error>
  }
  /** Records the verified tag (must NOT call `writer.publish`). */
  readonly recordRelease: (
    verified: { readonly tag: string; readonly revision: string } & CommandReleaseMetadata
  ) => Effect.Effect<void, Error>
}

const sameRevision = (left: string, right: string) => left.toLowerCase() === right.toLowerCase()

const sameNullableRevision = (left: string | null, right: string | null) =>
  left === null || right === null ? left === right : sameRevision(left, right)

const formatCommandReleaseViolation = (violation: CommandReleaseViolation) => {
  switch (violation.kind) {
    case 'wrong-revision':
      return `tag "${violation.tag}" points at ${violation.actualRevision}, expected ${violation.expectedRevision}`
    case 'branch-moved':
      return `branch "${violation.branch}" moved from ${violation.expectedHead ?? 'absent'} to ${violation.actualHead ?? 'absent'}`
    case 'extra-tag':
      return `unexpected extra tag(s): ${violation.tags.map(tag => `${tag.name} (${tag.revision})`).join(', ')}`
  }
}

/**
 * Verifies forge state after a Runner release command ran, using authoritative control-plane reads
 * (`tagged`, `branchHead`, `listTags`, and `contains` for unknown new-tag commits).
 *
 * Extra-tag rule for any tag absent from `preRunTags` whose name differs from `input.tag`:
 * - pointing at `expectedRevision`: violation (`extra-tag`);
 * - pointing at a commit already in `preRunTags` values or equal to `preRunBranchHead`: ignored;
 * - otherwise, if `preRunBranchHead` is non-null and `contains(preRunBranchHead, sha)` is true: ignored;
 * - otherwise (not previously present/reachable on the forge): violation (`extra-tag`).
 *
 * Any forge read failure returns `status: 'unverifiable'` without calling `recordRelease`, so callers
 * do not retry, auto-continue, or settle a `started` delivery grant act.
 * When `tag` points at `expectedRevision` with no violation, `recordRelease` is called for both
 * `succeeded` and `failed`/`interrupted` commands so retries continue without re-running the release command.
 */
export const verifyCommandRelease = (
  input: VerifyCommandReleaseInput,
  deps: CommandReleaseVerifierDeps
): Effect.Effect<VerifyCommandReleaseResult, Error> =>
  Effect.gen(function* () {
    const unverifiable = (error: Error): VerifyCommandReleaseResult => ({
      status: 'unverifiable',
      tag: input.tag,
      reason: `Unable to verify release tag "${input.tag}" on the forge`,
      detail: error.message
    })

    const read = yield* Effect.all({
      tagged: deps.releases.tagged({ tag: input.tag }),
      actualBranchHead: deps.changeRequests.branchHead({ branch: input.branch }),
      postRunTags: deps.releases.listTags()
    }).pipe(
      Effect.map(value => ({ ok: true as const, value })),
      Effect.catch(error => Effect.succeed({ ok: false as const, result: unverifiable(error) }))
    )

    if (!read.ok) return read.result

    const { tagged, actualBranchHead, postRunTags } = read.value
    const hasListedTag = Object.hasOwn(postRunTags, input.tag)
    const listedRevision = hasListedTag ? postRunTags[input.tag] : undefined

    if (tagged === null ? hasListedTag : listedRevision === undefined || !sameRevision(tagged.revision, listedRevision))
      return {
        status: 'unverifiable',
        tag: input.tag,
        reason: `Unable to verify release tag "${input.tag}" on the forge`,
        detail: `Tag reads disagreed for "${input.tag}": tagged=${tagged?.revision ?? 'absent'}, listTags=${listedRevision ?? 'absent'}`
      }

    const expectedLower = input.expectedRevision.toLowerCase()
    const knownPreExisting = new Set(Object.values(input.preRunTags).map(sha => sha.toLowerCase()))

    if (input.preRunBranchHead !== null) knownPreExisting.add(input.preRunBranchHead.toLowerCase())

    const reachabilityCache = new Map<string, boolean>()
    const extraTags: { readonly name: string; readonly revision: string }[] = []

    const newTags = Object.entries(postRunTags)
      .filter(([name]) => name !== input.tag && !Object.hasOwn(input.preRunTags, name))
      .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))

    for (const [name, revision] of newTags) {
      const revisionLower = revision.toLowerCase()

      if (revisionLower === expectedLower) {
        extraTags.push({ name, revision })
        continue
      }

      if (knownPreExisting.has(revisionLower)) continue

      if (input.preRunBranchHead === null) {
        extraTags.push({ name, revision })
        continue
      }

      let reachable = reachabilityCache.get(revisionLower)

      if (reachable === undefined) {
        const checked = yield* deps.changeRequests
          .contains({ revision: input.preRunBranchHead, ancestor: revision })
          .pipe(
            Effect.map(value => ({ ok: true as const, value })),
            Effect.catch(error => Effect.succeed({ ok: false as const, result: unverifiable(error) }))
          )

        if (!checked.ok) return checked.result
        reachable = checked.value
        reachabilityCache.set(revisionLower, reachable)
      }

      if (!reachable) extraTags.push({ name, revision })
    }

    const violations: CommandReleaseViolation[] = []

    if (tagged !== null && !sameRevision(tagged.revision, input.expectedRevision))
      violations.push({
        kind: 'wrong-revision',
        tag: input.tag,
        expectedRevision: input.expectedRevision,
        actualRevision: tagged.revision
      })

    if (!sameNullableRevision(input.preRunBranchHead, actualBranchHead))
      violations.push({
        kind: 'branch-moved',
        branch: input.branch,
        expectedHead: input.preRunBranchHead,
        actualHead: actualBranchHead
      })

    if (extraTags.length > 0) violations.push({ kind: 'extra-tag', tags: extraTags })

    if (violations.length > 0)
      return {
        status: 'violation',
        tag: input.tag,
        violations,
        reason: `Release verification failed for "${input.tag}": ${violations.map(formatCommandReleaseViolation).join('; ')}`
      }

    if (tagged === null)
      return {
        status: 'tag-missing',
        tag: input.tag,
        reason: `Release tag "${input.tag}" was not found on the forge after the release command ran`
      }

    const metadata: CommandReleaseMetadata = {
      ...(tagged.url === undefined ? undefined : { url: tagged.url }),
      ...(tagged.title === undefined ? undefined : { title: tagged.title }),
      ...(tagged.notes === undefined ? undefined : { notes: tagged.notes }),
      ...(tagged.prerelease === undefined ? undefined : { prerelease: tagged.prerelease })
    }

    yield* deps.recordRelease({ tag: input.tag, revision: tagged.revision, ...metadata })

    if (input.commandStatus !== 'succeeded') {
      const verb = input.commandStatus === 'interrupted' ? 'was interrupted' : 'failed'

      return {
        status: 'command-failed-after-push',
        commandStatus: input.commandStatus,
        tag: input.tag,
        revision: tagged.revision,
        ...metadata,
        reason: `The release command ${verb} after pushing tag "${input.tag}" at ${tagged.revision}`
      }
    }

    return {
      status: 'published',
      tag: input.tag,
      revision: tagged.revision,
      ...metadata
    }
  })
