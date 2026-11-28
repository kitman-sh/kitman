import * as Data from 'effect/Data'
import * as RuntimeType from './runtime-type'
import { canonicalSha256 } from './loop-version'
import type { ActorType } from './common'
import type { RepoBindingProvider } from './repo-binding'

const DeliveryPolicyTopologies = ['epic_integration', 'direct_to_default'] as const

export type DeliveryPolicyTopology = (typeof DeliveryPolicyTopologies)[number]

export const DeliveryPolicyOperations = [
  'create_branch',
  'push_commit',
  'create_change_request',
  'update_target',
  'request_review',
  'record_review',
  'update_description',
  'reply_review_thread',
  'set_draft_state',
  'publish_check',
  'set_change_request_state',
  'enqueue_merge_queue',
  'delete_merged_branch',
  'merge_intermediate',
  'create_final_change_request',
  'merge_final',
  'reconcile',
  'revert'
] as const

export type DeliveryPolicyOperation = (typeof DeliveryPolicyOperations)[number]

export const DeliveryAttemptStatuses = [
  'prepared',
  'running',
  'succeeded',
  'failed',
  'blocked',
  'canceled',
  'unknown_reconciliation_required',
  'superseded'
] as const

export type DeliveryAttemptStatus = (typeof DeliveryAttemptStatuses)[number]

export const DeliveryReconciliationStates = ['not_required', 'pending', 'reconciling', 'resolved', 'manual'] as const

export type DeliveryReconciliationState = (typeof DeliveryReconciliationStates)[number]

const DeliveryFinalReviewAuthorities = ['human_required', 'qualified_independent_agent'] as const

type DeliveryFinalReviewAuthority = (typeof DeliveryFinalReviewAuthorities)[number]

type DeliveryDigest = string

type CommitSha = string

export interface DeliveryRepositoryIdentity {
  readonly provider: RepoBindingProvider
  readonly host: string
  readonly providerRepositoryId: string
  readonly owner: string
  readonly repositoryName: string
}

export interface DeliveryBranchPin {
  readonly ref: string
  readonly sha: CommitSha
}

export interface DeliveryIntegrationBranchPolicy {
  readonly generatedRefTemplate: string
  readonly ref?: string
  readonly creationBase: DeliveryBranchPin
  readonly deletionForbiddenUntilEpicClosure: boolean
}

interface DeliveryVerificationPolicy {
  readonly commandProfileDigest: DeliveryDigest
  readonly requiredChecks: readonly string[]
  readonly freshnessSeconds: number
  readonly bindSourceSha: boolean
  readonly bindTargetSha: boolean
  readonly missingCheck: 'block' | 'manual'
  readonly staleCheck: 'block' | 'manual'
}

interface DeliveryReviewPolicy {
  readonly requiredApprovals: number
  readonly reviewerQualification: string
  readonly excludeAuthorLineage: boolean
  readonly unresolvedThreads: 'block' | 'allow'
}

interface DeliveryFinalReviewPolicy extends DeliveryReviewPolicy {
  readonly authority: DeliveryFinalReviewAuthority
  readonly qualification?: string
}

interface DeliveryDirectDefaultRisk {
  readonly explicitlyOptedIn: boolean
  readonly reason?: string
  readonly approverClass?: 'human_owner' | 'human_admin' | 'qualified_independent_agent'
  readonly extraVerificationDigest?: DeliveryDigest
}

