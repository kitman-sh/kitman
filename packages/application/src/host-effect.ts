import {
  canonicalSha256,
  type ExternalEffect,
  type ExternalEffectLookupIdentity,
  type ExternalEffectProviderTargetIdentity,
  GitHubDeliveryError,
  GitLabDeliveryError,
  type ReleaseShippedCommits,
  type RepositoryReleaseCommand,
  type RequestDigestInput,
  type RunDiffPatchListing,
  type RunDiffStatListing,
  runActorId,
  surfaceDefinitionDigest,
  type SurfaceDefinition,
  type SurfaceRef,
  tagVersion
} from '@kitman/core'
import { withRunFileAddresses } from '@kitman/core/run-file-link'
import { effectUnconfirmed } from '@kitman/core/run-journal'
import * as RuntimeType from '@kitman/core/runtime-type'
import { currentDate, toDate } from '@kitman/core/time'
import { webAddress } from '@kitman/core/web-address'
import * as Cause from 'effect/Cause'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import { Notifications } from '@kitman/tasks/application'
import { behindBranchOf } from './branch-sync'
import { KitmanDb } from './db'
import { ApplicationError, DeliveryGrantRequired } from './errors'
import { EventService } from './event.service'
import type { KeptBranch, LayerBranch } from './kept-branches'
import { branchFailureRead, failureRead, pipelineOf, type Unrequired } from './failed-pipeline'
import { kitmanApprovalIngress } from './kitman-approval'
import { inheritedApprovalEvent, type RevisionHistory } from './approved-revision'
import { reportedPipelineIngress } from './reported-pipeline'
import { gateChangeAt, unknownGate, type GateReader } from './repository-gate'
import { ExternalEffectLedger, type ExternalEffectLedgerValue } from './external-effect-ledger'
import {
  externalEffectFence,
  settleExecutedExternalEffect,
  settleReconciledExternalEffect
} from './external-effect-settlement'
import {
  ForgeConflictError,
  ForgeProviderError,
  type RunChangeRequest,
  type RunChangeRequestInput,
  type RunRelease
} from './forge-errors'
import {
  fullRevision,
  verifyCommandRelease,
  type BranchChangeRequestTarget,
  type CommandReleaseStatus,
  type IntegrationTarget,
  type OwnChangeRequest,
  type VerifyCommandReleaseResult
} from './program-run/forge-effects'
import { surfaceRefused, type SurfaceStanding } from './program-run/surfaces'
import type { DeliveryAuthorization } from './mission-delivery-grant'
import { readPendingRelease, readUntaggedRelease, ReleaseHistories } from './release-records'
import type { BlockersInBase, PlannedTicket } from './program-run/blocker-deliveries'
import type { LandingGroundsRequest, LandingTarget } from './program-run/pm-nonconvergence'
import {
  ProgramRunStore,
  type ChangeRequestRepository,
  type ProgramLease,
  type RunChangeRequestTarget
} from './program-run.store'
import { runFileLink } from './run-file-search'

/** A comment on one line of a file in the ChangeRequest's head. */
export type ReviewAnchor = { readonly file: string; readonly line: number; readonly body: string }

/** A write a Run's program asks Kitman to make outside the program. */
export type HostEffect =
  /** With `threadId`, a reply on that open review thread. */
  | {
      readonly kind: 'post_comment'
      readonly changeRequestId: string
      readonly body: string
      readonly threadId?: string | undefined
      /** Keeps one comment per key on the ChangeRequest, edited by later posts with the same key. */
      readonly summary?: string | undefined
      /** Comments on these lines of the ChangeRequest's head instead; `body` is not posted. */
      readonly anchors?: readonly ReviewAnchor[] | undefined
    }
  /**
   * Opens the Run's ChangeRequest from its branch to its base branch, or updates the one it opened. With
   * `integration`, a RepoBinding, it is the one from the Run's integration branch on that repository instead.
   */
  | { readonly kind: 'change_request'; readonly title: string; readonly body: string; readonly integration?: string }
  /** Links the Run and its ChangeRequest from the Run's Task. */
  | { readonly kind: 'write_back'; readonly milestone?: WriteBackMilestone; readonly changeRequestUrl?: string }

export type WriteBackMilestone = 'started' | 'change_request_opened' | 'merged' | 'failed' | 'blocked'

/** The Run's ChangeRequest, as Kitman records it. */
export type OpenedChangeRequest = { readonly id: string; readonly number: string; readonly url: string }

/** Why the forge refused a merge for now: it conflicts with its target, is behind it, or holds it back, as for approvals. */
export type MergeRefusal = 'conflicts' | 'behind' | 'not_ready'

/** A refused merge leaves the target branch as it was; a source branch the forge rebased stays rebased. */
export type MergeOutcome =
  | {
      readonly status: 'merged'
      readonly revision: string
      /** The head that merged, when this merge proved it is the checked head's commits rebased onto the target. */
      readonly rebasedTo?: string
    }
  | { readonly status: 'conflict'; readonly reason?: MergeRefusal }
  | { readonly status: 'moved'; readonly head: string }

export type IntegrationBranchHead = {
  readonly repoBindingId: string
  readonly branch: string
  readonly revision: string
  /** This call made it. */
  readonly created: boolean
}

/** The open ChangeRequest between two branches, none when they do not differ, or the Team whose Run holds it. */
export type BranchChangeRequestOutcome =
  | {
      readonly status: 'open'
      readonly id: string
      readonly number: string
      readonly url: string
      /** This Run opened it. */
      readonly opened: boolean
    }
  | { readonly status: 'nothing' }
  | { readonly status: 'elsewhere'; readonly team: string }

/** The Run's ChangeRequests on one repository's forge, as the Connection's credentials allow. */
export type RunChangeRequests = {
  readonly adapterVersion: string
  readonly accountScopeDigest: string
  /** The id this forge's webhooks record a ChangeRequest under. */
  readonly repositoryId: Effect.Effect<string, Error>
  readonly open: (input: RunChangeRequestInput) => Effect.Effect<RunChangeRequest, Error>
  /** The one from `sourceBranch` carrying `effectMarker`, if it was opened. */
  readonly find: (input: {
    readonly sourceBranch: string
    readonly effectMarker: string
  }) => Effect.Effect<RunChangeRequest | null, Error>
  readonly rewrite: (input: {
    readonly number: string
    readonly title: string
    readonly body: string
    readonly effectMarker: string
  }) => Effect.Effect<RunChangeRequest, Error>
  /**
   * Closes an open ChangeRequest whose head is still `head`, when given; closing a closed or merged one changes nothing.
   * Says which, with the head it has now.
   */
  readonly close: (input: {
    readonly number: string
    readonly head?: string
  }) => Effect.Effect<{ readonly status: 'closed' | 'not_open' | 'moved'; readonly head?: string }, Error>
  /** The files `head` changes since it forked off `base`, under both names when renamed. */
  readonly changedFiles: GateReader['changedFiles']
  /** The changed files and line counts between the merge base of `base` and `head` and `head`; undefined where unsupported. */
  readonly diffStat: (input: {
    readonly base: string
    readonly head: string
  }) => Effect.Effect<RunDiffStatListing | undefined, Error>
  /** The changed files and unified patches between the merge base of `base` and `head` and `head`; undefined where unsupported. */
  readonly diffPatches?: (input: {
    readonly base: string
    readonly head: string
  }) => Effect.Effect<RunDiffPatchListing | undefined, Error>
  /** Every file of the repository at `ref`, a branch or a revision. */
  readonly filesAt: GateReader['filesAt']
  /** A text file at `ref`, a branch or a revision; undefined when there is none. */
  readonly textAt: GateReader['textAt']
  /** The ChangeRequest's description on the forge now; empty when it has none or is gone. */
  readonly describe: (input: { readonly number: string }) => Effect.Effect<string, Error>
  /** Runs the failed jobs of the ChangeRequest's head pipeline again, and says how many pipelines that was. */
  readonly rerunFailed: (input: {
    readonly number: string
  }) => Effect.Effect<{ readonly head: string; readonly pipelines: number }, Error>
  /**
   * Runs the failed jobs of the newest pipeline of `ref` again, none when it has no failed one; with `all`, runs that
   * pipeline again in full.
   */
  readonly rerunAt: (input: {
    readonly ref: string
    readonly all?: boolean
  }) => Effect.Effect<{ readonly head: string; readonly pipelines: number }, Error>
  /** The head of `branch`, null when it does not exist. */
  readonly branchHead: (input: { readonly branch: string }) => Effect.Effect<string | null, Error>
  /** Deletes `branch`; false when there is none. */
  readonly deleteBranch: (input: { readonly branch: string }) => Effect.Effect<boolean, Error>
  /** The parents of the commit `revision`, the first parent first. */
  readonly parents: (input: { readonly revision: string }) => Effect.Effect<readonly string[], Error>
  /** Whether `ancestor` is `revision` or one of its ancestors. */
  readonly contains: (input: { readonly revision: string; readonly ancestor: string }) => Effect.Effect<boolean, Error>
  /** Makes `branch` from the head of `from` unless it exists, and gives its head; `created` when it made it. */
  readonly ensureBranch: (input: {
    readonly branch: string
    readonly from: string
  }) => Effect.Effect<{ readonly revision: string; readonly created: boolean }, Error>
  /** The open ChangeRequest from `sourceBranch` into `targetBranch`, with its title and the effect marker its description carries. */
  readonly openBetween: (input: {
    readonly sourceBranch: string
    readonly targetBranch: string
  }) => Effect.Effect<
    (RunChangeRequest & { readonly title: string; readonly effectMarker: string | null }) | null,
    Error
  >
  /** Whether `target` has every commit of `source` already, so a ChangeRequest between them would change nothing. */
  readonly includes: (input: { readonly source: string; readonly target: string }) => Effect.Effect<boolean, Error>
  /** Merges the ChangeRequest into its target branch at both branches' current heads. */
  readonly merge: (input: {
    readonly number: string
    readonly effectMarker: string
    /** The head that was checked; another head by now is `moved`, not merged. */
    readonly head?: string
    /** The forge may rebase it onto its target to land it. */
    readonly rebase?: boolean
  }) => Effect.Effect<MergeOutcome, Error>
  /** The revision the ChangeRequest merged as, as `merge` gives it; null while it is not merged. */
  readonly findMerge: (input: { readonly number: string }) => Effect.Effect<{ readonly revision: string } | null, Error>
  /** Whether its target lands through the forge's merge queue or merge trains, whether it is in it now, and if it is a draft. */
  readonly mergeQueue: (input: {
    readonly number: string
    readonly logs?: boolean
  }) => Effect.Effect<MergeQueueState, Error>
  /** Puts it in the forge's merge queue at `head`, once; one already in it stays. */
  readonly enqueue: (input: { readonly number: string; readonly head: string }) => Effect.Effect<EnqueueOutcome, Error>
  readonly dequeue: (input: { readonly number: string }) => Effect.Effect<DequeueOutcome, Error>
  /**
   * The ChangeRequest's head and the forge's jobs on it, none where the forge ran no pipeline, and whether it conflicts
   * with or must take in its target, where the forge has worked that out, and with `behind`, whether the branch lacks
   * commits of its target, where that could be read.
   */
  readonly pipeline: (input: { readonly number: string; readonly behind?: true }) => Effect.Effect<
    {
      readonly head: string
      readonly jobs: readonly PipelineJob[]
      readonly draft?: boolean
      readonly conflicts?: boolean
      readonly needsRebase?: boolean
      readonly behind?: boolean
    },
    Error
  >
  /** The head of `branch` and the forge's checks on it, without log tails; null without such a branch. */
  readonly pipelineAt: (input: {
    readonly branch: string
  }) => Effect.Effect<{ readonly head: string; readonly jobs: readonly PipelineJob[] } | null, Error>
  /**
   * Whether the forge merges a ChangeRequest into `branch` only once its own checks pass; undefined where the forge does
   * not say, or keeps some of the branch's rules from Kitman.
   */
  readonly checksRequired: (input: { readonly branch: string }) => Effect.Effect<boolean | undefined, Error>
  /**
   * The checks the forge holds a merge into `branch` for, by name; undefined where it names none, asks for the whole
   * pipeline, or does not say.
   */
  readonly requiredChecks: (input: { readonly branch: string }) => Effect.Effect<readonly string[] | undefined, Error>
  /**
   * The commits `head` adds to `branch`, oldest first, that neither their author nor their committer signed off;
   * undefined where it adds more than Kitman reads and those it read are signed off.
   */
  readonly unsignedCommits: (input: {
    readonly branch: string
    readonly head: string
  }) => Effect.Effect<readonly string[] | undefined, Error>
  /** Every check the forge has on a commit, each run of one that ran more than once. */
  readonly checksAt: (input: { readonly revision: string }) => Effect.Effect<readonly CommitCheck[], Error>
  readonly reviewThreads: (input: { readonly number: string }) => Effect.Effect<readonly OpenReviewThread[], Error>
  /** The open ChangeRequests `author` opened. */
  readonly openBy: (input: { readonly author: string }) => Effect.Effect<readonly OpenChangeRequest[], Error>
}

export type MergeQueueState = {
  readonly available: boolean
  readonly queued: boolean
  /** It is in the queue, but the forge says it conflicts there. */
  readonly unmergeable?: boolean
  /** The numbers ahead of an `unmergeable` one, or of all in the queue for one not in it, where the forge says. */
  readonly ahead?: readonly string[]
  readonly draft: boolean
  /** The last time the queue let it go, for one not in it, where the forge says. */
  readonly removed?: {
    /** The forge's own word for why. */
    readonly reason: string
    readonly at: string
    /** The checks that failed in the queue; left out where none did or they could not be read. */
    readonly failedChecks?: readonly string[]
    /** Read with `logs`: those checks, each with the end of its log; left out where they could not be read. */
    readonly failedJobs?: readonly PipelineJob[]
    /** Read with `logs`: those of `failedChecks` that fail on the commit the queue built on too. */
    readonly failedAhead?: readonly string[]
  }
}

