import type { JsonValue } from '@kitman/core/runtime-type'
import {
  canonicalSha256,
  type EffectReservation,
  type EffectReservationFence,
  type ExternalEffect,
  type ExternalEffectProof
} from '@kitman/core'
import * as Effect from 'effect/Effect'
import type { ExternalEffectLedgerValue } from './external-effect-ledger'

type EffectPayload = { readonly [key: string]: JsonValue }

type ObservationClassification = 'found_same' | 'found_conflict' | 'not_found'

const proofClassifications = {
  found_same: 'one_matching',
  not_found: 'none_authoritative',
  found_conflict: 'ambiguous'
} as const satisfies Record<ObservationClassification, string>

type ExternalEffectSettlementResult<Observation> = {
  readonly disposition: 'applied' | 'unknown' | 'reconciled_absent' | 'reconciled_applied' | 'conflict' | 'manual'
  readonly effect: ExternalEffect
  readonly observation?: Observation
}

export function settleExecutedExternalEffect<Observation>(
  ledger: Pick<ExternalEffectLedgerValue, 'markEffectUnknown' | 'recordEffectApplied'>,
  input: {
    readonly effect: ExternalEffect
    readonly reservation: EffectReservation
    readonly executingResourceVersion: number
    readonly now: string
    readonly classification: ObservationClassification
    readonly observation: Observation
    readonly safeData: EffectPayload
  }
): Effect.Effect<ExternalEffectSettlementResult<Observation>, Error> {
  if (input.classification !== 'found_same') {
    return Effect.map(
      ledger.markEffectUnknown({
        effectId: input.effect.id,
        fence: externalEffectFence(input.reservation, input.executingResourceVersion),
        now: input.now,
        reasonCode: input.classification === 'found_conflict' ? 'IDEMPOTENCY_CONFLICT' : 'PROVIDER_RESPONSE_MISMATCH',
        safeData: input.safeData
      }),
      effect => ({
        disposition: input.classification === 'found_conflict' ? ('conflict' as const) : ('unknown' as const),
        effect,
        observation: input.observation
      })
    )
  }

  return Effect.map(
    ledger.recordEffectApplied({
      effectId: input.effect.id,
      fence: externalEffectFence(input.reservation, input.executingResourceVersion),
      now: input.now,
      proof: externalEffectProof(input.effect, 'one_matching', 'provider_response', input.observation),
      safeData: input.safeData
    }),
    effect => ({ disposition: 'applied' as const, effect, observation: input.observation })
  )
}

export function settleReconciledExternalEffect<Observation>(
  ledger: Pick<ExternalEffectLedgerValue, 'recordEffectLookup'>,
  input: {
    readonly effect: ExternalEffect
    readonly reservation: EffectReservation
    readonly now: string
    readonly classification: ObservationClassification
    readonly observation: Observation | null
    readonly safeData: EffectPayload
  }
): Effect.Effect<ExternalEffectSettlementResult<Observation>, Error> {
  const proofClassification = proofClassifications[input.classification]

  return Effect.map(
    ledger.recordEffectLookup({
      effectId: input.effect.id,
      fence: externalEffectFence(input.reservation),
      now: input.now,
      proof: externalEffectProof(input.effect, proofClassification, 'provider_lookup', input.observation),
      safeData: input.safeData
    }),
    effect => {
      if (input.classification === 'found_same' && input.observation !== null)
        return { disposition: 'reconciled_applied' as const, effect, observation: input.observation }

      if (input.classification === 'not_found') return { disposition: 'reconciled_absent' as const, effect }

      return {
        disposition: effect.state === 'manual' ? ('manual' as const) : ('conflict' as const),
        effect,
        ...(input.observation === null ? undefined : { observation: input.observation })
      }
    }
  )
}

function externalEffectProof<ObservationType>(
  effect: Pick<ExternalEffect, 'requestDigest' | 'providerTargetDigest' | 'lookupIdentityDigest'>,
  classification: ExternalEffectProof['classification'],
  kind: ExternalEffectProof['kind'],
  observation: ObservationType
): ExternalEffectProof {
  return {
    kind,
    classification,
    requestDigest: effect.requestDigest,
    providerTargetDigest: effect.providerTargetDigest,
    lookupIdentityDigest: effect.lookupIdentityDigest,
    responseDigest: canonicalSha256(observation === null ? { classification: 'not_found' } : observation),
    evidenceGrade: 'authoritative'
  }
}

export function externalEffectFence(
  reservation: EffectReservation,
  expectedResourceVersion = reservation.expectedResourceVersion
): EffectReservationFence {
  return {
    reservationId: reservation.id,
    ownerId: reservation.ownerId,
    ...(reservation.ownerReplicaId === null ? undefined : { ownerReplicaId: reservation.ownerReplicaId }),
    attempt: reservation.attempt,
    fencingToken: reservation.fencingToken,
    expectedResourceVersion
  }
}
