import * as Schema from 'effect/Schema'
import { ActorType, Id, Timestamp } from './common'
import { SafeProviderMetadataPattern } from './provider-safe-text'
import { forgeReviewOutcome } from './change-request-review'
import { RepoBindingProvider } from './repo-binding'
import { DeliveryMode } from './team-context'

export const ChangeRequestStatuses = ['draft', 'open', 'closed', 'merged'] as const

export const ChangeRequestStatus = Schema.Literals(ChangeRequestStatuses)

export const ChangeRequestProviderRef = Schema.Struct({
  provider: RepoBindingProvider,
  host: Schema.String.check(Schema.isMinLength(1)),
  owner: Schema.String.check(Schema.isMinLength(1)),
  repositoryName: Schema.String.check(Schema.isMinLength(1)),
  providerRepositoryId: Schema.String.check(Schema.isMinLength(1)),
  url: Schema.String.check(Schema.isMinLength(1)),
  externalId: Schema.String.check(Schema.isMinLength(1))
})

export const ChangeRequestProviderMetadata = Schema.Struct({
  headCommitSha: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(7),
      Schema.isMaxLength(64),
      Schema.isPattern(new RegExp('^[a-fA-F0-9]{7,64}$', 'u'))
    )
  ),
  baseCommitSha: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(7),
      Schema.isMaxLength(64),
      Schema.isPattern(new RegExp('^[a-fA-F0-9]{7,64}$', 'u'))
    )
  ),
  bodyDigest: Schema.optionalKey(Schema.String.check(Schema.isPattern(new RegExp('^[a-f0-9]{64}$', 'u')))),
  labels: Schema.optionalKey(
    Schema.Array(
      Schema.String.check(
        Schema.isMinLength(1),
        Schema.isMaxLength(120),
        Schema.isPattern(new RegExp(SafeProviderMetadataPattern, 'u'))
      )
    ).check(Schema.isMaxLength(100))
  ),
  mergeable: Schema.optionalKey(Schema.Boolean),
  /** GitLab's conflict bit, once it worked it out; GitHub's says so in `mergeState`. */
  conflicts: Schema.optionalKey(Schema.Boolean),
  /** The ChangeRequest's branch is in another repository, a fork, though it bears the same name. */
  forked: Schema.optionalKey(Schema.Boolean),
  mergeState: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(120),
      Schema.isPattern(new RegExp(SafeProviderMetadataPattern, 'u'))
    )
  ),
  checkState: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(120),
      Schema.isPattern(new RegExp(SafeProviderMetadataPattern, 'u'))
    )
  ),
  reviewState: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(120),
      Schema.isPattern(new RegExp(SafeProviderMetadataPattern, 'u'))
    )
  ),
  reviewHeadCommitSha: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(7),
      Schema.isMaxLength(64),
      Schema.isPattern(new RegExp('^[a-fA-F0-9]{7,64}$', 'u'))
    )
  ),
  checkHeadCommitSha: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(7),
      Schema.isMaxLength(64),
      Schema.isPattern(new RegExp('^[a-fA-F0-9]{7,64}$', 'u'))
    )
  ),
  snapshotObservedAt: Schema.optionalKey(Timestamp),
  reviewObservedAt: Schema.optionalKey(Timestamp),
  checkObservedAt: Schema.optionalKey(Timestamp),
  reconciliationState: Schema.optionalKey(Schema.Literals(['current', 'required']))
})

export const ChangeRequest = Schema.Struct({
  id: Id,
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  /** The Tasks it delivers; none for a taskless Run's, such as a scheduled Sweep's batch. */
  taskIds: Schema.Array(Id),
  stepAttemptId: Schema.optionalKey(Id),
  repoBindingId: Id,
  provider: RepoBindingProvider,
  host: Schema.String.check(Schema.isMinLength(1)),
  owner: Schema.String.check(Schema.isMinLength(1)),
  repositoryName: Schema.String.check(Schema.isMinLength(1)),
  providerRepositoryId: Schema.String.check(Schema.isMinLength(1)),
  url: Schema.String.check(Schema.isMinLength(1)),
  externalId: Schema.String.check(Schema.isMinLength(1)),
  title: Schema.String.check(Schema.isMinLength(1)),
  sourceBranch: Schema.String.check(Schema.isMinLength(1)),
  targetBranch: Schema.String.check(Schema.isMinLength(1)),
  status: ChangeRequestStatus,
  draft: Schema.Boolean,
  providerMetadata: Schema.optionalKey(ChangeRequestProviderMetadata),
  /**
   * The commit its merge left on the target branch: the merge commit, the squash commit, the last commit a rebase
   * replayed, or its own head after a fast-forward. Absent until it merges, or while its forge has not said.
   */
  mergeRevision: Schema.optionalKey(Schema.String.check(Schema.isPattern(new RegExp('^[a-fA-F0-9]{7,64}$', 'u')))),
  lastObservedAt: Timestamp,
  createdByActorType: ActorType,
  createdByActorId: Id,
  createdAt: Timestamp,
  updatedAt: Timestamp
})