export interface DeliveryPolicy {
  readonly id: string
  readonly version: number
  readonly digest: DeliveryDigest
  readonly workspaceId: string
  readonly teamId?: string
  readonly repoBindingId: string
  readonly epicTaskId: string
  readonly childTaskId?: string
  readonly providerHostClass: 'gitlab_com' | 'gitlab_self_managed' | 'github_com' | 'github_enterprise_server'
  readonly repositoryIdentity: DeliveryRepositoryIdentity
  readonly topology: DeliveryPolicyTopology
  readonly integrationBranch?: DeliveryIntegrationBranchPolicy
  readonly defaultBranch: DeliveryBranchPin
  readonly taskBranchNamespace: string
  readonly allowStackedBranches: boolean
  readonly operations: readonly DeliveryPolicyOperation[]
  readonly verification: DeliveryVerificationPolicy
  readonly intermediateReview: DeliveryReviewPolicy
  readonly finalReview: DeliveryFinalReviewPolicy
  readonly directDefaultRisk: DeliveryDirectDefaultRisk
  readonly conflicts: Readonly<Record<string, 'block' | 'manual' | 'new_attempt'>>
  readonly maxActiveWriteAttempts: number
  readonly singleWriterIntegrationBranch: boolean
  readonly allowedDeliveryAgentIdentityId?: string
  readonly accountScopeReference: string
  readonly evidenceRetentionClass: string
  readonly createdByActorType: ActorType
  readonly createdByActorId: string
  readonly createdAt: string
}

export interface DeliveryPolicyDraft extends Omit<DeliveryPolicy, 'digest'> {
  readonly digest?: DeliveryDigest
}

export interface DeliveryAttempt {
  readonly id: string
  readonly workspaceId: string
  readonly teamId: string
  readonly taskId: string
  readonly deliveryId: string
  readonly workUnitId: string
  readonly attemptNumber: number
  readonly policyId: string
  readonly policyDigest: DeliveryDigest
  readonly snapshotDigest: DeliveryDigest
  readonly operation: DeliveryPolicyOperation
  readonly repositoryIdentity: DeliveryRepositoryIdentity
  readonly source: DeliveryBranchPin
  readonly target: DeliveryBranchPin
  readonly integrationBranch?: DeliveryBranchPin
  readonly verificationSnapshotDigest: DeliveryDigest
  readonly reviewPolicyDigest: DeliveryDigest
  readonly effectKeys: readonly string[]
  readonly authorActorType: ActorType
  readonly authorActorId: string
  readonly authorAgentIdentityId?: string
  /** Immutable actor/AgentIdentity/Loop lineage used to exclude alternate author credentials. */
  readonly authorLineage?: readonly string[]
  readonly status: DeliveryAttemptStatus
  readonly reconciliationState: DeliveryReconciliationState
  readonly failureCode?: string
  readonly createdAt: string
}

export interface DeliveryChangeRequest {
  readonly id: string
  readonly deliveryAttemptId: string
  readonly workspaceId: string
  readonly teamId?: string
  readonly taskId: string
  readonly repoBindingId: string
  readonly provider: RepoBindingProvider
  readonly host: string
  readonly owner: string
  readonly repositoryName: string
  readonly providerRepositoryId: string
  readonly externalId: string
  readonly url: string
  readonly title: string
  readonly source: DeliveryBranchPin
  readonly target: DeliveryBranchPin
  readonly status: 'draft' | 'open' | 'closed' | 'merged'
  readonly headSha: CommitSha
  readonly baseSha: CommitSha
  readonly verificationSnapshotDigest: DeliveryDigest
  readonly reviewSnapshotDigest: DeliveryDigest
  readonly reconciliationState: DeliveryReconciliationState
  readonly providerObjectDigest: DeliveryDigest
  readonly createdByActorType: ActorType
  readonly createdByActorId: string
  readonly createdAt: string
}

export interface DeliveryReviewEvidence {
  readonly reviewerActorType: string
  readonly reviewerActorId: string
  readonly reviewerAgentIdentityId?: string
  readonly sourceSha: CommitSha
  readonly targetSha: CommitSha
  readonly inspectedExactRevision: boolean
  readonly qualified: boolean
  readonly authorLineage: readonly string[]
  readonly outcome: 'approved' | 'changes_requested' | 'commented'
}

export interface DeliveryGateEvidence {
  readonly checksPassed: boolean
  readonly checksCurrent: boolean
  readonly noBlockingThreads: boolean
  readonly mergeable: boolean
  readonly targetSha: CommitSha
  readonly sourceSha: CommitSha
  readonly reviews: readonly DeliveryReviewEvidence[]
}

