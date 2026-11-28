import { describe, expect, test } from 'vitest'
import {
  characterKeysOn,
  readShortcut,
  rememberCharacterKeys,
  sequenceTimeout,
  type KeyPress,
  type ShortcutOptions,
  type ShortcutState
} from './shortcut-keys'

const page = { tagName: 'BODY', isContentEditable: false }

const press = (key: string, at: number, overrides: Partial<KeyPress> = {}): KeyPress => ({
  key,
  at,
  target: page,
  ...overrides
})

const on: ShortcutOptions = { characterKeys: true, teamTasks: '/work/teams/PLA' }

/** The shortcut the last of `presses` resolves to. */
const typed = (presses: readonly KeyPress[], options = on) =>
  presses.reduce<{ state: ShortcutState; shortcut?: unknown }>(
    (previous, next) => readShortcut(previous.state, next, options),
    { state: {} }
  ).shortcut

describe('G-sequences', () => {
  test.each([
    ['i', '/inbox'],
    ['m', '/work/my-tasks'],
    ['r', '/runs'],
    ['p', '/projects'],
    ['n', '/initiatives'],
    ['t', '/work/teams/PLA']
  ])('G then %s goes to %s', (key, to) => {
    expect(typed([press('g', 0), press(key, 400)])).toEqual({ kind: 'go', to })
  })

  test('a second key after the timeout resolves to nothing', () => {
    expect(typed([press('g', 0), press('p', sequenceTimeout + 1)])).toBeUndefined()
  })

  test('a key G does not lead anywhere resolves to nothing, and G alone waits', () => {
    expect(typed([press('g', 0), press('q', 100)])).toBeUndefined()
    expect(typed([press('g', 0)])).toBeUndefined()
    expect(typed([press('p', 0)])).toBeUndefined()
  })

  test('G then T resolves to nothing when the person has no Team', () => {
    expect(typed([press('g', 0), press('t', 100)], { characterKeys: true })).toBeUndefined()
  })

  test.each([
    ['an input', { tagName: 'INPUT', isContentEditable: false }],
    ['a textarea', { tagName: 'TEXTAREA', isContentEditable: false }],
    ['a contenteditable', { tagName: 'DIV', isContentEditable: true }]
  ])('keys typed in %s resolve to nothing', (_, target) => {
    expect(typed([press('g', 0, { target }), press('p', 100, { target })])).toBeUndefined()
    expect(typed([press('g', 0), press('p', 100, { target })])).toBeUndefined()
    expect(typed([press('?', 0, { target })])).toBeUndefined()
  })

  test('? opens the shortcut sheet, and Command or Control K the palette, even in a field', () => {
    expect(typed([press('?', 0)])).toEqual({ kind: 'shortcuts' })
    expect(typed([press('k', 0, { meta: true, target: { tagName: 'INPUT', isContentEditable: false } })])).toEqual({
      kind: 'palette'
    })
    expect(typed([press('K', 0, { ctrl: true })])).toEqual({ kind: 'palette' })
    expect(typed([press('g', 0), press('p', 100, { meta: true })])).toBeUndefined()
  })

  test('turning character-key shortcuts off stops G-sequences and ? while Command K keeps working', () => {
    const off = { ...on, characterKeys: false }

    expect(typed([press('g', 0), press('p', 100)], off)).toBeUndefined()
    expect(typed([press('?', 0)], off)).toBeUndefined()
    expect(typed([press('k', 0, { meta: true })], off)).toEqual({ kind: 'palette' })
  })
})

describe('the character-key switch', () => {
  const storage = () => {
    const values = new Map<string, string>()

    return {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value)
    }
  }

  test('is kept for each person, and is on until they turn it off', () => {
    const kept = storage()

    expect(characterKeysOn(kept, 'user-1')).toBe(true)

    rememberCharacterKeys(kept, 'user-1', false)

    expect(characterKeysOn(kept, 'user-1')).toBe(false)
    expect(characterKeysOn(kept, 'user-2')).toBe(true)

    rememberCharacterKeys(kept, 'user-1', true)

    expect(characterKeysOn(kept, 'user-1')).toBe(true)
  })

  test('is on when the browser refuses to read it', () => {
    const refusing = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      }
    }

    expect(characterKeysOn(refusing, 'user-1')).toBe(true)
    expect(() => rememberCharacterKeys(refusing, 'user-1', false)).not.toThrow()
  })
})
