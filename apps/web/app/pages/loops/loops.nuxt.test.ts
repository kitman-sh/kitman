import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import AgentsPage from './-/agents/index.vue'
import LoopsPage from './index.vue'

mockNuxtImport('useSelectedWorkspaceId', () => () => computed(() => 'ws-1'))

mockNuxtImport('useRouteTeam', () => () => ({
  teams: computed(() => [{ id: 'team-1', key: 'KIT', name: 'Kitman' }]),
  team: computed(() => ({ id: 'team-1', key: 'KIT', name: 'Kitman' })),
  teamId: computed(() => 'team-1'),
  pending: computed(() => false),
  choose: () => undefined
}))

afterEach(() => vi.unstubAllGlobals())

describe('the Loops section', () => {
  test('sends an old /loops?tab=agents link to the Agents tab, keeping the Team', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ items: [] }))

    await mountSuspended(LoopsPage, { route: '/loops?tab=agents&team=KIT' })
    await flushPromises()

    await vi.waitFor(() =>
      expect(useRouter().currentRoute.value).toMatchObject({ path: '/loops/-/agents', query: { team: 'KIT' } })
    )
    expect(useRouter().currentRoute.value.query).not.toHaveProperty('tab')
  })

  test('shows the Agent catalog of the route Team at /loops/-/agents', async () => {
    const wrapper = await mountSuspended(AgentsPage, {
      route: '/loops/-/agents?team=KIT',
      global: { stubs: { AgentCatalog: true } }
    })

    expect(wrapper.get('h1').text()).toBe('Agents')
    expect(wrapper.findAll('button').map(button => button.text())).not.toContain('New run')
    expect(wrapper.findComponent({ name: 'AgentCatalog' }).props()).toMatchObject({
      workspaceId: 'ws-1',
      teamId: 'team-1'
    })
  })
})