class DeliveryPolicyInvariantError extends Data.TaggedError('DeliveryPolicyInvariantError')<{
  readonly code: string
  readonly message: string
}> {
  constructor(code: string, message: string) {
    super({ code, message: `${code}: ${message}` })
  }
}

class DeliveryAttemptConflictError extends Data.TaggedError('DeliveryAttemptConflictError')<{
  readonly code: string
  readonly message: string
}> {
  constructor(code: string, message: string) {
    super({ code, message: `${code}: ${message}` })
  }
}

export function createDeliveryPolicy(draft: DeliveryPolicyDraft): DeliveryPolicy {
  assertDeliveryPolicy(draft)
  const { digest: _ignoredDigest, ...content } = draft
  const digest = canonicalSha256(RuntimeType.toJsonValue(content))

  return { ...draft, digest }
}

export function assertDeliveryPolicy(policy: DeliveryPolicyDraft | DeliveryPolicy): void {
  if (!Number.isInteger(policy.version) || policy.version < 1)
    throw new DeliveryPolicyInvariantError('INVALID_POLICY_VERSION', 'Policy version must be a positive integer')

  if (!policy.operations.length)
    throw new DeliveryPolicyInvariantError('NO_DELIVERY_OPERATIONS', 'A delivery policy must allow an operation')

  if (policy.topology === 'epic_integration' && policy.integrationBranch === undefined)
    throw new DeliveryPolicyInvariantError(
      'INTEGRATION_BRANCH_REQUIRED',
      'Epic integration topology requires a branch policy'
    )

  if (policy.topology === 'direct_to_default' && !policy.directDefaultRisk.explicitlyOptedIn)
    throw new DeliveryPolicyInvariantError(
      'DIRECT_DEFAULT_OPT_IN_REQUIRED',
      'Direct-to-default requires explicit risk opt-in'
    )

  if (policy.topology === 'direct_to_default' && !policy.directDefaultRisk.reason?.trim())
    throw new DeliveryPolicyInvariantError('DIRECT_DEFAULT_REASON_REQUIRED', 'Direct-to-default requires a risk reason')

  if (policy.topology === 'direct_to_default' && policy.directDefaultRisk.approverClass === undefined)
    throw new DeliveryPolicyInvariantError(
      'DIRECT_DEFAULT_APPROVER_REQUIRED',
      'Direct-to-default requires an approver class'
    )

  if (policy.finalReview.authority === 'qualified_independent_agent') {
    if (!policy.finalReview.qualification || policy.finalReview.qualification === 'any_agent')
      throw new DeliveryPolicyInvariantError(
        'FINAL_REVIEW_QUALIFICATION_REQUIRED',
        'Delegated final review requires a qualification rule'
      )
  }

  if (policy.intermediateReview.requiredApprovals < 1 || policy.finalReview.requiredApprovals < 1)
    throw new DeliveryPolicyInvariantError('REVIEW_THRESHOLD_INVALID', 'Review thresholds must be positive')

  if (!Number.isInteger(policy.maxActiveWriteAttempts) || policy.maxActiveWriteAttempts < 1)
    throw new DeliveryPolicyInvariantError('CONCURRENCY_LIMIT_INVALID', 'Concurrency limit must be positive')

  if (!policy.singleWriterIntegrationBranch && policy.topology === 'epic_integration')
    throw new DeliveryPolicyInvariantError(
      'INTEGRATION_BRANCH_WRITER_REQUIRED',
      'Integration branch delivery requires a single writer'
    )
}

export function assertTargetSha(attempt: DeliveryAttempt, observedTargetSha: CommitSha): void {
  if (attempt.target.sha.toLowerCase() !== observedTargetSha.toLowerCase())
    throw new DeliveryAttemptConflictError('STALE_TARGET_SHA', 'The target branch moved beyond the attempt pin')
}

