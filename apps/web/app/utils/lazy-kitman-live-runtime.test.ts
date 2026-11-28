import { describe, expect, test, vi } from 'vitest'
import { ref } from 'vue'
import type { LivePresenceEntry } from '@kitman/core'
import type { ManagedLiveSubscription, ManagedPresenceSubscription } from '@kitman/live'
import type { KitmanLiveRuntime } from './kitman-live-runtime'
import { createLazyKitmanLiveRuntime } from './lazy-kitman-live-runtime'

const workspaceScope = { kind: 'workspace', workspaceId: 'ws_1' } as const

function runtimeFixture(overrides: Partial<KitmanLiveRuntime> = {}): KitmanLiveRuntime {
  const state = ref<KitmanLiveRuntime['state']['value']>('disconnected')
  const workspaceId = ref('')
  const clientInstanceId = ref('')
  const errorMessage = ref('')

  const liveSubscription: ManagedLiveSubscription = {
    subscriptionId: 'subscription-1',
    lastAcknowledgedCursor: undefined,
    intentId: 'intent-1',
    scope: workspaceScope,
    close: async () => undefined
  }

  const presenceEntry: LivePresenceEntry = {
    id: 'presence-1',
    workspaceId: 'ws_1',
    scope: workspaceScope,
    state: 'online',
    subjectId: 'ws_1',
    metadata: {},
    actorId: 'user-1',
    actorType: 'human',
    clientKind: 'web',
    clientInstanceId: 'web-client-1',
    updatedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-01-01T00:01:00.000Z'
  }

  const presenceSubscription: ManagedPresenceSubscription = {
    subscriptionId: 'presence-subscription-1',
    entries: [presenceEntry],
    close: async () => undefined
  }

  const runtime = {
    state,
    workspaceId,
    clientInstanceId,
    errorMessage,
    isConnected: ref(false),
    isTransportReady: ref(false),
    connect: vi.fn<KitmanLiveRuntime['connect']>(async input => {
      state.value = 'caught_up'
      workspaceId.value = input.workspaceId
      clientInstanceId.value = 'web-client-1'
    }),
    disconnect: vi.fn<KitmanLiveRuntime['disconnect']>(async () => {
      state.value = 'disconnected'
      workspaceId.value = ''
      clientInstanceId.value = ''
    }),
    subscribe: vi.fn<KitmanLiveRuntime['subscribe']>(async () => liveSubscription),
    replay: vi.fn<KitmanLiveRuntime['replay']>(async () => []),
    ack: vi.fn<KitmanLiveRuntime['ack']>(async () => undefined),
    publishPresence: vi.fn<KitmanLiveRuntime['publishPresence']>(async () => presenceEntry),
    clearPresence: vi.fn<KitmanLiveRuntime['clearPresence']>(async () => undefined),
    subscribePresence: vi.fn<KitmanLiveRuntime['subscribePresence']>(async () => presenceSubscription),
    ...overrides
  } satisfies KitmanLiveRuntime

  return runtime
}

describe('createLazyKitmanLiveRuntime', () => {
  test('does not load the real runtime until live operations are used', async () => {
    const loadRuntime = vi.fn<() => Promise<KitmanLiveRuntime>>(async () => runtimeFixture())
    const runtime = createLazyKitmanLiveRuntime(loadRuntime)

    expect(runtime.state.value).toBe('disconnected')
    expect(loadRuntime).not.toHaveBeenCalled()

    await runtime.disconnect()
    await runtime.clearPresence()

    expect(loadRuntime).not.toHaveBeenCalled()
  })

  test('forwards presence cleanup after the runtime has been loaded', async () => {
    const loaded = runtimeFixture()
    const runtime = createLazyKitmanLiveRuntime(async () => loaded)

    await runtime.connect({ workspaceId: 'ws_1' })
    await runtime.clearPresence()

    expect(loaded.clearPresence).toHaveBeenCalledOnce()
  })

  test('loads once and mirrors runtime state after connect', async () => {
    const loaded = runtimeFixture()
    const loadRuntime = vi.fn<() => Promise<KitmanLiveRuntime>>(async () => loaded)
    const runtime = createLazyKitmanLiveRuntime(loadRuntime)

    await runtime.connect({ workspaceId: 'ws_1' })
    await runtime.connect({ workspaceId: 'ws_1' })

    expect(loadRuntime).toHaveBeenCalledTimes(1)
    expect(loaded.connect).toHaveBeenCalledTimes(2)
    expect(runtime.state.value).toBe('caught_up')
    expect(runtime.workspaceId.value).toBe('ws_1')
    expect(runtime.clientInstanceId.value).toBe('web-client-1')
  })
})