export type EnqueueOutcome =
  | { readonly status: 'queued' | 'merged' }
  | { readonly status: 'moved'; readonly head: string }
  | { readonly status: 'refused'; readonly reason: string }

/** `left` for one that was not in the queue. */
export type DequeueOutcome = { readonly status: 'dequeued' | 'left' }

export type OpenChangeRequest = {
  readonly number: string
  readonly title: string
  readonly body: string
  readonly url: string
  readonly author: string
  readonly sourceBranch: string
  readonly head: string
}

export type PipelineJob = {
  readonly name: string
  readonly status: 'running' | 'success' | 'failed' | 'skipped'
  readonly url?: string
  /** The redacted end of a failed job's log. */
  readonly logTail?: string
}

export type CommitCheck = {
  readonly name: string
  /** The forge's app that ran it, where the forge names one. */
  readonly app?: string
  readonly status: PipelineJob['status'] | 'canceled'
}

/** The pipeline at a ChangeRequest's head: the forge's, or else a reported one; `none` while neither has one. */
export type PipelineState = {
  readonly head: string
  readonly status: 'none' | 'running' | 'success' | 'failed' | 'canceled'
  readonly source: 'forge' | 'reported'
  readonly jobs: readonly PipelineJob[]
  /** An ISO time: when Kitman read it. */
  readonly readAt?: string
  /** The checks approved as the repository's pipeline, where the forge runs none: a Runner runs them and reports them. */
  readonly runnerChecks?: readonly string[]
  /** The checks that read the target branch, which a Loop runs again when the target moves. */
  readonly targetChecks?: readonly string[]
  /** The target branch's head, while no Runner has read the Repository Profile there. */
  readonly profileUnread?: string
  /** The newest head of the ChangeRequest an approval covers, with no request for changes on it since. */
  readonly approved?: string
  /** While nothing approves `head`: a Review, whichever Run called it, that passed the whole change at `head`. */
  readonly reviewed?: { readonly review: string; readonly notRun?: readonly string[] }
  /** The ChangeRequest's RepoBinding. */
  readonly repository?: string
  /** The ChangeRequest's branch. */
  readonly sourceBranch?: string
  /** The branch the ChangeRequest merges into. */
  readonly targetBranch?: string
  readonly draft?: boolean
  /** The forge says it conflicts with its target. */
  readonly conflicts?: boolean
  /** The forge says it must take its target in before it can merge. */
  readonly needsRebase?: boolean
  /** Read where asked for: the branch lacks commits its target has, whether or not the forge would merge it so. */
  readonly behind?: boolean
  /** Read where asked for: the forge merges into the target only once its own checks pass; left out where Kitman cannot tell. */
  readonly forgeChecksRequired?: boolean
  /** While it fails on the forge: the failing checks the target does not require, and its status without them. */
  readonly unrequired?: Unrequired
  /** While a sign-off check fails: that check, and the commits without a sign-off where they could be read. */
  readonly missingSignOff?: { readonly checks: readonly string[]; readonly commits?: readonly string[] }
  /**
   * While it fails, conflicts, is behind or must take in its target, or while the repository approves checks that read the target:
   * the head of its target branch and the forge's checks on it.
   */
  readonly target?: { readonly branch: string; readonly head: string; readonly jobs: readonly PipelineJob[] }
}

/** A review conversation not yet resolved, with its comments oldest first. */
export type OpenReviewThread = {
  readonly id: string
  readonly path?: string
  readonly line?: number
  readonly outdated?: boolean
  readonly comments: readonly { readonly author?: string; readonly body: string }[]
}

/** Releases on one repository's forge, as the Connection's credentials allow. */
export type RunReleases = {
  readonly adapterVersion: string
  readonly accountScopeDigest: string
  /** Tags `ref`, a revision or a branch's head, and publishes the release with `effectMarker` hidden in its notes. */
  readonly publish: (input: {
    readonly tag: string
    readonly ref: string
    readonly title: string
    readonly notes: string
    /** Marks it a prerelease where the forge has prereleases; a forge without them publishes it as a release. */
    readonly prerelease?: boolean | undefined
    readonly effectMarker: string
  }) => Effect.Effect<RunRelease, Error>
  /** The release of `tag`, if one was published; a failure when it does not carry `effectMarker`. */
  readonly find: (input: {
    readonly tag: string
    readonly effectMarker: string
  }) => Effect.Effect<RunRelease | null, Error>
  /** Where `tag` points, whoever made it, with its release's URL and notes when the forge has one; null for no tag. */
  readonly tagged: (input: { readonly tag: string }) => Effect.Effect<TaggedRelease | null, Error>
  /** Every tag on the repository mapped to its peeled commit SHA. */
  readonly listTags: () => Effect.Effect<Readonly<Record<string, string>>, Error>
  /** Reads whether `commands.release` is declared in the Repository Profile at `revision`. */
  readonly releaseCommand: (input: { readonly revision: string }) => Effect.Effect<RepositoryReleaseCommand, Error>
}

/** A tag on the forge, and its release where one was published. */
export type TaggedRelease = {
  readonly revision: string
  readonly url?: string | undefined
  readonly title?: string | undefined
  readonly notes?: string | undefined
  /** True when the forge marks the release a prerelease; otherwise its tag decides. */
  readonly prerelease?: boolean | undefined
}

/** Comments on one repository's ChangeRequests, as the Connection's credentials allow. */
export type ChangeRequestComments = {
  readonly adapterVersion: string
  readonly accountScopeDigest: string
  /** Posts `body` with `marker` hidden in it. */
  readonly post: (input: {
    readonly number: string
    readonly body: string
    readonly marker: string
  }) => Effect.Effect<{ readonly id: string }, Error>
  /** The comment carrying `marker`, if one was posted. */
  readonly find: (input: {
    readonly number: string
    readonly marker: string
  }) => Effect.Effect<{ readonly id: string } | null, Error>
  /** Replies on an open review thread with `marker` hidden in the reply. */
  readonly reply: (input: {
    readonly number: string
    readonly threadId: string
    readonly body: string
    readonly marker: string
  }) => Effect.Effect<{ readonly id: string }, Error>
  /** Posts `body` as the ChangeRequest's comment for `key`, or edits the one an earlier post with `key` left. */
  readonly upsert: (input: {
    readonly number: string
    readonly key: string
    readonly body: string
  }) => Effect.Effect<{ readonly id: string }, Error>
  /** The comment for `key`, if it already reads `body`. */
  readonly findUpserted: (input: {
    readonly number: string
    readonly key: string
    readonly body: string
  }) => Effect.Effect<{ readonly id: string } | null, Error>
  /** The reply on the thread carrying `marker`, if one was posted. */
  readonly findReply: (input: {
    readonly number: string
    readonly threadId: string
    readonly marker: string
  }) => Effect.Effect<{ readonly id: string } | null, Error>
  /** Comments on lines of the head, each with `marker` and its index hidden in it; skips any posted before. */
  readonly anchor: (input: {
    readonly number: string
    readonly anchors: readonly ReviewAnchor[]
    readonly marker: string
  }) => Effect.Effect<{ readonly id: string }, Error>
  /** The first line comment carrying `marker`, once all `count` of them were posted. */
  readonly findAnchored: (input: {
    readonly number: string
    readonly count: number
    readonly marker: string
  }) => Effect.Effect<{ readonly id: string } | null, Error>
}

/** A configuration repository's files, changed through a merge request, as the Connection's credentials allow. */
export type ConfigurationChanges = {
  /** The forge's name, such as GitLab. */
  readonly forge: string
  /** Whether the forge reads files, commits them, and opens and reads ChangeRequests. */
  readonly supported: boolean
  /** A text file at `ref`; undefined when there is none. */
  readonly readText: (input: {
    readonly path: string
    readonly ref: string
  }) => Effect.Effect<string | undefined, Error>
  /** Every file of the repository at `ref`, or undefined where the forge cannot list them all. */
  readonly listFiles?: (input: { readonly ref: string }) => Effect.Effect<readonly string[] | undefined, Error>
  /** Commits `changes` to `branch`, a new branch made from `from`. */
  readonly commit: (input: {
    readonly branch: string
    readonly from: string
    readonly message: string
    readonly changes: readonly { readonly path: string; readonly content: string }[]
  }) => Effect.Effect<void, Error>
  readonly open: (input: {
    readonly sourceBranch: string
    readonly targetBranch: string
    readonly title: string
    readonly body: string
  }) => Effect.Effect<{ readonly number: string; readonly url?: string }, Error>
  /** null when the forge has no such ChangeRequest. */
  readonly state: (number: string) => Effect.Effect<'open' | 'merged' | 'closed' | null, Error>
}

/** The forge side of host effects; the API provides it with the repository's Connection. */
export class ForgeWrites extends Context.Service<
  ForgeWrites,
  {
    readonly comments: (repository: ChangeRequestRepository) => Effect.Effect<ChangeRequestComments, Error>
    readonly changeRequests: (repository: ChangeRequestRepository) => Effect.Effect<RunChangeRequests, Error>
    readonly releases: (repository: ChangeRequestRepository) => Effect.Effect<RunReleases, Error>
    readonly configuration: (repository: ChangeRequestRepository) => Effect.Effect<ConfigurationChanges, Error>
  }
>()('ForgeWrites') {}

