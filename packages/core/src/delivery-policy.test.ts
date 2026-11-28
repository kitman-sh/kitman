import { describe, expect, test } from 'vitest'
import {
  assertIndependentReview,
  assertTargetSha,
  type DeliveryAttempt,
  type DeliveryGateEvidence,
  type DeliveryPolicyDraft
} from './delivery-policy'

const policyDraft: DeliveryPolicyDraft = {
  id: 'policy-1',
  version: 1,
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  repoBindingId: 'repo-1',
  epicTaskId: 'epic-1',
  providerHostClass: 'gitlab_com',
  repositoryIdentity: {
    provider: 'gitlab',
    host: 'gitlab.com',
    providerRepositoryId: 'team-1',
    owner: 'acme',
    repositoryName: 'kitman'
  },
  topology: 'epic_integration',
  integrationBranch: {
    generatedRefTemplate: 'kitman/epic/{epicTaskId}',
    creationBase: { ref: 'refs/heads/master', sha: 'a'.repeat(40) },
    deletionForbiddenUntilEpicClosure: true
  },
  defaultBranch: { ref: 'refs/heads/master', sha: 'a'.repeat(40) },
  taskBranchNamespace: 'kitman/epic-1/tasks',
  allowStackedBranches: false,
  operations: ['create_branch', 'create_change_request', 'merge_intermediate', 'merge_final', 'reconcile'],
  verification: {
    commandProfileDigest: 'b'.repeat(64),
    requiredChecks: ['ci'],
    freshnessSeconds: 3600,
    bindSourceSha: true,
    bindTargetSha: true,
    missingCheck: 'block',
    staleCheck: 'block'
  },
  intermediateReview: {
    requiredApprovals: 1,
    reviewerQualification: 'qualified-reviewer',
    excludeAuthorLineage: true,
    unresolvedThreads: 'block'
  },
  finalReview: {
    authority: 'human_required',
    requiredApprovals: 1,
    reviewerQualification: 'human-owner',
    excludeAuthorLineage: true,
    unresolvedThreads: 'block'
  },
  directDefaultRisk: { explicitlyOptedIn: false },
  conflicts: { stale_target: 'new_attempt' },
  maxActiveWriteAttempts: 1,
  singleWriterIntegrationBranch: true,
  accountScopeReference: 'runner-secret:gitlab',
  evidenceRetentionClass: 'delivery-safe',
  createdByActorType: 'human',
  createdByActorId: 'user-1',
  createdAt: '2026-07-12T00:00:00.000Z'
}

const attempt: DeliveryAttempt = {
  id: 'attempt-1',
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  taskId: 'task-1',
  deliveryId: 'delivery-1',
  workUnitId: 'work-unit-1',
  attemptNumber: 1,
  policyId: 'policy-1',
  policyDigest: 'c'.repeat(64),
  snapshotDigest: 'd'.repeat(64),
  operation: 'merge_intermediate',
  repositoryIdentity: policyDraft.repositoryIdentity,
  source: { ref: 'refs/heads/task-1', sha: 'b'.repeat(40) },
  target: { ref: 'refs/heads/kitman/epic-1', sha: 'a'.repeat(40) },
  integrationBranch: { ref: 'refs/heads/kitman/epic-1', sha: 'a'.repeat(40) },
  verificationSnapshotDigest: 'e'.repeat(64),
  reviewPolicyDigest: 'f'.repeat(64),
  effectKeys: ['effect-1'],
  authorActorType: 'agent',
  authorActorId: 'agent-author',
  authorAgentIdentityId: 'identity-author',
  status: 'prepared',
  reconciliationState: 'not_required',
  createdAt: '2026-07-12T00:00:00.000Z'
}

const evidence: DeliveryGateEvidence = {
  checksPassed: true,
  checksCurrent: true,
  noBlockingThreads: true,
  mergeable: true,
  sourceSha: 'b'.repeat(40),
  targetSha: 'a'.repeat(40),
  reviews: [
    {
      reviewerActorType: 'agent',
      reviewerActorId: 'agent-author',
      reviewerAgentIdentityId: 'identity-reviewer',
      sourceSha: 'b'.repeat(40),
      targetSha: 'a'.repeat(40),
      inspectedExactRevision: true,
      qualified: true,
      authorLineage: ['identity-author'],
      outcome: 'approved'
    }
  ]
}

function requiredReview(gateEvidence: DeliveryGateEvidence) {
  const review = gateEvidence.reviews[0]

  if (review === undefined) throw new Error('Expected delivery gate review fixture')

  return review
}

describe('delivery policy contract', () => {
  test('rejects authoring identity and lineage as independent review', () => {
    const review = requiredReview(evidence)
    expect(() => assertIndependentReview(attempt, review)).toThrow('REVIEW_NOT_INDEPENDENT')
  })

  test('rejects review evidence for a different source or target revision', () => {
    const review = requiredReview(evidence)
    expect(() =>
      assertIndependentReview(attempt, {
        ...review,
        reviewerActorId: 'reviewer-1',
        sourceSha: 'c'.repeat(40)
      })
    ).toThrow('REVIEW_NOT_INDEPENDENT')
    expect(() =>
      assertIndependentReview(attempt, {
        ...review,
        reviewerActorId: 'reviewer-1',
        targetSha: 'c'.repeat(40)
      })
    ).toThrow('REVIEW_NOT_INDEPENDENT')
  })

  test('rejects stale target SHA instead of mutating an attempt pin', () => {
    expect(() => assertTargetSha(attempt, 'f'.repeat(40))).toThrow('STALE_TARGET_SHA')
    expect(attempt.target.sha).toBe('a'.repeat(40))
  })
})
