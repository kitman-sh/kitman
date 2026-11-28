import { testPostgresUrl } from '@kitman/db/test-postgres'
import {
  canonicalSha256,
  type EffectReservation,
  type ExternalEffectLookupIdentity,
  type ExternalEffectProviderTargetIdentity,
  type RequestDigestInput
} from '@kitman/core'
import { effectIntents, effectObservations, effectReservations, externalEffects } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { afterAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb, KitmanDbLive } from './db'
import {
  ExternalEffectLedger,
  ExternalEffectLedgerLive,
  type EffectIntentPreparationInput,
  type ExternalEffectPreparationInput
} from './external-effect-ledger'

const postgresUrl = testPostgresUrl

const contract = postgresUrl === undefined ? describe.skip : describe

const workspaceId = 'external-effect-contract-workspace'

const effectId = 'external-effect-contract-effect'

const intentId = 'external-effect-contract-intent'

const client = kitmanPgClientLayer({ url: Redacted.make(postgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const runtime = ManagedRuntime.make(Layer.merge(database, ExternalEffectLedgerLive.pipe(Layer.provide(database))))

contract('ExternalEffectLedgerLive contract', () => {
  afterAll(() =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.promise(() => runtime.runPromise(cleanup()))
        yield* Effect.promise(() => runtime.dispose())
      })
    )
  )

  it.effect('persists identities before execution, fences publishers, and reconciles unknown responses', () =>
    Effect.gen(function* () {
      yield* Effect.promise(() => runtime.runPromise(cleanup()))

      const service = yield* Effect.promise(() => runtime.runPromise(ExternalEffectLedger))

      yield* Effect.promise(() =>
        expect(
          runtime.runPromise(
            service.prepareEffect({
              ...effectPreparation(),
              id: 'external-effect-contract-invalid-deadline',
              manualBy: '2026-07-11T12:20:00.000Z'
            })
          )
        ).rejects.toMatchObject({ code: 'EXTERNAL_EFFECT_DEADLINE_INVALID' })
      )
      const prepared = yield* Effect.promise(() => runtime.runPromise(service.prepareEffect(effectPreparation())))
      yield* Effect.promise(() =>
        expect(
          runtime.runPromise(
            service.prepareIntent(intentPreparation({ payload: { rawProviderPayload: 'must-not-persist' } }))
          )
        ).rejects.toMatchObject({ code: 'unsafe_external_effect_data' })
      )
      const duplicate = yield* Effect.promise(() => runtime.runPromise(service.prepareEffect(effectPreparation())))

      expect(duplicate).toEqual(prepared)
      expect(prepared.state).toBe('prepared')
      expect(prepared.effectKeyDigest).toHaveLength(64)
      expect(prepared.requestDigest).toHaveLength(64)
      expect(prepared.lookupIdentityDigest).toHaveLength(64)

      const firstReservation = yield* Effect.promise(() =>
        runtime.runPromise(
          service.reserveEffect({
            effectId,
            ownerKind: 'publisher',
            ownerId: 'publisher-1',
            ownerReplicaId: 'replica-1',
            now: '2026-07-11T12:00:01.000Z',
            leaseDurationSeconds: 30
          })
        )
      )

      expect(firstReservation.attempt).toBe(1)

      yield* Effect.promise(() =>
        expect(
          runtime.runPromise(
            service.reserveEffect({
              effectId,
              ownerKind: 'publisher',
              ownerId: 'publisher-2',
              ownerReplicaId: 'replica-2',
              now: '2026-07-11T12:00:02.000Z',
              leaseDurationSeconds: 30
            })
          )
        ).rejects.toMatchObject({ code: 'EFFECT_RESERVATION_ALREADY_HELD' })
      )

      const executing = yield* Effect.promise(() =>
        runtime.runPromise(
          service.beginEffectExecution({ effectId, fence: fence(firstReservation), now: '2026-07-11T12:00:03.000Z' })
        )
      )

      expect(executing.state).toBe('executing')

      const unknown = yield* Effect.promise(() =>
        runtime.runPromise(
          service.markEffectUnknown({
            effectId,
            fence: fence(firstReservation, executing.resourceVersion),
            reasonCode: 'PROVIDER_TIMEOUT',
            now: '2026-07-11T12:00:04.000Z'
          })
        )
      )

      expect(unknown.state).toBe('unknown')
      expect(unknown.outcome?.observationId).toBeDefined()
      yield* Effect.promise(() =>
        expect(
          runtime.runPromise(
            service.markEffectUnknown({
              effectId,
              fence: fence(firstReservation, executing.resourceVersion),
              reasonCode: 'PROVIDER_TIMEOUT',
              now: '2026-07-11T12:00:04.500Z'
            })
          )
        ).resolves.toEqual(unknown)
      )

      const reconciliationIntents = yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            return yield* db
              .select({ intentKey: effectIntents.intentKey })
              .from(effectIntents)
              .where(eq(effectIntents.externalEffectId, effectId))
          })
        )
      )

      expect(reconciliationIntents.map(row => row.intentKey)).toContain(`external-effect:${effectId}:reconcile:1`)

      yield* Effect.promise(() =>
        expect(
          runtime.runPromise(
            service.reserveEffect({
              effectId,
              ownerKind: 'publisher',
              ownerId: 'publisher-2',
              ownerReplicaId: 'replica-2',
              now: '2026-07-11T12:00:05.000Z',
              leaseDurationSeconds: 30
            })
          )
        ).rejects.toMatchObject({ code: 'SAFE_RETRY_PROHIBITED' })
      )

      const reconciliation = yield* Effect.promise(() =>
        runtime.runPromise(
          service.beginEffectReconciliation({
            effectId,
            ownerId: 'reconciler-1',
            ownerReplicaId: 'replica-2',
            now: '2026-07-11T12:00:06.000Z',
            leaseDurationSeconds: 30
          })
        )
      )

      const absentProof = {
        kind: 'provider_lookup' as const,
        classification: 'none_authoritative' as const,
        requestDigest: prepared.requestDigest,
        providerTargetDigest: prepared.providerTargetDigest,
        lookupIdentityDigest: prepared.lookupIdentityDigest,
        responseDigest: canonicalSha256({ lookup: 'none' }),
        evidenceGrade: 'authoritative' as const
      }

      const absent = yield* Effect.promise(() =>
        runtime.runPromise(
          service.recordEffectLookup({
            effectId,
            fence: fence(reconciliation),
            proof: absentProof,
            now: '2026-07-11T12:00:07.000Z'
          })
        )
      )

      expect(absent.state).toBe('confirmed_absent')
      expect(absent.outcome?.observationId).toBeDefined()
      yield* Effect.promise(() =>
        expect(
          runtime.runPromise(
            service.recordEffectLookup({
              effectId,
              fence: fence(reconciliation),
              proof: absentProof,
              now: '2026-07-11T12:00:07.500Z'
            })
          )
        ).resolves.toEqual(absent)
      )

      yield* Effect.promise(() =>
        expect(
          runtime.runPromise(service.prepareRetry({ effectId, now: '2026-07-11T12:00:08.000Z' }))
        ).resolves.toMatchObject({ state: 'prepared', attemptCount: 1 })
      )

      const retryReservation = yield* Effect.promise(() =>
        runtime.runPromise(
          service.reserveEffect({
            effectId,
            ownerKind: 'publisher',
            ownerId: 'publisher-3',
            ownerReplicaId: 'replica-3',
            now: '2026-07-11T12:00:09.000Z',
            leaseDurationSeconds: 30
          })
        )
      )

      expect(retryReservation.attempt).toBe(2)

      const retryExecuting = yield* Effect.promise(() =>
        runtime.runPromise(
          service.beginEffectExecution({ effectId, fence: fence(retryReservation), now: '2026-07-11T12:00:10.000Z' })
        )
      )

      const appliedProof = {
        kind: 'provider_response' as const,
        classification: 'one_matching' as const,
        requestDigest: prepared.requestDigest,
        providerTargetDigest: prepared.providerTargetDigest,
        lookupIdentityDigest: prepared.lookupIdentityDigest,
        responseDigest: canonicalSha256({ applied: 'once' }),
        evidenceGrade: 'authoritative' as const
      }

      const applied = yield* Effect.promise(() =>
        runtime.runPromise(
          service.recordEffectApplied({
            effectId,
            fence: fence(retryReservation, retryExecuting.resourceVersion),
            proof: appliedProof,
            now: '2026-07-11T12:00:11.000Z'
          })
        )
      )

      expect(applied.outcome?.observationId).toBeDefined()
      yield* Effect.promise(() =>
        expect(
          runtime.runPromise(
            service.recordEffectApplied({
              effectId,
              fence: fence(retryReservation, retryExecuting.resourceVersion),
              proof: appliedProof,
              now: '2026-07-11T12:00:12.000Z'
            })
          )
        ).resolves.toEqual(applied)
      )

      const observations = yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            return yield* db.select().from(effectObservations).where(eq(effectObservations.externalEffectId, effectId))
          })
        )
      )

      expect(observations.length).toBeGreaterThanOrEqual(3)
    })
  )

  it.effect('routes effects without a safe lookup identity to manual disposition', () =>
    Effect.gen(function* () {
      yield* Effect.promise(() => runtime.runPromise(cleanup()))

      const service = yield* Effect.promise(() => runtime.runPromise(ExternalEffectLedger))

      const prepared = yield* Effect.promise(() =>
        runtime.runPromise(
          service.prepareEffect(effectPreparationWithoutLookup({ id: 'external-effect-contract-no-lookup' }))
        )
      )

      const reservation = yield* Effect.promise(() =>
        runtime.runPromise(
          service.reserveEffect({
            effectId: prepared.id,
            ownerKind: 'publisher',
            ownerId: 'publisher-no-lookup',
            now: '2026-07-11T12:00:01.000Z',
            leaseDurationSeconds: 30
          })
        )
      )

      yield* Effect.promise(() =>
        runtime.runPromise(
          service.beginEffectExecution({
            effectId: prepared.id,
            fence: fence(reservation),
            now: '2026-07-11T12:00:02.000Z'
          })
        )
      )

      const manual = yield* Effect.promise(() =>
        runtime.runPromise(
          service.markEffectUnknown({
            effectId: prepared.id,
            fence: fence(reservation, reservation.expectedResourceVersion + 1),
            reasonCode: 'PROVIDER_TIMEOUT',
            now: '2026-07-11T12:00:03.000Z'
          })
        )
      )

      expect(manual.state).toBe('manual')
      yield* Effect.promise(() =>
        expect(
          runtime.runPromise(
            service.beginEffectReconciliation({
              effectId: prepared.id,
              ownerId: 'reconciler-no-lookup',
              now: '2026-07-11T12:00:04.000Z',
              leaseDurationSeconds: 30
            })
          )
        ).rejects.toMatchObject({ code: 'RECONCILIATION_UNAVAILABLE' })
      )
    })
  )

  it.effect('concurrent publishers authorize one active reservation', () =>
    Effect.gen(function* () {
      yield* Effect.promise(() => runtime.runPromise(cleanup()))

      const service = yield* Effect.promise(() => runtime.runPromise(ExternalEffectLedger))

      yield* Effect.promise(() => runtime.runPromise(service.prepareEffect(effectPreparation())))

      const results = yield* Effect.promise(() =>
        Promise.allSettled([
          runtime.runPromise(
            service.reserveEffect({
              effectId,
              ownerKind: 'publisher',
              ownerId: 'publisher-a',
              ownerReplicaId: 'replica-a',
              now: '2026-07-11T12:00:01.000Z',
              leaseDurationSeconds: 30
            })
          ),
          runtime.runPromise(
            service.reserveEffect({
              effectId,
              ownerKind: 'publisher',
              ownerId: 'publisher-b',
              ownerReplicaId: 'replica-b',
              now: '2026-07-11T12:00:01.000Z',
              leaseDurationSeconds: 30
            })
          )
        ])
      )

      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
      expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
    })
  )

  it.effect('fences EffectIntent publishers and treats duplicate or lost responses conservatively', () =>
    Effect.gen(function* () {
      yield* Effect.promise(() => runtime.runPromise(cleanup()))

      const service = yield* Effect.promise(() => runtime.runPromise(ExternalEffectLedger))

      yield* Effect.promise(() => runtime.runPromise(service.prepareIntent(intentPreparation())))

      const reservation = yield* Effect.promise(() =>
        runtime.runPromise(
          service.reserveIntent({
            intentId,
            ownerKind: 'publisher',
            ownerId: 'intent-publisher-1',
            ownerReplicaId: 'intent-replica-1',
            now: '2026-07-11T12:00:01.000Z',
            leaseDurationSeconds: 30
          })
        )
      )

      const executing = yield* Effect.promise(() =>
        runtime.runPromise(
          service.beginIntentExecution({ intentId, fence: fence(reservation), now: '2026-07-11T12:00:02.000Z' })
        )
      )

      const applied = yield* Effect.promise(() =>
        runtime.runPromise(
          service.settleIntentApplied({
            intentId,
            fence: fence(reservation, executing.resourceVersion),
            now: '2026-07-11T12:00:03.000Z'
          })
        )
      )

      expect(applied.publicationStatus).toBe('applied')
      yield* Effect.promise(() =>
        expect(
          runtime.runPromise(
            service.settleIntentApplied({
              intentId,
              fence: fence(reservation, executing.resourceVersion),
              now: '2026-07-11T12:00:04.000Z'
            })
          )
        ).resolves.toEqual(applied)
      )

      const unknownIntentId = 'external-effect-contract-unknown-intent'

      const unknownPrepared = yield* Effect.promise(() =>
        runtime.runPromise(
          service.prepareIntent(intentPreparation({ id: unknownIntentId, intentKey: 'unknown-intent' }))
        )
      )

      const unknownReservation = yield* Effect.promise(() =>
        runtime.runPromise(
          service.reserveIntent({
            intentId: unknownIntentId,
            ownerKind: 'publisher',
            ownerId: 'intent-publisher-2',
            ownerReplicaId: 'intent-replica-2',
            now: '2026-07-11T12:00:05.000Z',
            leaseDurationSeconds: 30
          })
        )
      )

      const unknownExecuting = yield* Effect.promise(() =>
        runtime.runPromise(
          service.beginIntentExecution({
            intentId: unknownIntentId,
            fence: fence(unknownReservation),
            now: '2026-07-11T12:00:05.500Z'
          })
        )
      )

      const unknown = yield* Effect.promise(() =>
        runtime.runPromise(
          service.markIntentUnknown({
            intentId: unknownIntentId,
            fence: fence(unknownReservation, unknownExecuting.resourceVersion),
            now: '2026-07-11T12:00:06.000Z',
            reasonCode: 'PUBLISHER_TIMEOUT'
          })
        )
      )

      expect(unknown.publicationStatus).toBe('unknown')
      yield* Effect.promise(() =>
        expect(
          runtime.runPromise(
            service.markIntentUnknown({
              intentId: unknownIntentId,
              fence: fence(unknownReservation, unknownExecuting.resourceVersion),
              now: '2026-07-11T12:00:06.500Z',
              reasonCode: 'PUBLISHER_TIMEOUT'
            })
          )
        ).resolves.toEqual(unknown)
      )
      yield* Effect.promise(() =>
        expect(
          runtime.runPromise(
            service.reserveIntent({
              intentId: unknownIntentId,
              ownerKind: 'publisher',
              ownerId: 'intent-publisher-3',
              ownerReplicaId: 'intent-replica-3',
              now: '2026-07-11T12:00:07.000Z',
              leaseDurationSeconds: 30
            })
          )
        ).rejects.toMatchObject({ code: 'SAFE_RETRY_PROHIBITED' })
      )
      expect(unknownPrepared.payloadDigest).toHaveLength(64)
    })
  )

  it.effect('reclaims pre-execution expiry but routes executing expiry to reconciliation', () =>
    Effect.gen(function* () {
      yield* Effect.promise(() => runtime.runPromise(cleanup()))

      const service = yield* Effect.promise(() => runtime.runPromise(ExternalEffectLedger))

      yield* Effect.promise(() => runtime.runPromise(service.prepareEffect(effectPreparation())))
      yield* Effect.promise(() =>
        runtime.runPromise(
          service.reserveEffect({
            effectId,
            ownerKind: 'publisher',
            ownerId: 'publisher-1',
            ownerReplicaId: 'replica-1',
            now: '2026-07-11T12:00:01.000Z',
            leaseDurationSeconds: 1
          })
        )
      )

      const preparedAgain = yield* Effect.promise(() =>
        runtime.runPromise(service.reclaimExpired({ effectId, now: '2026-07-11T12:00:03.000Z' }))
      )

      expect(preparedAgain.effect.state).toBe('prepared')
      expect(preparedAgain.reconciliationIntent).toBeUndefined()

      const executingReservation = yield* Effect.promise(() =>
        runtime.runPromise(
          service.reserveEffect({
            effectId,
            ownerKind: 'publisher',
            ownerId: 'publisher-2',
            ownerReplicaId: 'replica-2',
            now: '2026-07-11T12:00:04.000Z',
            leaseDurationSeconds: 1
          })
        )
      )

      const executing = yield* Effect.promise(() =>
        runtime.runPromise(
          service.beginEffectExecution({
            effectId,
            fence: fence(executingReservation),
            now: '2026-07-11T12:00:04.500Z'
          })
        )
      )

      yield* Effect.promise(() =>
        expect(
          runtime.runPromise(
            service.markEffectUnknown({
              effectId,
              fence: fence(executingReservation, executing.resourceVersion),
              reasonCode: 'PROVIDER_TIMEOUT',
              now: '2026-07-11T12:00:06.000Z'
            })
          )
        ).rejects.toMatchObject({ code: 'EFFECT_RESERVATION_FENCE_MISMATCH' })
      )

      const reclaimed = yield* Effect.promise(() =>
        runtime.runPromise(service.reclaimExpired({ effectId, now: '2026-07-11T12:00:06.000Z' }))
      )

      expect(reclaimed.effect.state).toBe('unknown')
      expect(reclaimed.reconciliationIntent).toMatchObject({ kind: 'reconcile_external_effect' })
      expect(executing.state).toBe('executing')

      yield* Effect.promise(() =>
        expect(
          runtime.runPromise(
            service.markEffectUnknown({
              effectId,
              fence: fence(executingReservation, executing.resourceVersion),
              reasonCode: 'STALE_PUBLISHER',
              now: '2026-07-11T12:00:07.000Z'
            })
          )
        ).rejects.toMatchObject({ code: 'EFFECT_RESERVATION_FENCE_MISMATCH' })
      )
    })
  )
})

