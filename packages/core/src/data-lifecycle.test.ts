import { describe, expect, test } from 'vitest'
import {
  DataLifecycleStates,
  assertDataLifecycleTransition,
  isDataLifecycleTransitionAllowed,
  assertSafeDataLifecycleMetadata,
  assertSafeDataLifecycleText,
  type DataLifecycleState
} from './data-lifecycle'

describe('data lifecycle contracts', () => {
  test('supports a resumable request, drain, export, and governed disposition path', () => {
    const ordered: DataLifecycleState[] = ['active', 'requested', 'draining', 'export_evaluated', 'tombstoned']

    for (let index = 0; index < ordered.length - 1; index += 1) {
      const current = ordered.at(index)
      const next = ordered.at(index + 1)

      if (current === undefined || next === undefined) throw new Error('Lifecycle transition fixture is incomplete')
      expect(isDataLifecycleTransitionAllowed(current, next)).toBe(true)
    }

    expect(DataLifecycleStates).toContain('blocked_by_hold')
    expect(isDataLifecycleTransitionAllowed('export_evaluated', 'erased')).toBe(true)
    expect(isDataLifecycleTransitionAllowed('active', 'tombstoned')).toBe(false)
    expect(isDataLifecycleTransitionAllowed('requested', 'residue_unknown')).toBe(true)
  })

  test('allows rejection and cancellation only before security containment', () => {
    expect(isDataLifecycleTransitionAllowed('requested', 'active')).toBe(true)
    expect(isDataLifecycleTransitionAllowed('requested', 'canceled')).toBe(true)
    expect(isDataLifecycleTransitionAllowed('draining', 'canceled')).toBe(false)
    expect(() => assertDataLifecycleTransition('draining', 'active')).toThrow('LIFECYCLE_TRANSITION_NOT_ALLOWED')
  })

  test('rejects unsafe durable metadata instead of persisting raw content', () => {
    expect(() => assertSafeDataLifecycleMetadata({ secret: 'value' })).toThrow('LIFECYCLE_UNSAFE_METADATA')
    expect(() => assertSafeDataLifecycleMetadata({ message: 'https://example.test/private' })).toThrow(
      'LIFECYCLE_UNSAFE_METADATA'
    )
    expect(() => assertSafeDataLifecycleMetadata({ reason: 'safe bounded reason' })).not.toThrow()
    expect(() => assertSafeDataLifecycleMetadata({ secretKey: 'value' })).toThrow('LIFECYCLE_UNSAFE_METADATA')
    expect(() => assertSafeDataLifecycleText('safe bounded reason')).not.toThrow()
    expect(() => assertSafeDataLifecycleText('Bearer top-secret-token')).toThrow('LIFECYCLE_UNSAFE_METADATA')
  })
})
