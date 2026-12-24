import { describe, expect, test } from 'vitest'
import { maxWaitItems, releaseTriggerItems, releaseWhenWords } from './release-trigger'

describe('the drain release trigger', () => {
  test('is offered with the others, and says who set it', () => {
    expect(releaseTriggerItems(undefined)).toContainEqual({ label: 'Once the line of merges drains', value: 'drain' })
    expect(releaseWhenWords({ trigger: 'drain', layer: 'team' })).toBe('Once the line of merges drains, from its Team')
  })

  test('offers the longest wait in order, with the one that is set', () => {
    expect(maxWaitItems(120).map(item => item.label)).toEqual([
      '30 minutes',
      '1 hour',
      '2 hours',
      '4 hours',
      '8 hours',
      '1 day'
    ])
    expect(maxWaitItems(45)[1]).toEqual({ label: '45 minutes', value: 45 })
  })
})