export class HostEffects extends Context.Service<
  HostEffects,
  {
    /**
     * Makes the write once per Run and Step through the external-effect ledger; a repeat is a no-op. A
     * `change_request` succeeds with the ChangeRequest.
     */
    readonly perform: (
      lease: ProgramLease,
      request: { readonly step: string; readonly effect: HostEffect }
    ) => Effect.Effect<OpenedChangeRequest | undefined, Error>
    /** The Run's integration branch on a repository, made from its base branch the first time. */
    readonly integrationBranch: (
      lease: ProgramLease,
      repoBindingId?: string,
      /** The Run's base branch instead, made from the repository's default branch. */
      base?: boolean
    ) => Effect.Effect<IntegrationBranchHead, Error>
    /** Makes `branch` on a repository, the Run's own when left out, from `from` or its default branch, unless it exists. */
    readonly branch: (
      lease: ProgramLease,
      request: { readonly branch: string; readonly from?: string; readonly repoBindingId?: string }
    ) => Effect.Effect<IntegrationBranchHead, Error>
    /**
     * The open ChangeRequest from `source` into `target` in the Run's Team, opened through the ledger when there is none
     * and the branches differ. One another Team holds is left alone. Any Run of the Team finds the one it opened by its
     * branches and a marker of the Team, and rewrites its title and body.
     */
    readonly branchChangeRequest: (
      lease: ProgramLease,
      request: {
        readonly step: string
        readonly title: string
        readonly body: string
        readonly source: string
        readonly target?: string
        readonly repoBindingId?: string
      }
    ) => Effect.Effect<BranchChangeRequestOutcome, Error>
    /**
     * Whether the Run's base branch, or its integration branch for a `ticket`, has each blocker's change that another
     * plan's integration branch took, as the forge's history says.
     */
    readonly blockersInBase: (
      lease: ProgramLease,
      request: { readonly ticket?: PlannedTicket }
    ) => Effect.Effect<BlockersInBase, Error>
    /** Merges a ChangeRequest in the Run's Team once per Run and Step, through the ledger. */
    readonly merge: (
      lease: ProgramLease,
      request: {
        readonly step: string
        readonly changeRequestId: string
        readonly head?: string
        readonly rebase?: boolean
      }
    ) => Effect.Effect<MergeOutcome, Error>
    /**
     * Reads the head of a branch of the Run's repository and the forge's checks on it; failing, judged by the checks
     * `requiredBy` requires where it names one.
     */
    readonly branchPipeline: (
      lease: ProgramLease,
      request: { readonly branch: string; readonly requiredBy?: string }
    ) => Effect.Effect<
      {
        readonly head?: string
        readonly status: 'none' | 'running' | 'success' | 'failed'
        readonly jobs: readonly PipelineJob[]
        readonly unrequired?: Unrequired
        readonly readAt: string
      },
      Error
    >
    /** Reads whether a ChangeRequest in the Run's Team lands through its forge's merge queue, and whether it is in it. */
    readonly mergeQueue: (
      lease: ProgramLease,
      request: { readonly changeRequestId: string; readonly logs?: boolean }
    ) => Effect.Effect<MergeQueueState & { readonly readAt: string }, Error>
    /** Puts a ChangeRequest in the Run's Team in its forge's merge queue at `head`; repeated, it changes nothing. */
    readonly enqueue: (
      lease: ProgramLease,
      request: { readonly step: string; readonly changeRequestId: string; readonly head: string }
    ) => Effect.Effect<EnqueueOutcome, Error>
    /**
     * Takes a ChangeRequest in the Run's Team out of its forge's merge queue once per Run and Step, through the ledger,
     * so a repeat takes its own removal for no one else's.
     */
    readonly dequeue: (
      lease: ProgramLease,
      request: { readonly step: string; readonly changeRequestId: string }
    ) => Effect.Effect<DequeueOutcome, Error>
    /** Tags and publishes a release on the Run's repository once per Run and Step, through the ledger. */
    readonly release: (
      lease: ProgramLease,
      request: {
        readonly step: string
        readonly tag: string
        readonly revision?: string
        readonly title: string
        readonly notes: string
        /** Undefined takes it from the tag: a semver prerelease part makes it one. */
        readonly prerelease?: boolean | undefined
        /** Read as `ReleaseFacts.previousTag` is. */
        readonly previousTag?: string | null | undefined
        /** The branch the Release record names; the Run's base branch when left out. */
        readonly branch?: string | undefined
        readonly squashed?: boolean | undefined
      }
    ) => Effect.Effect<RunRelease, Error>
    /**
     * Records `tag`, which already points at `revision` on the Run's repository, as the Run's Release, tagging and
     * publishing nothing; refused when the tag is missing or points elsewhere.
     */
    readonly recordRelease: (
      lease: ProgramLease,
      request: {
        readonly step: string
        readonly tag: string
        readonly revision: string
        readonly title: string
        readonly notes: string
        readonly previousTag?: string | null | undefined
        readonly branch?: string | undefined
      }
    ) => Effect.Effect<{ readonly tag: string; readonly revision: string; readonly url?: string }, Error>
    /**
     * Checks whether `commands.release` is declared at `revision`; if configured, captures the pre-run forge snapshot
     * (`branchHead` and `listTags`) and rejects any pre-existing target `tag` before running `commands.release`.
     */
    readonly prepareCommandRelease: (
      lease: ProgramLease,
      request: {
        readonly tag: string
        readonly revision: string
        readonly branch?: string | undefined
      }
    ) => Effect.Effect<
      | { readonly status: 'none' }
      | {
          readonly status: 'ready'
          readonly branch: string
          readonly preRunBranchHead: string | null
          readonly preRunTags: Readonly<Record<string, string>>
        }
      | {
          readonly status: 'taken'
          readonly tag: string
          readonly reason: string
          readonly releasedByOther: boolean
        }
      | {
          readonly status: 'unverifiable'
          readonly tag: string
          readonly reason: string
          readonly detail: string
        },
      Error
    >
    /**
     * Precomputes shipped commits on the control plane for a `commands.release` verification's transactional
     * `act: 'tag'` lease check (never inside Postgres transactions, never trusted from Loop bundles).
     */
    readonly prepareReleaseShips: (
      lease: ProgramLease,
      request: {
        readonly step: string
        readonly tag: string
        readonly revision: string
        readonly previousTag?: string | null | undefined
        readonly branch?: string | undefined
      }
    ) => Effect.Effect<ReleaseShippedCommits | undefined, Error>
    /**
     * Verifies forge state after `commands.release` exits or is interrupted using `verifyCommandRelease`, recording
     * verified tags without pushing and settling any `act: 'tag'` delivery grant act.
     */
    readonly verifyCommandRelease: (
      lease: ProgramLease,
      request: {
        readonly tag: string
        readonly revision: string
        readonly branch: string
        readonly preRunBranchHead: string | null
        readonly preRunTags: Readonly<Record<string, string>>
        readonly commandStatus: CommandReleaseStatus
        readonly commandStep: string
        readonly title: string
        readonly notes: string
        readonly prerelease?: boolean | undefined
        readonly previousTag?: string | null | undefined
        readonly squashed?: boolean | undefined
      }
    ) => Effect.Effect<
      | {
          readonly status: 'published'
          readonly tag: string
          readonly revision: string
          readonly url?: string
          readonly title?: string
          readonly notes?: string
          readonly prerelease?: boolean
        }
      | {
          readonly status: 'command-failed-after-push'
          readonly commandStatus: 'failed' | 'interrupted'
          readonly tag: string
          readonly revision: string
          readonly reason: string
          readonly url?: string
          readonly title?: string
          readonly notes?: string
          readonly prerelease?: boolean
        }
      | Extract<VerifyCommandReleaseResult, { readonly status: 'tag-missing' | 'violation' | 'unverifiable' }>,
      Error
    >
    /**
     * Reads what may have changed since a landing of a Task of the Mission stopped, as its PM; a branch head its forge
     * does not tell is left out.
     */
    readonly landingGrounds: (
      lease: ProgramLease,
      request: LandingGroundsRequest
    ) => Effect.Effect<
      Omit<LandingTarget, 'branches'> & {
        readonly readAt: string
        readonly head?: string
        readonly baseHead?: string
        readonly behind?: boolean
      },
      Error
    >
    /** Reads the pipeline at a ChangeRequest's head in the Run's Team. */
    readonly pipelineStatus: (
      lease: ProgramLease,
      request: { readonly changeRequestId: string; readonly behind?: true; readonly forgeChecksRequired?: true }
    ) => Effect.Effect<PipelineState, Error>
    /**
     * Reports the Run's completed `verify` Step `verification` as the pipeline of a ChangeRequest in the Run's Team at the
     * commit it checked, as `reportPipeline` through the API does.
     */
    readonly reportPipeline: (
      lease: ProgramLease,
      request: { readonly step: string; readonly changeRequestId: string; readonly verification: string }
    ) => Effect.Effect<{ readonly head: string; readonly status: 'success' | 'failed' }, Error>
    /** Reads a ChangeRequest's unresolved review conversations in the Run's Team. */
    readonly reviewThreads: (
      lease: ProgramLease,
      request: { readonly changeRequestId: string }
    ) => Effect.Effect<{ readonly threads: readonly OpenReviewThread[] }, Error>
    /** Lists the open ChangeRequests on the Run's repository that any of `authors` opened. */
    readonly openChangeRequests: (
      lease: ProgramLease,
      request: { readonly authors: readonly string[] }
    ) => Effect.Effect<{ readonly changeRequests: readonly OpenChangeRequest[] }, Error>
    /** The open ChangeRequests Runs of this Run's Loop in its Team opened on its repository, newest first. */
    readonly ownChangeRequests: (
      lease: ProgramLease
    ) => Effect.Effect<{ readonly changeRequests: readonly (OwnChangeRequest & { readonly body: string })[] }, Error>
    /**
     * Records the approval of a ChangeRequest's head by the Run, or by the Review Child Run its `review` Step called, as
     * the `change_request.approval` Event Conductor waits on. Refused when that Run wrote the ChangeRequest. With
     * `carries`, it carries the approval of the head that base sync Step merged from to the head it pushed. With
     * `reuses`, it approves with that Review Run, whichever Run called it, when it passed the whole change at the head.
     * A Review of only a fix approves when an approval, or the Reviews it follows up, cover the rest of the change.
     */
    readonly approveChangeRequest: (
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
    ) => Effect.Effect<
      { readonly approved: true; readonly reviewId: string } | { readonly approved: false; readonly reason: string },
      Error
    >
    /**
     * The approved definition of a Surface an agent Step was given, under that Step's lease. Refused, with a
     * `SurfaceRefusal` as its code, unless the reference is of the Run's repository, its `baseCommit` is on the Run's
     * target branch, and its digest is the approved definition's. A Run without the `surfaces` capability is refused with
     * `capability_denied`.
     */
    readonly approvedSurface: (lease: ProgramLease, ref: SurfaceRef) => Effect.Effect<SurfaceDefinition, Error>
    /**
     * Judges the commit a `captureBaseline` Step captures as `approvedSurface` judges a `baseCommit`, under that
     * Step's lease: its Runner checks nothing of that commit out before this stands.
     */
    readonly checkBaseline: (lease: ProgramLease) => Effect.Effect<void, Error>
    /**
     * Judges the commit as `checkBaseline` does, and keeps `definition`, what the Step's Runner read there, as the one
     * approved for the Step.
     */
    readonly approveBaseline: (lease: ProgramLease, definition: SurfaceDefinition | null) => Effect.Effect<void, Error>
    /** Notes once on an open ChangeRequest on the Run's repository (or `repoBindingId`) why it is closed, then closes it. */
    readonly closeChangeRequest: (
      lease: ProgramLease,
      request: {
        readonly step: string
        readonly number: string
        readonly head: string
        readonly note: string
        readonly repoBindingId?: string
      }
    ) => Effect.Effect<{ readonly closed: boolean; readonly head?: string }, Error>
    /** Deletes the Run's own branch, and tells its Delivery Owner `reason`. */
    readonly discardBranch: (
      lease: ProgramLease,
      request: { readonly step: string; readonly reason: string }
    ) => Effect.Effect<{ readonly deleted: boolean }, Error>
    /** Deletes a comparison or descendant Run branch when no open ChangeRequest uses it. */
    readonly deleteBranch: (
      lease: ProgramLease,
      request: { readonly step: string; readonly branch: string; readonly repoBindingId?: string }
    ) => Effect.Effect<{ readonly deleted: boolean }, Error>
    /** Runs the failed jobs of the ChangeRequest's head pipeline, or of the newest pipeline of `ref`, again. */
    readonly rerunPipeline: (
      lease: ProgramLease,
      request: {
        readonly step: string
        readonly changeRequestId?: string
        readonly ref?: string
        readonly all?: boolean
      }
    ) => Effect.Effect<{ readonly head: string; readonly pipelines: number }, Error>
    /** The first of `revisions` whose pipeline is green on a verification's forge now; none when it cannot be read. */
    readonly greenRevision: (
      lease: ProgramLease,
      revisions: readonly string[]
    ) => Effect.Effect<string | undefined, Error>
  }
>()('HostEffects') {}

/**
 * Whether a commit's checks prove it to a gate: one passed, none failed, and none is unfinished without a pass. A merge
 * queue's commit is checked again once it lands, so a run still going or canceled leaves its check's pass standing.
 */
const provesCommit = (checks: readonly CommitCheck[]) => {
  const passed = checks.filter(check => check.status === 'success')

  const settled = (check: CommitCheck) =>
    check.status === 'skipped' || passed.some(pass => pass.name === check.name && pass.app === check.app)

  return passed.length > 0 && checks.every(check => check.status !== 'failed' && settled(check))
}

const day = 24 * 60 * 60 * 1000

const later = (now: Date, days: number) => toDate(now.getTime() + days * day).toISOString()

/**
 * `unknown` carries the provider's failure when this attempt saw one; `rejected` is the forge's own refusal, which a
 * retry would only meet again.
 */
type Performed =
  | 'applied'
  /** `recorded` when the ledger holds the outcome as unknown, after a write or a lookup that settled nothing. */
  | { readonly unknown: string | undefined; readonly recorded: boolean }
  | { readonly rejected: string }

/**
 * Forge answers that say nothing of whether a write landed: the forge was unreachable or overloaded (a 5xx or 429,
 * as GitLab's proxy answers while it is down), or its answer was lost. `forge_unavailable` is the same of its sign-in.
 */
const uncertainForgeCodes: ReadonlySet<string> = new Set(['EXTERNAL_EFFECT_UNKNOWN', 'PROVIDER_UNAVAILABLE'])

const transientForgeStatus = /_HTTP_(?:5\d\d|429)$/u

const uncertainForgeAnswer = (error: Error) =>
  error instanceof ForgeProviderError
    ? uncertainForgeCodes.has(error.code) || transientForgeStatus.test(error.code)
    : 'code' in error && error.code === 'forge_unavailable'

/** An HTTP refusal such as the API's ForbiddenError, which a forge that does not support an operation answers. */
const clientStatus = (error: Error) =>
  'status' in error && RuntimeType.isNumber(error.status) && error.status >= 400 && error.status < 500

/** A forge or Kitman refusal of the write itself, as opposed to a failure that may have reached the provider. */
const rejection = (error: Error) =>
  !uncertainForgeAnswer(error) &&
  (error instanceof ForgeProviderError ||
    error instanceof ApplicationError ||
    error instanceof GitHubDeliveryError ||
    error instanceof GitLabDeliveryError ||
    clientStatus(error))

const failureOf = <E>(cause: Cause.Cause<E>) => {
  const error = Cause.squash(cause)

  return error instanceof Error ? error : new Error(String(error))
}

const messageOf = (error: Error) => error.message.slice(0, 500)

/**
 * Settles an effect the forge refused as applied when its lookup finds it made anyway: `applied` then, `unread` when
 * the lookup itself failed, and `absent` otherwise, leaving it unknown.
 */
const confirmedAfterRefusal = (
  ledger: ExternalEffectLedgerValue,
  effect: ExternalEffect,
  input: {
    readonly ownerId: string
    readonly now: string
    readonly lookup: Effect.Effect<{ readonly id: string } | null, Error>
  }
) =>
  Effect.gen(function* () {
    const looked = yield* Effect.exit(input.lookup)

    if (Exit.isFailure(looked)) return 'unread' as const
    const found = looked.value

    if (found === null) return 'absent' as const

    const unknown = yield* ledger.getEffect(effect.id)

    const reservation = yield* ledger.beginEffectReconciliation({
      effectId: effect.id,
      ownerId: input.ownerId,
      now: input.now,
      leaseDurationSeconds: 30
    })

    const reconciled = yield* settleReconciledExternalEffect(ledger, {
      effect: unknown,
      reservation,
      now: input.now,
      classification: 'found_same',
      observation: found,
      safeData: { id: found.id }
    })

    return reconciled.disposition === 'reconciled_applied' ? ('applied' as const) : ('absent' as const)
  }).pipe(Effect.orElseSucceed(() => 'absent' as const))

/**
 * Drives one effect through the ledger. An applied effect is not made again, and one whose outcome is unknown is
 * looked up by its marker before it is retried.
 */
