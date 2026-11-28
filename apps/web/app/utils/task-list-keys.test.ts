import { describe, expect, test } from 'vitest'
import { commandFor, focusAfter, select, taskListShortcuts } from './task-list-keys'

describe('the Task list keyboard', () => {
  test.each([
    ['j', 'next'],
    ['k', 'previous'],
    ['enter', 'open'],
    ['escape', 'close'],
    ['s', 'state'],
    ['p', 'priority'],
    ['a', 'assignee'],
    ['l', 'labels'],
    ['t', 'type'],
    ['c', 'create'],
    ['r', 'run'],
    ['m', 'move'],
    ['x', 'select'],
    ['?', 'help']
  ] as const)('maps %s to %s', (key, command) => {
    expect(commandFor(key)).toBe(command)
  })

  test('maps no other key', () => {
    expect(commandFor('q')).toBeUndefined()
  })

  test('gives every shortcut a visible control that does the same thing', () => {
    expect(taskListShortcuts.every(shortcut => shortcut.control.length > 0)).toBe(true)
  })

  test('moves focus down and up the rows, starting at the first and stopping at either end', () => {
    expect(focusAfter('next', undefined, 3)).toBe(0)
    expect(focusAfter('previous', undefined, 3)).toBe(0)
    expect(focusAfter('next', 0, 3)).toBe(1)
    expect(focusAfter('next', 2, 3)).toBe(2)
    expect(focusAfter('previous', 1, 3)).toBe(0)
    expect(focusAfter('previous', 0, 3)).toBe(0)
    expect(focusAfter('next', undefined, 0)).toBeUndefined()
  })

  test('toggles one row, and selects the rows from the last one chosen with Shift', () => {
    const order = ['a', 'b', 'c', 'd', 'e']
    const first = select(order, { ids: new Set(), anchor: undefined }, 'b', false)
    const range = select(order, first, 'd', true)
    const toggled = select(order, range, 'c', false)
    const upward = select(order, toggled, 'a', true)

    expect([...first.ids]).toEqual(['b'])
    expect([...range.ids].toSorted()).toEqual(['b', 'c', 'd'])
    expect([...toggled.ids].toSorted()).toEqual(['b', 'd'])
    expect([...upward.ids].toSorted()).toEqual(['a', 'b', 'c', 'd'])
    expect(upward.anchor).toBe('a')
  })

  test('toggles with Shift when nothing was chosen before, or the last one chosen is gone', () => {
    expect([...select(['a', 'b'], { ids: new Set(), anchor: undefined }, 'b', true).ids]).toEqual(['b'])
    expect([...select(['a', 'b'], { ids: new Set(), anchor: 'gone' }, 'b', true).ids]).toEqual(['b'])
  })
})
