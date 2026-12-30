import type { PairingProgress, PairingStatus, Runner, WorkspaceSetup } from '@kitman/core'
import { LiveEventTypes } from '@kitman/core/browser'
import { encodeJsonStringSync } from '@kitman/core/json'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { onboardingView } from '~/utils/setup-steps'
import Flow from './onboarding/Flow.vue'
import PairMachine from './PairMachine.vue'

type Deliver = (event: { readonly type: string; readonly data: object }) => Promise<void>

const { reporters, listed } = vi.hoisted(() => ({
  reporters: new Set<Deliver>(),
  listed: { runners: new Array<Runner>() }
}))

mockNuxtImport('useSelectedWorkspaceId', () => () => ref('ws-1'))

mockNuxtImport('useSignedInPersonId', () => () => computed(() => 'user-1'))

mockNuxtImport('useRunnerOperationsQuery', () => () => {
  const data = shallowRef({ items: [...listed.runners] })

  return { data, refetch: () => Promise.resolve() }
})

mockNuxtImport('useRefetchInTurn', () => () => () => Promise.resolve())

mockNuxtImport('useKitmanLive', () => () => ({
  connect: async () => undefined,
  isTransportReady: ref(true),
  subscribe: async ({ scope }: { scope: { kind: string } }, { deliver }: { deliver: Deliver }) => {
    if (scope.kind === 'user') reporters.add(deliver)

    return { close: async () => void reporters.delete(deliver) }
  }
}))

const command = 'curl -fsSL https://kitman.test/v1/pairing/install.sh | sh -s -- kp_1'

const joined: Runner = {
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
    harnesses: [],
    configWriters: [],
    sandboxBackends: ['vm'],
    deliveryTools: [],
    bun: { available: true },
    secretProviderTypes: []
  },
  labels: [],
  lastHeartbeatAt: '2026-12-25T12:03:00.000Z',
  createdAt: '2026-12-25T12:02:00.000Z',
  updatedAt: '2026-12-25T12:02:00.000Z'
}

const noKvm: PairingProgress = {
  step: 'failed',
  at: '2026-12-25T12:00:30.000Z',
  problem: {
    code: 'no_kvm',
    message: 'This machine has no KVM device (/dev/kvm), so it cannot start VMs.',
    fix: 'Turn on virtualisation in the firmware settings. Then run the same command again.'
  }
}

const redeemedAt = '2026-12-25T12:02:00.000Z'

let server: PairingStatus = { state: 'waiting' }

let mounted: VueWrapper | undefined

const report = async (status: PairingStatus) => {
  server = status

  for (const deliver of reporters)
    await deliver({
      type: LiveEventTypes.PairingReported,
      data: { kind: 'pairing', operation: 'step_changed', workspaceId: 'ws-1', pairingId: 'pairing-1' }
    })
  await flushPromises()
}

const shown = (wrapper: VueWrapper, text: string) => vi.waitFor(() => expect(wrapper.text()).toContain(text))

const commandShown = (wrapper: VueWrapper) => wrapper.get<HTMLInputElement>('input[readonly]').element.value

const pairMachine = async (props: InstanceType<typeof PairMachine>['$props'] = {}) => {
  const wrapper = await mountSuspended(PairMachine, { props })

  mounted = wrapper
  await vi.waitFor(() => expect(wrapper.find('input[readonly]').exists()).toBe(true))

  return wrapper
}

beforeEach(() => {
  server = { state: 'waiting' }
  listed.runners = []
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const minting = (init?.method ?? (input instanceof Request ? input.method : 'GET')) === 'POST'

    return Promise.resolve(
      new Response(
        encodeJsonStringSync(
          minting ? { id: 'pairing-1', code: 'kp_1', command, expiresAt: '2999-01-01T00:00:00.000Z' } : server
        ),
        { headers: { 'content-type': 'application/json' } }
      )
    )
  })
})

afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  reporters.clear()
  vi.unstubAllGlobals()
})