const throughLedger = (
  ledger: ExternalEffectLedgerValue,
  input: {
    readonly prepared: ExternalEffect
    readonly ownerId: string
    readonly now: string
    readonly execute: Effect.Effect<{ readonly id: string }, Error>
    readonly lookup: Effect.Effect<{ readonly id: string } | null, Error>
    /** The forge can refuse a write it made, as GitLab answers 403 or 405 to a merge that landed. */
    readonly lookupRefused?: boolean
  }
): Effect.Effect<Performed, Error> =>
  Effect.gen(function* () {
    let effect = input.prepared

    if (effect.currentReservationId !== null && effect.state !== 'confirmed_applied') {
      const reclaimed = yield* ledger.reclaimExpired({ effectId: effect.id, now: input.now }).pipe(
        Effect.catchIf(
          error => error instanceof ApplicationError && error.code === 'EFFECT_RESERVATION_NOT_EXPIRED',
          () => Effect.undefined
        )
      )

      if (reclaimed === undefined) return { unknown: 'an earlier attempt still holds it', recorded: false }
      effect = reclaimed.effect
    }

    if (effect.state === 'confirmed_applied') return 'applied'

    if (effect.state === 'unknown' || effect.state === 'manual') {
      const reservation = yield* ledger.beginEffectReconciliation({
        effectId: effect.id,
        ownerId: input.ownerId,
        now: input.now,
        leaseDurationSeconds: 30
      })

      const looked = yield* Effect.exit(input.lookup)

      if (Exit.isFailure(looked)) return { unknown: messageOf(failureOf(looked.cause)), recorded: false }
      const found = looked.value

      const reconciled = yield* settleReconciledExternalEffect(ledger, {
        effect,
        reservation,
        now: input.now,
        classification: found === null ? 'not_found' : 'found_same',
        observation: found,
        safeData: found === null ? { classification: 'not_found' } : { id: found.id }
      })

      if (reconciled.disposition === 'reconciled_applied') return 'applied'

      if (reconciled.disposition !== 'reconciled_absent') return { unknown: undefined, recorded: true }
      effect = reconciled.effect
    }

    if (effect.state === 'confirmed_absent')
      effect = yield* ledger.prepareRetry({ effectId: effect.id, now: input.now })

    const reservation = yield* ledger.reserveEffect({
      effectId: effect.id,
      ownerKind: 'runner',
      ownerId: input.ownerId,
      now: input.now,
      leaseDurationSeconds: 30
    })

    const executing = yield* ledger.beginEffectExecution({
      effectId: effect.id,
      fence: externalEffectFence(reservation),
      now: input.now
    })

    // Past the fence any failure may still have reached the provider, so it leaves the outcome unknown.
    const execution = yield* Effect.exit(input.execute)

    if (Exit.isFailure(execution)) {
      const error = failureOf(execution.cause)
      const message = messageOf(error)

      yield* ledger.markEffectUnknown({
        effectId: effect.id,
        fence: externalEffectFence(reservation, executing.resourceVersion),
        now: input.now,
        reasonCode: 'PROVIDER_ERROR',
        safeData: { message }
      })

      if (!rejection(error)) return { unknown: message, recorded: true }

      const confirmed = input.lookupRefused === true ? yield* confirmedAfterRefusal(ledger, effect, input) : 'absent'

      if (confirmed === 'applied') return 'applied'

      return confirmed === 'unread' ? { unknown: message, recorded: true } : { rejected: message }
    }

    yield* settleExecutedExternalEffect(ledger, {
      effect,
      reservation,
      executingResourceVersion: executing.resourceVersion,
      now: input.now,
      classification: 'found_same',
      observation: execution.value,
      safeData: { id: execution.value.id }
    })

    return 'applied'
  })

type LedgerKind = HostEffect['kind'] | 'merge_change_request' | 'dequeue_change_request' | 'publish_release'

type LedgerTarget = {
  readonly workspaceId: string
  readonly teamId: string | null
  readonly runId: string
  readonly rootRunId: string
  readonly repository: { readonly provider: string; readonly host: string; readonly providerRepositoryId: string }
}

/** Prepares the effect in the ledger, keyed by the Run and Step, so a crash before the journal records it repeats nothing. */
const prepareIn = (
  ledger: ExternalEffectLedgerValue,
  input: {
    readonly workUnitId: string
    readonly step: string
    readonly kind: LedgerKind
    readonly target: LedgerTarget
    readonly writer: { readonly adapterVersion: string; readonly accountScopeDigest: string }
    readonly resourceKind: string
    readonly parentResourceId: string
    readonly marker: string
    readonly normalizedRequest: { readonly bodyDigest: string }
    readonly now: Date
  }
) => {
  const { repository } = input.target

  const providerTargetIdentity: ExternalEffectProviderTargetIdentity = {
    providerPath: repository.provider,
    providerHostRef: repository.host,
    accountScopeDigest: input.writer.accountScopeDigest,
    resourceKind: input.resourceKind,
    repositoryOrProjectId: repository.providerRepositoryId,
    parentResourceId: input.parentResourceId,
    effectMarker: input.marker,
    targetIdentityVersion: 'v1'
  }

  const request: RequestDigestInput = {
    contract: 'external-effect-reconciliation.v1',
    providerPath: repository.provider,
    providerAdapterVersion: input.writer.adapterVersion,
    providerRequestSchemaDigest: canonicalSha256({ operation: input.kind, version: 1 }),
    operation: input.kind,
    providerTargetIdentity,
    normalizedRequest: input.normalizedRequest,
    secretReferencePlaceholders: [],
    semanticIdempotencyMode: 'provider_query_fingerprint'
  }

  const lookupIdentity: ExternalEffectLookupIdentity = {
    providerPath: repository.provider,
    providerAdapterVersion: input.writer.adapterVersion,
    accountScopeDigest: input.writer.accountScopeDigest,
    lookupMode: 'provider_query_fingerprint',
    providerTargetIdentity,
    queryFingerprint: input.marker,
    lookupSchemaDigest: canonicalSha256({ lookup: `${input.resourceKind}-by-marker`, version: 1 })
  }

  const runDigest = canonicalSha256({ runId: input.target.runId })

  return ledger.prepareEffect({
    workspaceId: input.target.workspaceId,
    teamId: input.target.teamId,
    rootRunId: input.target.rootRunId,
    runId: input.target.runId,
    workUnitId: input.workUnitId,
    stepKey: input.step,
    workUnitKind: 'orchestration',
    effectSlot: input.step,
    operationFamily: input.kind,
    snapshotDigest: runDigest,
    authorityDigest: runDigest,
    budgetDigest: runDigest,
    request,
    lookupIdentity,
    availableAt: input.now.toISOString(),
    executeBy: later(input.now, 1),
    reconcileBy: later(input.now, 7),
    manualBy: later(input.now, 30)
  })
}

const markerOf = (runId: string, step: string) =>
  canonicalSha256({ contract: 'kitman-host-effect.v1', runId, step }).slice(0, 40)

/** How the gateway reports GitLab's 409 and GitHub's 422 for a second open ChangeRequest between the same branches. */
const isDuplicateRefusal = (error: Error): error is ForgeProviderError =>
  error instanceof ForgeConflictError || (error instanceof ForgeProviderError && error.code.endsWith('_HTTP_422'))

/**
 * Marks the ChangeRequest between two branches as the Team's, so any Run of the Team finds it again, and one opened
 * after it settled apart from it.
 */
const teamMarkerOf = (target: BranchChangeRequestTarget) =>
  canonicalSha256({
    contract: 'kitman-branch-change-request.v1',
    teamId: target.teamId,
    repoBindingId: target.repository.repoBindingId,
    source: target.sourceBranch,
    target: target.targetBranch,
    settled: target.settled
  }).slice(0, 40)

/**
 * Not a refusal: the program waits, and its retry looks the effect up by its marker before making it again.
 * `recordedUnknown` when the ledger holds its outcome as unknown.
 */
export class EffectUnconfirmedError extends ApplicationError {
  readonly recordedUnknown: boolean

  constructor(message: string, { recordedUnknown }: { readonly recordedUnknown: boolean }) {
    super(effectUnconfirmed, message)
    this.recordedUnknown = recordedUnknown
  }
}

const notPerformed = (kind: LedgerKind, where: string, performed: Exclude<Performed, 'applied'>) =>
  'rejected' in performed
    ? new ApplicationError('step_refused', `The forge refused the ${kind} on ${where}: ${performed.rejected}`)
    : new EffectUnconfirmedError(
        `Kitman could not confirm the ${kind} on ${where}${performed.unknown === undefined ? '' : ` (${performed.unknown})`}; it is looked up before any retry`,
        { recordedUnknown: performed.recorded }
      )

/** The effect was made, but the forge no longer shows it: looking again would find nothing either. */
const vanished = (kind: LedgerKind, where: string) =>
  new ApplicationError('step_refused', `Kitman made the ${kind} on ${where}, but the forge no longer shows it`)

/** How a merge ended, as its delivery grant's act records it. */
const mergeSettled = (result: MergeOutcome) => {
  switch (result.status) {
    case 'merged':
      return { outcome: 'merged', revision: result.revision } as const
    case 'moved':
      return { outcome: 'failed', detail: `The head moved to ${result.head}` } as const
    case 'conflict':
      return {
        outcome: 'failed',
        detail: `The forge would not merge it yet${result.reason === undefined ? '' : `: ${result.reason}`}`
      } as const
  }
}

/** How entering the forge's merge queue ended, as its delivery grant's act records it. */
const enqueueSettled = (entered: EnqueueOutcome, revision: string | undefined) => {
  switch (entered.status) {
    case 'queued':
      return { outcome: 'enqueued' } as const
    case 'merged':
      return { outcome: 'merged', revision } as const
    case 'moved':
      return { outcome: 'failed', detail: `The head moved to ${entered.head}` } as const
    case 'refused':
      return { outcome: 'refused', detail: entered.reason } as const
  }
}

/** An unreachable forge, for a read or before or after a write, leaves it to the program's retry, as a lost answer does. */
const waitingOnForge =
  (asked: string) =>
  <A, E extends Error, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.catchIf(effect, uncertainForgeAnswer, error =>
      Effect.fail(
        new EffectUnconfirmedError(
          `Kitman could not reach the forge for the ${asked} (${error.message}); it looks there again before any retry`,
          { recordedUnknown: false }
        )
      )
    )

/** Forge answers to a rerun that pass on their own: one that left out what Kitman reads, or a CI run not over yet. */
const passingRerunCode = /^MALFORMED_PROVIDER_RESPONSE$|_(?:CHECKS_INCOMPLETE|RUN_IN_PROGRESS)$/u

/** Settles a rerun of `what` the forge did not make: refused when it said no for good, and asked for again otherwise. */
const rerunSettled =
  (what: string) =>
  <A, E extends Error, R>(rerun: Effect.Effect<A, E, R>) =>
    rerun.pipe(
      Effect.catch((error): Effect.Effect<never, E | ApplicationError> => {
        if (error instanceof ApplicationError) return Effect.fail(error)

        const passing =
          uncertainForgeAnswer(error) || (error instanceof ForgeProviderError && passingRerunCode.test(error.code))

        if (passing) {
          const message = `Kitman could not confirm that the forge ran ${what} again: ${messageOf(error)}`

          return Effect.fail(new EffectUnconfirmedError(message, { recordedUnknown: false }))
        }

        return Effect.fail(
          rejection(error)
            ? new ApplicationError('step_refused', `The forge did not run ${what} again: ${messageOf(error)}`)
            : error
        )
      })
    )

/**
 * Makes the last branch of `chain`, each made from the one before it, making only those missing above the highest
 * that exists, and gives the last one's head.
 */
const ensureLayered = (
  writer: RunChangeRequests,
  chain: readonly { readonly branch: string; readonly from: string }[]
) =>
  Effect.gen(function* () {
    let missingFrom = 0

    for (const [index, made] of [...chain.entries()].reverse()) {
      const revision = yield* writer.branchHead({ branch: made.branch })

      if (revision === null) continue

      if (index === chain.length - 1) return { revision, created: false }

      missingFrom = index + 1
      break
    }

    let head = { revision: '', created: false }

    for (const made of chain.slice(missingFrom)) head = yield* writer.ensureBranch(made)

    return head
  })

/**
 * The kept branches of `chain` whose work its last starts from: none beneath a branch Kitman does not keep, such as a
 * maintenance line, once that is on the forge.
 */
const keptToStartFrom = (writer: RunChangeRequests, chain: readonly LayerBranch[]) =>
  Effect.gen(function* () {
    const kept: KeptBranch[] = []

    for (const made of chain.toReversed())
      if (made.kept) kept.unshift(made)
      else if ((yield* writer.branchHead({ branch: made.branch })) !== null) break

    return kept
  })

/**
 * The name a Run's integration branch takes the first time: its usual name unless another Run made a branch of that
 * name, which may hold another base and other work.
 */
const ownIntegrationBranch = (writer: RunChangeRequests, target: IntegrationTarget) =>
  Effect.gen(function* () {
    if (target.held === 'kept') return target.sourceBranch

    if (target.held === 'taken') return target.ownBranch

    return (yield* writer.branchHead({ branch: target.sourceBranch })) === null ? target.sourceBranch : target.ownBranch
  })

/** How long a Step waits on the forge to find whether a head is an approved revision, before leaving it to a Review. */
const inheritBudget = '5 seconds'

/** A repository's commits as its forge gives them, for walking a head down to an approved revision. */
const historyOf = (writer: RunChangeRequests): RevisionHistory => ({
  branchHead: branch => writer.branchHead({ branch }),
  contains: (revision, ancestor) => writer.contains({ revision, ancestor }),
  parents: revision => writer.parents({ revision })
})

/** Where people open Kitman, for what it links to from a forge. */
export const WebAppUrl = Context.Reference<string>('@kitman/application/WebAppUrl', {
  defaultValue: () => 'http://localhost:3010'
})

