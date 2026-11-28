import { describe, expect, test } from 'vitest'
import {
  ExternalEffectInvariantError,
  effectKeyDigest,
  lookupIdentityDigest,
  providerIdempotencyKey,
  requestDigest,
  transitionEffectIntent,
  transitionExternalEffect,
  type EffectIntent,
  type EffectReservation,
  type ExternalEffect,
  type ExternalEffectProof
} from './external-effect'

const now = '2026-07-11T12:00:00.000Z'

const executeBy = '2026-07-11T12:05:00.000Z'

const reconcileBy = '2026-07-11T12:30:00.000Z'

function reservation(overrides: Partial<EffectReservation> = {}): EffectReservation {
  return {
    id: 'reservation-1',
    workspaceId: 'workspace-1',
    externalEffectId: 'effect-1',
    effectIntentId: null,
    attempt: 1,
    ownerKind: 'publisher',
    ownerId: 'publisher-1',
    ownerReplicaId: 'replica-1',
    leaseId: null,
    fencingToken: 'fence-1',
    expectedResourceVersion: 1,
    reservedAt: now,
    expiresAt: '2026-07-11T12:01:00.000Z',
    releasedAt: null,
    phase: 'claimed',
    reasonCode: null,
    ...overrides
  }
}

function effect(overrides: Partial<ExternalEffect> = {}): ExternalEffect {
  return {
    id: 'effect-1',
    workspaceId: 'workspace-1',
    teamId: 'team-1',
    rootRunId: 'root-run-1',
    runId: 'run-1',
    workUnitId: 'work-unit-1',
    stepKey: 'deliver',
    participantKey: null,
    workUnitKind: 'delivery',
    effectSlot: 'change-request.create',
    operationFamily: 'change_request_create',
    snapshotDigest: 'a'.repeat(64),
    authorityDigest: 'b'.repeat(64),
    budgetDigest: 'c'.repeat(64),
    effectKeyDigest: 'd'.repeat(64),
    requestDigest: 'e'.repeat(64),
    providerTargetIdentity: {
      providerPath: 'gitlab',
      providerHostRef: 'gitlab.com',
      accountScopeDigest: 'f'.repeat(64),
      resourceKind: 'merge_request',
      repositoryOrProjectId: 'acme/kitman/platform',
      refOrBranch: 'feat/effect',
      targetIdentityVersion: 'v1'
    },
    providerTargetDigest: '1'.repeat(64),
    lookupMode: 'provider_query_fingerprint',
    lookupIdentity: {
      providerPath: 'gitlab',
      providerAdapterVersion: 'gitlab.v1',
      accountScopeDigest: 'f'.repeat(64),
      lookupMode: 'provider_query_fingerprint',
      providerTargetIdentity: {
        providerPath: 'gitlab',
        providerHostRef: 'gitlab.com',
        accountScopeDigest: 'f'.repeat(64),
        resourceKind: 'merge_request',
        repositoryOrProjectId: 'acme/kitman/platform',
        refOrBranch: 'feat/effect',
        targetIdentityVersion: 'v1'
      },
      queryFingerprint: 'effect-lookup-1',
      lookupSchemaDigest: '2'.repeat(64)
    },
    lookupIdentityDigest: '3'.repeat(64),
    providerIdempotencyKey: 'kitman-ee-v1-4'.repeat(16),
    providerIdempotencyScope: 'gitlab:project',
    providerIdempotencyRetentionSeconds: 86_400,
    state: 'prepared',
    resourceVersion: 1,
    lastReasonCode: null,
    currentReservationId: 'reservation-1',
    attemptCount: 1,
    reconciliationCount: 0,
    availableAt: now,
    executeBy,
    reservationExpiresAt: '2026-07-11T12:01:00.000Z',
    reconcileBy,
    manualBy: '2026-07-12T12:00:00.000Z',
    outcome: null,
    ...overrides
  }
}

function proof(overrides: Partial<ExternalEffectProof> = {}): ExternalEffectProof {
  return {
    kind: 'provider_lookup',
    classification: 'one_matching',
    requestDigest: effect().requestDigest,
    providerTargetDigest: effect().providerTargetDigest,
    lookupIdentityDigest: effect().lookupIdentityDigest,
    responseDigest: '4'.repeat(64),
    evidenceGrade: 'authoritative',
    ...overrides
  }
}

