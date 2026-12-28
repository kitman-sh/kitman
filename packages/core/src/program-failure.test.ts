import { describe, expect, it } from 'vitest'
import { programErrorClass, programFailureSummary } from './program-failure'

describe('a program failure as its Run’s failure summary', () => {
  it('reads back the error class it was written with, whatever the message holds', () => {
    expect(programErrorClass(programFailureSummary('ReviewNotConverging', 'Still raised: api: too big'))).toBe(
      'ReviewNotConverging'
    )
  })

  it('reads no class from a summary that starts with none', () => {
    expect(programErrorClass('Its program crashed 3 times in a row: exit 1')).toBeUndefined()
    expect(programErrorClass('')).toBeUndefined()
  })
})
