import type { LivePresenceEntry } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { applyPresenceMessage, presenceEntryMatchesScope, presenceRenewalDelay } from './use-presence'

const entry = (overrides: Partial<LivePresenceEntry> = {}): LivePresenceEntry => ({
  id: 'presence-1',
  workspaceId: 'ws_1',
  scope: { kind: 'task', workspaceId: 'ws_1', teamId: 'team-1', taskId: 'task-1' },
  state: 'viewing_task',
  subjectId: 'task-1',
  metadata: {},
  actorId: 'user-1',
  actorType: 'human',
  clientKind: 'web',
  clientInstanceId: 'web-client-1',
  updatedAt: '2026-05-31T12:00:00.000Z',
  expiresAt: '2026-05-31T12:01:00.000Z',
  ...overrides
})

describe('presence entries', () => {
  test('applies upsert and remove messages by stable presence id', () => {
    const entries: LivePresenceEntry[] = []

    applyPresenceMessage(entries, 'upsert', entry())
    applyPresenceMessage(entries, 'upsert', entry({ state: 'editing', metadata: { field: 'status' } }))
    applyPresenceMessage(entries, 'remove', entry())

    expect(entries).toEqual([])
  })

  test('fences entries to the active scope identity', () => {
    expect(presenceEntryMatchesScope(entry(), entry().scope)).toBe(true)
    expect(
      presenceEntryMatchesScope(entry(), {
        kind: 'task',
        workspaceId: 'ws_1',
        teamId: 'team-1',
        taskId: 'task-2'
      })
    ).toBe(false)
  })

  test('renews before the bounded TTL expires', () => {
    expect(presenceRenewalDelay(5)).toBe(3000)
    expect(presenceRenewalDelay(30)).toBe(18000)
    expect(presenceRenewalDelay(120)).toBe(72000)
  })
})
