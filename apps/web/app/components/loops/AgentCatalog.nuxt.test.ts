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

  test('shows effort, fallbacks, and fieldLayers on each Agent row', async () => {
    const wrapper = await catalog([
      {
        id: 'reviewer',
        layer: 'team',
        kit: '@acme/kit',
        harness: 'claude',
        model: 'claude-sonnet-4',
        effort: 'high',
        fallbacks: [{ harness: 'codex', model: 'gpt-5', effort: 'medium' }, { harness: 'pi' }],
        fieldLayers: {
          harness: 'workspace',
          model: 'team',
          effort: 'team',
          fallbacks: 'workspace'
        }
      }
    ])

    await flushPromises()

    const facts = wrapper.get('.kitman-resource-facts').text()

    expect(facts).toContain('claude')
    expect(facts).toContain('claude-sonnet-4')
    expect(facts).toContain('high')
    expect(facts).toContain('codex · gpt-5 · medium, pi')
    expect(facts).toContain('workspace')
    expect(facts).toContain('team')
  })

  test('shows a Retry action when loading fails', async () => {
    let calls = 0

    vi.stubGlobal('fetch', async () => {
      calls += 1

      if (calls === 1) return Response.json({ error: { message: 'boom' } }, { status: 500 })

      return Response.json({
        items: [{ id: 'reviewer', layer: 'workspace', kit: '@acme/kit' }]
      } satisfies ProgramAgentList)
    })

    const wrapper = await mountSuspended(AgentCatalog, { props: { workspaceId: `ws-${++workspace}`, teamId: '' } })

    await flushPromises()

    const retry = wrapper.findAll('button').find(button => button.text().includes('Retry'))

    expect(retry).toBeDefined()
    await retry?.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('reviewer')
  })
})
