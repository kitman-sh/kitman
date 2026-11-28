import type { DeliveryAttempt, DeliveryPolicy, LoopCapabilityKind } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { authorizeDeliveryOperation } from './delivery-operation-authorization'

const policy = {
  id: 'policy-1',
  version: 1,
  digest: 'a'.repeat(64),
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  repoBindingId: 'binding-1',
  epicTaskId: 'epic-1',
  providerHostClass: 'github_com',
  repositoryIdentity: {
    provider: 'github',
    host: 'github.com',
    providerRepositoryId: '42',
    owner: 'acme',
    repositoryName: 'kitman'
  },
  topology: 'epic_integration',
  integrationBranch: {
    generatedRefTemplate: 'feature/{epicTaskId}',
    ref: 'feature/epic-1',
    creationBase: { ref: 'main', sha: 'a'.repeat(40) },
    deletionForbiddenUntilEpicClosure: true
  },
  defaultBranch: { ref: 'main', sha: 'a'.repeat(40) },
  taskBranchNamespace: 'feature',
  allowStackedBranches: false,
  operations: ['publish_check'],
  verification: {
    commandProfileDigest: 'b'.repeat(64),
    requiredChecks: ['build'],
    freshnessSeconds: 3600,
    bindSourceSha: true,
    bindTargetSha: true,
    missingCheck: 'block',
    staleCheck: 'block'
  },
  intermediateReview: {
    requiredApprovals: 1,
    reviewerQualification: 'qualified',
    excludeAuthorLineage: true,
    unresolvedThreads: 'block'
  },
  finalReview: {
    authority: 'human_required',
    requiredApprovals: 1,
    reviewerQualification: 'owner',
    excludeAuthorLineage: true,
    unresolvedThreads: 'block'
  },
  directDefaultRisk: { explicitlyOptedIn: false },
  conflicts: { stale_target: 'new_attempt', merge_conflict: 'manual' },
  maxActiveWriteAttempts: 1,
  singleWriterIntegrationBranch: true,
  accountScopeReference: 'connection:github',
  evidenceRetentionClass: 'delivery-safe',
  createdByActorType: 'human',
  createdByActorId: 'human-1',
  createdAt: '2026-08-14T12:00:00.000Z'
} satisfies DeliveryPolicy

const attempt = {
  id: 'attempt-1',
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  taskId: 'task-1',
  deliveryId: 'delivery-1',
  workUnitId: 'step-attempt-1',
  attemptNumber: 1,
  policyId: 'policy-1',
  policyDigest: 'a'.repeat(64),
  snapshotDigest: 'c'.repeat(64),
  operation: 'publish_check',
  repositoryIdentity: policy.repositoryIdentity,
  source: { ref: 'feature/KIT-128', sha: 'b'.repeat(40) },
  target: { ref: 'main', sha: 'a'.repeat(40) },
  integrationBranch: { ref: 'feature/epic-1', sha: 'a'.repeat(40) },
  verificationSnapshotDigest: 'd'.repeat(64),
  reviewPolicyDigest: 'e'.repeat(64),
  effectKeys: ['publish-check'],
  authorActorType: 'human',
  authorActorId: 'human-1',
  status: 'prepared',
  reconciliationState: 'not_required',
  createdAt: '2026-08-14T12:00:00.000Z'
} satisfies DeliveryAttempt

const authorized = {
  attempt,
  policy,
  repoBindingId: 'binding-1',
  repoBindingProvider: 'github',
  providerCapabilities: ['check_write'] as const,
  // SAFETY: test double; only the members this test exercises are provided.
  loopCapabilities: ['publish_provider_check'] as readonly LoopCapabilityKind[],
  actorAuthorized: true
}

describe('Delivery operation authorization', () => {
  test('requires Actor, policy, RepoBinding, provider capability, and Loop capability together', () => {
    expect(authorizeDeliveryOperation(authorized)).toEqual({
      deliveryAttemptId: 'attempt-1',
      operation: 'publish_check',
      available: true,
      reasons: []
    })
  })

  test.each([
    [{ actorAuthorized: false }, 'actor_not_authorized'],
    [{ attempt: { ...attempt, status: 'succeeded' } }, 'attempt_not_executable'],
    [{ policy: { ...policy, operations: [] } }, 'policy_operation_denied'],
    [{ repoBindingId: 'binding-2' }, 'repository_binding_mismatch'],
    [{ providerCapabilities: [] }, 'provider_capability_missing'],
    [{ loopCapabilities: [] }, 'loop_capability_missing']
  ] as const)('fails closed when one authority is missing', (override, reason) => {
    expect(authorizeDeliveryOperation({ ...authorized, ...override })).toMatchObject({
      available: false,
      reasons: expect.arrayContaining([reason])
    })
  })

  test('keeps reconciliation internal to retrying the original stable effect identity', () => {
    expect(
      authorizeDeliveryOperation({
        ...authorized,
        attempt: { ...attempt, operation: 'reconcile' },
        policy: { ...policy, operations: ['reconcile'] },
        providerCapabilities: ['change_request_read'],
        loopCapabilities: ['read_change_request']
      })
    ).toMatchObject({ available: false, reasons: ['normalized_operation_unavailable'] })
  })
})
