import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import MissionAutoPostToggle from './MissionAutoPostToggle.vue'

mockNuxtImport('useWorkspacePeople', () => () => ref([{ id: 'ada', name: 'Ada Lovelace', email: 'ada@example.test' }]))

const session = vi.hoisted(() => ({ me: { actorType: 'human', userId: 'ada', workspaceRole: 'member' } }))

mockNuxtImport('useAuthSessionQuery', () => () => ({
  data: ref(session.me),
  isPending: ref(false),
  isError: ref(false)
}))

const granted = {
  projectId: 'mission-1',
  on: true,
  grantId: 'grant-1',
  grantedBy: 'ada',
  grantedAt: '2026-12-01T10:00:00.000Z'
}

const mountWith = async (
  initiallyOn: boolean,
  me: { userId: string; workspaceRole: string } = { userId: 'ada', workspaceRole: 'member' }
) => {
  session.me = { actorType: 'human', ...me }
  const sent = new Array<{ method: string; path: string; body: unknown }>()
  let on = initiallyOn

  const respond = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const text = await request.text()
    const path = new URL(request.url).pathname

    if (request.method === 'PUT') {
      sent.push({ method: request.method, path, body: JSON.parse(text) })
      on = JSON.parse(text).on
    }

    return Response.json(on ? granted : { projectId: 'mission-1', on: false })
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', respond))]]
  })

  const wrapper = await mountSuspended(MissionAutoPostToggle, {
    props: { workspaceId: 'ws-1', projectId: 'mission-1', leadId: 'ada' },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return { wrapper, sent }
}

describe('MissionAutoPostToggle', () => {
  test('turns auto-post on and shows who allowed it', async () => {
    const { wrapper, sent } = await mountWith(false)

    expect(wrapper.text()).not.toContain('Allowed by')

    await wrapper.find('button[role="switch"]').trigger('click')
    await flushPromises()

    expect(sent).toEqual([
      { method: 'PUT', path: '/v1/workspaces/ws-1/missions/mission-1/updates/autopost', body: { on: true } }
    ])
    expect(wrapper.text()).toContain('Allowed by Ada Lovelace')
  })

  test("turns auto-post off so the PM's Updates wait for approval", async () => {
    const { wrapper, sent } = await mountWith(true)

    expect(wrapper.text()).toContain('Allowed by Ada Lovelace')

    await wrapper.find('button[role="switch"]').trigger('click')
    await flushPromises()

    expect(sent.map(item => item.body)).toEqual([{ on: false }])
    expect(wrapper.text()).not.toContain('Allowed by')
  })

  test('gives an admin who is not the lead the switch', async () => {
    const { wrapper } = await mountWith(false, { userId: 'dee', workspaceRole: 'admin' })

    expect(wrapper.find('button[role="switch"]').exists()).toBe(true)
  })

  test('shows a member who is neither the lead nor an admin who allowed it, with no switch', async () => {
    const { wrapper } = await mountWith(true, { userId: 'ben', workspaceRole: 'member' })

    expect(wrapper.find('button[role="switch"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('Allowed by Ada Lovelace')
  })

  test('shows such a member nothing while the PM waits for approval', async () => {
    const { wrapper } = await mountWith(false, { userId: 'ben', workspaceRole: 'member' })

    expect(wrapper.text()).toBe('')
  })
})
