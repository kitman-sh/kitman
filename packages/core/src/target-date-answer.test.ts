import { describe, expect, it } from 'vitest'
import { moveTargetDateOption, moveTargetDateOptionId, targetDateAnswered } from './target-date-answer'

describe("a deadline Question's new target date", () => {
  it('is read from the option as offered, with another date, from a date alone, from a decision option id, or from JSON', () => {
    expect(targetDateAnswered(moveTargetDateOption('2027-01-20'))).toBe('2027-01-20')
    expect(targetDateAnswered('move the target date to 2027-02-01 ')).toBe('2027-02-01')
    expect(targetDateAnswered(' 2027-03-01')).toBe('2027-03-01')
    expect(targetDateAnswered(moveTargetDateOptionId('2027-01-20'))).toBe('2027-01-20')
    expect(targetDateAnswered('"2027-04-15"')).toBe('2027-04-15')
    expect(targetDateAnswered('{"targetDate":"2027-05-01"}')).toBe('2027-05-01')
  })

  it('is none for other words, or a day no calendar has', () => {
    for (const answer of [
      'Keep going',
      'Move the target date',
      'move_to_2027-02-30',
      'move_to_later',
      '"2027-02-30"',
      '{"targetDate":"2027-1-2"}',
      '{"other":"2027-01-20"}',
      '2027-02-30',
      '2027-1-2',
      'by 2027-01-20'
    ])
      expect(targetDateAnswered(answer)).toBeUndefined()
  })
})
