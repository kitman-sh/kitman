import { apiFetch } from '../utils/browser-request'
import type { LiveTokenCreateResult } from '@kitman/core'
import type { KitmanLiveRuntime, KitmanLiveTokenRequest } from '~/utils/kitman-live-runtime'
import { createLazyKitmanLiveRuntime } from '~/utils/lazy-kitman-live-runtime'
import { liveWebProjectionRollout } from '~/utils/live-rollout'
import { computed, readonly, ref } from 'vue'

export const unavailableKitmanLiveRuntime = (() => {
  const state = ref<'disconnected'>('disconnected')
  const empty = ref('')

  return {
    state: readonly(state),
    workspaceId: readonly(empty),
    clientInstanceId: readonly(empty),
    errorMessage: readonly(empty),
    isConnected: computed(() => false),
    isTransportReady: computed(() => false),
    isAvailable: computed(() => false),
    connect: async (_input: KitmanLiveTokenRequest) => undefined,
    disconnect: async () => undefined,
    subscribe: async () => {
      throw new Error('Live connection is unavailable')
    },
    replay: async () => {
      throw new Error('Live connection is unavailable')
    },
    ack: async () => {
      throw new Error('Live connection is unavailable')
    },
    publishPresence: async () => {
      throw new Error('Live connection is unavailable')
    },
    clearPresence: async (_scope?) => undefined,
    subscribePresence: async () => {
      throw new Error('Live connection is unavailable')
    }
  } satisfies KitmanLiveRuntime
})()

export function useKitmanLive(): KitmanLiveRuntime {
  if (import.meta.server) return unavailableKitmanLiveRuntime

  const config = useRuntimeConfig()

  if (!liveWebProjectionRollout(config.public).enabled) return unavailableKitmanLiveRuntime

  return getLazyKitmanLiveRuntime(useKitmanApiBaseUrl())
}

let lazyRuntime: KitmanLiveRuntime | undefined

function getLazyKitmanLiveRuntime(apiBaseUrl: string) {
  lazyRuntime ??= createLazyKitmanLiveRuntime(async () => {
    const [{ createKitmanLiveRuntime }, { connectKitmanLiveRoot }] = await Promise.all([
      import('~/utils/kitman-live-runtime'),
      import('@kitman/live/rpc/live-client')
    ])

    return createKitmanLiveRuntime({
      apiBaseUrl,
      fetchToken: async body =>
        await apiFetch<LiveTokenCreateResult>('/v1/live-token', {
          baseURL: apiBaseUrl,
          method: 'POST',
          credentials: 'include',
          body
        }),
      createRoot: url => connectKitmanLiveRoot(url)
    })
  })

  return lazyRuntime
}
