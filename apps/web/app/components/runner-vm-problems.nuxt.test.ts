import type { Runner } from '@kitman/core'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import { afterEach, expect, test, vi } from 'vitest'
import RunnersPage from '~/pages/runners.vue'

const problems = [
  {
    code: 'no_kvm',
    message: 'This machine has no KVM device (/dev/kvm), so it cannot start VMs.',
    fix: 'Turn on virtualisation in the firmware settings.',
    startedAt: '2026-12-25T12:00:00.000Z'
  },
  {
    code: 'egress_down',
    message: "Egress, which every connection out of this Runner's Environments goes through, does not run.",
    fix: 'Restart it with systemctl --user restart kitman-egress-runner-1.',
    startedAt: '2026-12-25T12:00:00.000Z'
  }
] as const

const runner: Runner = {
  id: 'runner-1',
  workspaceId: 'ws-1',
  agentIdentityId: 'agent-1',
  ownership: { kind: 'personal', ownerUserId: 'user-1', teamAccess: 'all' },
  teamGrantIds: [],
  name: 'build-box',
  status: 'active',
  state: { kind: 'needs_attention', problems },
  credentialStatus: 'active',
  container: false,
  automaticUpdates: true,
  capabilities: {
    harnesses: ['claude'],
    configWriters: [],
    sandboxBackends: ['vm'],
    deliveryTools: [],
    bun: { available: true },
    secretProviderTypes: []
  },
  labels: [],
  lastHeartbeatAt: '2026-12-25T12:00:00.000Z',
  createdAt: '2026-12-25T12:00:00.000Z',
  updatedAt: '2026-12-25T12:00:00.000Z'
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
  hasMore: ref(false),
  isLoadingMore: ref(false),
  loadMore: () => Promise.resolve()
}))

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

test("a Runner's page shows no_kvm and egress_down, each with its fix", async () => {
  mounted = await mountSuspended(RunnersPage, { attachTo: document.body })
  await flushPromises()

  document.body.querySelector<HTMLButtonElement>('button[aria-label="Manage build-box"]')?.click()

  await vi.waitFor(() => {
    const page = document.body.querySelector('[role="dialog"]')?.textContent

    for (const { message, fix } of problems) {
      expect(page).toContain(message)
      expect(page).toContain(fix)
    }
  })
})
