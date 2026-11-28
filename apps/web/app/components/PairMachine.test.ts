import type { Runner } from '@kitman/core'
import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import { pairingView } from '../utils/runners'

const source = readFileSync(new URL('./PairMachine.vue', import.meta.url), 'utf8')

const flow = readFileSync(new URL('./onboarding/Flow.vue', import.meta.url), 'utf8')

describe('Pair a machine', () => {
  test('shows the command with a copy button and when its code expires', () => {
    expect(source).toContain(':model-value="pairing.command"')
    expect(source).toContain('navigator.clipboard.writeText(pairing.value.command)')
    expect(source).toContain('label="Copy"')
  })

  test('is offered in the onboarding machine step until a Runner of yours heartbeats', () => {
    expect(flow).toContain('<PairMachine v-if="!setup.machine.ready" />')
  })

  test('once ready, the step names the Harnesses the Runner found and what the others lack', () => {
    expect(flow).toContain("setup.machine.harnesses.join(', ')")
    expect(flow).toContain('v-for="reason in setup.machine.missing"')
  })
})

describe('Waiting for the machine to answer', () => {
  const expiresAt = '2026-10-25T12:10:00.000Z'

  const redeemedAt = '2026-10-25T12:02:00.000Z'

  const machine = (overrides: Partial<Runner>): Runner => ({
    id: 'runner-1',
    workspaceId: 'ws-1',
    agentIdentityId: 'agent-1',
    ownership: { kind: 'personal', ownerUserId: 'user-1', teamAccess: 'all' },
    teamGrantIds: [],
    name: 'mk-desktop',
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
    lastHeartbeatAt: '2026-10-25T12:02:30.000Z',
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    ...overrides
  })

  const view = (input: Partial<Parameters<typeof pairingView>[0]>) =>
    pairingView({
      status: { state: 'waiting' },
      expiresAt,
      runners: [],
      me: 'user-1',
      now: new Date('2026-10-25T12:03:00.000Z'),
      ...input
    })

  test('waits while the code is unused, and while the machine has signed in but its Runner has not checked in', () => {
    expect(view({})).toEqual({ state: 'waiting', signedIn: false })
    expect(
      view({
        status: { state: 'redeemed', redeemedAt },
        runners: [machine({ lastHeartbeatAt: '2026-10-25T12:01:00.000Z' })]
      })
    ).toEqual({
      state: 'waiting',
      signedIn: true
    })
  })

  test('is paired once a personal Runner of yours checks in after the code was redeemed', () => {
    const desktop = machine({})

    expect(view({ status: { state: 'redeemed', redeemedAt }, runners: [desktop] })).toEqual({
      state: 'paired',
      runner: desktop
    })
    expect(
      view({
        status: { state: 'redeemed', redeemedAt },
        runners: [
          machine({ ownership: { kind: 'personal', ownerUserId: 'user-2', teamAccess: 'all' } }),
          machine({ ownership: { kind: 'workspace', teamAccess: 'all' } })
        ]
      })
    ).toEqual({ state: 'waiting', signedIn: true })
  })

  test('a code that pairs a Runner is paired once that Runner checks in, not any machine of yours', () => {
    const shared = machine({ id: 'pairing-1', ownership: { kind: 'workspace', teamAccess: 'all' } })

    expect(
      view({ status: { state: 'redeemed', redeemedAt }, runners: [machine({}), shared], runnerId: 'pairing-1' })
    ).toEqual({ state: 'paired', runner: shared })
    expect(view({ status: { state: 'redeemed', redeemedAt }, runners: [machine({})], runnerId: 'pairing-1' })).toEqual({
      state: 'waiting',
      signedIn: true
    })
  })

  test('expires when the server says so, or once its time has passed unused', () => {
    expect(view({ status: { state: 'expired' } })).toEqual({ state: 'expired' })
    expect(view({ now: new Date(expiresAt) })).toEqual({ state: 'expired' })
  })
})
