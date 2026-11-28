import * as Cause from 'effect/Cause'
import {
  effectKeyDigest,
  lookupIdentityDigest,
  providerIdempotencyKey,
  providerTargetDigest,
  requestDigest,
  type DeliveryAttempt,
  type DeliveryGateEvidence,
  type DeliveryPolicy,
  type EffectReservation,
  type ExternalEffect
} from '@kitman/core'
import * as Effect from 'effect/Effect'
import { describe, expect, test, it } from '@effect/vitest'
import { ForgeConflictError, ForgeLostResponseError, ForgeProviderError } from './forge-errors'
import { planGitHubDeliveryOperation } from './github-delivery-operation-plan'
import {
  assertGitHubExternalEffectInput,
  executeGitHubExternalEffect,
  githubExternalEffectLookupFingerprint,
  reconcileGitHubExternalEffect,
  type GitHubExternalEffectInput
} from './github-external-effect'
import type { ExternalEffectPreparationInput } from './external-effect-ledger'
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
  providerHostClass: 'github_com',
  repositoryIdentity: {
    provider: 'github',
    host: 'github.com',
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
  operations: ['create_change_request', 'record_review', 'merge_intermediate', 'merge_final', 'reconcile'],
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

const expectation = {
  operation: 'create_pull_request' as const,
  deliveryOperation: 'create_change_request' as const,
  repositoryId: '42',
  host: 'github.com',
  sourceBranch: 'task-1',
  targetBranch: 'kitman/epic-1',
  sourceSha: attempt.source.sha,
  targetSha: attempt.target.sha,
  effectMarker: 'marker-1'
}

const independentReview = {
  reviewerActorType: 'agent',
  reviewerActorId: 'reviewer-1',
  reviewerAgentIdentityId: 'identity-reviewer',
  sourceSha: attempt.source.sha,
  targetSha: attempt.target.sha,
  inspectedExactRevision: true,
  qualified: true,
  authorLineage: ['identity-author'],
  outcome: 'approved' as const
}

const intermediateGateEvidence: DeliveryGateEvidence = {
  checksPassed: true,
  checksCurrent: true,
  noBlockingThreads: true,
  mergeable: true,
  sourceSha: attempt.source.sha,
  targetSha: attempt.target.sha,
  reviews: [independentReview]
}

function effect(state: ExternalEffect['state'] = 'prepared'): ExternalEffect {
  return effectForPreparation(preparationFor(expectation), state)
}

function effectForPreparation(
  preparation: ExternalEffectPreparationInput,
  state: ExternalEffect['state'] = 'prepared'
): ExternalEffect {
  const effectKey = effectKeyDigest({
    contract: 'external-effect-reconciliation.v1',
    workspaceId: preparation.workspaceId,
    rootRunId: preparation.rootRunId,
    runId: preparation.runId,
    snapshotDigest: preparation.snapshotDigest,
    workUnitKind: preparation.workUnitKind,
    ...(preparation.stepKey === undefined || preparation.stepKey === null
      ? undefined
      : { stepKey: preparation.stepKey }),
    ...(preparation.participantKey === undefined || preparation.participantKey === null
      ? undefined
      : { participantKey: preparation.participantKey }),
    effectSlot: preparation.effectSlot,
    operationFamily: preparation.operationFamily
  })

  return {
    id: preparation.id ?? 'effect-1',
    workspaceId: preparation.workspaceId,
    teamId: preparation.teamId ?? null,
    rootRunId: preparation.rootRunId,
    runId: preparation.runId,
    workUnitId: preparation.workUnitId,
    stepKey: preparation.stepKey ?? null,
    participantKey: preparation.participantKey ?? null,
    workUnitKind: preparation.workUnitKind,
    effectSlot: preparation.effectSlot,
    operationFamily: preparation.operationFamily,
    snapshotDigest: preparation.snapshotDigest,
    authorityDigest: preparation.authorityDigest,
    budgetDigest: preparation.budgetDigest,
    effectKeyDigest: effectKey,
    requestDigest: requestDigest(preparation.request),
    providerTargetIdentity: preparation.request.providerTargetIdentity,
    providerTargetDigest: providerTargetDigest(preparation.request.providerTargetIdentity),
    lookupMode: preparation.lookupIdentity.lookupMode,
    lookupIdentity: preparation.lookupIdentity,
    lookupIdentityDigest: lookupIdentityDigest(preparation.lookupIdentity),
    providerIdempotencyKey: providerIdempotencyKey('github', '2'.repeat(64), effectKey),
    providerIdempotencyScope: preparation.providerIdempotencyScope ?? null,
    providerIdempotencyRetentionSeconds: preparation.providerIdempotencyRetentionSeconds ?? null,
    state,
    resourceVersion: state === 'prepared' ? 1 : 3,
    lastReasonCode: null,
    currentReservationId: state === 'prepared' ? 'reservation-1' : null,
    attemptCount: 1,
    reconciliationCount: 0,
    availableAt: preparation.availableAt,
    executeBy: preparation.executeBy,
    reservationExpiresAt: '2026-07-12T00:01:00.000Z',
    reconcileBy: preparation.reconcileBy,
    manualBy: preparation.manualBy,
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

function preparationFor(current: GitHubExternalEffectInput['expectation']) {
  const resourceKind = `github_${current.operation}`

  const target = {
    providerPath: 'github',
    providerHostRef: current.host,
    accountScopeDigest: '2'.repeat(64),
    resourceKind,
    repositoryOrProjectId: current.repositoryId,
    ...(current.sourceBranch === undefined
      ? undefined
      : {
          refOrBranch: current.sourceBranch,
          sourceBranch: current.sourceBranch
        }),
    ...(current.targetBranch === undefined ? undefined : { targetBranch: current.targetBranch }),
    ...(current.sourceSha === undefined ? undefined : { sourceSha: current.sourceSha }),
    ...(current.targetSha === undefined ? undefined : { targetSha: current.targetSha }),
    ...(current.pullRequestNumber === undefined ? undefined : { parentResourceId: current.pullRequestNumber }),
    effectMarker: current.effectMarker,
    targetIdentityVersion: 'github.v1'
  }

  return {
    workspaceId: 'workspace-1',
    teamId: 'team-1',
    rootRunId: 'root-1',
    runId: 'run-1',
    workUnitId: 'work-1',
    stepKey: 'delivery',
    participantKey: null,
    workUnitKind: 'delivery',
    effectSlot: 'github.pr',
    operationFamily: current.operation,
    snapshotDigest: 'c'.repeat(64),
    authorityDigest: 'd'.repeat(64),
    budgetDigest: 'e'.repeat(64),
    request: {
      contract: 'external-effect-reconciliation.v1' as const,
      providerPath: 'github',
      providerAdapterVersion: 'github.v1',
      providerRequestSchemaDigest: 'f'.repeat(64),
      operation: current.operation,
      providerTargetIdentity: target,
      normalizedRequest: {
        operation: current.operation,
        ...(current.sourceBranch === undefined ? undefined : { sourceBranch: current.sourceBranch }),
        ...(current.targetBranch === undefined ? undefined : { targetBranch: current.targetBranch }),
        ...(current.sourceSha === undefined ? undefined : { sourceSha: current.sourceSha }),
        ...(current.targetSha === undefined ? undefined : { targetSha: current.targetSha }),
        ...(current.pullRequestNumber === undefined ? undefined : { pullRequestNumber: current.pullRequestNumber }),
        effectMarker: current.effectMarker
      },
      secretReferencePlaceholders: [],
      semanticIdempotencyMode: 'provider_query_fingerprint' as const
    },
    lookupIdentity: {
      providerPath: 'github',
      providerAdapterVersion: 'github.v1',
      accountScopeDigest: '2'.repeat(64),
      lookupMode: 'provider_query_fingerprint' as const,
      providerTargetIdentity: target,
      queryFingerprint: githubExternalEffectLookupFingerprint(current, 'github.v1', '2'.repeat(64)),
      lookupSchemaDigest: '1'.repeat(64)
    },
    availableAt: '2026-07-12T00:00:00.000Z',
    executeBy: '2026-07-12T00:05:00.000Z',
    reconcileBy: '2026-07-12T01:00:00.000Z',
    manualBy: '2026-07-13T00:00:00.000Z'
  }
}

function baseInput(overrides: Partial<GitHubExternalEffectInput> = {}): GitHubExternalEffectInput {
  const currentExpectation = overrides.expectation ?? expectation

  return {
    expectation: currentExpectation,
    policy,
    attempt,
    operation: 'create_change_request',
    providerAdapterVersion: 'github.v1',
    accountScopeDigest: '2'.repeat(64),
    execute: Effect.sync(() => ({
      operation: currentExpectation.operation,
      repositoryId: '42',
      host: 'github.com',
      sourceBranch: 'task-1',
      targetBranch: 'kitman/epic-1',
      sourceSha: attempt.source.sha,
      targetSha: attempt.target.sha,
      effectMarker: 'marker-1'
    })),
    lookup: Effect.succeed(null),
    ownerId: 'publisher-1',
    now: '2026-07-12T00:00:01.000Z',
    leaseDurationSeconds: 30,
    ...overrides,
    preparation: overrides.preparation ?? preparationFor(currentExpectation)
  }
}

describe('GitHub ExternalEffect delivery gates', () => {
  test('rejects expectations that escape immutable policy and attempt pins', () => {
    expect(() =>
      assertGitHubExternalEffectInput(
        baseInput({
          expectation: { ...expectation, sourceSha: 'c'.repeat(40) }
        })
      )
    ).toThrow('immutable attempt pins')
    expect(() =>
      assertGitHubExternalEffectInput(baseInput({ expectation: { ...expectation, repositoryId: '99' } }))
    ).toThrow('not bound to the delivery policy repository')
    expect(() =>
      assertGitHubExternalEffectInput(
        baseInput({
          expectation: { ...expectation, operation: 'merge_pull_request' }
        })
      )
    ).toThrow('cannot execute provider operation')
  })

  test('requires the final gate and independent review before a provider call', () => {
    const finalAttempt = {
      ...attempt,
      operation: 'merge_final' as const,
      target: { ref: 'main', sha: attempt.target.sha }
    }

    const finalExpectation = {
      ...expectation,
      operation: 'merge_pull_request' as const,
      deliveryOperation: 'merge_final' as const,
      pullRequestNumber: '7',
      targetBranch: 'main'
    }

    const gateEvidence: DeliveryGateEvidence = {
      checksPassed: true,
      checksCurrent: true,
      noBlockingThreads: true,
      mergeable: true,
      sourceSha: attempt.source.sha,
      targetSha: attempt.target.sha,
      reviews: []
    }

    expect(() =>
      assertGitHubExternalEffectInput(
        baseInput({
          operation: 'merge_final',
          attempt: finalAttempt,
          expectation: finalExpectation,
          gateEvidence
        })
      )
    ).toThrow('HUMAN_APPROVAL_REQUIRED')

    expect(() =>
      assertGitHubExternalEffectInput(
        baseInput({
          operation: 'record_review',
          attempt: { ...attempt, operation: 'record_review' },
          expectation: {
            ...expectation,
            operation: 'record_review',
            deliveryOperation: 'record_review',
            pullRequestNumber: '7'
          },
          reviewEvidence: {
            reviewerActorType: 'agent',
            reviewerActorId: 'author-1',
            reviewerAgentIdentityId: 'identity-author',
            sourceSha: attempt.source.sha,
            targetSha: attempt.target.sha,
            inspectedExactRevision: true,
            qualified: true,
            authorLineage: [],
            outcome: 'approved'
          }
        })
      )
    ).toThrow('REVIEW_NOT_INDEPENDENT')
    expect(() =>
      assertGitHubExternalEffectInput(
        baseInput({
          operation: 'record_review',
          attempt: { ...attempt, operation: 'record_review' },
          expectation: {
            ...expectation,
            operation: 'record_review',
            deliveryOperation: 'record_review',
            pullRequestNumber: '7'
          },
          reviewEvidence: {
            ...independentReview,
            outcome: 'changes_requested'
          }
        })
      )
    ).toThrowError(expect.objectContaining({ code: 'REVIEW_NOT_INDEPENDENT' }))
  })

  test('requires protected-branch and ruleset evidence for delegated final merge', () => {
    const delegatedPolicy = {
      ...policy,
      finalReview: {
        ...policy.finalReview,
        authority: 'qualified_independent_agent' as const,
        qualification: 'qualified-reviewer'
      }
    }

    const finalAttempt = {
      ...attempt,
      operation: 'merge_final' as const,
      target: { ref: 'main', sha: 'a'.repeat(40) }
    }

    const finalExpectation = {
      ...expectation,
      operation: 'merge_pull_request' as const,
      deliveryOperation: 'merge_final' as const,
      targetBranch: 'main',
      pullRequestNumber: '7'
    }

    const finalGateEvidence: DeliveryGateEvidence = {
      ...intermediateGateEvidence,
      targetSha: 'a'.repeat(40),
      reviews: [{ ...independentReview, targetSha: 'a'.repeat(40) }]
    }

    const input = baseInput({
      policy: delegatedPolicy,
      attempt: finalAttempt,
      operation: 'merge_final',
      expectation: finalExpectation,
      gateEvidence: finalGateEvidence
    })

    expect(() => assertGitHubExternalEffectInput(input)).toThrowError(
      expect.objectContaining({ code: 'PROTECTION_UNKNOWN' })
    )

    const protectionEvidence = {
      repositoryId: '42',
      host: 'github.com',
      branch: 'main',
      protected: true,
      pushAccessKnown: true,
      mergeAccessKnown: true,
      requiredChecksKnown: true,
      requiredReviewsKnown: true,
      requiredCheckContexts: ['checks'],
      requiredApprovingReviewCount: 1
    }

    const rulesetEvidence = {
      repositoryId: '42',
      host: 'github.com',
      branch: 'main',
      readComplete: true,
      rulesets: [
        {
          id: '12',
          name: 'main-protection',
          target: 'branch',
          enforcement: 'active',
          branchPatterns: ['main'],
          requiredChecks: ['checks'],
          requiredApprovingReviewCount: 1
        }
      ]
    }

    expect(() =>
      assertGitHubExternalEffectInput({
        ...input,
        protectionEvidence: {
          ...protectionEvidence,
          requiredCheckContexts: []
        },
        rulesetEvidence
      })
    ).toThrowError(expect.objectContaining({ code: 'PROTECTION_UNKNOWN' }))
    expect(() =>
      assertGitHubExternalEffectInput({
        ...input,
        protectionEvidence,
        rulesetEvidence: { ...rulesetEvidence, branch: 'release' }
      })
    ).toThrowError(expect.objectContaining({ code: 'PROTECTION_UNKNOWN' }))
    expect(() =>
      assertGitHubExternalEffectInput({
        ...input,
        protectionEvidence,
        rulesetEvidence: { ...rulesetEvidence, rulesets: [] }
      })
    ).toThrowError(expect.objectContaining({ code: 'PROTECTION_UNKNOWN' }))
    expect(() =>
      assertGitHubExternalEffectInput({
        ...input,
        protectionEvidence,
        rulesetEvidence
      })
    ).not.toThrow()
  })

  test('binds every ExternalEffect identity to the exact GitHub resource and revision', () => {
    const input = baseInput()
    expect(() =>
      assertGitHubExternalEffectInput({
        ...input,
        preparation: {
          ...input.preparation,
          request: {
            ...input.preparation.request,
            providerTargetIdentity: {
              ...input.preparation.request.providerTargetIdentity,
              repositoryOrProjectId: '99'
            }
          }
        }
      })
    ).toThrowError(expect.objectContaining({ code: 'EXTERNAL_EFFECT_IDENTITY_MISMATCH' }))
    expect(() =>
      assertGitHubExternalEffectInput({
        ...input,
        preparation: {
          ...input.preparation,
          lookupIdentity: {
            ...input.preparation.lookupIdentity,
            providerTargetIdentity: {
              ...input.preparation.lookupIdentity.providerTargetIdentity,
              parentResourceId: '8'
            }
          }
        }
      })
    ).toThrowError(expect.objectContaining({ code: 'EXTERNAL_EFFECT_IDENTITY_MISMATCH' }))
    expect(() =>
      assertGitHubExternalEffectInput({
        ...input,
        preparation: {
          ...input.preparation,
          request: {
            ...input.preparation.request,
            normalizedRequest: {
              ...input.preparation.request.normalizedRequest,
              sourceSha: 'c'.repeat(40)
            }
          }
        }
      })
    ).toThrowError(expect.objectContaining({ code: 'EXTERNAL_EFFECT_IDENTITY_MISMATCH' }))
    expect(() =>
      assertGitHubExternalEffectInput({
        ...input,
        preparation: {
          ...input.preparation,
          request: {
            ...input.preparation.request,
            providerAdapterVersion: 'github.v0'
          }
        }
      })
    ).toThrowError(expect.objectContaining({ code: 'EXTERNAL_EFFECT_IDENTITY_MISMATCH' }))
    expect(() =>
      assertGitHubExternalEffectInput({
        ...input,
        preparation: {
          ...input.preparation,
          lookupIdentity: {
            ...input.preparation.lookupIdentity,
            accountScopeDigest: '3'.repeat(64)
          }
        }
      })
    ).toThrowError(expect.objectContaining({ code: 'EXTERNAL_EFFECT_IDENTITY_MISMATCH' }))
  })

  test.each([
    ['update_description', 'update_description'],
    ['reply_review_thread', 'reply_review_thread'],
    ['set_draft_state', 'set_draft_state'],
    ['publish_check', 'publish_check_run'],
    ['set_change_request_state', 'set_pull_request_state'],
    ['enqueue_merge_queue', 'enqueue_pull_request'],
    ['delete_merged_branch', 'delete_merged_branch']
  ] as const)('authorizes %s only through its exact persisted provider operation', (deliveryOperation, operation) => {
    const operationAttempt: DeliveryAttempt = {
      ...attempt,
      operation: deliveryOperation
    }

    const operationPolicy: DeliveryPolicy = {
      ...policy,
      operations: [...policy.operations, deliveryOperation]
    }

    const operationExpectation = {
      ...expectation,
      operation,
      deliveryOperation,
      ...(operation === 'publish_check_run' ? undefined : { pullRequestNumber: '7' })
    }

    const input = baseInput({
      operation: deliveryOperation,
      attempt: operationAttempt,
      policy: operationPolicy,
      expectation: operationExpectation,
      preparation: preparationFor(operationExpectation)
    })

    expect(() => assertGitHubExternalEffectInput(input)).not.toThrow()
    expect(() =>
      assertGitHubExternalEffectInput({
        ...input,
        operation: 'create_change_request'
      })
    ).toThrowError(expect.objectContaining({ code: 'DELIVERY_OPERATION_MISMATCH' }))
  })

  test('plans stable persisted identity directly from the authorized operation request', () => {
    const operationAttempt: DeliveryAttempt = {
      ...attempt,
      operation: 'publish_check'
    }

    const operationPolicy: DeliveryPolicy = {
      ...policy,
      operations: [...policy.operations, 'publish_check']
    }

    const plan = planGitHubDeliveryOperation({
      request: {
        deliveryAttemptId: attempt.id,
        idempotencyKey: 'KIT-128:check:1',
        operation: 'publish_check',
        name: 'Kitman verification',
        status: 'completed',
        conclusion: 'success',
        title: 'Passed',
        summary: 'All commands passed.'
      },
      attempt: operationAttempt,
      policy: operationPolicy,
      providerAdapterVersion: 'github.v1',
      accountScopeDigest: '2'.repeat(64),
      runId: 'run-1',
      loopStepKey: 'delivery',
      actorType: 'human',
      actorId: 'human-1',
      now: '2026-07-12T00:00:00.000Z'
    })

    expect(() =>
      assertGitHubExternalEffectInput({
        ...baseInput({
          operation: 'publish_check',
          attempt: operationAttempt,
          policy: operationPolicy,
          expectation: plan.expectation,
          preparation: plan.preparation
        })
      })
    ).not.toThrow()
    expect(plan.preparation.request.normalizedRequest).toMatchObject({
      idempotencyKey: 'KIT-128:check:1',
      payloadDigest: expect.stringMatching(/^[a-f0-9]{64}$/)
    })
  })

  it.effect('rejects mismatched persisted rows before reservation or provider lookup', () =>
    Effect.gen(function* () {
      const input = baseInput()
      let reserved = false
      let lookedUp = false
      const prepared = effectForPreparation(input.preparation)

      const ledger = externalEffectLedger({
        prepareEffect: () =>
          Effect.succeed({
            ...prepared,
            providerTargetIdentity: {
              ...prepared.providerTargetIdentity,
              repositoryOrProjectId: '99'
            }
          }),
        reserveEffect: () => {
          reserved = true

          return Effect.succeed(reservation())
        },
        beginEffectReconciliation: () => Effect.succeed(reservation()),
        recordEffectLookup: () => Effect.succeed(effect('confirmed_absent'))
      })

      expect(
        Cause.squash(yield* Effect.flip(Effect.sandbox(executeGitHubExternalEffect(ledger, input))))
      ).toMatchObject({
        code: 'EXTERNAL_EFFECT_IDENTITY_MISMATCH'
      })
      expect(reserved).toBe(false)

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              reconcileGitHubExternalEffect(
                ledger,
                {
                  ...input,
                  lookup: Effect.sync(() => {
                    lookedUp = true

                    return null
                  })
                },
                { ...prepared, lookupIdentityDigest: 'f'.repeat(64) }
              )
            )
          )
        )
      ).toMatchObject({ code: 'EXTERNAL_EFFECT_IDENTITY_MISMATCH' })
      expect(lookedUp).toBe(false)
    })
  )

  it.effect('maps a lost response to unknown and a provider conflict to manual without retrying', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const ledger = externalEffectLedger({
        prepareEffect: (preparation: ExternalEffectPreparationInput) =>
          Effect.succeed(effectForPreparation(preparation)),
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

      const lost = yield* executeGitHubExternalEffect(
        ledger,
        baseInput({
          execute: Effect.fail(new ForgeLostResponseError('GitHub', 'create_pull_request'))
        })
      )

      expect(lost.disposition).toBe('unknown')

      const conflict = yield* executeGitHubExternalEffect(
        ledger,
        baseInput({
          execute: Effect.fail(new ForgeConflictError('GitHub', 'merge'))
        })
      )

      expect(conflict.disposition).toBe('conflict')
      expect(calls).toEqual(['unknown', 'manual'])
    })
  )

  it.effect('retries only after reconciliation has authoritatively confirmed absence', () =>
    Effect.gen(function* () {
      const calls: string[] = []
      const input = baseInput()

      const ledger = externalEffectLedger({
        prepareEffect: () => Effect.succeed(effectForPreparation(input.preparation, 'confirmed_absent')),
        prepareRetry: () => {
          calls.push('prepare-retry')

          return Effect.succeed(effectForPreparation(input.preparation, 'prepared'))
        },
        reserveEffect: () => Effect.succeed(reservation()),
        beginEffectExecution: () =>
          Effect.succeed({
            ...effectForPreparation(input.preparation, 'executing'),
            resourceVersion: 3
          }),
        recordEffectApplied: () => Effect.succeed(effectForPreparation(input.preparation, 'confirmed_applied'))
      })

      const result = yield* executeGitHubExternalEffect(ledger, input)
      expect(result.disposition).toBe('applied')
      expect(calls).toEqual(['prepare-retry'])
    })
  )

  it.effect('does not settle a merge without an exact resulting SHA', () =>
    Effect.gen(function* () {
      const applied: string[] = []

      const ledger = externalEffectLedger({
        prepareEffect: (preparation: ExternalEffectPreparationInput) =>
          Effect.succeed(effectForPreparation(preparation)),
        reserveEffect: () => Effect.succeed(reservation()),
        beginEffectExecution: () => Effect.succeed({ ...effect('executing'), resourceVersion: 3 }),
        markEffectUnknown: () => Effect.succeed(effect('unknown')),
        recordEffectApplied: () => {
          applied.push('applied')

          return Effect.succeed(effect('confirmed_applied'))
        }
      })

      const mergeFields = {
        operation: 'merge_intermediate' as const,
        attempt: { ...attempt, operation: 'merge_intermediate' as const },
        expectation: {
          ...expectation,
          operation: 'merge_pull_request' as const,
          deliveryOperation: 'merge_intermediate' as const,
          pullRequestNumber: '7'
        },
        gateEvidence: intermediateGateEvidence
      }

      const missing = yield* executeGitHubExternalEffect(
        ledger,
        baseInput({
          ...mergeFields,
          execute: Effect.sync(() => ({
            operation: 'merge_pull_request',
            repositoryId: '42',
            host: 'github.com',
            pullRequestNumber: '7',
            sourceBranch: 'task-1',
            targetBranch: 'kitman/epic-1',
            sourceSha: attempt.source.sha,
            targetSha: attempt.target.sha,
            effectMarker: 'marker-1'
          }))
        })
      )

      expect(missing.disposition).toBe('conflict')

      const malformed = yield* executeGitHubExternalEffect(
        ledger,
        baseInput({
          ...mergeFields,
          execute: Effect.sync(() => ({
            operation: 'merge_pull_request',
            repositoryId: '42',
            host: 'github.com',
            pullRequestNumber: '7',
            sourceBranch: 'task-1',
            targetBranch: 'kitman/epic-1',
            sourceSha: attempt.source.sha,
            targetSha: attempt.target.sha,
            effectMarker: 'marker-1',
            resultingSha: 'not-a-sha'
          }))
        })
      )

      expect(malformed.disposition).toBe('conflict')
      expect(applied).toEqual([])
    })
  )

  it.effect('does not settle a mismatched provider response as applied', () =>
    Effect.gen(function* () {
      const applied: string[] = []

      const ledger = externalEffectLedger({
        prepareEffect: (preparation: ExternalEffectPreparationInput) =>
          Effect.succeed(effectForPreparation(preparation)),
        reserveEffect: () => Effect.succeed(reservation()),
        beginEffectExecution: () => Effect.succeed({ ...effect('executing'), resourceVersion: 3 }),
        markEffectUnknown: () => Effect.succeed(effect('unknown')),
        recordEffectApplied: () => {
          applied.push('applied')

          return Effect.succeed(effect('confirmed_applied'))
        }
      })

      const result = yield* executeGitHubExternalEffect(
        ledger,
        baseInput({
          execute: Effect.sync(() => ({
            operation: 'create_pull_request',
            repositoryId: '42',
            host: 'github.com',
            sourceBranch: 'task-1',
            targetBranch: 'kitman/epic-1',
            sourceSha: 'c'.repeat(40),
            targetSha: attempt.target.sha,
            effectMarker: 'marker-1'
          }))
        })
      )

      expect(result.disposition).toBe('conflict')
      expect(applied).toEqual([])
    })
  )

  it.effect('reconciles an unknown effect before any new provider write', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const ledger = externalEffectLedger({
        prepareEffect: (preparation: ExternalEffectPreparationInput) =>
          Effect.succeed(effectForPreparation(preparation, 'unknown')),
        beginEffectReconciliation: () => Effect.succeed(reservation()),
        recordEffectLookup: () => Effect.succeed(effect('confirmed_absent'))
      })

      const result = yield* executeGitHubExternalEffect(
        ledger,
        baseInput({
          execute: Effect.gen(function* () {
            calls.push('execute')

            return yield* new ForgeProviderError('TEST_FAILURE', 'blind retry')
          }),
          lookup: Effect.sync(() => {
            calls.push('lookup')

            return null
          })
        })
      )

      expect(result.disposition).toBe('reconciled_absent')
      expect(calls).toEqual(['lookup'])
    })
  )

  it.effect('reconciles lost responses by exact lookup identity', () =>
    Effect.gen(function* () {
      const ledger = externalEffectLedger({
        beginEffectReconciliation: () => Effect.succeed(reservation()),
        recordEffectLookup: (input: { readonly proof: { readonly classification: string } }) =>
          Effect.succeed(
            effect(input.proof.classification === 'one_matching' ? 'confirmed_applied' : 'confirmed_absent')
          )
      })

      const absent = yield* reconcileGitHubExternalEffect(ledger, baseInput(), effect('unknown'))
      expect(absent.disposition).toBe('reconciled_absent')

      const found = yield* reconcileGitHubExternalEffect(
        ledger,
        baseInput({
          lookup: Effect.sync(() => ({
            operation: 'create_pull_request',
            repositoryId: '42',
            host: 'github.com',
            sourceBranch: 'task-1',
            targetBranch: 'kitman/epic-1',
            sourceSha: attempt.source.sha,
            targetSha: attempt.target.sha,
            effectMarker: 'marker-1'
          }))
        }),
        effect('unknown')
      )

      expect(found.disposition).toBe('reconciled_applied')
    })
  )
})
