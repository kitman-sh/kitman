import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { encodeJsonStringSync } from '@kitman/core/json'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import SettingsPage from './[[section]].vue'

mockNuxtImport('useSelectedWorkspaceId', () => () => ref('ws-1'))

mockNuxtImport('useWorkspaceDirectoryQuery', () => () => ({ data: ref([{ id: 'ws-1', name: 'Acme' }]) }))

mockNuxtImport('useAuthSessionQuery', () => () => ({
  data: ref({ id: 'user-1', name: 'Ada', email: 'ada@example.test', workspaceRole: 'admin' }),
  isPending: ref(false),
  isError: ref(false)
}))

afterEach(() => {
  vi.unstubAllGlobals()
})

const forgeConnection = {
  id: 'fc-1',
  workspaceId: 'ws-1',
  provider: 'gitlab',
  host: 'gitlab.com',
  authKind: 'access_token',
  status: 'connected',
  credentialConfigured: true,
  capabilities: ['repository_read'],
  tls: {},
  supportEvidence: [],
  webhookActive: true,
  eventIngress: 'webhooks',
  createdAt: '2026-11-14T14:00:00.000Z',
  updatedAt: '2026-11-14T14:00:00.000Z'
}

const mountForges = async () => {
  const writes: string[] = []

  const fetchFake = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET')

    if (method !== 'GET') writes.push(`${method} ${url.pathname}`)

    const body = method === 'GET' && url.pathname.endsWith('/forge-connections') ? { items: [forgeConnection] } : {}

    return Promise.resolve(
      new Response(encodeJsonStringSync({ items: [], files: [], ...body }), {
        headers: { 'content-type': 'application/json' }
      })
    )
  }

  vi.stubGlobal('fetch', fetchFake)

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(SettingsPage, {
    route: '/settings/forges',
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return { forges: wrapper.get('ul[aria-label="Forges"]'), writes }
}

const settle = async () => {
  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 50))
  await flushPromises()
}

test('Disconnect on a forge connection names that its credentials are deleted, and sends only once confirmed', async () => {
  const { forges, writes } = await mountForges()

  const button = (text: string) => forges.findAll('button').find(candidate => candidate.text() === text)

  await button('Disconnect')?.trigger('click')
  await settle()

  expect(writes).toEqual([])

  await button('Keep')?.trigger('click')
  await button('Disconnect')?.trigger('click')

  const confirm = forges.findAll('button').find(candidate => candidate.text().endsWith(', deleting its credentials'))

  expect(confirm?.text()).toMatch(/^Disconnect .+, deleting its credentials$/)

  await confirm?.trigger('click')
  await settle()

  expect(writes).toEqual(['DELETE /v1/workspaces/ws-1/forge-connections/fc-1'])
})
