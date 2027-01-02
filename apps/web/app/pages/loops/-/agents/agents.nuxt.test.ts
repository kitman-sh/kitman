import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { ProgramAgentList } from '@kitman/core'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import TeamScopeSelect from '~/components/shell/TeamScopeSelect.vue'
import AgentsPage from './index.vue'

mockNuxtImport('useSelectedWorkspaceId', () => () => computed(() => 'ws-1'))

const team = (id: string, key: string, name: string, visibility: 'workspace' | 'private', isMember: boolean) => ({
  id,
  key,
  name,
  visibility,
  memberCount: 1,
  isMember,
  openTaskCount: 0
})

const workspaceAgents: ProgramAgentList = {
  items: [
    {
      id: 'implementer',
      layer: 'workspace',
      kit: '@acme/software',
      harness: 'claude',
      model: 'claude-sonnet-4',
      effort: 'high',
      fallbacks: [{ harness: 'codex', model: 'gpt-5', effort: 'medium' }],
      fieldLayers: { harness: 'workspace', model: 'workspace', effort: 'workspace', fallbacks: 'workspace' }
    }
  ]
}

const teamAgents: ProgramAgentList = {
  items: [
    {
      id: 'reviewer',
      layer: 'team',
      kit: '@acme/team-kit',
      harness: 'claude',
      model: 'claude-opus-4',
      effort: 'xhigh',
      fallbacks: [{ harness: 'pi' }],
      fieldLayers: { harness: 'workspace', model: 'team', effort: 'team', fallbacks: 'team' }
    }
  ]
}

afterEach(() => {
  vi.unstubAllGlobals()
  useNuxtApp().vueApp.runWithContext(() => useQueryClient().clear())
})

const mountAgents = async (
  route: string,
  teams: ReturnType<typeof team>[],
  onCatalog?: (url: URL) => ProgramAgentList
) => {
  const catalogCalls: URL[] = []

  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input), 'http://api.test')
    catalogCalls.push(url)

    return Response.json(onCatalog ? onCatalog(url) : url.searchParams.get('teamId') ? teamAgents : workspaceAgents)
  })

  const teamsFetch = async () => Response.json({ items: teams })

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', teamsFetch))]]
  })

  const wrapper = await mountSuspended(AgentsPage, {
    route,
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await vi.waitFor(async () => {
    await flushPromises()
    expect(wrapper.findAll('article.kitman-resource-row').length).toBeGreaterThan(0)
  })

  return { wrapper, catalogCalls }
}

describe('the Agents list page', () => {
  test('renders the Workspace Agents list with Kit, harness, model, effort, fallbacks, and layer', async () => {
    const { wrapper, catalogCalls } = await mountAgents('/loops/-/agents', [
      team('team-1', 'KIT', 'Kitman', 'workspace', true)
    ])

    expect(catalogCalls.at(-1)?.pathname).toBe('/v1/workspaces/ws-1/program-agents')
    expect(catalogCalls.at(-1)?.searchParams.get('teamId')).toBeNull()

    const row = wrapper.get('article.kitman-resource-row').text()

    expect(wrapper.text()).toContain('@acme/software')
    expect(row).toContain('implementer')
    expect(row).toContain('claude')
    expect(row).toContain('claude-sonnet-4')
    expect(row).toContain('high')
    expect(row).toContain('codex · gpt-5 · medium')
    expect(row).toContain('workspace')
  })

  test('renders the Team Agents list when a Team query is chosen', async () => {
    const { wrapper, catalogCalls } = await mountAgents('/loops/-/agents?team=KIT', [
      team('team-1', 'KIT', 'Kitman', 'workspace', true)
    ])

    expect(catalogCalls.at(-1)?.pathname).toBe('/v1/workspaces/ws-1/program-agents')
    expect(catalogCalls.at(-1)?.searchParams.get('teamId')).toBe('team-1')

    const row = wrapper.get('article.kitman-resource-row').text()

    expect(wrapper.text()).toContain('@acme/team-kit')
    expect(row).toContain('reviewer')
    expect(row).toContain('claude')
    expect(row).toContain('claude-opus-4')
    expect(row).toContain('xhigh')
    expect(row).toContain('pi')
    expect(row).toContain('workspace')
    expect(row).toContain('team')
  })

  test('prevents a Workspace member who is not in a private Team from picking or querying that Team', async () => {
    const { wrapper, catalogCalls } = await mountAgents('/loops/-/agents?team=PRV', [
      team('team-pub', 'PUB', 'Public Team', 'workspace', false),
      team('team-mine', 'MINE', 'My Private Team', 'private', true),
      team('team-secret', 'PRV', 'Secret Team', 'private', false)
    ])

    const select = wrapper.findComponent(TeamScopeSelect)
    const offeredTeams = select.props().teams

    expect(offeredTeams.map(entry => entry.key)).toEqual(['PUB', 'MINE'])
    expect(offeredTeams.map(entry => entry.key)).not.toContain('PRV')
    expect(select.props('teamKey')).toBeUndefined()
    expect(catalogCalls.every(url => url.searchParams.get('teamId') !== 'team-secret')).toBe(true)
    expect(catalogCalls.at(-1)?.searchParams.get('teamId')).toBeNull()
  })
})