function isIndependentReviewer(
  attempt: Pick<
    DeliveryAttempt,
    'authorActorId' | 'authorAgentIdentityId' | 'authorActorType' | 'authorLineage' | 'source' | 'target'
  >,
  review: DeliveryReviewEvidence
): boolean {
  const authorLineage = new Set([...(attempt.authorLineage ?? []), ...review.authorLineage])

  return (
    review.inspectedExactRevision &&
    review.qualified &&
    review.sourceSha.toLowerCase() === attempt.source.sha.toLowerCase() &&
    review.targetSha.toLowerCase() === attempt.target.sha.toLowerCase() &&
    review.reviewerActorId !== attempt.authorActorId &&
    (attempt.authorAgentIdentityId === undefined || review.reviewerAgentIdentityId !== attempt.authorAgentIdentityId) &&
    !authorLineage.has(review.reviewerActorId) &&
    (review.reviewerAgentIdentityId === undefined || !authorLineage.has(review.reviewerAgentIdentityId))
  )
}

export function assertIndependentReview(
  attempt: Pick<DeliveryAttempt, 'authorActorId' | 'authorAgentIdentityId' | 'authorActorType' | 'source' | 'target'>,
  review: DeliveryReviewEvidence
): void {
  if (!isIndependentReviewer(attempt, review))
    throw new DeliveryPolicyInvariantError(
      'REVIEW_NOT_INDEPENDENT',
      'The authoring actor or lineage cannot satisfy independent review'
    )
}

function assertMergeGateEvidence(
  attempt: DeliveryAttempt,
  evidence: DeliveryGateEvidence,
  reviewPolicy: DeliveryReviewPolicy
): void {
  assertTargetSha(attempt, evidence.targetSha)

  if (attempt.source.sha.toLowerCase() !== evidence.sourceSha.toLowerCase())
    throw new DeliveryAttemptConflictError('SOURCE_REWRITTEN', 'The source branch no longer matches the attempt pin')

  if (!evidence.checksPassed || !evidence.checksCurrent)
    throw new DeliveryPolicyInvariantError('CHECKS_NOT_CURRENT', 'Required checks are not current and passed')

  if (!evidence.noBlockingThreads || !evidence.mergeable)
    throw new DeliveryPolicyInvariantError('MERGE_GATE_BLOCKED', 'Blocking review threads or provider conflicts remain')
  const approvals = evidence.reviews.filter(review => review.outcome === 'approved')

  if (approvals.length < reviewPolicy.requiredApprovals)
    throw new DeliveryPolicyInvariantError(
      'INDEPENDENT_REVIEW_REQUIRED',
      'Independent approval threshold has not been met'
    )

  for (const review of approvals) assertIndependentReview(attempt, review)
}

export function assertIntermediateMergeGate(
  policy: DeliveryPolicy,
  attempt: DeliveryAttempt,
  evidence: DeliveryGateEvidence
): void {
  if (!policy.operations.includes('merge_intermediate'))
    throw new DeliveryPolicyInvariantError('OPERATION_NOT_ALLOWED', 'Intermediate merge is not allowed by the policy')

  if (attempt.operation !== 'merge_intermediate')
    throw new DeliveryAttemptConflictError('ATTEMPT_OPERATION_MISMATCH', 'Attempt operation is not intermediate merge')
  assertMergeGateEvidence(attempt, evidence, policy.intermediateReview)
}

export function assertFinalMergeGate(
  policy: DeliveryPolicy,
  attempt: DeliveryAttempt,
  evidence: DeliveryGateEvidence
): void {
  if (!policy.operations.includes('merge_final'))
    throw new DeliveryPolicyInvariantError('OPERATION_NOT_ALLOWED', 'Final merge is not allowed by the policy')

  if (policy.finalReview.authority === 'human_required')
    throw new DeliveryPolicyInvariantError(
      'HUMAN_APPROVAL_REQUIRED',
      'Final merge requires a human review and merge action'
    )

  if (attempt.operation !== 'merge_final')
    throw new DeliveryAttemptConflictError('ATTEMPT_OPERATION_MISMATCH', 'Attempt operation is not final merge')
  assertMergeGateEvidence(attempt, evidence, policy.finalReview)
}
