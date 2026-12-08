import type { Runner } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { runnerHealth } from './runner-health'

const runner = (overrides: Partial<Runner> = {}): Runner => ({
  id: `runner-${Math.random()}`,
  workspaceId: 'ws-1',
  agentIdentityId: 'agent-1',
  ownership: { kind: 'workspace', teamAccess: 'selected' },
  teamGrantIds: [],
  name: 'build-1',
  status: 'active',
  state: { kind: 'online' },
  credentialStatus: 'active',
  container: false,
  automaticUpdates: true,
  capabilities: {
    harnesses: ['claude'],
    configWriters: [],
    sandboxBackends: [],
    deliveryTools: [],
    bun: { available: true },
    secretProviderTypes: []
  },
  labels: [],
  lastHeartbeatAt: '2026-10-25T11:59:30.000Z',
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
  ...overrides
})

const offline = {
  lastHeartbeatAt: '2026-10-25T11:40:00.000Z',
  state: { kind: 'offline', since: '2026-10-25T11:40:00.000Z' }
} as const

const broken = {
  state: {
    kind: 'needs_attention',
    online: true,
    problems: [
      {
        code: 'credential_refused',
        message: 'The control plane refused this Runner.',
        fix: 'Pair it again.',
        startedAt: '2026-10-25T11:00:00.000Z'
      }
    ]
  }
} as const

describe('the Runner health chip', () => {
  test('says every Runner is online and opens Runners', () => {
    expect(runnerHealth([runner(), runner()])).toEqual({
      label: 'All Runners online',
      detail: '2 online',
      summary: 'All Runners online: 2 online',
      tone: 'success',
      to: '/runners'
    })
  })

  test('counts the Runners that are offline', () => {
    expect(runnerHealth([runner(), runner(offline), runner(offline)])).toEqual({
      label: '2 offline',
      detail: '1 online · 2 offline',
      summary: '2 offline: 1 online · 2 offline',
      tone: 'warning',
      to: '/runners'
    })
  })

  test('puts a Runner that needs a person first, in red', () => {
    expect(runnerHealth([runner(), runner(offline), runner(broken)])).toMatchObject({
      label: '1 needs attention',
      detail: '2 online (1 with a problem) · 1 offline',
      tone: 'error'
    })
  })

  test('counts a Runner the control plane says heartbeats as online with a problem, wherever the browser clock is', () => {
    expect(runnerHealth([runner({ ...broken, lastHeartbeatAt: '2020-01-01T00:00:00.000Z' })])).toEqual({
      label: '1 needs attention',
      detail: '1 online (1 with a problem)',
      summary: '1 needs attention: 1 online (1 with a problem)',
      tone: 'error',
      to: '/runners'
    })
  })

  test('counts a Runner that needs attention and stopped heartbeating as offline with a problem', () => {
    expect(runnerHealth([runner(), runner({ state: { ...broken.state, online: false } })])).toMatchObject({
      label: '1 needs attention',
      detail: '1 online · 1 offline (1 with a problem)'
    })
  })

  test('says when none is online', () => {
    expect(runnerHealth([runner(offline), runner(offline)])).toMatchObject({ label: '2 offline', tone: 'error' })
  })

  test('with no Runner, or only disabled ones, says nothing is running and opens the pairing step', () => {
    const none = {
      label: 'No Runner',
      detail: 'Nothing is running. Pair your machine',
      summary: 'No Runner. Nothing is running. Pair your machine',
      tone: 'neutral',
      to: '/onboarding?step=machine'
    }

    expect(runnerHealth([])).toEqual(none)
    expect(runnerHealth([runner({ status: 'disabled' })])).toEqual(none)
  })
})
