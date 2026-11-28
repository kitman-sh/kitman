import {
  Telemetry,
  type DeliveryAttempt,
  type DeliveryGateEvidence,
  type DeliveryPolicy,
  type ExternalEffect,
  type EffectReservation,
  type GitLabDeliveryExpectation,
  type GitLabProviderObservation
} from '@kitman/core'
import * as Effect from 'effect/Effect'
import { describe, expect, test, it } from '@effect/vitest'
import { ForgeConflictError, ForgeLostResponseError } from './forge-errors'
import {
  assertGitLabExternalEffectInput,
  executeGitLabExternalEffect,
  reconcileGitLabExternalEffect,
  type GitLabExternalEffectInput
} from './gitlab-external-effect'
import { externalEffectLedger } from './external-effect-ledger.test-support'

// SAFETY: test fixture; partial value with only the fields this test exercises
const policy = {
  id: 'policy-1',
  version: 1,
  digest: 'a'.repeat(64),
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  repoBindingId: 'repo-1',
  epicTaskId: 'epic-1',
  providerHostClass: 'gitlab_com',
  repositoryIdentity: {
    provider: 'gitlab',
    host: 'gitlab.com',
    providerRepositoryId: '42',
    owner: 'group',
    repositoryName: 'kitman'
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
  operations: [
    'create_branch',
    'create_change_request',
    'record_review',
    'merge_intermediate',
    'merge_final',
    'reconcile',
    'revert'
  ],
  verification: {
    commandProfileDigest: 'b'.repeat(64),
    requiredChecks: ['pipeline'],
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
  accountScopeReference: 'runner-secret:gitlab',
  evidenceRetentionClass: 'delivery-safe',
  createdByActorType: 'human',
  createdByActorId: 'human-1',
  createdAt: '2026-07-12T00:00:00.000Z'
} as DeliveryPolicy

const attempt: DeliveryAttempt = {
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
}

const expectation: GitLabDeliveryExpectation = {
  operation: 'create_merge_request',
  deliveryOperation: 'create_change_request',
  projectId: '42',
  host: 'gitlab.com',
  sourceBranch: 'task-1',
  targetBranch: 'kitman/epic-1',
  sourceSha: attempt.source.sha,
  targetSha: attempt.target.sha,
  effectMarker: 'marker-1'
}

const gateEvidence: DeliveryGateEvidence = {
  checksPassed: true,
  checksCurrent: true,
  noBlockingThreads: true,
  mergeable: true,
  sourceSha: attempt.source.sha,
  targetSha: attempt.target.sha,
  reviews: [
    {
      reviewerActorType: 'agent',
      reviewerActorId: 'reviewer-1',
      reviewerAgentIdentityId: 'identity-reviewer',
      sourceSha: attempt.source.sha,
      targetSha: attempt.target.sha,
      inspectedExactRevision: true,
      qualified: true,
      authorLineage: ['identity-author'],
      outcome: 'approved'
    }
  ]
}

const [reviewEvidence] = gateEvidence.reviews

if (reviewEvidence === undefined) throw new Error('GitLab gate fixture requires one review')

function baseInput(overrides: Partial<GitLabExternalEffectInput> = {}): GitLabExternalEffectInput {
  return {
    // SAFETY: test fixture; partial value with only the fields this test exercises
    preparation: {} as GitLabExternalEffectInput['preparation'],
    expectation,
    policy,
    attempt,
    operation: 'create_change_request',
    execute: () =>
      Effect.sync(() => ({
        operation: 'create_merge_request',
        projectId: '42',
        host: 'gitlab.com',
        sourceBranch: 'task-1',
        targetBranch: 'kitman/epic-1',
        sourceSha: attempt.source.sha,
        targetSha: attempt.target.sha,
        effectMarker: 'marker-1'
      })),
    lookup: () => Effect.succeed(null),
    ownerId: 'publisher-1',
    now: '2026-07-12T00:00:01.000Z',
    leaseDurationSeconds: 30,
    ...overrides
  }
}

function effect(state: ExternalEffect['state'] = 'prepared'): ExternalEffect {
  return {
    id: 'effect-1',
    workspaceId: 'workspace-1',
    teamId: 'team-1',
    rootRunId: 'root-1',
    runId: 'run-1',
    workUnitId: 'work-1',
    stepKey: 'delivery',
    participantKey: null,
    workUnitKind: 'delivery',
    effectSlot: 'gitlab.mr',
    operationFamily: 'create_merge_request',
    snapshotDigest: 'c'.repeat(64),
    authorityDigest: 'd'.repeat(64),
    budgetDigest: 'e'.repeat(64),
    effectKeyDigest: 'f'.repeat(64),
    requestDigest: '1'.repeat(64),
    providerTargetIdentity: {
      providerPath: 'gitlab',
      providerHostRef: 'gitlab.com',
      accountScopeDigest: '2'.repeat(64),
      resourceKind: 'merge_request',
      repositoryOrProjectId: '42',
      targetIdentityVersion: 'v1'
    },
    providerTargetDigest: '3'.repeat(64),
    lookupMode: 'provider_query_fingerprint',
    lookupIdentity: {
      providerPath: 'gitlab',
      providerAdapterVersion: 'gitlab.v1',
      accountScopeDigest: '2'.repeat(64),
      lookupMode: 'provider_query_fingerprint',
      providerTargetIdentity: {
        providerPath: 'gitlab',
        providerHostRef: 'gitlab.com',
        accountScopeDigest: '2'.repeat(64),
        resourceKind: 'merge_request',
        repositoryOrProjectId: '42',
        targetIdentityVersion: 'v1'
      },
      queryFingerprint: 'lookup',
      lookupSchemaDigest: '4'.repeat(64)
    },
    lookupIdentityDigest: '5'.repeat(64),
    providerIdempotencyKey: null,
    providerIdempotencyScope: null,
    providerIdempotencyRetentionSeconds: null,
    state,
    resourceVersion: state === 'prepared' ? 1 : 3,
    lastReasonCode: null,
    currentReservationId: state === 'prepared' ? 'reservation-1' : null,
    attemptCount: 1,
    reconciliationCount: 0,
    availableAt: '2026-07-12T00:00:00.000Z',
    executeBy: '2026-07-12T00:05:00.000Z',
    reservationExpiresAt: '2026-07-12T00:01:00.000Z',
    reconcileBy: '2026-07-12T01:00:00.000Z',
    manualBy: '2026-07-13T00:00:00.000Z',
    outcome: null
  }
}

function reservation(): EffectReservation {
  return {
    id: 'reservation-1',
    workspaceId: 'workspace-1',
    externalEffectId: 'effect-1',
    effectIntentId: null,
    attempt: 1,
    ownerKind: 'publisher',
    ownerId: 'publisher-1',
    ownerReplicaId: null,
    leaseId: null,
    fencingToken: 'fence-1',
    expectedResourceVersion: 2,
    reservedAt: '2026-07-12T00:00:01.000Z',
    expiresAt: '2026-07-12T00:01:00.000Z',
    releasedAt: null,
    phase: 'claimed',
    reasonCode: null
  }
}

describe('GitLab ExternalEffect delivery gates', () => {
  test('rejects expectations that escape the immutable policy and attempt pins', () => {
    expect(() =>
      assertGitLabExternalEffectInput(
        baseInput({
          expectation: { ...expectation, sourceSha: 'c'.repeat(40) }
        })
      )
    ).toThrow('immutable attempt pins')
    expect(() =>
      assertGitLabExternalEffectInput(
        baseInput({
          expectation: { ...expectation, projectId: '99' }
        })
      )
    ).toThrow('not bound to the delivery policy repository')
    expect(() =>
      assertGitLabExternalEffectInput(
        baseInput({
          expectation: { ...expectation, operation: 'merge_merge_request' }
        })
      )
    ).toThrow('cannot execute provider operation')
  })

  test('rejects a final human merge and author self-review before any ledger write', () => {
    expect(() =>
      assertGitLabExternalEffectInput(
        baseInput({
          operation: 'merge_final',
          expectation: {
            ...expectation,
            deliveryOperation: 'merge_final',
            operation: 'merge_merge_request',
            mergeRequestIid: '7',
            targetBranch: 'main'
          },
          attempt: { ...attempt, operation: 'merge_final', target: { ref: 'main', sha: attempt.target.sha } },
          gateEvidence
        })
      )
    ).toThrow('HUMAN_APPROVAL_REQUIRED')
    expect(() =>
      assertGitLabExternalEffectInput(
        baseInput({
          operation: 'record_review',
          expectation: {
            ...expectation,
            deliveryOperation: 'record_review',
            operation: 'record_review',
            mergeRequestIid: '7'
          },
          attempt: { ...attempt, operation: 'record_review' },
          reviewEvidence: { ...reviewEvidence, reviewerActorId: 'author-1' }
        })
      )
    ).toThrow('REVIEW_NOT_INDEPENDENT')
  })

  test('rejects a missing merge-request identity pin before crossing the provider boundary', () => {
    expect(() =>
      assertGitLabExternalEffectInput(
        baseInput({
          operation: 'record_review',
          attempt: { ...attempt, operation: 'record_review' },
          expectation: { ...expectation, operation: 'record_review', deliveryOperation: 'record_review' },
          reviewEvidence
        })
      )
    ).toThrow('all operation-specific identity pins')
  })

  it.effect('maps a lost response to unknown and a provider 409 to conflict without retrying', () =>
    Effect.gen(function* () {
      const telemetry = new Telemetry({ serviceName: 'kitman-provider', clock: () => 1_000 })
      const calls: string[] = []

      const ledger = externalEffectLedger({
        prepareEffect: () => Effect.succeed(effect()),
        reserveEffect: () => Effect.succeed(reservation()),
        beginEffectExecution: () => Effect.succeed({ ...effect('executing'), resourceVersion: 3 }),
        markEffectUnknown: () => {
          calls.push('unknown')

          return Effect.succeed(effect('unknown'))
        },
        manualDisposition: () => {
          calls.push('manual')

          return Effect.succeed(effect('manual'))
        },
        recordEffectApplied: () => Effect.succeed(effect('confirmed_applied'))
      })

      const lost = yield* executeGitLabExternalEffect(
        ledger,
        baseInput({
          telemetry,
          traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
          execute: () => Effect.fail(new ForgeLostResponseError('GitLab', 'create_merge_request'))
        })
      )

      expect(lost.disposition).toBe('unknown')
      expect(telemetry.snapshot().spans[0]?.name).toBe('provider.delivery')
      expect(telemetry.snapshot().spans[0]?.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736')
      expect(telemetry.prometheus()).toContain('provider_delivery_total')

      const conflict = yield* executeGitLabExternalEffect(
        ledger,
        baseInput({
          execute: () => Effect.fail(new ForgeConflictError('GitLab', 'merge'))
        })
      )

      expect(conflict.disposition).toBe('conflict')
      expect(calls).toEqual(['unknown', 'manual'])

      const appliedReview = yield* executeGitLabExternalEffect(
        ledger,
        baseInput({
          operation: 'record_review',
          attempt: { ...attempt, operation: 'record_review' },
          expectation: {
            ...expectation,
            operation: 'record_review',
            deliveryOperation: 'record_review',
            mergeRequestIid: '7'
          },
          reviewEvidence,
          execute: () =>
            Effect.sync(() => ({
              operation: 'record_review',
              projectId: '42',
              mergeRequestIid: '7',
              host: 'gitlab.com',
              sourceBranch: 'task-1',
              targetBranch: 'kitman/epic-1',
              sourceSha: attempt.source.sha,
              targetSha: attempt.target.sha,
              effectMarker: 'marker-1'
            }))
        })
      )

      expect(appliedReview.disposition).toBe('applied')

      const appliedRevert = yield* executeGitLabExternalEffect(
        ledger,
        baseInput({
          operation: 'revert',
          attempt: { ...attempt, operation: 'revert' },
          expectation: {
            ...expectation,
            operation: 'revert_merge_request',
            deliveryOperation: 'revert',
            mergeRequestIid: '7'
          },
          execute: () =>
            Effect.sync(() => ({
              operation: 'revert_merge_request',
              projectId: '42',
              host: 'gitlab.com',
              mergeRequestIid: '7',
              sourceBranch: 'task-1',
              targetBranch: 'kitman/epic-1',
              sourceSha: attempt.source.sha,
              targetSha: attempt.target.sha,
              effectMarker: 'marker-1',
              resultingSha: 'e'.repeat(40)
            }))
        })
      )

      expect(appliedRevert.disposition).toBe('applied')
    })
  )

  it.effect('retries only after reconciliation has confirmed the prior effect absent', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const ledger = externalEffectLedger({
        prepareEffect: () => Effect.succeed(effect('confirmed_absent')),
        prepareRetry: () => {
          calls.push('retry')

          return Effect.succeed(effect())
        },
        reserveEffect: () => Effect.succeed(reservation()),
        beginEffectExecution: () => Effect.succeed({ ...effect('executing'), resourceVersion: 3 }),
        recordEffectApplied: () => Effect.succeed(effect('confirmed_applied'))
      })

      const result = yield* executeGitLabExternalEffect(
        ledger,
        baseInput({
          execute: input =>
            Effect.suspend(() => {
              calls.push('execute')

              return baseInput().execute(input)
            })
        })
      )

      expect(result.disposition).toBe('applied')
      expect(calls).toEqual(['retry', 'execute'])
    })
  )

  function invalidCreateMergeRequestObservation(
    field: 'sourceBranch' | 'targetBranch' | 'sourceSha' | 'targetSha',
    mode: 'missing' | 'mismatched'
  ): GitLabProviderObservation {
    const observation: GitLabProviderObservation = {
      operation: 'create_merge_request',
      projectId: '42',
      host: 'gitlab.com',
      sourceBranch: 'task-1',
      targetBranch: 'kitman/epic-1',
      sourceSha: attempt.source.sha,
      targetSha: attempt.target.sha,
      effectMarker: 'marker-1'
    }

    if (mode === 'mismatched') {
      const replacement = field.endsWith('Sha') ? 'c'.repeat(40) : 'other-ref'

      return { ...observation, [field]: replacement }
    }

    if (field === 'sourceBranch') {
      const { sourceBranch: _sourceBranch, ...missingField } = observation

      return missingField
    }

    if (field === 'targetBranch') {
      const { targetBranch: _targetBranch, ...missingField } = observation

      return missingField
    }

    if (field === 'sourceSha') {
      const { sourceSha: _sourceSha, ...missingField } = observation

      return missingField
    }

    const { targetSha: _targetSha, ...missingField } = observation

    return missingField
  }

  it.effect('does not settle execute as applied for missing or mismatched refs and SHAs', () =>
    Effect.gen(function* () {
      const applied: string[] = []

      const ledger = externalEffectLedger({
        prepareEffect: () => Effect.succeed(effect()),
        reserveEffect: () => Effect.succeed(reservation()),
        beginEffectExecution: () => Effect.succeed({ ...effect('executing'), resourceVersion: 3 }),
        markEffectUnknown: () => Effect.succeed(effect('unknown')),
        manualDisposition: () => Effect.succeed(effect('manual')),
        recordEffectApplied: () => {
          applied.push('applied')

          return Effect.succeed(effect('confirmed_applied'))
        }
      })

      const fields = ['sourceBranch', 'targetBranch', 'sourceSha', 'targetSha'] as const

      for (const field of fields) {
        for (const mode of ['missing', 'mismatched'] as const) {
          const providerRow = invalidCreateMergeRequestObservation(field, mode)

          const result = yield* executeGitLabExternalEffect(
            ledger,
            baseInput({ execute: () => Effect.succeed(providerRow) })
          )

          expect(result.disposition).toBe('conflict')
        }
      }

      expect(applied).toEqual([])
    })
  )

  it.effect('does not settle lookup as applied for missing or mismatched refs and SHAs', () =>
    Effect.gen(function* () {
      const classifications: string[] = []

      const ledger = externalEffectLedger({
        beginEffectReconciliation: () => Effect.succeed(reservation()),
        recordEffectLookup: (input: { readonly proof: { readonly classification: string } }) => {
          classifications.push(input.proof.classification)

          return Effect.succeed(effect('unknown'))
        }
      })

      const fields = ['sourceBranch', 'targetBranch', 'sourceSha', 'targetSha'] as const

      for (const field of fields) {
        for (const mode of ['missing', 'mismatched'] as const) {
          const providerRow = invalidCreateMergeRequestObservation(field, mode)

          const result = yield* reconcileGitLabExternalEffect(
            ledger,
            baseInput({ lookup: () => Effect.succeed(providerRow) }),
            effect('unknown')
          )

          expect(result.disposition).toBe('conflict')
        }
      }

      expect(classifications).toEqual(Array(fields.length * 2).fill('ambiguous'))
    })
  )
})