export const HostEffectsLive = Layer.effect(
  HostEffects,
  Effect.gen(function* () {
    const programs = yield* ProgramRunStore
    const events = yield* EventService
    const ledger = yield* ExternalEffectLedger
    const forges = yield* ForgeWrites
    const webAppUrl = yield* WebAppUrl

    const linkingRunFiles = (body: string, runId: string) =>
      withRunFileAddresses(body, fileId => webAddress(webAppUrl, runFileLink(runId, fileId)))

    const db = yield* KitmanDb
    const histories = yield* ReleaseHistories
    const notifications = yield* Notifications

    const withHistories = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(KitmanDb, db),
        Effect.provideService(ReleaseHistories, histories),
        Effect.provideService(Notifications, notifications)
      )

    /** Refuses a Surface whose `baseCommit` is not on the first of its `branches` that exists. */
    const requireOnTarget = (ref: SurfaceRef, { repository, branches }: Omit<SurfaceStanding, 'definition'>) =>
      Effect.gen(function* () {
        const forge = yield* forges.changeRequests(repository)

        let target: { readonly branch: string; readonly head: string } | undefined

        for (const branch of branches) {
          const head = yield* forge.branchHead({ branch })

          if (head === null) continue
          target = { branch, head }
          break
        }

        if (target === undefined || !(yield* forge.contains({ revision: target.head, ancestor: ref.baseCommit })))
          return yield* surfaceRefused(
            'SurfaceCommitRefused',
            `Surface ${ref.name} was read at ${ref.baseCommit}, which is not on the target branch ${target?.branch ?? branches.join(' or ')}`
          )
      })

    /** The Surface the `captureBaseline` Step under `lease` captures, refused as `requireOnTarget` refuses it. */
    const standingBaseline = (lease: ProgramLease) =>
      Effect.gen(function* () {
        const { surface, ...standing } = yield* programs.baselineStanding(lease)

        yield* requireOnTarget(surface, standing)

        return surface
      })

    const postComment = (
      lease: ProgramLease,
      step: string,
      effect: Extract<HostEffect, { readonly kind: 'post_comment' }>
    ) =>
      Effect.gen(function* () {
        const target = yield* programs.hostEffectTarget(lease, {
          capability: effect.kind,
          changeRequestId: effect.changeRequestId
        })

        const comments = yield* forges.comments(target.repository)
        const now = yield* currentDate
        const marker = markerOf(target.runId, step)

        const prepared = yield* prepareIn(ledger, {
          workUnitId: lease.workUnitId,
          step,
          kind: effect.kind,
          target,
          writer: comments,
          resourceKind: 'change_request_comment',
          parentResourceId: target.changeRequestNumber,
          marker,
          normalizedRequest: {
            bodyDigest: canonicalSha256(effect.body),
            ...(effect.threadId === undefined ? undefined : { threadId: effect.threadId }),
            ...(effect.summary === undefined ? undefined : { summary: effect.summary }),
            ...(effect.anchors === undefined ? undefined : { anchorsDigest: canonicalSha256(effect.anchors) })
          },
          now
        })

        const number = target.changeRequestNumber
        const { threadId, summary, anchors } = effect
        const body = linkingRunFiles(effect.body, target.runId)

        const performed = yield* throughLedger(ledger, {
          prepared,
          ownerId: lease.leaseOwnerId,
          now: now.toISOString(),
          execute:
            anchors !== undefined
              ? comments.anchor({ number, anchors, marker })
              : summary !== undefined
                ? comments.upsert({ number, key: summary, body })
                : threadId === undefined
                  ? comments.post({ number, body, marker })
                  : comments.reply({ number, threadId, body, marker }),
          lookup:
            anchors !== undefined
              ? comments.findAnchored({ number, count: anchors.length, marker })
              : summary !== undefined
                ? comments.findUpserted({ number, key: summary, body })
                : threadId === undefined
                  ? comments.find({ number, marker })
                  : comments.findReply({ number, threadId, marker })
        })

        if (performed !== 'applied')
          return yield* notPerformed(effect.kind, `ChangeRequest "${effect.changeRequestId}"`, performed)
      }).pipe(waitingOnForge(effect.kind))

    /**
     * Records Kitman's approval of a ChangeRequest's head when it is an approved revision, as the
     * `change_request.approval` Event a Run waiting on one wakes to. A forge that cannot say leaves it to a Review.
     */
    const inheritOnOpen = (lease: ProgramLease, writer: RunChangeRequests, changeRequestId: string, number: string) =>
      Effect.gen(function* () {
        const { head } = yield* writer.pipeline({ number })

        const inherited = yield* programs.inheritApproval(lease, { changeRequestId, head }, historyOf(writer))

        if (inherited?.head === true) yield* events.ingest(inheritedApprovalEvent(inherited, yield* currentDate))
      }).pipe(
        Effect.timeout(inheritBudget),
        Effect.orElseSucceed(() => undefined)
      )

    /**
     * Once the Run merged `changeRequestId`, records Kitman's approval of each open ChangeRequest whose head is its merge
     * revision, should the forge's Event of that head have been handled before the merge was recorded.
     */
    const inheritOnMerged = (lease: ProgramLease, writer: RunChangeRequests, changeRequestId: string) =>
      Effect.gen(function* () {
        const inherited = yield* programs.inheritOnMerge(lease, changeRequestId, historyOf(writer))
        const now = yield* currentDate

        yield* Effect.forEach(inherited, approval => events.ingest(inheritedApprovalEvent(approval, now)), {
          discard: true
        })
      }).pipe(
        Effect.timeout(inheritBudget),
        Effect.orElseSucceed(() => undefined)
      )

    /**
     * The Run has one ChangeRequest, marked as its own. A Step opens it once; when it is already open, because an
     * earlier Step opened it or a crash kept the journal from recording this one, the Step updates it instead.
     */
    const openChangeRequest = (
      lease: ProgramLease,
      step: string,
      effect: Extract<HostEffect, { readonly kind: 'change_request' }>
    ) =>
      Effect.gen(function* () {
        const target = yield* programs.changeRequestTarget(lease, effect.integration)
        const writer = yield* forges.changeRequests(target.repository)
        const now = yield* currentDate

        const marker = markerOf(
          target.openedByRunId,
          effect.integration === undefined ? 'change_request' : `change_request:${effect.integration}`
        )

        const lookup = writer.find({ sourceBranch: target.sourceBranch, effectMarker: marker })
        const body = linkingRunFiles(effect.body, target.runId)

        const rewrite = (number: string) => writer.rewrite({ number, title: effect.title, body, effectMarker: marker })

        const prepared = yield* prepareIn(ledger, {
          workUnitId: lease.workUnitId,
          step,
          kind: effect.kind,
          target,
          writer,
          resourceKind: 'change_request',
          parentResourceId: target.sourceBranch,
          marker,
          normalizedRequest: { bodyDigest: canonicalSha256({ title: effect.title, body: effect.body }) },
          now
        })

        let opened: RunChangeRequest | undefined

        const execute = Effect.gen(function* () {
          const existing = yield* lookup

          opened =
            existing === null
              ? yield* writer.open({
                  sourceBranch: target.sourceBranch,
                  targetBranch: target.targetBranch,
                  title: effect.title,
                  body,
                  effectMarker: marker
                })
              : yield* rewrite(existing.number)

          return { id: opened.number }
        })

        const performed = yield* throughLedger(ledger, {
          prepared,
          ownerId: lease.leaseOwnerId,
          now: now.toISOString(),
          execute,
          lookup: Effect.map(lookup, found => (found === null ? null : { id: found.number }))
        })

        if (performed !== 'applied')
          return yield* notPerformed(effect.kind, `branch "${target.sourceBranch}"`, performed)

        // Applied before this call: the Step's request is written again over what is there.
        if (opened === undefined) {
          const found = yield* lookup

          if (found === null) return yield* vanished(effect.kind, `branch "${target.sourceBranch}"`)
          opened = yield* rewrite(found.number)
        }

        // Only the row takes the webhooks' id: the ledger's identity stays the path, so an earlier prepare still replays.
        const repository = { ...target.repository, providerRepositoryId: yield* writer.repositoryId }

        const recorded = yield* programs.recordChangeRequest(
          lease,
          { ...target, repository },
          { ...opened, title: effect.title }
        )

        yield* inheritOnOpen(lease, writer, recorded.id, opened.number)

        if (target.supersedes !== undefined) yield* closeSuperseded(target, target.supersedes, recorded.url)

        return { id: recorded.id, number: recorded.number, url: recorded.url }
      }).pipe(waitingOnForge(effect.kind))

    const branchChangeRequest = (
      lease: ProgramLease,
      request: Parameters<HostEffects['Service']['branchChangeRequest']>[1]
    ): Effect.Effect<BranchChangeRequestOutcome, Error> =>
      Effect.gen(function* () {
        const target = yield* programs.branchChangeRequestTarget(lease, request)
        const { held } = target

        if (held !== undefined && held.teamId !== target.teamId)
          return { status: 'elsewhere', team: held.team } as const

        const writer = yield* forges.changeRequests(target.repository)
        const now = yield* currentDate
        const marker = teamMarkerOf(target)
        const where = `"${target.sourceBranch}" into "${target.targetBranch}"`
        const lookup = writer.find({ sourceBranch: target.sourceBranch, effectMarker: marker })
        const openNow = writer.openBetween({ sourceBranch: target.sourceBranch, targetBranch: target.targetBranch })

        const body = linkingRunFiles(request.body, target.runId)

        const rewrite = (number: string) => writer.rewrite({ number, title: request.title, body, effectMarker: marker })

        const record = (opened: RunChangeRequest & { readonly title: string }, by: 'run' | 'person') =>
          Effect.gen(function* () {
            const repository = { ...target.repository, providerRepositoryId: yield* writer.repositoryId }

            const recorded = yield* programs.recordChangeRequest(lease, { ...target, repository }, { ...opened, by })
            yield* inheritOnOpen(lease, writer, recorded.id, opened.number)

            return { status: 'open', ...recorded } as const
          })

        const open = yield* openNow

        if (open !== null && open.effectMarker !== marker) {
          if (held !== undefined)
            return {
              status: 'open',
              id: held.id,
              number: held.number,
              url: held.url,
              opened: held.openedByRun
            } as const

          // Unrecorded and marked, but not as this Team's: Kitman opened it for another Team or Run.
          if (open.effectMarker !== null) return { status: 'elsewhere', team: 'another Team' } as const

          return yield* record(open, 'person')
        }

        if (open === null && (yield* writer.includes({ source: target.sourceBranch, target: target.targetBranch })))
          return { status: 'nothing' } as const

        const prepared = yield* prepareIn(ledger, {
          workUnitId: lease.workUnitId,
          step: request.step,
          kind: 'change_request',
          target,
          writer,
          resourceKind: 'change_request',
          parentResourceId: target.sourceBranch,
          marker,
          normalizedRequest: {
            bodyDigest: canonicalSha256({ title: request.title, body: request.body, target: target.targetBranch })
          },
          now
        })

        let opened: RunChangeRequest | undefined

        // Another Run of the Team can open it between the lookup and this open, and the forge then refuses a second.
        const openOrJoin = writer
          .open({
            sourceBranch: target.sourceBranch,
            targetBranch: target.targetBranch,
            title: request.title,
            body,
            effectMarker: marker
          })
          .pipe(
            Effect.catchIf(isDuplicateRefusal, error =>
              Effect.flatMap(openNow, raced =>
                raced?.effectMarker === marker ? rewrite(raced.number) : Effect.fail(error)
              )
            )
          )

        const execute = Effect.gen(function* () {
          const existing = yield* lookup

          opened = existing === null ? yield* openOrJoin : yield* rewrite(existing.number)

          return { id: opened.number }
        })

        const performed = yield* throughLedger(ledger, {
          prepared,
          ownerId: lease.leaseOwnerId,
          now: now.toISOString(),
          execute,
          lookup: Effect.map(lookup, found => (found === null ? null : { id: found.number }))
        })

        if (performed !== 'applied') return yield* notPerformed('change_request', where, performed)

        // Applied earlier: rewrite it.
        if (opened === undefined) {
          const found = yield* lookup

          if (found === null) return yield* vanished('change_request', where)
          opened = yield* rewrite(found.number)
        }

        return yield* record({ ...opened, title: request.title }, 'run')
      }).pipe(waitingOnForge('change_request'))

    /** Closes the ChangeRequest a fresh start replaced, pointing at the new one; once, however often it is asked. */
    const closeSuperseded = (
      target: RunChangeRequestTarget,
      superseded: NonNullable<RunChangeRequestTarget['supersedes']>,
      replacement: string
    ) =>
      Effect.gen(function* () {
        const comments = yield* forges.comments(target.repository)
        const marker = markerOf(target.runId, 'supersedes')

        if ((yield* comments.find({ number: superseded.number, marker })) === null)
          yield* comments.post({
            number: superseded.number,
            body: `Replaced by ${replacement}, which a fresh start of this Task opened.`,
            marker
          })
        yield* (yield* forges.changeRequests(target.repository)).close({ number: superseded.number })
      })

    const writeBack = (lease: ProgramLease, effect: Extract<HostEffect, { readonly kind: 'write_back' }>) =>
      programs.recordWriteBack(
        lease,
        effect.milestone === 'started' || effect.milestone === 'failed' || effect.milestone === 'blocked'
          ? effect.milestone
          : undefined
      )

    /**
     * Holds a merge or tag in a Mission to its delivery grant, and gives `settle`, which settles the act this attempt or
     * an earlier one recorded and does nothing when there is none. A refused retry of an attempt that may have acted
     * passes when `landed` finds that it did, since nothing is left to refuse.
     */
    const heldToGrant = <Settled>(
      authorized: Effect.Effect<DeliveryAuthorization, Error>,
      settle: (
        settled: Settled | { readonly outcome: 'refused'; readonly detail: string }
      ) => Effect.Effect<void, Error>,
      landed: () => Effect.Effect<boolean, Error>
    ) =>
      authorized.pipe(
        Effect.as(settle),
        Effect.catchIf(
          error => error instanceof DeliveryGrantRequired,
          refused =>
            Effect.gen(function* () {
              if (refused.acted) {
                if (yield* landed()) return settle

                yield* settle({ outcome: 'refused', detail: refused.message })
              }

              return yield* refused
            })
        )
      )

    const mergeAllowed = (
      lease: ProgramLease,
      { runId }: { readonly runId: string },
      request: { readonly step: string; readonly changeRequestId: string; readonly head: string | undefined },
      landed: () => Effect.Effect<boolean, Error>
    ) =>
      heldToGrant(
        programs.authorizeMerge(lease, request),
        (settled: Omit<Parameters<typeof programs.settleMerge>[0], 'runId' | 'stepKey'>) =>
          programs.settleMerge({ runId, stepKey: request.step, ...settled }),
        landed
      )

    const merge = (
      lease: ProgramLease,
      step: string,
      changeRequestId: string,
      head: string | undefined,
      rebase: boolean | undefined
    ) =>
      Effect.gen(function* () {
        const target = yield* programs.hostEffectTarget(lease, { capability: 'merge_change_request', changeRequestId })
        const writer = yield* forges.changeRequests(target.repository)
        const number = target.changeRequestNumber

        const settle = yield* mergeAllowed(lease, target, { step, changeRequestId, head }, () =>
          Effect.map(writer.findMerge({ number }), found => found !== null)
        )

        const now = yield* currentDate
        const marker = markerOf(target.runId, step)

        const prepared = yield* prepareIn(ledger, {
          workUnitId: lease.workUnitId,
          step,
          kind: 'merge_change_request',
          target,
          writer,
          resourceKind: 'change_request_merge',
          parentResourceId: number,
          marker,
          normalizedRequest: { bodyDigest: canonicalSha256({ merge: number }) },
          now
        })

        let outcome: MergeOutcome | undefined

        const performed = yield* throughLedger(ledger, {
          prepared,
          ownerId: lease.leaseOwnerId,
          now: now.toISOString(),
          execute: Effect.map(
            writer.merge({
              number,
              effectMarker: marker,
              ...(head === undefined ? undefined : { head }),
              ...(rebase === undefined ? undefined : { rebase })
            }),
            merged => {
              outcome = merged

              return { id: merged.status === 'merged' ? merged.revision : merged.status }
            }
          ),
          lookup: Effect.map(writer.findMerge({ number }), found => (found === null ? null : { id: found.revision })),
          lookupRefused: true
        })

        if (performed !== 'applied') {
          const failure = notPerformed('merge_change_request', `ChangeRequest "${changeRequestId}"`, performed)

          // An unconfirmed merge may have landed: its retry looks it up, and settles it then.
          if (!(failure instanceof EffectUnconfirmedError))
            yield* settle({ outcome: 'failed', detail: failure.message })

          return yield* failure
        }

        const found = outcome === undefined ? yield* writer.findMerge({ number }) : undefined

        // A merge found rather than made may be a person's, of a head pushed after the one that was checked.
        const foundHead =
          found === null || found === undefined || head === undefined || rebase === true
            ? undefined
            : (yield* writer.pipeline({ number })).head

        const result: MergeOutcome =
          outcome ??
          (found === null || found === undefined
            ? ({ status: 'conflict' } as const)
            : foundHead !== undefined && foundHead.toLowerCase() !== head?.toLowerCase()
              ? ({ status: 'moved', head: foundHead } as const)
              : ({ status: 'merged', revision: found.revision } as const))

        yield* settle(mergeSettled(result))

        if (result.status === 'merged') {
          // A merge commit's parents tie it to the head that merged; unread, it carries no approval.
          const commit = yield* Effect.all({
            parents: writer.parents({ revision: result.revision }),
            head: Effect.map(writer.pipeline({ number }), pipeline => pipeline.head)
          }).pipe(Effect.orElseSucceed(() => undefined))

          if (head !== undefined && outcome?.status === 'merged' && outcome.rebasedTo !== undefined)
            yield* programs.carryRebased(lease, { changeRequestId, from: head, to: outcome.rebasedTo })

          yield* programs.recordMerged(lease, changeRequestId, result.revision, commit)
          yield* inheritOnMerged(lease, writer, changeRequestId)
        }

        return result
      }).pipe(waitingOnForge('merge_change_request'))

    /** What a tag a live grant may cover ships, and the revision that was read; undefined when it cannot be read. */
    const untagged = (...[repository, release]: Parameters<typeof readUntaggedRelease>) =>
      withHistories(readUntaggedRelease(repository, release)).pipe(
        Effect.catch(error => Effect.as(Effect.logWarning('release_commits_unread', error.message), undefined))
      )

    /** Reads the Release's commits now; one it cannot read in time stays `pending` for the periodic read. */
    const readReleased = (releaseId: string) =>
      withHistories(readPendingRelease(releaseId)).pipe(
        Effect.timeout('1 minute'),
        Effect.asVoid,
        Effect.catch(error => Effect.logWarning('release_unread', error.message))
      )

    const release = (
      lease: ProgramLease,
      request: Parameters<HostEffects['Service']['release']>[1]
    ): Effect.Effect<RunRelease, Error> =>
      Effect.gen(function* () {
        const target = yield* programs.repositoryTarget(lease, 'publish_release')
        const writer = yield* forges.releases(target.repository)
        const marker = markerOf(target.runId, request.step)
        const ref = request.revision ?? target.baseBranch
        const prerelease = request.prerelease ?? tagVersion(request.tag).prerelease
        const lookup = writer.find({ tag: request.tag, effectMarker: marker })
        const { step, tag, revision, branch } = request

        const ships = (yield* programs.tagNeedsCommits(lease, { step, tag, revision, branch }))
          ? yield* untagged(target.repository, {
              tag,
              previousTag: request.previousTag,
              ref,
              ...(fullRevision.test(ref.toLowerCase()) ? { revision: ref } : undefined)
            })
          : undefined

        const settle = yield* heldToGrant(
          programs.authorizeTag(lease, { step, tag, revision, branch, ships }),
          (settled: Omit<Parameters<typeof programs.settleTag>[0], 'runId' | 'stepKey'>) =>
            programs.settleTag({ runId: target.runId, stepKey: step, ...settled }),
          () =>
            Effect.map(lookup, found => found !== null).pipe(
              // The tag is there without this Step's marker, so the Step did not make it.
              Effect.catchIf(
                error => !uncertainForgeAnswer(error),
                () => Effect.succeed(false)
              )
            )
        )

        const now = yield* currentDate

        const prepared = yield* prepareIn(ledger, {
          workUnitId: lease.workUnitId,
          step: request.step,
          kind: 'publish_release',
          target,
          writer,
          resourceKind: 'release',
          parentResourceId: request.tag,
          marker,
          normalizedRequest: {
            bodyDigest: canonicalSha256({ tag: request.tag, ref, title: request.title, notes: request.notes })
          },
          now
        })

        let published: RunRelease | undefined

        const performed = yield* throughLedger(ledger, {
          prepared,
          ownerId: lease.leaseOwnerId,
          now: now.toISOString(),
          execute: Effect.map(
            writer.publish({
              tag: request.tag,
              // A branch's head may have moved since the grant was checked against its commits.
              ref: ships?.revision ?? ref,
              title: request.title,
              notes: request.notes,
              prerelease,
              effectMarker: marker
            }),
            release => {
              published = release

              return { id: release.tag }
            }
          ),
          lookup: Effect.map(lookup, found => (found === null ? null : { id: found.tag }))
        })

        const where = `tag "${request.tag}"`

        if (performed !== 'applied') {
          const failure = notPerformed('publish_release', where, performed)

          // An unconfirmed tag may be there: its retry looks it up, and settles it then.
          if (!(failure instanceof EffectUnconfirmedError))
            yield* settle({ outcome: 'failed', detail: failure.message })

          return yield* failure
        }

        const released = published ?? (yield* lookup)

        if (released === null) {
          const failure = vanished('publish_release', where)

          yield* settle({ outcome: 'failed', detail: failure.message })

          return yield* failure
        }

        yield* settle({ outcome: 'tagged', revision: released.revision })

        const releaseId = yield* programs.recordReleased(lease, {
          tag: released.tag,
          revision: released.revision,
          url: released.url,
          title: request.title,
          notes: request.notes,
          prerelease,
          ...(request.previousTag === undefined ? undefined : { previousTag: request.previousTag }),
          ...(request.branch === undefined ? undefined : { branch: request.branch }),
          ...(request.squashed === true ? { squashed: true } : undefined)
        })

        if (releaseId !== undefined) yield* readReleased(releaseId)

        return released
      }).pipe(waitingOnForge('publish_release'))

    const recordRelease = (lease: ProgramLease, request: Parameters<HostEffects['Service']['recordRelease']>[1]) =>
      Effect.gen(function* () {
        const target = yield* programs.repositoryTarget(lease, 'publish_release')
        const writer = yield* forges.releases(target.repository)
        const found = yield* writer.tagged({ tag: request.tag })

        if (found === null)
          return yield* new ApplicationError(
            'step_refused',
            `TAG_MISSING: tag "${request.tag}" is not on the repository`
          )

        if (found.revision.toLowerCase() !== request.revision.toLowerCase())
          return yield* new ApplicationError(
            'step_refused',
            `TAG_ELSEWHERE: tag "${request.tag}" points at ${found.revision}, not ${request.revision}`
          )

        yield* programs.recordReleased(lease, {
          tag: request.tag,
          revision: found.revision,
          ...(found.url === undefined ? undefined : { url: found.url }),
          title: found.title !== undefined && found.title !== '' ? found.title : request.title,
          notes: found.notes ?? request.notes,
          prerelease: found.prerelease === true || tagVersion(request.tag).prerelease,
          ...(request.previousTag === undefined ? undefined : { previousTag: request.previousTag }),
          ...(request.branch === undefined ? undefined : { branch: request.branch }),
          takeOver: false
        })

        return {
          tag: request.tag,
          revision: found.revision,
          ...(found.url === undefined ? undefined : { url: found.url })
        }
      }).pipe(waitingOnForge('publish_release'))

    const prepareCommandRelease = (
      lease: ProgramLease,
      request: Parameters<HostEffects['Service']['prepareCommandRelease']>[1]
    ) =>
      Effect.gen(function* () {
        const target = yield* programs.repositoryTarget(lease, 'publish_release')
        const branch = request.branch ?? target.baseBranch
        const releases = yield* forges.releases(target.repository)
        const config = yield* releases.releaseCommand({ revision: request.revision })

        if (config.status === 'none') return { status: 'none' as const }

        if (config.status === 'unread')
          return {
            status: 'unverifiable' as const,
            tag: request.tag,
            reason: `Unable to read commands.release for "${request.tag}" at ${request.revision}`,
            detail: config.reason
          }

        const crs = yield* forges.changeRequests(target.repository)

        const { tagged, preRunBranchHead, preRunTags } = yield* Effect.all({
          tagged: releases.tagged({ tag: request.tag }),
          preRunBranchHead: crs.branchHead({ branch }),
          preRunTags: releases.listTags()
        })

        const hasListedTag = Object.hasOwn(preRunTags, request.tag)
        const listedRevision = hasListedTag ? preRunTags[request.tag] : undefined

        if (
          tagged === null
            ? hasListedTag
            : listedRevision === undefined || tagged.revision.toLowerCase() !== listedRevision.toLowerCase()
        )
          return {
            status: 'unverifiable' as const,
            tag: request.tag,
            reason: `Unable to snapshot forge state before releasing "${request.tag}"`,
            detail: `Tag reads disagreed for "${request.tag}": tagged=${tagged?.revision ?? 'absent'}, listTags=${listedRevision ?? 'absent'}`
          }

        if (tagged !== null) {
          const sameRevision = tagged.revision.toLowerCase() === request.revision.toLowerCase()
          const releasedByOther = sameRevision && tagged.url !== undefined

          return {
            status: 'taken' as const,
            tag: request.tag,
            reason: releasedByOther
              ? `TAG_RELEASED: tag "${request.tag}" is already released at ${tagged.revision}`
              : sameRevision
                ? `TAG_EXISTS: tag "${request.tag}" already exists at ${tagged.revision}`
                : `TAG_ELSEWHERE: tag "${request.tag}" already points at ${tagged.revision}`,
            releasedByOther
          }
        }

        return {
          status: 'ready' as const,
          branch,
          preRunBranchHead,
          preRunTags
        }
      }).pipe(waitingOnForge('publish_release'))

    const prepareReleaseShips = (
      lease: ProgramLease,
      request: Parameters<HostEffects['Service']['prepareReleaseShips']>[1]
    ) =>
      Effect.gen(function* () {
        const target = yield* programs.repositoryTarget(lease, 'publish_release')
        const { step, tag, revision, previousTag, branch } = request

        if (!(yield* programs.tagNeedsCommits(lease, { step, tag, revision, branch }))) return undefined

        const ships = yield* untagged(target.repository, {
          tag,
          previousTag,
          ref: revision,
          ...(fullRevision.test(revision.toLowerCase()) ? { revision } : undefined)
        })

        if (ships === undefined) return undefined

        const branches = [
          ...new Set(
            [branch, target.baseBranch, target.defaultTargetBranch].filter((name): name is string => name !== undefined)
          )
        ]

        return { branches, commits: ships.commits, complete: ships.complete } satisfies ReleaseShippedCommits
      })

    const verifyCommandReleaseEffect = (
      lease: ProgramLease,
      request: Parameters<HostEffects['Service']['verifyCommandRelease']>[1]
    ) =>
      Effect.gen(function* () {
        const target = yield* programs.repositoryTarget(lease, 'publish_release')

        yield* programs.requireCommandReleaseStep(lease, {
          stepKey: request.commandStep,
          tag: request.tag,
          revision: request.revision
        })

        const readers = yield* Effect.all({
          writer: forges.releases(target.repository),
          crs: forges.changeRequests(target.repository)
        }).pipe(
          Effect.map(value => ({ ok: true as const, value })),
          Effect.catch(error =>
            Effect.succeed({
              ok: false as const,
              result: {
                status: 'unverifiable' as const,
                tag: request.tag,
                reason: `Unable to verify release tag "${request.tag}" on the forge`,
                detail: error.message
              }
            })
          )
        )

        if (!readers.ok) return readers.result

        const { writer, crs } = readers.value

        const verified = yield* verifyCommandRelease(
          {
            tag: request.tag,
            expectedRevision: request.revision,
            branch: request.branch,
            preRunBranchHead: request.preRunBranchHead,
            preRunTags: request.preRunTags,
            commandStatus: request.commandStatus
          },
          {
            releases: { tagged: writer.tagged, listTags: writer.listTags },
            changeRequests: { branchHead: crs.branchHead, contains: crs.contains },
            recordRelease: found =>
              Effect.gen(function* () {
                const prerelease =
                  found.prerelease === true || request.prerelease === true || tagVersion(found.tag).prerelease

                const releaseId = yield* programs.recordReleased(lease, {
                  tag: found.tag,
                  revision: found.revision,
                  ...(found.url === undefined ? undefined : { url: found.url }),
                  title: found.title !== undefined && found.title !== '' ? found.title : request.title,
                  notes: found.notes ?? request.notes,
                  prerelease,
                  ...(request.previousTag === undefined ? undefined : { previousTag: request.previousTag }),
                  branch: request.branch,
                  ...(request.squashed === true ? { squashed: true } : undefined)
                })

                if (releaseId !== undefined) yield* readReleased(releaseId)
              })
          }
        )

        yield* programs.settleCommandReleaseTagAct({
          runId: target.runId,
          stepKey: request.commandStep,
          outcome: verified
        })

        if (verified.status === 'published' || verified.status === 'command-failed-after-push') {
          const { url, title, notes, prerelease, ...base } = verified

          return {
            ...base,
            ...(url === undefined ? undefined : { url }),
            ...(title === undefined ? undefined : { title }),
            ...(notes === undefined ? undefined : { notes }),
            ...(prerelease === undefined ? undefined : { prerelease })
          }
        }

        return verified
      })

    return HostEffects.of({
      release,
      recordRelease,
      prepareCommandRelease,
      prepareReleaseShips,
      verifyCommandRelease: verifyCommandReleaseEffect,
      integrationBranch: (lease, repoBindingId, base) =>
        Effect.gen(function* () {
          const target = yield* programs.integrationTarget(lease, repoBindingId, base)
          const writer = yield* forges.changeRequests(target.repository)

          const made = (branch: string) =>
            ensureLayered(writer, [...(target.madeFirst ?? []), { branch, from: target.targetBranch }])

          /** Holds the Run back until the kept branches the source branch starts from have their bases' recent work. */
          const upToDate = Effect.gen(function* () {
            const behind = yield* behindBranchOf(
              db,
              writer,
              { id: target.repository.repoBindingId, workspaceId: target.workspaceId, teamId: target.teamId },
              yield* keptToStartFrom(writer, target.startsFrom ?? [])
            ).pipe(Effect.provideService(Notifications, notifications))

            if (behind !== undefined) return yield* new EffectUnconfirmedError(behind, { recordedUnknown: false })
          })

          if (!('held' in target) || target.held === 'recorded') {
            if (!('held' in target)) yield* upToDate
            const head = yield* made(target.sourceBranch)

            return {
              repoBindingId: target.repository.repoBindingId,
              branch: target.sourceBranch,
              revision: head.revision,
              created: head.created
            }
          }

          const branch = yield* ownIntegrationBranch(writer, target)

          if ((yield* writer.branchHead({ branch })) === null) yield* upToDate
          const head = yield* made(branch)

          const recorded = yield* programs.recordIntegrationBranch(lease, {
            repoBindingId: target.repository.repoBindingId,
            branch,
            baseBranch: target.targetBranch,
            baseRevision: head.created ? head.revision : null
          })

          const kept = recorded === branch ? head : yield* made(recorded)

          return {
            repoBindingId: target.repository.repoBindingId,
            branch: recorded,
            revision: kept.revision,
            created: kept.created
          }
        }).pipe(waitingOnForge('integration branch')),
      blockersInBase: (lease, { ticket }) =>
        Effect.gen(function* () {
          const found = yield* programs.blockerDeliveries(lease, ticket)

          if (found === undefined) return { status: 'none' } as const

          const readAt = (yield* currentDate).toISOString()
          const writer = yield* forges.changeRequests(found.repository)

          const headOf = (given: NonNullable<typeof found.madeFrom>) =>
            Effect.gen(function* () {
              for (const branch of [given.branch, ...(given.else ?? [])]) {
                const revision = yield* writer.branchHead({ branch })

                if (revision !== null) return { branch, revision }
              }

              return yield* new ApplicationError('step_refused', `The forge has no branch "${given.branch}"`)
            })

          const base =
            found.base.revision === undefined
              ? yield* headOf(found.base)
              : { branch: found.base.branch, revision: found.base.revision }

          const madeFrom = found.madeFrom === undefined ? undefined : yield* headOf(found.madeFrom)

          const holds = (head: { readonly revision: string }, revisions: readonly string[]) =>
            Effect.gen(function* () {
              for (const ancestor of revisions)
                if (yield* writer.contains({ revision: head.revision, ancestor })) return true

              return false
            })

          const blockers = yield* Effect.forEach(found.blockers, ({ changes, ...blocker }) =>
            Effect.gen(function* () {
              const held = yield* Effect.forEach(changes, revisions =>
                Effect.gen(function* () {
                  const inBase = yield* holds(base, revisions)

                  return { inBase, beneath: madeFrom === undefined ? inBase : yield* holds(madeFrom, revisions) }
                })
              )

              return {
                ...blocker,
                state: held.every(({ inBase }) => inBase)
                  ? held.every(({ beneath }) => beneath)
                    ? 'landed'
                    : 'merged_in'
                  : held.every(({ inBase, beneath }) => inBase || beneath)
                    ? 'behind'
                    : 'missing'
              } as const
            })
          )

          return {
            status: 'read',
            repoBindingId: found.repository.repoBindingId,
            base,
            ...(madeFrom === undefined ? undefined : { madeFrom }),
            ...(found.start === undefined ? undefined : { start: found.start }),
            blockers,
            readAt
          } as const
        }).pipe(waitingOnForge("blockers' changes")),
      branch: (lease, request) =>
        Effect.gen(function* () {
          const target = yield* programs.branchTarget(lease, request.repoBindingId)
          const writer = yield* forges.changeRequests(target.repository)

          const head = yield* writer.ensureBranch({
            branch: request.branch,
            from: request.from ?? target.defaultBranch
          })

          return {
            repoBindingId: target.repository.repoBindingId,
            branch: request.branch,
            revision: head.revision,
            created: head.created
          }
        }).pipe(waitingOnForge('branch')),
      branchChangeRequest,
      merge: (lease, { step, changeRequestId, head, rebase }) => merge(lease, step, changeRequestId, head, rebase),
      branchPipeline: (lease, { branch, requiredBy }) =>
        Effect.gen(function* () {
          const target = yield* programs.repositoryTarget(lease, 'read_change_request')
          const readAt = (yield* currentDate).toISOString()
          const reader = yield* forges.changeRequests(target.repository)
          const read = yield* reader.pipelineAt({ branch })

          if (read === null) return { status: 'none', jobs: [], readAt } as const

          const status = read.jobs.length === 0 ? 'none' : pipelineOf(read.jobs)

          return {
            ...read,
            status,
            readAt,
            ...(status === 'failed' && requiredBy !== undefined
              ? yield* branchFailureRead(reader, { requiredBy, jobs: read.jobs })
              : undefined)
          } as const
        }).pipe(waitingOnForge("branch's pipeline")),
      greenRevision: (lease, revisions) =>
        Effect.gen(function* () {
          const repository = yield* programs.verifiedRepository(lease)

          if (repository === undefined || revisions.length === 0) return undefined
          const reader = yield* forges.changeRequests(repository)

          // GitHub ends one suite at a time, so the pass Kitman heard of may not have been the whole pipeline's.
          for (const revision of revisions) if (provesCommit(yield* reader.checksAt({ revision }))) return revision

          return undefined
        }).pipe(
          // Without the forge's word its checks run, as they would have.
          Effect.catch(error => Effect.as(Effect.logWarning('gate_proof_unread', error.message), undefined))
        ),
      mergeQueue: (lease, { changeRequestId, logs }) =>
        Effect.gen(function* () {
          const target = yield* programs.hostEffectTarget(lease, { capability: 'read_change_request', changeRequestId })
          const readAt = (yield* currentDate).toISOString()

          const queue = yield* (yield* forges.changeRequests(target.repository)).mergeQueue({
            number: target.changeRequestNumber,
            ...(logs === true ? { logs } : undefined)
          })

          yield* programs.recordMergeQueued({ workspaceId: target.workspaceId, changeRequestId, queued: queue.queued })

          return { ...queue, readAt }
        }).pipe(waitingOnForge('merge queue')),
      // The forge pins the head and holds one entry a ChangeRequest, so a repeat needs no ledger entry.
      enqueue: (lease, { step, changeRequestId, head }) =>
        Effect.gen(function* () {
          const target = yield* programs.hostEffectTarget(lease, {
            capability: 'merge_change_request',
            changeRequestId
          })

          const forge = yield* forges.changeRequests(target.repository)
          const number = target.changeRequestNumber

          const settle = yield* mergeAllowed(lease, target, { step, changeRequestId, head }, () =>
            Effect.gen(function* () {
              return (yield* forge.mergeQueue({ number })).queued || (yield* forge.findMerge({ number })) !== null
            })
          )

          const entered = yield* forge
            .enqueue({ number, head })
            .pipe(
              Effect.tapError(error =>
                rejection(error) ? settle({ outcome: 'failed', detail: messageOf(error) }) : Effect.void
              )
            )

          const merged =
            entered.status === 'merged'
              ? yield* forge.findMerge({ number }).pipe(Effect.orElseSucceed(() => null))
              : undefined

          yield* settle(enqueueSettled(entered, merged?.revision))

          if (entered.status === 'queued')
            yield* programs.recordMergeQueued({ workspaceId: target.workspaceId, changeRequestId, queued: true })

          return entered
        }).pipe(waitingOnForge('place in the merge queue')),
      dequeue: (lease, { step, changeRequestId }) =>
        Effect.gen(function* () {
          const target = yield* programs.hostEffectTarget(lease, {
            capability: 'merge_change_request',
            changeRequestId
          })

          const forge = yield* forges.changeRequests(target.repository)
          const number = target.changeRequestNumber
          const now = yield* currentDate
          const queueRead = forge.mergeQueue({ number })
          const left = { id: 'left' }

          const outOfQueue = programs.recordMergeQueued({
            workspaceId: target.workspaceId,
            changeRequestId,
            queued: false
          })

          const prepared = yield* prepareIn(ledger, {
            workUnitId: lease.workUnitId,
            step,
            kind: 'dequeue_change_request',
            target,
            writer: forge,
            resourceKind: 'merge_queue_entry',
            parentResourceId: number,
            marker: markerOf(target.runId, step),
            normalizedRequest: { bodyDigest: canonicalSha256({ dequeue: number }) },
            now
          })

          // Nothing was asked of the forge yet, so someone else took it out.
          if (prepared.state === 'prepared' && !(yield* queueRead).queued) {
            yield* outOfQueue

            return { status: 'left' } as const
          }

          const performed = yield* throughLedger(ledger, {
            prepared,
            ownerId: lease.leaseOwnerId,
            now: now.toISOString(),
            execute: Effect.map(forge.dequeue({ number }), ({ status }) => ({ id: status })),
            // The forge gives a removal by Kitman the reason `manual`, as a person's.
            lookup: Effect.map(queueRead, ({ queued, removed }) => {
              if (queued) return null

              return removed === undefined || removed.reason.toLowerCase() === 'manual' ? { id: 'dequeued' } : left
            })
          })

          if (performed !== 'applied')
            return yield* notPerformed('dequeue_change_request', `ChangeRequest "${changeRequestId}"`, performed)

          yield* outOfQueue

          const { outcome } = yield* ledger.getEffect(prepared.id)

          return { status: outcome?.responseDigest === canonicalSha256(left) ? 'left' : 'dequeued' } as const
        }).pipe(waitingOnForge('removal from the merge queue')),
      landingGrounds: (lease, request) =>
        Effect.gen(function* () {
          const { branches, ...told } = yield* programs.landingTarget(lease, request)
          const readAt = (yield* currentDate).toISOString()

          if (branches === undefined) return { ...told, readAt }

          const unread = (error: Error) => Effect.as(Effect.logWarning('landing_head_unread', error.message), undefined)

          const headOf = (branch: string) =>
            Effect.flatMap(forges.changeRequests(branches.repository), reader => reader.branchHead({ branch })).pipe(
              Effect.map(head => head ?? undefined),
              Effect.catch(unread)
            )

          const head = yield* headOf(branches.source)
          const baseHead = yield* headOf(branches.target)

          const pipeline = yield* Effect.flatMap(forges.changeRequests(branches.repository), reader =>
            reader.pipeline({ number: branches.number, behind: true })
          ).pipe(Effect.catch(unread))

          // One that conflicts lacks what it conflicts with.
          const behind = pipeline?.conflicts === true ? true : pipeline?.behind

          return {
            ...told,
            readAt,
            ...(head === undefined ? undefined : { head }),
            ...(baseHead === undefined ? undefined : { baseHead }),
            ...(behind === undefined ? undefined : { behind })
          }
        }),
      pipelineStatus: (lease, { changeRequestId, behind: readsBehind, forgeChecksRequired: readsRequired }) =>
        Effect.gen(function* () {
          const target = yield* programs.hostEffectTarget(lease, { capability: 'read_change_request', changeRequestId })
          const reader = yield* forges.changeRequests(target.repository)
          const readAt = (yield* currentDate).toISOString()

          const { head, jobs, draft, conflicts, needsRebase, behind } = yield* reader.pipeline({
            number: target.changeRequestNumber,
            ...(readsBehind === true ? { behind: true } : undefined)
          })

          const approved = yield* programs.approvedHead({ workspaceId: target.workspaceId, changeRequestId })

          const targetHead = yield* reader
            .branchHead({ branch: target.targetBranch })
            .pipe(Effect.catch(error => Effect.as(Effect.logWarning('target_head_unread', error.message), null)))

          const profile = yield* programs.targetProfile({
            repoBindingId: target.repository.repoBindingId,
            branch: target.targetBranch,
            ...(targetHead === null ? undefined : { head: targetHead })
          })

          const targetChecks = profile.readsTarget

          const forgeChecksRequired =
            readsRequired === true
              ? yield* reader
                  .checksRequired({ branch: target.targetBranch })
                  .pipe(
                    Effect.catch(error =>
                      Effect.as(Effect.logWarning('forge_checks_required_unread', error.message), undefined)
                    )
                  )
              : undefined

          const reviewed =
            approved === head.toLowerCase()
              ? undefined
              : yield* programs.passedReview({ workspaceId: target.workspaceId, changeRequestId, head })

          const about = {
            readAt,
            repository: target.repository.repoBindingId,
            sourceBranch: target.sourceBranch,
            targetBranch: target.targetBranch,
            ...(approved === undefined ? undefined : { approved }),
            ...(reviewed === undefined ? undefined : { reviewed }),
            ...(targetChecks.length === 0 ? undefined : { targetChecks }),
            ...(draft === undefined ? undefined : { draft }),
            ...(profile.unread && targetHead !== null ? { profileUnread: targetHead } : undefined),
            ...(conflicts === undefined ? undefined : { conflicts }),
            ...(needsRebase === undefined ? undefined : { needsRebase }),
            ...(behind === undefined ? undefined : { behind }),
            ...(forgeChecksRequired === undefined ? undefined : { forgeChecksRequired })
          }

          // A failure the target branch shares is the target's to fix: a Loop reads that before it fixes anything, and
          // runs the checks that read the target again once its head moves.
          const onTarget = (status: PipelineState['status']) =>
            status !== 'failed' &&
            status !== 'canceled' &&
            conflicts !== true &&
            needsRebase !== true &&
            behind !== true &&
            targetChecks.length === 0
              ? Effect.undefined
              : reader.pipelineAt({ branch: target.targetBranch }).pipe(
                  Effect.map(read =>
                    read === null ? undefined : { target: { branch: target.targetBranch, ...read } }
                  ),
                  Effect.orElseSucceed(() => undefined)
                )

          if (jobs.length > 0) {
            const status = pipelineOf(jobs)

            return {
              head,
              status,
              source: 'forge',
              jobs,
              ...about,
              ...(yield* onTarget(status)),
              ...(status === 'failed'
                ? yield* failureRead(reader, { branch: target.targetBranch, head, jobs })
                : undefined)
            } as const
          }

          const reported = yield* programs.reportedPipeline({
            workspaceId: target.workspaceId,
            changeRequestId,
            head
          })

          const onRunner = profile.pipeline.length === 0 ? undefined : { runnerChecks: profile.pipeline }

          if (reported !== undefined)
            return {
              head,
              ...reported,
              source: 'reported',
              ...about,
              ...onRunner,
              ...(yield* onTarget(reported.status))
            } as const

          return {
            head,
            status: 'none',
            source: 'forge',
            jobs: [],
            ...about,
            ...onRunner,
            ...(yield* onTarget('none'))
          } as const
        }).pipe(waitingOnForge('pipeline')),
      reportPipeline: (lease, { changeRequestId, verification }) =>
        Effect.gen(function* () {
          const target = yield* programs.hostEffectTarget(lease, { capability: 'verify', changeRequestId })

          const { head, result } = yield* programs.verifiedPipeline(lease, {
            step: verification,
            repoBindingId: target.repository.repoBindingId,
            branch: target.targetBranch
          })

          const actor = { actorType: 'agent', actorId: runActorId(target.runId) } as const

          const scope = {
            workspaceId: target.workspaceId,
            ...(target.teamId === null ? undefined : { teamId: target.teamId })
          }

          // A Step retried after the Event was admitted reports again; the latest report for a head is the one read.
          yield* events.ingest({
            ingress: reportedPipelineIngress({
              ...scope,
              changeRequestId,
              head,
              result,
              actor,
              now: yield* currentDate
            }),
            authorization: { ...scope, actor, canWrite: true }
          })

          return { head, status: result.status === 'success' ? 'success' : 'failed' } as const
        }),
      reviewThreads: (lease, { changeRequestId }) =>
        Effect.gen(function* () {
          const target = yield* programs.hostEffectTarget(lease, { capability: 'read_change_request', changeRequestId })
          const reader = yield* forges.changeRequests(target.repository)

          return { threads: yield* reader.reviewThreads({ number: target.changeRequestNumber }) }
        }).pipe(waitingOnForge('review threads')),
      openChangeRequests: (lease, { authors }) =>
        Effect.gen(function* () {
          const target = yield* programs.repositoryTarget(lease, 'read_change_request')
          const reader = yield* forges.changeRequests(target.repository)
          const listed = yield* Effect.forEach([...new Set(authors)], author => reader.openBy({ author }))

          return {
            changeRequests: listed.flat().map(request => ({ ...request, body: request.body.slice(0, 4000) }))
          }
        }).pipe(waitingOnForge('open ChangeRequests')),
      ownChangeRequests: lease =>
        Effect.gen(function* () {
          const own = yield* programs.ownChangeRequests(lease)

          if (own.length === 0) return { changeRequests: [] }
          const target = yield* programs.repositoryTarget(lease, 'read_change_request')
          const reader = yield* forges.changeRequests(target.repository)

          const changeRequests = yield* Effect.forEach(own, request =>
            Effect.map(reader.describe({ number: request.number }), body => ({ ...request, body }))
          )

          return { changeRequests }
        }).pipe(waitingOnForge('open ChangeRequests')),
      approveChangeRequest: (lease, request) =>
        Effect.gen(function* () {
          // recordApproval refuses a head that is not a full revision, and a ChangeRequest outside the Run's Team.
          const gate = !fullRevision.test(request.head.toLowerCase())
            ? undefined
            : yield* programs
                .hostEffectTarget(lease, {
                  capability: 'approve_change_request',
                  changeRequestId: request.changeRequestId
                })
                .pipe(
                  Effect.flatMap(target =>
                    Effect.flatMap(forges.changeRequests(target.repository), reader =>
                      gateChangeAt(reader, { head: request.head, targetBranch: target.targetBranch })
                    )
                  ),
                  Effect.catchIf(
                    error => error instanceof ApplicationError && error.code === 'step_refused',
                    () => Effect.succeed(unknownGate('it is not on a forge Kitman reads'))
                  )
                )

          const recorded = yield* programs.recordApproval(lease, {
            ...request,
            ...(gate === undefined ? undefined : { gate })
          })

          if (!recorded.approved) return recorded

          const scope = {
            workspaceId: recorded.workspaceId,
            ...(recorded.teamId === null ? undefined : { teamId: recorded.teamId }),
            actor: { actorType: recorded.reviewerActorType, actorId: recorded.reviewerActorId }
          } as const

          // The Event's id is the review's, so a retry after the review was recorded admits it once.
          yield* events.ingest({
            ingress: kitmanApprovalIngress({
              ...scope,
              changeRequestId: recorded.changeRequestId,
              reviewId: recorded.reviewId,
              head: recorded.head,
              ...(recorded.carries === undefined ? undefined : { carries: recorded.carries }),
              now: yield* currentDate
            }),
            authorization: { ...scope, canWrite: true }
          })

          return { approved: true, reviewId: recorded.reviewId } as const
        }).pipe(waitingOnForge('approval')),
      approvedSurface: (lease, ref) =>
        Effect.gen(function* () {
          const { definition, ...standing } = yield* programs.surfaceStanding(lease, ref)

          yield* requireOnTarget(ref, standing)

          if (definition === undefined)
            return yield* surfaceRefused(
              'SurfaceNotDescribed',
              `No \`surfaces\` Step of this Run read a Surface ${ref.name} at ${ref.baseCommit}`
            )

          const approved = surfaceDefinitionDigest(definition)

          if (approved !== ref.definitionDigest)
            return yield* surfaceRefused(
              'SurfaceDefinitionMismatch',
              `Surface ${ref.name} is referred to with the definition ${ref.definitionDigest}, and the one approved at ${ref.baseCommit} is ${approved}`
            )

          return definition
        }),
      checkBaseline: lease => Effect.asVoid(standingBaseline(lease)),
      approveBaseline: (lease, definition) =>
        Effect.gen(function* () {
          const surface = yield* standingBaseline(lease)

          if (definition !== null && definition.name !== surface.name)
            return yield* surfaceRefused(
              'SurfaceDefinitionMismatch',
              `The Runner read the Surface ${definition.name} for a baseline of ${surface.name}`
            )

          yield* programs.recordBaseDefinition(lease, definition)
        }),
      closeChangeRequest: (lease, { step, number, head, note, repoBindingId }) =>
        Effect.gen(function* () {
          const target = yield* programs.repositoryTarget(lease, 'merge_change_request', repoBindingId)
          const closing = yield* (yield* forges.changeRequests(target.repository)).close({ number, head })

          // A head pushed since it was checked is work nobody checked: it stays open, with no note.
          if (closing.status === 'moved')
            return closing.head === undefined ? { closed: false } : { closed: false, head: closing.head }

          // Noted after closing, so a retry that finds it closed at the same head still notes it once.
          if (closing.head === head) {
            const comments = yield* forges.comments(target.repository)
            const marker = markerOf(target.runId, step)

            if ((yield* comments.find({ number, marker })) === null)
              yield* comments.post({ number, body: note, marker })
          }

          return { closed: closing.status === 'closed' }
        }).pipe(waitingOnForge('close')),
      discardBranch: (lease, { reason }) =>
        Effect.gen(function* () {
          const { repository, branch } = yield* programs.discardTarget(lease)
          const deleted = yield* (yield* forges.changeRequests(repository)).deleteBranch({ branch })

          yield* programs.changeDiscarded(lease, reason)

          return { deleted }
        }).pipe(waitingOnForge('branch delete')),
      deleteBranch: (lease, { branch, repoBindingId }) =>
        Effect.gen(function* () {
          const target = yield* programs.deleteBranchTarget(lease, {
            branch,
            ...(repoBindingId === undefined ? undefined : { repoBindingId })
          })

          const deleted = yield* (yield* forges.changeRequests(target.repository)).deleteBranch({
            branch: target.branch
          })

          return { deleted }
        }).pipe(waitingOnForge('branch delete')),
      // ponytail: a lost answer reruns the failed jobs again on retry; a ledger entry if that ever matters.
      rerunPipeline: (lease, { changeRequestId, ref, all }) =>
        Effect.gen(function* () {
          if (changeRequestId === undefined) {
            if (ref === undefined)
              return yield* new ApplicationError('invalid_input', 'Name a ChangeRequest or a ref to run again')
            const target = yield* programs.repositoryTarget(lease, 'merge_change_request')

            return yield* (yield* forges.changeRequests(target.repository))
              .rerunAt({ ref, ...(all === undefined ? undefined : { all }) })
              .pipe(rerunSettled(all === true ? `the pipeline of ${ref}` : `the failed jobs of ${ref}`))
          }

          const target = yield* programs.hostEffectTarget(lease, {
            capability: 'merge_change_request',
            changeRequestId
          })

          const { owner, name } = target.repository

          return yield* (yield* forges.changeRequests(target.repository))
            .rerunFailed({ number: target.changeRequestNumber })
            .pipe(rerunSettled(`the failed jobs of ChangeRequest ${target.changeRequestNumber} of ${owner}/${name}`))
        }).pipe(waitingOnForge('pipeline rerun')),
      perform: (lease, { step, effect }) => {
        switch (effect.kind) {
          case 'post_comment':
            return Effect.as(postComment(lease, step, effect), undefined)
          case 'change_request':
            return openChangeRequest(lease, step, effect)
          case 'write_back':
            return Effect.as(writeBack(lease, effect), undefined)
        }
      }
    })
  })
)