export const ChangeRequestList = Schema.Struct({
  items: Schema.Array(ChangeRequest),
  nextCursor: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

export const ChangeRequestDetail = Schema.Struct({
  changeRequest: ChangeRequest
})

/** A file a ChangeRequest changes, as its forge reports it; Kitman stores none of it. */
export const ChangeRequestChangedFile = Schema.Struct({
  path: Schema.String,
  previousPath: Schema.optionalKey(Schema.String),
  status: Schema.Literals(['added', 'modified', 'removed', 'renamed', 'copied', 'changed']),
  additions: Schema.optionalKey(Schema.Int),
  deletions: Schema.optionalKey(Schema.Int),
  patch: Schema.optionalKey(Schema.String),
  /** `omitted` when the forge sent no patch, `truncated` when Kitman cut it short. */
  patchState: Schema.Literals(['shown', 'omitted', 'truncated', 'binary'])
})

export const ChangeRequestFiles = Schema.Struct({
  /** The forge's name, for "Open on GitLab". */
  forge: Schema.String,
  url: Schema.String,
  /** Absent when the forge cannot list them or the read failed: the list is on the forge. */
  files: Schema.optionalKey(Schema.Array(ChangeRequestChangedFile)),
  /** The ChangeRequest changes more files than Kitman lists. */
  more: Schema.optionalKey(Schema.Boolean),
  /** The head commit the files were read at; absent when it is unknown, as when the branch moved during the read or the forge named none. */
  headSha: Schema.optionalKey(Schema.String.check(Schema.isPattern(new RegExp('^[a-fA-F0-9]{7,64}$', 'u'))))
})

export type ChangeRequestChangedFile = (typeof ChangeRequestChangedFile)['Type']

export type ChangeRequestFiles = (typeof ChangeRequestFiles)['Type']

/** A Task to link a ChangeRequest to, which also lifts that Task's suppression. */
export const ChangeRequestTaskLink = Schema.Struct({ taskId: Id })

const ChangeRequestReadinessGate = Schema.Struct({
  ready: Schema.Boolean,
  reason: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)))
})

export const ChangeRequestReadiness = Schema.Struct({
  state: Schema.Literals(['ready', 'blocked', 'stale']),
  headCommitSha: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(7),
      Schema.isMaxLength(64),
      Schema.isPattern(new RegExp('^[a-fA-F0-9]{7,64}$', 'u'))
    )
  ),
  observedAt: Timestamp,
  refreshDueAt: Timestamp,
  freshness: Schema.Literals(['current', 'stale']),
  permissionState: Schema.Literals(['ready', 'missing']),
  providerUrl: Schema.String.check(Schema.isMinLength(1)),
  gates: Schema.Struct({
    providerProtection: ChangeRequestReadinessGate,
    providerChecks: ChangeRequestReadinessGate,
    providerReview: ChangeRequestReadinessGate,
    taskAcceptance: ChangeRequestReadinessGate,
    verification: ChangeRequestReadinessGate,
    independence: ChangeRequestReadinessGate,
    authority: ChangeRequestReadinessGate,
    capability: ChangeRequestReadinessGate
  }),
  reasons: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))).check(
    Schema.isMaxLength(8)
  ),
  /** The Team's delivery mode: `auto` merges a ready ChangeRequest with nobody asked, `gated` waits for a person. */
  delivery: DeliveryMode,
  /** Whether the reader may approve the current head; an approval is refused for `reason`. */
  approval: Schema.optionalKey(
    Schema.Struct({
      allowed: Schema.Boolean,
      reason: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
      /** The reader opened it, themselves or through a tool of theirs. */
      opened: Schema.optionalKey(Schema.Literal(true))
    })
  )
})

