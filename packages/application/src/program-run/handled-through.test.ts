import { describe, expect, it } from '@effect/vitest'
import { handledCursor } from './handled-through'

const read = (name: string, cursor: number, events: number) => ({ name, cursor, events })

describe('the Event sequence up to which a Run dealt with what it read', () => {
  it('is the cursor before the last read when that one returned Events', () => {
    expect(handledCursor([read('next_events/events:0', 10, 1), read('next_events/events:1', 20, 1)])).toBe(10)
  })

  it('is the last cursor when that read returned none', () => {
    expect(handledCursor([read('next_events/events:0', 10, 1), read('next_events/events:1', 20, 0)])).toBe(20)
  })

  it('counts the parts of one read, and the read after its wait, as that read', () => {
    expect(
      handledCursor([
        read('next_events/events:0', 10, 1),
        read('next_events/events:1', 15, 0),
        read('next_events_more/events:1/1', 20, 1)
      ])
    ).toBe(10)
  })

  it('leaves out a read ahead, whose Events it has yet to deal with', () => {
    expect(
      handledCursor([
        read('next_events/events:0', 10, 1),
        read('next_events/events:1', 20, 1),
        read('next_events/ahead:1', 40, 2),
        read('next_events_more/ahead:1/1', 50, 1)
      ])
    ).toBe(10)
  })

  it('is unknown when it read nothing, or only its first Events', () => {
    expect(handledCursor([])).toBeUndefined()
    expect(handledCursor([read('next_events/events:0', 10, 1)])).toBeUndefined()
  })
})
