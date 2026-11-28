import { guard } from './schema'
import { describe, expect, test } from 'vitest'
import {
  DeliveryOperationRequest,
  DeliveryOperationResult,
  deliveryOperationLoopCapability
} from './delivery-operation'

describe('DeliveryOperation contract', () => {
  const request = guard(DeliveryOperationRequest)
  const result = guard(DeliveryOperationResult)

  test('accepts bounded provider-neutral operation inputs', () => {
    expect(
      request({
        deliveryAttemptId: 'attempt-1',
        idempotencyKey: 'task-1:description:1',
        operation: 'update_description',
        expectedBodyDigest: 'a'.repeat(64),
        managedContent: 'Verification passed.'
      })
    ).toBe(true)
    expect(
      request({
        deliveryAttemptId: 'attempt-1',
        idempotencyKey: 'task-1:check:1',
        operation: 'publish_check',
        name: 'Kitman verification',
        status: 'completed',
        conclusion: 'success',
        title: 'Verification passed',
        summary: 'All declared commands passed.'
      })
    ).toBe(true)
  })

  test('rejects unbounded or provider-specific request fields', () => {
    expect(
      request({
        deliveryAttemptId: 'attempt-1',
        idempotencyKey: 'task-1:check:1',
        operation: 'publish_check',
        name: 'Kitman verification',
        status: 'completed',
        title: 'Verification passed',
        summary: 'Passed.',
        providerToken: 'secret'
      })
    ).toBe(false)
  })

  test('returns normalized effect state without provider payloads', () => {
    expect(
      result({
        deliveryAttemptId: 'attempt-1',
        operation: 'publish_check',
        externalEffectId: 'effect-1',
        disposition: 'applied',
        state: 'confirmed_applied',
        observedAt: '2026-08-14T12:00:00.000Z'
      })
    ).toBe(true)
  })

  test('maps every provider mutation to one Loop capability', () => {
    expect(deliveryOperationLoopCapability('publish_check')).toBe('publish_provider_check')
    expect(deliveryOperationLoopCapability('reply_review_thread')).toBe('write_provider_comment')
    expect(deliveryOperationLoopCapability('merge_final')).toBe('merge_provider_change_request')
  })
})