describe('Run work in virtual machines (new)', () => {
  test('is off by default, and adds --vm to the command shown and copied', async () => {
    const copied: string[] = []

    vi.spyOn(navigator.clipboard, 'writeText').mockImplementation(async text => void copied.push(text))

    const wrapper = await pairMachine()

    expect(commandShown(wrapper)).toBe(command)
    expect(wrapper.text()).toContain('Run work in virtual machines (new)')
    expect(wrapper.text()).toContain('Needs a Linux machine with KVM.')

    await wrapper.get('[role="switch"]').trigger('click')

    expect(commandShown(wrapper)).toBe(`${command} --vm`)

    await wrapper
      .findAll('button')
      .find(button => button.text() === 'Copy')
      ?.trigger('click')
    await flushPromises()

    expect(copied).toEqual([`${command} --vm`])

    await wrapper.get('[role="switch"]').trigger('click')

    expect(commandShown(wrapper)).toBe(command)
  })

  test('is offered for a new shared Runner, and not when pairing an existing one again', async () => {
    const shared = await pairMachine({ target: { kind: 'shared', name: 'CI' } })

    expect(shared.find('[role="switch"]').exists()).toBe(true)
    shared.unmount()

    const again = await pairMachine({ target: { kind: 'runner', runnerId: 'runner-1' } })

    expect(again.find('[role="switch"]').exists()).toBe(false)
  })
})

describe('A machine that reports how far it is', () => {
  test('is followed through each step to ready, though its Runner checks in before the first check ends', async () => {
    listed.runners = [joined]
    const wrapper = await pairMachine()

    expect(wrapper.text()).toContain('Waiting for the machine…')

    await report({ state: 'waiting', progress: { step: 'checking_machine', at: '2026-12-25T12:00:00.000Z' } })
    await shown(wrapper, 'Checking the machine')

    await report({ state: 'waiting', progress: { step: 'installing', at: '2026-12-25T12:01:00.000Z' } })
    await shown(wrapper, 'Installing')

    await report({
      state: 'redeemed',
      redeemedAt,
      progress: { step: 'first_check', at: '2026-12-25T12:03:00.000Z' }
    })
    await shown(wrapper, 'First check running')
    expect(wrapper.text()).not.toContain('build-box')

    await report({ state: 'redeemed', redeemedAt, progress: { step: 'ready', at: '2026-12-25T12:04:00.000Z' } })
    await shown(wrapper, 'build-box is ready')
  })

  test('that fails with no_kvm shows its fix while no Runner exists, and moves on when the command runs again', async () => {
    const wrapper = await pairMachine()

    await report({ state: 'waiting', progress: noKvm })
    await shown(wrapper, 'This machine has no KVM device (/dev/kvm), so it cannot start VMs.')
    expect(wrapper.text()).toContain('Turn on virtualisation in the firmware settings.')
    expect(commandShown(wrapper)).toBe(command)

    await report({ state: 'waiting', progress: { step: 'checking_machine', at: '2026-12-25T12:01:00.000Z' } })
    await shown(wrapper, 'Checking the machine')
    expect(wrapper.text()).not.toContain('no KVM device')
  })
})

describe('Onboarding', () => {
  const setup = (ready: boolean): WorkspaceSetup => ({
    forgeConnected: true,
    firstRepoBinding: null,
    machine: { ready, harnesses: [], missing: [] },
    secondMember: false,
    taskRun: false,
    onboardingSeenAt: null,
    oneClickConnect: { github: false, gitlab: false }
  })

  const flowProps = (ready: boolean) => ({
    setup: setup(ready),
    view: onboardingView(setup(ready), 'machine'),
    workspaceName: 'Acme',
    admin: true
  })

  test('keeps following the first check once the Runner has checked in, then says the machine is paired', async () => {
    listed.runners = [joined]
    const wrapper = await mountSuspended(Flow, { props: flowProps(false) })

    mounted = wrapper
    await vi.waitFor(() => expect(wrapper.find('input[readonly]').exists()).toBe(true))
    await report({ state: 'waiting', progress: { step: 'installing', at: '2026-12-25T12:01:00.000Z' } })
    await shown(wrapper, 'Installing')

    await wrapper.setProps(flowProps(true))
    await report({
      state: 'redeemed',
      redeemedAt,
      progress: { step: 'first_check', at: '2026-12-25T12:03:00.000Z' }
    })
    await shown(wrapper, 'First check running')
    expect(wrapper.text()).not.toContain('Your machine is paired')

    await report({ state: 'redeemed', redeemedAt, progress: { step: 'ready', at: '2026-12-25T12:04:00.000Z' } })
    await shown(wrapper, 'Your machine is paired')
  })
})
