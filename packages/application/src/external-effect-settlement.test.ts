import { TestFailure } from '@kitman/core/test-failure'
import { canonicalSha256, type EffectReservation, type ExternalEffect } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import type { ExternalEffectLedgerValue } from './external-effect-ledger'
import {
  externalEffectFence,
  settleExecutedExternalEffect,
  settleReconciledExternalEffect
} from './external-effect-settlement'

// SAFETY: test fixture; partial value with only the fields this test exercises
const effect = {
  id: 'effect-1',
  state: 'executing',
  requestDigest: 'request-digest',
  providerTargetDigest: 'target-digest',
  lookupIdentityDigest: 'lookup-digest'
} as ExternalEffect

// SAFETY: test fixture; partial value with only the fields this test exercises
const reservation = {
  id: 'reservation-1',
  ownerId: 'owner-1',
  ownerReplicaId: 'replica-1',
  attempt: 2,
  fencingToken: 'fence-1',
  expectedResourceVersion: 7
} as EffectReservation

describe('ExternalEffect settlement interface', () => {
  it.effect('settles a matching execution with authoritative proof and execution resource version', () =>
    Effect.gen(function* () {
      let recorded: Parameters<ExternalEffectLedgerValue['recordEffectApplied']>[0] | undefined
      const observation = { providerObjectId: 'object-1' }

      const result = yield* settleExecutedExternalEffect(
        {
          markEffectUnknown: () => Effect.fail(new TestFailure({ message: 'unexpected unknown settlement' })),
          recordEffectApplied: input => {
            recorded = input

            return Effect.succeed({ ...effect, state: 'confirmed_applied' })
          }
        },
        {
          effect,
          reservation,
          executingResourceVersion: 8,
          now: '2026-08-12T00:00:00.000Z',
          classification: 'found_same',
          observation,
          safeData: observation
        }
      )

      expect(result.disposition).toBe('applied')
      expect(recorded).toMatchObject({
        effectId: 'effect-1',
        fence: { reservationId: 'reservation-1', expectedResourceVersion: 8 },
        proof: {
          kind: 'provider_response',
          classification: 'one_matching',
          responseDigest: canonicalSha256(observation),
          evidenceGrade: 'authoritative'
        }
      })
    })
  )

  it.effect('settles conflicting execution and absent reconciliation through one disposition map', () =>
    Effect.gen(function* () {
      const conflict = yield* settleExecutedExternalEffect(
        {
          markEffectUnknown: () => Effect.succeed({ ...effect, state: 'unknown' }),
          recordEffectApplied: () => Effect.fail(new TestFailure({ message: 'unexpected applied settlement' }))
        },
        {
          effect,
          reservation,
          executingResourceVersion: 8,
          now: '2026-08-12T00:00:00.000Z',
          classification: 'found_conflict',
          observation: { mismatch: true },
          safeData: { mismatch: true }
        }
      )

      const absent = yield* settleReconciledExternalEffect(
        { recordEffectLookup: () => Effect.succeed({ ...effect, state: 'prepared' }) },
        {
          effect,
          reservation,
          now: '2026-08-12T00:00:00.000Z',
          classification: 'not_found',
          observation: null,
          safeData: { classification: 'not_found' }
        }
      )

      expect(conflict.disposition).toBe('conflict')
      expect(absent.disposition).toBe('reconciled_absent')
      expect(externalEffectFence(reservation)).toMatchObject({
        ownerId: 'owner-1',
        ownerReplicaId: 'replica-1',
        attempt: 2,
        expectedResourceVersion: 7
      })
    })
  )
})
