import type { PairingCode, PairingStatus, Runner } from '@kitman/core'
import { describe, expect, test, vi } from 'vitest'
import { effectScope, ref } from 'vue'
import { usePairingWait } from './use-pairing-wait'

const code: PairingCode = {
  id: 'pairing-1',
  code: 'kp_test',
  command: 'curl … | sh -s -- kp_test',
  expiresAt: '2026-10-25T12:10:00.000Z'
}

const desktop: Runner = {
  id: 'runner-1',
  workspaceId: 'ws-1',
  agentIdentityId: 'agent-1',
  ownership: { kind: 'personal', ownerUserId: 'user-1', teamAccess: 'all' },
  teamGrantIds: [],
  name: 'build-box',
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
  lastHeartbeatAt: '2026-10-25T12:10:05.000Z',
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z'
}

const waitFor = (server: PairingStatus) => {
  const asked: string[] = []
  const runners = ref<Runner[]>([])
  const scope = effectScope()

  const wait = scope.run(() =>
    usePairingWait({
      pairing: ref(code),
      runners: () => runners.value,
      me: () => 'user-1',
      now: () => new Date('2026-10-25T12:10:10.000Z'),
      refetchRunners: () => undefined,
      fetchStatus: pairingId => {
        asked.push(pairingId)

        return Promise.resolve(server)
      }
    })
  )

  if (wait === undefined) throw new Error('The scope stopped before it ran.')

  return { wait, asked, runners, scope }
}

describe('Waiting for a machine past the code’s expiry', () => {
  test('a Runner event after expiry still learns the machine redeemed it in time, and pairs', async () => {
    const { wait, asked, runners, scope } = waitFor({ state: 'redeemed', redeemedAt: '2026-10-25T12:09:59.000Z' })

    expect(wait.view.value).toEqual({ state: 'expired' })

    runners.value = [desktop]
    await wait.refresh()

    expect(asked).toEqual(['pairing-1'])
    expect(wait.view.value).toEqual({ state: 'paired', runner: desktop })
    scope.stop()
  })

  test('stops asking once the server confirms the code expired unused', async () => {
    const { wait, asked, scope } = waitFor({ state: 'expired' })

    await wait.refresh()
    await wait.refresh()

    expect(asked).toEqual(['pairing-1'])
    expect(wait.view.value).toEqual({ state: 'expired' })
    scope.stop()
  })
})

describe('Following how far the machine says it is', () => {
  const noKvm = { code: 'no_kvm', message: 'This machine has no KVM device.', fix: 'Turn on virtualisation.' } as const

  const failed = { step: 'failed', problem: noKvm, at: '2026-10-25T12:05:00.000Z' } as const

  const following = (answers: (() => Promise<PairingStatus>)[], now = ref(new Date('2026-10-25T12:06:00.000Z'))) => {
    const scope = effectScope()

    const wait = scope.run(() =>
      usePairingWait({
        pairing: ref(code),
        runners: () => [desktop],
        me: () => 'user-1',
        now: () => now.value,
        refetchRunners: () => undefined,
        fetchStatus: () => answers.shift()?.() ?? Promise.reject(new Error('Asked too often.'))
      })
    )

    if (wait === undefined) throw new Error('The scope stopped before it ran.')

    return { wait, now, scope }
  }

  test('an older answer that arrives late does not take the machine back a step', async () => {
    const late: ((status: PairingStatus) => void)[] = []
    const redeemedAt = '2026-10-25T12:09:00.000Z'

    const { wait, scope } = following([
      () => new Promise(resolve => late.push(resolve)),
      () =>
        Promise.resolve({
          state: 'redeemed',
          redeemedAt,
          progress: { step: 'ready', at: '2026-10-25T12:10:00.000Z' }
        })
    ])

    const first = wait.refresh()

    await wait.refresh()
    late[0]?.({ state: 'redeemed', redeemedAt, progress: { step: 'first_check', at: '2026-10-25T12:09:30.000Z' } })
    await first

    expect(wait.view.value).toMatchObject({ state: 'paired', runner: desktop })
    scope.stop()
  })

  test('a failure from before the code was redeemed is over: the command ran again without reporting', async () => {
    const { wait, scope } = following([
      () => Promise.resolve({ state: 'redeemed', redeemedAt: '2026-10-25T12:09:00.000Z', progress: failed })
    ])

    await wait.refresh()

    expect(wait.view.value).toMatchObject({ state: 'paired', runner: desktop })
    scope.stop()
  })

  test('a code that expires asks once more, and keeps the fix of the failure it ended on', async () => {
    const { wait, now, scope } = following([
      () => Promise.resolve({ state: 'waiting', progress: failed }),
      () => Promise.resolve({ state: 'expired' })
    ])

    await wait.refresh()
    expect(wait.view.value).toMatchObject({ state: 'waiting', progress: failed })

    now.value = new Date('2026-10-25T12:10:00.000Z')
    await vi.waitFor(() => expect(wait.status.value).toEqual({ state: 'expired' }))

    expect(wait.view.value).toEqual({ state: 'expired', problem: noKvm })
    scope.stop()
  })
})

describe('Minting a new code while the old one is asked about', () => {
  test("keeps the new code waiting when the old code's answer arrives late", async () => {
    const pairing = ref<PairingCode | null>(code)
    const answers: ((status: PairingStatus) => void)[] = []
    const scope = effectScope()

    const wait = scope.run(() =>
      usePairingWait({
        pairing,
        runners: () => [],
        me: () => 'user-1',
        now: () => new Date('2026-10-25T12:05:00.000Z'),
        refetchRunners: () => undefined,
        fetchStatus: () => new Promise(resolve => answers.push(resolve))
      })
    )

    if (wait === undefined) throw new Error('The scope stopped before it ran.')

    const asking = wait.refresh()

    pairing.value = { ...code, id: 'pairing-2', code: 'kp_next', expiresAt: '2026-10-25T12:20:00.000Z' }
    wait.status.value = { state: 'waiting' }
    answers[0]?.({ state: 'expired' })
    await asking

    expect(wait.view.value).toEqual({ state: 'waiting', signedIn: false })
    scope.stop()
  })
})
