import type { LiveScope } from '@kitman/core'
import { LiveEventTypes } from '@kitman/core/browser'
import { encodeJsonStringSync } from '@kitman/core/json'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, expect, test, vi } from 'vitest'
import PairMachine from './PairMachine.vue'

type Follower = {
  readonly scope: LiveScope
  readonly deliver: (event: { readonly type: string; readonly data: object }) => Promise<void>
}

const { followers } = vi.hoisted(() => ({ followers: new Array<Follower>() }))

mockNuxtImport('useSelectedWorkspaceId', () => () => ref('ws-1'))

mockNuxtImport('useSignedInPersonId', () => () => computed(() => 'user-1'))

mockNuxtImport('useRunnerOperationsQuery', () => () => ({
  data: ref({ items: [] }),
  refetch: () => Promise.resolve()
}))

mockNuxtImport('useKitmanLive', () => () => ({
  connect: async () => undefined,
  isTransportReady: ref(true),
  subscribe: async ({ scope }: Pick<Follower, 'scope'>, { deliver }: Pick<Follower, 'deliver'>) => {
    followers.push({ scope, deliver })

    return { close: async () => undefined }
  }
}))

afterEach(() => {
  vi.unstubAllGlobals()
})

test("a machine's report makes the page read its code's status again", async () => {
  const reads: string[] = []

  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input, 'http://api.test')
    const minting = (init?.method ?? (input instanceof Request ? input.method : 'GET')) === 'POST'

    if (!minting) reads.push(url.pathname)

    return Promise.resolve(
      new Response(
        encodeJsonStringSync(
          minting
            ? { id: 'pairing-1', code: 'kp_1', command: 'curl', expiresAt: '2999-01-01T00:00:00.000Z' }
            : { state: 'waiting', progress: { step: 'installing', at: '2026-12-25T12:00:00.000Z' } }
        ),
        { headers: { 'content-type': 'application/json' } }
      )
    )
  })

  const mounted = await mountSuspended(PairMachine)

  await vi.waitFor(() => expect(mounted.text()).toContain('Waiting for the machine'))
  expect(reads).toEqual([])

  const mine = followers.find(({ scope }) => scope.kind === 'user')

  expect(mine?.scope).toEqual({ kind: 'user', workspaceId: 'ws-1', userId: 'user-1' })

  await mine?.deliver({
    type: LiveEventTypes.PairingReported,
    data: { kind: 'pairing', operation: 'step_changed', workspaceId: 'ws-1', pairingId: 'pairing-1' }
  })
  await flushPromises()

  expect(reads).toHaveLength(1)
  expect(reads[0]).toContain('/workspaces/ws-1/pairing-codes/pairing-1')
  mounted.unmount()
})