function intent(overrides: Partial<EffectIntent> = {}): EffectIntent {
  return {
    id: 'intent-1',
    workspaceId: 'workspace-1',
    teamId: 'team-1',
    kind: 'reconcile_external_effect',
    intentKey: 'effect-1:lookup:1',
    payloadDigest: '5'.repeat(64),
    externalEffectId: 'effect-1',
    snapshotDigest: effect().snapshotDigest,
    targetRef: { kind: 'external_effect', id: 'effect-1' },
    availableAt: now,
    executeBy: reconcileBy,
    reconcileBy,
    publicationStatus: 'pending',
    resourceVersion: 1,
    attemptCount: 0,
    currentReservationId: null,
    lastReasonCode: null,
    ...overrides
  }
}

describe('ExternalEffect identities', () => {
  test('effect, request, and lookup identities are stable across retry ownership', () => {
    const keyInput = {
      contract: 'external-effect-reconciliation.v1' as const,
      workspaceId: 'workspace-1',
      rootRunId: 'root-run-1',
      runId: 'run-1',
      snapshotDigest: 'a'.repeat(64),
      workUnitKind: 'delivery' as const,
      stepKey: 'deliver',
      effectSlot: 'change-request.create',
      operationFamily: 'change_request_create'
    }

    const requestInput = {
      contract: 'external-effect-reconciliation.v1' as const,
      providerPath: 'gitlab',
      providerAdapterVersion: 'gitlab.v1',
      providerRequestSchemaDigest: '6'.repeat(64),
      operation: 'create_merge_request',
      providerTargetIdentity: effect().providerTargetIdentity,
      normalizedRequest: { title: 'A safe title', sourceBranch: 'feat/effect' },
      secretReferencePlaceholders: ['provider-token-ref'],
      semanticIdempotencyMode: 'provider_query_fingerprint' as const
    }

    const lookupInput = effect().lookupIdentity

    expect(effectKeyDigest(keyInput)).toBe(effectKeyDigest({ ...keyInput }))
    expect(requestDigest(requestInput)).toBe(requestDigest({ ...requestInput }))
    expect(lookupIdentityDigest(lookupInput)).toBe(lookupIdentityDigest({ ...lookupInput }))
    expect(providerIdempotencyKey('gitlab', 'f'.repeat(64), effectKeyDigest(keyInput))).toBe(
      providerIdempotencyKey('gitlab', 'f'.repeat(64), effectKeyDigest(keyInput))
    )
    expect(providerIdempotencyKey('gitlab', '0'.repeat(64), effectKeyDigest(keyInput))).not.toBe(
      providerIdempotencyKey('gitlab', 'f'.repeat(64), effectKeyDigest(keyInput))
    )
  })
})

