import type { Runner } from '@kitman/core'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import RunnersPage from './runners.vue'

const runner: Runner = {
  id: 'runner-1',
  workspaceId: 'ws-1',
  agentIdentityId: 'identity-1',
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
  updatedAt: '2026-10-01T00:00:00.000Z'
}

mockNuxtImport('useSelectedWorkspaceId', () => () => ref('ws-1'))

mockNuxtImport('useAuthSessionQuery', () => () => ({
  data: ref({ actorType: 'human', userId: 'user-1', name: 'Ada', workspaceRole: 'admin' }),
  isPending: ref(false),
  isError: ref(false)
}))

mockNuxtImport('useWorkspaceDirectoryQuery', () => () => ({ data: ref([{ id: 'ws-1', name: 'Acme' }]) }))

mockNuxtImport('useTeamDirectoryQuery', () => () => ({
  data: ref([{ id: 'team-1', name: 'Kitman' }]),
  hasMore: ref(false)
}))

// Runners already read, as when the dashboard read them before a Task's Activity linked here.
mockNuxtImport('useRunnerOperationsQuery', () => () => ({
  data: ref({ items: [runner] }),
  isPending: ref(false),
  isError: ref(false),
  refetch: () => Promise.resolve()
}))

mockNuxtImport('useRunnerActivityQuery', () => () => ({
  data: ref(undefined),
  isPending: ref(false),
  isError: ref(false)
}))

mockNuxtImport('useRunScopeLive', () => () => undefined)

let mounted: VueWrapper | undefined

afterEach(() => {
  mounted?.unmount()
  mounted = undefined
})

describe('a link to a Runner', () => {
  test('opens that Runner when the Runners were already read', async () => {
    mounted = await mountSuspended(RunnersPage, {
      route: '/runners?runner=runner-1',
      global: { stubs: { RunnerPanel: true } }
    })
    await flushPromises()

    const panel = mounted.findComponent({ name: 'RunnerPanel' })

    expect(panel.exists()).toBe(true)
    expect(panel.props('open')).toBe(true)
    expect(panel.props('runner')).toMatchObject({ id: 'runner-1' })
  })
})

describe('the Runner drawer', () => {
  test('is in the URL while it is open, so a refresh or a link reopens it', async () => {
    mounted = await mountSuspended(RunnersPage, {
      route: '/runners',
      global: { stubs: { RunnerPanel: true } }
    })
    await flushPromises()

    await mounted.get('button.kitman-runner-open').trigger('click')

    await vi.waitFor(() => expect(useRouter().currentRoute.value.query.runner).toBe('runner-1'))

    mounted.findComponent({ name: 'RunnerPanel' }).vm.$emit('update:open', false)

    await vi.waitFor(() => expect(useRouter().currentRoute.value.query.runner).toBeUndefined())
  })
})
