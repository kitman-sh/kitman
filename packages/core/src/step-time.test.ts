import { describe, expect, it } from '@effect/vitest'
import { overranReason, timeWords } from './step-time'

describe('timeWords', () => {
  it.each([
    [0, 'under a minute'],
    [29_000, 'under a minute'],
    [60_000, '1 minute'],
    [3 * 60_000 + 5_000, '3 minutes'],
    [60 * 60_000, '1 hour'],
    [8 * 3_600_000 + 5 * 60_000, '8 hours 5 minutes']
  ])('says %i ms as %s', (millis, words) => {
    expect(timeWords(millis)).toBe(words)
  })
})

describe('overranReason', () => {
  it('tells the waits on a person and on other answers from the work, and names neither for a Step that never waited', () => {
    expect(overranReason({ workedMillis: 3 * 60_000, waitedMillis: 42 * 60_000 })).toBe(
      'The Step ran past its time budget after 3 minutes of work and 42 minutes waiting on a person'
    )
    expect(overranReason({ workedMillis: 9 * 60_000, waitedMillis: 60_000, otherWaitMillis: 50 * 60_000 })).toBe(
      'The Step ran past its time budget after 9 minutes of work, 1 minute waiting on a person and 50 minutes waiting on other answers'
    )
    expect(overranReason({ workedMillis: 15 * 60_000, waitedMillis: 0, otherWaitMillis: 45 * 60_000 })).toBe(
      'The Step ran past its time budget after 15 minutes of work and 45 minutes waiting on other answers'
    )
    expect(overranReason(undefined)).toBe('The Step ran past its time budget')
  })
})