describe('ExternalEffect state machine', () => {
  test('commits executing before accepting applied proof and never replays a confirmed effect', () => {
    const prepared = effect()

    const executing = transitionExternalEffect(prepared, {
      kind: 'begin_executing',
      reservation: reservation({ phase: 'claimed' }),
      expectedResourceVersion: 1,
      now
    })

    expect(executing.state).toBe('executing')
    expect(executing.resourceVersion).toBe(2)

    const applied = transitionExternalEffect(executing, {
      kind: 'record_applied',
      reservation: reservation({ phase: 'executing', expectedResourceVersion: 2 }),
      expectedResourceVersion: 2,
      proof: proof(),
      now: '2026-07-11T12:00:20.000Z'
    })

    expect(applied.state).toBe('confirmed_applied')
    expect(applied.currentReservationId).toBeNull()
    expect(
      transitionExternalEffect(applied, {
        kind: 'record_applied',
        reservation: reservation({ phase: 'executing', expectedResourceVersion: 2 }),
        expectedResourceVersion: applied.resourceVersion,
        proof: proof(),
        now: '2026-07-11T12:00:21.000Z'
      })
    ).toEqual(applied)
    expect(() =>
      transitionExternalEffect(applied, {
        kind: 'begin_executing',
        reservation: reservation({ id: 'reservation-2', attempt: 2 }),
        expectedResourceVersion: applied.resourceVersion,
        now: '2026-07-11T12:01:00.000Z'
      })
    ).toThrowError(ExternalEffectInvariantError)
  })

  test('only authoritative provider evidence can settle an effect', () => {
    expect(() =>
      transitionExternalEffect(effect({ state: 'executing', resourceVersion: 2 }), {
        kind: 'record_applied',
        reservation: reservation({ phase: 'executing', expectedResourceVersion: 2 }),
        expectedResourceVersion: 2,
        proof: proof({ evidenceGrade: 'strong' }),
        now
      })
    ).toThrowError(/PROVIDER_PROOF_MISMATCH/)

    expect(() =>
      transitionExternalEffect(effect({ state: 'executing', resourceVersion: 2 }), {
        kind: 'record_absent',
        reservation: reservation({ phase: 'executing', expectedResourceVersion: 2 }),
        expectedResourceVersion: 2,
        proof: proof({ kind: 'provider_response', classification: 'none_authoritative' }),
        now
      })
    ).toThrowError(/PROVIDER_PROOF_MISMATCH/)
  })

  test('unknown allows only reconciliation, and authoritative absence is the only retry gate', () => {
    const executing = transitionExternalEffect(effect({ state: 'executing', resourceVersion: 2 }), {
      kind: 'record_unknown',
      reservation: reservation({ phase: 'executing', expectedResourceVersion: 2 }),
      expectedResourceVersion: 2,
      reasonCode: 'PROVIDER_TIMEOUT',
      now: '2026-07-11T12:00:30.000Z'
    })

    expect(executing.state).toBe('unknown')

    expect(() =>
      transitionExternalEffect(executing, {
        kind: 'begin_executing',
        reservation: reservation({ id: 'reservation-2', attempt: 2 }),
        expectedResourceVersion: executing.resourceVersion,
        now
      })
    ).toThrowError(/SAFE_RETRY_PROHIBITED/)

    const reconciling = transitionExternalEffect(executing, {
      kind: 'begin_reconciliation',
      reservation: reservation({
        id: 'reservation-2',
        attempt: 2,
        phase: 'reconciling',
        expiresAt: '2026-07-11T12:02:00.000Z'
      }),
      expectedResourceVersion: executing.resourceVersion,
      now: '2026-07-11T12:01:00.000Z'
    })

    const absent = transitionExternalEffect(reconciling, {
      kind: 'record_lookup',
      reservation: reservation({
        id: 'reservation-2',
        attempt: 2,
        phase: 'reconciling',
        expectedResourceVersion: 4,
        expiresAt: '2026-07-11T12:02:00.000Z'
      }),
      expectedResourceVersion: reconciling.resourceVersion,
      proof: proof({ classification: 'none_authoritative', responseDigest: '7'.repeat(64) }),
      now: '2026-07-11T12:01:10.000Z'
    })

    expect(absent.state).toBe('confirmed_absent')

    const prepared = transitionExternalEffect(absent, {
      kind: 'prepare_retry',
      reservation: reservation({ id: 'reservation-3', attempt: 3, phase: 'claimed' }),
      expectedResourceVersion: absent.resourceVersion,
      now: '2026-07-11T12:02:00.000Z'
    })

    expect(prepared.state).toBe('prepared')
    expect(prepared.attemptCount).toBe(3)
  })

  test('rejects proof and interruption callbacks after reservation expiry', () => {
    expect(() =>
      transitionExternalEffect(effect({ state: 'executing', resourceVersion: 2 }), {
        kind: 'record_unknown',
        reservation: reservation({ phase: 'executing', expectedResourceVersion: 2 }),
        expectedResourceVersion: 2,
        reasonCode: 'PROVIDER_TIMEOUT',
        now: '2026-07-11T12:02:00.000Z'
      })
    ).toThrowError(/EFFECT_RESERVATION_FENCE_MISMATCH/)
  })
})

describe('EffectIntent publisher state machine', () => {
  test('publisher can retry only before an externally visible call and unknown cannot become retryable', () => {
    const claimed = transitionEffectIntent(intent(), {
      kind: 'claim',
      reservation: reservation({ effectIntentId: 'intent-1', externalEffectId: null, phase: 'claimed' }),
      expectedResourceVersion: 1
    })

    const executing = transitionEffectIntent(claimed, {
      kind: 'begin_executing',
      reservation: reservation({ effectIntentId: 'intent-1', externalEffectId: null, phase: 'executing' }),
      expectedResourceVersion: 2
    })

    const unknown = transitionEffectIntent(executing, {
      kind: 'record_unknown',
      reservation: reservation({ effectIntentId: 'intent-1', externalEffectId: null, phase: 'executing' }),
      expectedResourceVersion: 3,
      reasonCode: 'PUBLISHER_TIMEOUT'
    })

    expect(unknown.publicationStatus).toBe('unknown')
    expect(() =>
      transitionEffectIntent(unknown, {
        kind: 'retryable',
        reservation: reservation({ effectIntentId: 'intent-1', externalEffectId: null, phase: 'fenced' }),
        expectedResourceVersion: unknown.resourceVersion
      })
    ).toThrowError(/SAFE_RETRY_PROHIBITED/)
  })
})
