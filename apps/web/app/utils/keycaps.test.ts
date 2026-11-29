import { describe, expect, test } from 'vitest'
import { kbdValue } from './keycaps'

describe('kbdValue', () => {
  test('a letter reads as its capital', () => {
    expect(['h', 'E', 'k'].map(kbdValue)).toEqual(['H', 'E', 'K'])
  })

  test('named keys, digits and symbols stay as UKbd names them', () => {
    expect(['meta', 'enter', 'escape', 'arrowup', '1', '?'].map(kbdValue)).toEqual([
      'meta',
      'enter',
      'escape',
      'arrowup',
      '1',
      '?'
    ])
  })
})
