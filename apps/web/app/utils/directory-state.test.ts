import { describe, expect, test } from 'vitest'
import { BrowserRequestError } from './browser-request'
import { directoryReadMessage, directoryReadState, shouldRejectSelectedDirectoryItem } from './directory-state'

describe('directory read state', () => {
  test('keeps a pending directory distinct from an empty directory', () => {
    expect(directoryReadState({ isPending: true, data: undefined, error: null })).toBe('loading')
    expect(directoryReadState({ isPending: false, data: [], error: null })).toBe('empty')
  })

  test('maps forbidden reads to a permission state', () => {
    expect(
      directoryReadState({
        isPending: false,
        data: undefined,
        error: new BrowserRequestError('listTeams', 'forbidden', { status: 403 })
      })
    ).toBe('forbidden')
    expect(directoryReadMessage('forbidden', 'team')).toContain('no empty state is inferred')
  })

  test('maps server failures and timeouts to failed rather than empty', () => {
    expect(directoryReadState({ isPending: false, data: undefined, error: { status: 503 } })).toBe('failed')
    expect(directoryReadState({ isPending: false, data: undefined, error: new Error('timeout') })).toBe('failed')
  })

  test('preserves selected scope through loading and failures and rejects only an available proven miss', () => {
    for (const state of ['loading', 'forbidden', 'failed', 'empty'] as const) {
      expect(shouldRejectSelectedDirectoryItem(state, undefined, 'team-1')).toBe(false)
    }

    expect(shouldRejectSelectedDirectoryItem('available', [{ id: 'team-1' }], 'team-1')).toBe(false)
    expect(shouldRejectSelectedDirectoryItem('available', [{ id: 'team-2' }], 'team-1')).toBe(true)
  })
})
