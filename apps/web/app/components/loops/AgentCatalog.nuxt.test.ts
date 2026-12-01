import type { ProgramAgentList } from '@kitman/core'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import AgentCatalog from './AgentCatalog.vue'

afterEach(() => vi.unstubAllGlobals())

let workspace = 0

const catalog = (items: ProgramAgentList['items']) => {
  vi.stubGlobal('fetch', async () => Response.json({ items } satisfies ProgramAgentList))

  return mountSuspended(AgentCatalog, { props: { workspaceId: `ws-${++workspace}`, teamId: '' } })
}

describe('the Agent catalog', () => {
  test('marks each Agent with its own initials', async () => {
    const wrapper = await catalog([
      { id: 'implementer', layer: 'workspace', kit: '@acme/kit' },
      { id: 'code-reviewer', layer: 'workspace', kit: '@acme/kit' },
      { id: 'releaser', layer: 'workspace', kit: '@acme/kit' },
      { id: 'reviewer', layer: 'workspace', kit: '@acme/kit' }
    ])

    await flushPromises()

    expect(wrapper.findAll('.kitman-resource-mark').map(mark => mark.text())).toEqual(['IM', 'CR', 'REL', 'REV'])
  })

  test('names a source every Agent shares once, not on each row', async () => {
    const wrapper = await catalog([
      { id: 'implementer', layer: 'workspace', kit: '@acme/kit' },
      { id: 'code-reviewer', layer: 'workspace', kit: '@acme/kit' }
    ])

    await flushPromises()

    expect(wrapper.findAll('.kitman-resource-kicker')).toHaveLength(0)
    expect(wrapper.text().match(/@acme\/kit/g)).toHaveLength(1)
  })

  test('names each row’s source when the Agents come from different places', async () => {
    const wrapper = await catalog([
      { id: 'implementer', layer: 'workspace', kit: '@acme/kit' },
      { id: 'code-reviewer', layer: 'team', kit: '@acme/team-kit' }
    ])

    await flushPromises()

    expect(wrapper.findAll('.kitman-resource-kicker').map(kicker => kicker.text())).toEqual([
      'workspace · kit @acme/kit',
      'team · kit @acme/team-kit'
    ])
  })

  test('opens an Agent with an in-app icon, not an external-link one', async () => {
    const wrapper = await catalog([{ id: 'implementer', layer: 'workspace', kit: '@acme/kit' }])

    await flushPromises()

    const open = wrapper.findAll('a').find(link => link.text().includes('Open Agent'))

    expect(open?.html()).toContain('arrow-right')
    expect(open?.html()).not.toContain('arrow-up-right')
  })
})
