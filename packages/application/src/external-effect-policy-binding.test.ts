import type { DeliveryAttempt, DeliveryPolicy } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import {
  assertExternalEffectAttemptRepositoryBinding,
  assertExternalEffectPolicyOperationBinding
} from './external-effect-policy-binding'

// SAFETY: test fixture; partial value with only the fields this test exercises
const policy = {
  id: 'policy-1',
  version: 1,
  digest: 'a'.repeat(64),
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  repoBindingId: 'repo-1',
  epicTaskId: 'epic-1',
  providerHostClass: 'github_com',
  repositoryIdentity: {
    provider: 'github',
    host: 'github.com',
    providerRepositoryId: '42',
    owner: 'owner',
    repositoryName: 'repo'
  },
  topology: 'epic_integration',
  integrationBranch: {
    ref: 'kitman/epic-1',
    generatedRefTemplate: 'kitman/epic/{epicTaskId}',
    creationBase: { ref: 'main', sha: 'a'.repeat(40) },
    deletionForbiddenUntilEpicClosure: true
  },
  defaultBranch: { ref: 'main', sha: 'a'.repeat(40) },
  taskBranchNamespace: 'kitman/tasks',
  allowStackedBranches: false,
  operations: ['create_change_request'],
  verification: {
    commandProfileDigest: 'b'.repeat(64),
    requiredChecks: ['checks'],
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
  conflicts: { stale_target: 'new_attempt', merge_conflict: 'manual' },
  maxActiveWriteAttempts: 1,
  singleWriterIntegrationBranch: true,
  accountScopeReference: 'runner-secret:github',
  evidenceRetentionClass: 'delivery-safe',
  createdByActorType: 'human',
  createdByActorId: 'human-1',
  createdAt: '2026-07-12T00:00:00.000Z'
} as DeliveryPolicy

// SAFETY: test fixture; partial value with only the fields this test exercises
const attempt = {
  id: 'attempt-1',
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  taskId: 'task-1',
  deliveryId: 'delivery-1',
  workUnitId: 'work-unit-1',
  attemptNumber: 1,
  policyId: policy.id,
  policyDigest: policy.digest,
  snapshotDigest: 'c'.repeat(64),
  operation: 'create_change_request',
  repositoryIdentity: policy.repositoryIdentity,
  source: { ref: 'task-1', sha: 'b'.repeat(40) },
  target: { ref: 'kitman/epic-1', sha: 'a'.repeat(40) },
  integrationBranch: { ref: 'kitman/epic-1', sha: 'a'.repeat(40) },
  verificationSnapshotDigest: 'd'.repeat(64),
  reviewPolicyDigest: 'e'.repeat(64),
  effectKeys: ['effect-1'],
  authorActorType: 'agent',
  authorActorId: 'author-1',
  authorAgentIdentityId: 'identity-author',
  status: 'prepared',
  reconciliationState: 'not_required',
  createdAt: '2026-07-12T00:00:00.000Z'
} as DeliveryAttempt

function binding(overrides: Partial<Parameters<typeof assertExternalEffectAttemptRepositoryBinding>[0]> = {}) {
  return {
    provider: 'github' as const,
    policy,
    attempt,
    operation: 'create_change_request' as const,
    expectation: {
      deliveryOperation: 'create_change_request' as const,
      providerRepositoryId: '42',
      host: 'github.com'
    },
    ...overrides
  }
}

describe('ExternalEffect policy binding interface', () => {
  test('accepts a policy, attempt, operation, and repository that share one binding', () => {
    expect(() => assertExternalEffectPolicyOperationBinding(binding())).not.toThrow()
    expect(() => assertExternalEffectAttemptRepositoryBinding(binding())).not.toThrow()
  })

  test.each([
    {
      mutate: () =>
        binding({ expectation: { deliveryOperation: 'reconcile', providerRepositoryId: '42', host: 'github.com' } }),
      phase: assertExternalEffectPolicyOperationBinding,
      code: 'DELIVERY_OPERATION_MISMATCH',
      message: 'GitHub provider and policy operations do not match'
    },
    {
      mutate: () => binding({ operation: 'reconcile' }),
      phase: assertExternalEffectAttemptRepositoryBinding,
      code: 'OPERATION_NOT_ALLOWED',
      message: 'GitHub operation is not allowed by the delivery policy'
    },
    {
      mutate: () => binding({ attempt: { ...attempt, operation: 'reconcile' } }),
      phase: assertExternalEffectAttemptRepositoryBinding,
      code: 'ATTEMPT_OPERATION_MISMATCH',
      message: 'GitHub attempt and provider operations do not match'
    },
    {
      mutate: () => binding({ attempt: { ...attempt, policyDigest: 'f'.repeat(64) } }),
      phase: assertExternalEffectAttemptRepositoryBinding,
      code: 'DELIVERY_POLICY_MISMATCH',
      message: 'GitHub attempt is not bound to the delivery policy'
    },
    {
      mutate: () =>
        binding({
          expectation: { deliveryOperation: 'create_change_request', providerRepositoryId: '99', host: 'github.com' }
        }),
      phase: assertExternalEffectAttemptRepositoryBinding,
      code: 'REPOSITORY_MISMATCH',
      message: 'GitHub expectation is not bound to the delivery policy repository'
    }
  ])('preserves $code and provider-labelled message', ({ mutate, phase, code, message }) => {
    expect(() => phase(mutate())).toThrow(expect.objectContaining({ code, message }))
  })
})