type ChangeRequestReadinessInput = {
  readonly changeRequest: Pick<
    ChangeRequest,
    'status' | 'draft' | 'url' | 'lastObservedAt' | 'createdByActorType' | 'createdByActorId' | 'providerMetadata'
  >
  /** Each delivered Task's acceptance criteria; none when it delivers no Task. */
  readonly taskAcceptanceCriteria: readonly (readonly string[])[]
  readonly verificationCommands: readonly string[]
  readonly reviews: readonly Pick<
    ChangeRequestReviewReadinessEvidence,
    'outcome' | 'reviewerActorType' | 'reviewerActorId' | 'headCommitSha'
  >[]
  readonly connection: {
    readonly connected: boolean
    readonly credentialConfigured: boolean
    readonly capabilities: readonly string[]
  }
  /** The latest pipeline result reported to Kitman for the head, when the pipeline runs outside the forge. */
  readonly reportedPipeline?: {
    readonly head: string
    readonly status: 'success' | 'failed' | 'canceled'
    readonly reportedBy?: { readonly actorType: string; readonly actorId: string }
  }
  /** The delivering Team's mode; gated when it has none. */
  readonly delivery?: DeliveryMode
  readonly now: Date
  readonly maxAgeSeconds?: number
}

type ChangeRequestReviewReadinessEvidence = {
  readonly outcome: string
  readonly reviewerActorType?: ActorType
  readonly reviewerActorId?: string
  readonly headCommitSha?: string
}

/** The actor id Kitman records a Run's own writes under, such as the ChangeRequest it opens or a review it approves. */
export const runActorId = (runId: string) => `run:${runId}`

/** The branch Kitman makes for a Run with no Task, which no other Run works on. */
export const runBranch = (runId: string) => `kitman/run/${runId}`

/**
 * Whether a review approves `head` independently of whoever opened the ChangeRequest: a person's, or a Run's recorded
 * under `runActorId` once Kitman has checked it did not write the change. Any other agent, including a delegated tool
 * such as a Step's Code Mode, cannot be tied to the Run it works for, so it may be the author.
 */
export function isIndependentApproval(
  review: ChangeRequestReviewReadinessEvidence,
  changeRequest: Pick<ChangeRequest, 'createdByActorType' | 'createdByActorId'>,
  head: string | undefined
): boolean {
  if (review.outcome !== 'approved' || review.reviewerActorId === undefined) return false

  if (head === undefined || review.headCommitSha?.toLowerCase() !== head.toLowerCase()) return false

  const byPerson = review.reviewerActorType === 'human'
  const byRun = review.reviewerActorType === 'agent' && review.reviewerActorId.startsWith(runActorId(''))

  if (!byPerson && !byRun) return false

  return (
    review.reviewerActorType !== changeRequest.createdByActorType ||
    review.reviewerActorId !== changeRequest.createdByActorId
  )
}

/**
 * Whether a pipeline reported to Kitman counts as the ChangeRequest's checks: a Runner's agent cannot be tied to the
 * Run it reports for, so it may be the Run that opened the ChangeRequest.
 */
export function isIndependentReporter(
  reporter: { readonly actorType: string; readonly actorId: string } | undefined,
  changeRequest: Pick<ChangeRequest, 'createdByActorType' | 'createdByActorId'>
): boolean {
  return (
    reporter !== undefined &&
    reporter.actorType !== 'agent' &&
    (reporter.actorType !== changeRequest.createdByActorType || reporter.actorId !== changeRequest.createdByActorId)
  )
}

/** GitHub's `mergeable_state` and GitLab's `detailed_merge_status` that permit a merge. */
const mergeableStates = ['clean', 'mergeable']

/** The `checkState` a refresh records when the forge ran no checks for the head. */
export const noForgeChecks = 'none'

function readinessGate(ready: boolean, reason: string): (typeof ChangeRequestReadinessGate)['Type'] {
  return ready ? { ready } : { ready, reason }
}

