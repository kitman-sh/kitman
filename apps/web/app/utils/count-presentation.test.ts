import { describe, expect, it } from 'vitest'
import { presentCount } from './count-presentation'

describe('count presentation', () => {
  it('does not turn an unknown read into an exact zero', () => {
    expect(presentCount(0, { confidence: 'unknown', noun: 'runners' })).toBe('—')
  })

  it('labels bounded collection values as a shown window', () => {
    expect(presentCount(0, { confidence: 'bounded', noun: 'runners' })).toBe('0 runners shown')
    expect(presentCount(12, { confidence: 'bounded', noun: 'events' })).toBe('12 events shown')
  })

  it('uses ordinary exact wording only when completeness is established', () => {
    expect(presentCount(3, { confidence: 'exact', noun: 'approvals' })).toBe('3 approvals')
  })
})
