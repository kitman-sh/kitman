import { describe, expect, it } from 'vitest'
import { presentCount, presentRatio } from './count-presentation'

describe('count presentation', () => {
  it('does not turn an unknown read into an exact zero', () => {
    expect(presentCount(0, { confidence: 'unknown', noun: 'runners' })).toBe('—')
    expect(presentRatio(0, 0, { confidence: 'unknown', adjective: 'healthy' })).toBe('—')
  })

  it('labels bounded collection values as a shown window', () => {
    expect(presentCount(0, { confidence: 'bounded', noun: 'runners' })).toBe('0 runners shown')
    expect(presentCount(12, { confidence: 'bounded', noun: 'events' })).toBe('12 events shown')
    expect(presentRatio(8, 10, { confidence: 'bounded', adjective: 'healthy' })).toBe('8 of 10 shown healthy')
  })

  it('uses ordinary exact wording only when completeness is established', () => {
    expect(presentCount(3, { confidence: 'exact', noun: 'approvals' })).toBe('3 approvals')
    expect(presentRatio(3, 4, { confidence: 'exact', adjective: 'healthy' })).toBe('3 of 4 healthy')
  })
})
