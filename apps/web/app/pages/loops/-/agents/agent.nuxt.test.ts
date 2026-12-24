import type { ProgramAgentList, ProgramLoopList } from '@kitman/core'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import AgentPage from './[agentId].vue'

mockNuxtImport('useSelectedWorkspaceId', () => () => computed(() => 'ws-1'))

mockNuxtImport('useRouteTeam', () => () => ({ teamId: computed(() => 'team-1'), pending: computed(() => false) }))

afterEach(() => {
  vi.unstubAllGlobals()
  useNuxtApp().vueApp.runWithContext(() => useQueryClient().clear())
})

const loop = (id: string, title: string, agents: Record<string, string>): ProgramLoopList['items'][number] => ({
  id,
  title,
  layer: 'workspace',
  digest: `digest-${id}`,
  offers: [],
  schedules: [],
  publishedAt: '2026-11-01T00:00:00.000Z',
  kit: 'software',
  agents
})

const serve = (agents: ProgramAgentList, loops: ProgramLoopList) =>
  vi.stubGlobal('fetch', async (url: string) => Response.json(String(url).includes('/program-loops') ? loops : agents))

const reviewer = { id: 'reviewer', layer: 'team', kit: 'software' } as const

const mountAgent = async (agentId: string) => {
  const wrapper = await mountSuspended(AgentPage, { route: `/loops/-/agents/${agentId}?team=KIT` })
  await flushPromises()

  return wrapper
}

describe('an Agent page', () => {
  test('renders the Instructions as markdown instead of raw text', async () => {
    const instructions = '## Review\n\nRead the **whole** diff with `git diff`.\n\n- Check the tests\n- Check the names'

    serve({ items: [{ ...reviewer, instructions }] }, { items: [] })

    const wrapper = await mountAgent('reviewer')

    expect(wrapper.text()).toContain('Instructions')
    expect(wrapper.text()).not.toContain('## ')
    expect(wrapper.text()).not.toContain('**')
    expect(wrapper.findAll('h1, h2, h3, h4, h5, h6').map(heading => heading.text())).toContain('Review')
    expect(wrapper.find('strong').text()).toBe('whole')
    expect(wrapper.findAll('section[aria-labelledby="agent-instructions"] li').map(item => item.text())).toEqual([
      'Check the tests',
      'Check the names'
    ])
  })

  test('leads back to Loops and Agents with a breadcrumb', async () => {
    serve({ items: [reviewer] }, { items: [] })

    const wrapper = await mountAgent('reviewer')

    const crumbs = wrapper.get('nav[aria-label="Breadcrumb"]')

    expect(crumbs.findAll('a').map(link => [link.text(), link.attributes('href')])).toEqual([
      ['Loops', '/loops?team=KIT'],
      ['Agents', '/loops/-/agents?team=KIT']
    ])
    expect(crumbs.get('[aria-current="page"]').text()).toBe('reviewer')
  })

  test('links Extends to the Agent it extends', async () => {
    serve(
      { items: [reviewer, { id: 'strict-reviewer', layer: 'team', kit: 'software', extends: 'reviewer' }] },
      { items: [] }
    )

    const wrapper = await mountAgent('strict-reviewer')

    const extended = wrapper.findAll('a').find(link => link.text() === 'reviewer')

    expect(extended?.attributes('href')).toBe('/loops/-/agents/reviewer?team=KIT')
  })

  test('lists the Loops whose roles use the Agent, linking each', async () => {
    serve(
      { items: [reviewer] },
      {
        items: [
          loop('build', 'Build', { implementer: 'coder', reviewer: 'reviewer' }),
          loop('review', 'Review', { critic: 'reviewer' }),
          loop('tidy', 'Tidy', { tidier: 'coder' })
        ]
      }
    )

    const wrapper = await mountAgent('reviewer')

    const used = wrapper.get('section[aria-labelledby="agent-loops"]')

    expect(used.findAll('a').map(link => [link.text(), link.attributes('href')])).toEqual([
      ['Build', '/loops/build?team=KIT'],
      ['Review', '/loops/review?team=KIT']
    ])
    expect(used.text()).toContain('as critic')
  })

  test('says when no Loop uses the Agent', async () => {
    serve({ items: [reviewer] }, { items: [loop('tidy', 'Tidy', { tidier: 'coder' })] })

    const wrapper = await mountAgent('reviewer')

    expect(wrapper.get('section[aria-labelledby="agent-loops"]').text()).toContain(
      'No Loop deployed here uses reviewer.'
    )
  })
})