function cleanup() {
  return Effect.gen(function* () {
    const db = yield* KitmanDb
    yield* db.delete(effectObservations).where(eq(effectObservations.workspaceId, workspaceId))
    yield* db.delete(effectReservations).where(eq(effectReservations.workspaceId, workspaceId))
    yield* db.delete(effectIntents).where(eq(effectIntents.workspaceId, workspaceId))
    yield* db.delete(externalEffects).where(eq(externalEffects.workspaceId, workspaceId))
  })
}

function intentPreparation(overrides: Partial<EffectIntentPreparationInput> = {}): EffectIntentPreparationInput {
  return {
    id: intentId,
    workspaceId,
    teamId: null,
    kind: 'publish_work_unit',
    intentKey: 'publish-intent',
    externalEffectId: null,
    snapshotDigest: '1'.repeat(64),
    targetRef: { kind: 'work_unit', id: 'work-unit-1' },
    payload: { workUnitId: 'work-unit-1', attempt: 1 },
    availableAt: '2026-07-11T12:00:00.000Z',
    executeBy: '2026-07-11T12:05:00.000Z',
    reconcileBy: '2026-07-11T12:30:00.000Z',
    ...overrides
  }
}

function effectPreparationWithoutLookup(
  overrides: Partial<ExternalEffectPreparationInput> = {}
): ExternalEffectPreparationInput {
  const prepared = effectPreparation()
  const { queryFingerprint: _queryFingerprint, ...lookupIdentity } = prepared.lookupIdentity

  return {
    ...prepared,
    request: { ...prepared.request, semanticIdempotencyMode: 'none' },
    lookupIdentity: { ...lookupIdentity, lookupMode: 'none' },
    ...overrides
  }
}

