import { describe, expect, it } from 'vitest'
import { waitingOnFrom, waitingOnWords } from './waiting-on'

describe('waitingOnWords', () => {
  it('names what the reader can see and counts the rest', () => {
    expect(waitingOnWords({ keys: ['KIT-158'], hidden: 0 })).toBe('KIT-158')
    expect(waitingOnWords({ keys: ['KIT-158', 'KIT-159'], hidden: 0 })).toBe('KIT-158 and KIT-159')
    expect(waitingOnWords({ keys: ['KIT-158', 'KIT-159'], hidden: 1 })).toBe(
      'KIT-158, KIT-159 and 1 Task you cannot see'
    )
    expect(waitingOnWords({ keys: [], hidden: 2 })).toBe('2 Tasks you cannot see')
  })
})

describe('waitingOnFrom', () => {
  it('keeps the key of a blocker the reader cannot see out', () => {
    expect(
      waitingOnFrom([
        { key: 'KIT-1', readable: true },
        { key: 'SEC-9', readable: false }
      ])
    ).toEqual({ keys: ['KIT-1'], hidden: 1 })
  })
})
