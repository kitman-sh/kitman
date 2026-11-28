import { computed, readonly, ref, watchEffect } from 'vue'
import type { KitmanLiveRuntime, KitmanLiveTokenRequest } from '~/utils/kitman-live-runtime'

export type LazyKitmanLiveRuntimeLoader = () => Promise<KitmanLiveRuntime>

export function createLazyKitmanLiveRuntime(loadRuntime: LazyKitmanLiveRuntimeLoader): KitmanLiveRuntime {
  const state = ref<KitmanLiveRuntime['state']['value']>('disconnected')
  const workspaceId = ref('')
  const clientInstanceId = ref('')
  const errorMessage = ref('')
  const isConnected = computed(() => state.value === 'caught_up')
  const isTransportReady = ref(false)
  let runtimePromise: Promise<KitmanLiveRuntime> | undefined
  let stopMirroring: (() => void) | undefined

  async function runtime() {
    runtimePromise ??= loadRuntime().then(loaded => {
      mirrorRuntime(loaded)

      return loaded
    })

    return await runtimePromise
  }

  function mirrorRuntime(loaded: KitmanLiveRuntime) {
    stopMirroring?.()
    stopMirroring = watchEffect(() => {
      state.value = loaded.state.value
      workspaceId.value = loaded.workspaceId.value
      clientInstanceId.value = loaded.clientInstanceId.value
      errorMessage.value = loaded.errorMessage.value
      isTransportReady.value = loaded.isTransportReady.value
    })
  }

  return {
    state: computed(() => state.value),
    workspaceId: readonly(workspaceId),
    clientInstanceId: readonly(clientInstanceId),
    errorMessage: readonly(errorMessage),
    isConnected,
    isTransportReady,
    connect: async (input: KitmanLiveTokenRequest) => {
      await (await runtime()).connect(input)
    },
    disconnect: async () => {
      if (runtimePromise === undefined) return
      await (await runtimePromise).disconnect()
    },
    subscribe: async (input, sink) => await (await runtime()).subscribe(input, sink),
    replay: async input => await (await runtime()).replay(input),
    ack: async input => await (await runtime()).ack(input),
    publishPresence: async input => await (await runtime()).publishPresence(input),
    clearPresence: async scope => {
      if (runtimePromise === undefined) return
      await (await runtimePromise).clearPresence(scope)
    },
    subscribePresence: async (input, sink) => await (await runtime()).subscribePresence(input, sink)
  }
}
