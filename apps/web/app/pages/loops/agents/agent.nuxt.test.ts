import type { ProgramAgentList } from '@kitman/core'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import AgentPage from './[agentId].vue'

mockNuxtImport('useSelectedWorkspaceId', () => () => computed(() => 'ws-1'))

mockNuxtImport('useRouteTeam', () => () => ({ teamId: computed(() => 'team-1'), pending: computed(() => false) }))

afterEach(() => vi.unstubAllGlobals())

describe('an Agent page', () => {
  test('renders the Instructions as markdown instead of raw text', async () => {
    const instructions = '## Review\n\nRead the **whole** diff with `git diff`.\n\n- Check the tests\n- Check the names'

    vi.stubGlobal('fetch', async () =>
      Response.json({
        items: [{ id: 'reviewer', layer: 'team', kit: 'software', instructions }]
      } satisfies ProgramAgentList)
    )

    const wrapper = await mountSuspended(AgentPage, { route: '/loops/agents/reviewer' })
    await flushPromises()

    expect(wrapper.text()).toContain('Instructions')
    expect(wrapper.text()).not.toContain('## ')
    expect(wrapper.text()).not.toContain('**')
    expect(wrapper.findAll('h1, h2, h3, h4, h5, h6').map(heading => heading.text())).toContain('Review')
    expect(wrapper.find('strong').text()).toBe('whole')
    expect(wrapper.findAll('li').map(item => item.text())).toEqual(['Check the tests', 'Check the names'])
  })
})
