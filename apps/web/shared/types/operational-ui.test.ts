import { describe, expect, it } from 'vitest'
import { degradedStatePresentation, emptyStatePresentation, permissionStatePresentation } from './operational-ui'

describe('operational UI presentation', () => {
  it('keeps empty states to a title and one line', () => {
    expect(
      emptyStatePresentation({
        title: 'No Tasks',
        condition: 'This Team has no Tasks yet.'
      })
    ).toEqual({
      kind: 'empty',
      tone: 'neutral',
      icon: 'i-lucide-circle-dot',
      title: 'No Tasks',
      condition: 'This Team has no Tasks yet.'
    })
  })

  it('defaults degraded and permission states to explicit tones', () => {
    expect(degradedStatePresentation({ title: 'Some rows are redacted', condition: 'Limited fields.' }).tone).toBe(
      'warning'
    )
    expect(permissionStatePresentation({ title: 'Access denied', condition: 'Cannot read.' }).tone).toBe('error')
    expect(permissionStatePresentation({ title: 'x', condition: 'y', tone: 'neutral' }).tone).toBe('neutral')
  })
})