function effectPreparation(): ExternalEffectPreparationInput {
  const target: ExternalEffectProviderTargetIdentity = {
    providerPath: 'test-provider',
    providerHostRef: 'provider.test',
    accountScopeDigest: 'a'.repeat(64),
    resourceKind: 'test_resource',
    repositoryOrProjectId: 'team-1',
    refOrBranch: 'effect-branch',
    targetIdentityVersion: 'v1'
  }

  const lookupIdentity: ExternalEffectLookupIdentity = {
    providerPath: 'test-provider',
    providerAdapterVersion: 'test-provider.v1',
    accountScopeDigest: target.accountScopeDigest,
    lookupMode: 'provider_query_fingerprint',
    providerTargetIdentity: target,
    queryFingerprint: 'effect-lookup-1',
    lookupSchemaDigest: 'b'.repeat(64)
  }

  const request: RequestDigestInput = {
    contract: 'external-effect-reconciliation.v1',
    providerPath: 'test-provider',
    providerAdapterVersion: 'test-provider.v1',
    providerRequestSchemaDigest: 'c'.repeat(64),
    operation: 'create_test_resource',
    providerTargetIdentity: target,
    normalizedRequest: { name: 'test-resource' },
    secretReferencePlaceholders: ['test-provider-secret'],
    semanticIdempotencyMode: 'provider_query_fingerprint'
  }

  return {
    id: effectId,
    workspaceId,
    teamId: null,
    rootRunId: 'root-run-1',
    runId: 'run-1',
    workUnitId: 'work-unit-1',
    stepKey: 'deliver',
    participantKey: null,
    workUnitKind: 'delivery',
    effectSlot: 'test.create',
    operationFamily: 'create_test_resource',
    snapshotDigest: 'd'.repeat(64),
    authorityDigest: 'e'.repeat(64),
    budgetDigest: 'f'.repeat(64),
    request,
    lookupIdentity,
    providerIdempotencyScope: 'test-provider:account',
    providerIdempotencyRetentionSeconds: 3600,
    availableAt: '2026-07-11T12:00:00.000Z',
    executeBy: '2026-07-11T12:05:00.000Z',
    reconcileBy: '2026-07-11T12:30:00.000Z',
    manualBy: '2026-07-12T12:00:00.000Z'
  }
}

function fence(reservation: EffectReservation, resourceVersion = reservation.expectedResourceVersion) {
  return {
    reservationId: reservation.id,
    ownerId: reservation.ownerId,
    ...(reservation.ownerReplicaId === null ? undefined : { ownerReplicaId: reservation.ownerReplicaId }),
    attempt: reservation.attempt,
    fencingToken: reservation.fencingToken,
    expectedResourceVersion: resourceVersion
  }
}
