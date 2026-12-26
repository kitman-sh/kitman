import { describe, expect, it } from 'vitest'
import { moveTargetDateOption, targetDateAnswered } from './target-date-answer'

describe("a deadline Question's new target date", () => {
  it('is read from the option as offered, with another date, or from a date alone', () => {
    expect(targetDateAnswered(moveTargetDateOption('2027-01-20'))).toBe('2027-01-20')
    expect(targetDateAnswered('move the target date to 2027-02-01 ')).toBe('2027-02-01')
    expect(targetDateAnswered(' 2027-03-01')).toBe('2027-03-01')
  })

  it('is none for other words, or a day no calendar has', () => {
    for (const answer of ['Keep going', 'Move the target date', '2027-02-30', '2027-1-2', 'by 2027-01-20'])
      expect(targetDateAnswered(answer)).toBeUndefined()
  })
})