export function evaluateChangeRequestReadiness(input: ChangeRequestReadinessInput): ChangeRequestReadiness {
  const metadata = input.changeRequest.providerMetadata ?? {}
  const headCommitSha = metadata.headCommitSha
  const observedAt = new Date(input.changeRequest.lastObservedAt)
  const maxAgeSeconds = input.maxAgeSeconds ?? 900
  const refreshDueAt = new Date(observedAt.getTime() + maxAgeSeconds * 1_000)
  const current = Number.isFinite(observedAt.getTime()) && input.now.getTime() <= refreshDueAt.getTime()
  const reviewPinned = headCommitSha !== undefined && metadata.reviewHeadCommitSha === headCommitSha
  const checksPinned = headCommitSha !== undefined && metadata.checkHeadCommitSha === headCommitSha

  const providerProtectionReady =
    input.changeRequest.status === 'open' &&
    !input.changeRequest.draft &&
    metadata.mergeable === true &&
    mergeableStates.includes(metadata.mergeState ?? '') &&
    metadata.reconciliationState !== 'required'

  const forgeChecksPassed = checksPinned && ['success', 'successful', 'passed'].includes(metadata.checkState ?? '')
  const forgeRanNoChecks = checksPinned && metadata.checkState === noForgeChecks

  const reportedPipelinePassed =
    headCommitSha !== undefined &&
    isIndependentReporter(input.reportedPipeline?.reportedBy, input.changeRequest) &&
    input.reportedPipeline?.status === 'success' &&
    input.reportedPipeline.head.toLowerCase() === headCommitSha.toLowerCase()

  const providerChecksReady = forgeChecksPassed || (reportedPipelinePassed && forgeRanNoChecks)

  const providerReviewReady = reviewPinned && forgeReviewOutcome(metadata.reviewState) === 'approved'

  const taskAcceptanceReady = input.taskAcceptanceCriteria.every(criteria =>
    criteria.some(item => item.trim().length > 0)
  )

  const verificationReady = input.verificationCommands.some(command => command.trim().length > 0) && providerChecksReady

  const independentReview = input.reviews.some(review =>
    isIndependentApproval(review, input.changeRequest, headCommitSha)
  )

  const authorityReady = input.connection.connected && input.connection.credentialConfigured
  const capabilityReady = input.connection.capabilities.includes('change_request_read')
  const permissionState = authorityReady && capabilityReady ? 'ready' : 'missing'

  const gates = {
    providerProtection: readinessGate(providerProtectionReady, 'Provider protection does not permit readiness.'),
    providerChecks: readinessGate(providerChecksReady, 'Checks do not pass for the current head SHA.'),
    providerReview: readinessGate(providerReviewReady, 'Provider approval is not pinned to the current head SHA.'),
    taskAcceptance: readinessGate(taskAcceptanceReady, 'A Task it delivers has no acceptance criteria.'),
    verification: readinessGate(verificationReady, 'Verification commands or current-head checks are missing.'),
    independence: readinessGate(independentReview, 'An independent Kitman approval of the current head is required.'),
    authority: readinessGate(authorityReady, 'Provider authority is unavailable.'),
    capability: readinessGate(capabilityReady, 'ChangeRequest read capability is unavailable.')
  }

  const reasons = Object.values(gates).flatMap(gate => (gate.ready || gate.reason === undefined ? [] : [gate.reason]))

  return {
    state: current ? (reasons.length === 0 ? 'ready' : 'blocked') : 'stale',
    ...(headCommitSha === undefined ? undefined : { headCommitSha }),
    observedAt: observedAt.toISOString(),
    refreshDueAt: refreshDueAt.toISOString(),
    freshness: current ? 'current' : 'stale',
    permissionState,
    providerUrl: input.changeRequest.url,
    gates,
    reasons,
    delivery: input.delivery ?? 'gated'
  }
}

export type ChangeRequestStatus = (typeof ChangeRequestStatus)['Type']

export type ChangeRequestProviderRef = (typeof ChangeRequestProviderRef)['Type']

export type ChangeRequestProviderMetadata = (typeof ChangeRequestProviderMetadata)['Type']

export type ChangeRequest = (typeof ChangeRequest)['Type']

export type ChangeRequestList = (typeof ChangeRequestList)['Type']

export type ChangeRequestDetail = (typeof ChangeRequestDetail)['Type']

export type ChangeRequestTaskLink = (typeof ChangeRequestTaskLink)['Type']

type ChangeRequestReadinessGate = (typeof ChangeRequestReadinessGate)['Type']

export type ChangeRequestReadiness = (typeof ChangeRequestReadiness)['Type']
