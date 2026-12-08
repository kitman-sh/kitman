import { describe, expect, test } from 'vitest'
import * as Schema from 'effect/Schema'
import { MeasureTime, movementOf } from './index'

const at = (minute: number, recorded = minute) => ({
  at: new Date(Date.UTC(2026, 0, 1, 0, minute)),
  recordedAt: new Date(Date.UTC(2026, 0, 1, 1, recorded))
})

let recorded = 0

const value = (v: number, minute: number, recordedMinute?: number) => ({
  value: v,
  ...at(minute, recordedMinute),
  sequence: ++recorded
})

const up = { direction: 'up', target: 10 } as const

const down = { direction: 'down', target: 10 } as const

describe('A measure moving', () => {
  test('records nothing for the first value or one equal to its predecessor', () => {
    expect(movementOf(up, undefined, value(5, 1))).toBeUndefined()
    expect(movementOf(up, value(5, 1), value(5, 2))).toBeUndefined()
  })

  test('moves toward when an up measure rises and away when it falls, short of the target', () => {
    expect(movementOf(up, value(5, 1), value(7, 2))).toEqual({
      previous: 5,
      value: 7,
      moved: 'toward',
      onTarget: false
    })
    expect(movementOf(up, value(7, 1), value(5, 2))).toEqual({
      previous: 7,
      value: 5,
      moved: 'away',
      onTarget: false
    })
  })

  test('an up measure crossing its target, and moving while beyond it', () => {
    expect(movementOf(up, value(8, 1), value(10, 2))).toEqual({
      previous: 8,
      value: 10,
      moved: 'toward',
      onTarget: true
    })
    expect(movementOf(up, value(15, 1), value(12, 2))).toEqual({
      previous: 15,
      value: 12,
      moved: 'away',
      onTarget: true
    })
    expect(movementOf(up, value(12, 1), value(9, 2))).toEqual({
      previous: 12,
      value: 9,
      moved: 'away',
      onTarget: false
    })
  })

  test('a down measure moves toward when it falls and away when it rises, across and beyond its target', () => {
    expect(movementOf(down, value(12, 1), value(9, 2))).toEqual({
      previous: 12,
      value: 9,
      moved: 'toward',
      onTarget: true
    })
    expect(movementOf(down, value(8, 1), value(9, 2))).toEqual({
      previous: 8,
      value: 9,
      moved: 'away',
      onTarget: true
    })
    expect(movementOf(down, value(5, 1), value(3, 2))).toEqual({
      previous: 5,
      value: 3,
      moved: 'toward',
      onTarget: true
    })
    expect(movementOf(down, value(9, 1), value(11, 2))).toEqual({
      previous: 9,
      value: 11,
      moved: 'away',
      onTarget: false
    })
  })

  test('records nothing for a backdated value that is not the newest', () => {
    expect(movementOf(up, value(8, 3), value(1, 2, 9))).toBeUndefined()
  })

  test('compares a value tied on at with the one recorded just before it', () => {
    expect(movementOf(up, value(6, 2, 2), value(4, 2, 3))).toEqual({
      previous: 6,
      value: 4,
      moved: 'away',
      onTarget: false
    })
  })

  test('breaks a tie on at and recorded time by the order the values were recorded in', () => {
    const first = value(6, 2, 2)

    expect(movementOf(up, first, value(7, 2, 2))).toMatchObject({ previous: 6, moved: 'toward' })
    expect(movementOf(up, value(7, 2, 2), first)).toBeUndefined()
  })
})

describe("A value's time", () => {
  const decoded = Schema.decodeUnknownOption(MeasureTime)

  test('is an RFC 3339 time with its zone', () => {
    expect(decoded('2026-02-28T09:00:00+01:00')).toEqual(
      expect.objectContaining({ value: new Date('2026-02-28T08:00:00Z') })
    )
    expect(decoded('2024-02-29T00:00:00.5Z')._tag).toBe('Some')
  })

  test('is refused for a day or time no calendar has, rather than moved to one it has', () => {
    for (const given of [
      '2026-02-31T09:00:00Z',
      '2026-02-29T00:00:00Z',
      '2026-13-01T00:00:00Z',
      '2026-01-01T24:00:00Z',
      '2026-01-01T09:00:00',
      'tomorrow'
    ])
      expect(decoded(given)._tag).toBe('None')
  })
})
