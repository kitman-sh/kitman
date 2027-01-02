import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { SimilarInput, SimilarResult } from '@kitman/core'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import KnowledgeDecisions from '~/components/knowledge/KnowledgeDecisions.vue'
import KnowledgeMemory from '~/components/knowledge/KnowledgeMemory.vue'
import TaskPage from '~/components/tasks/TaskPage.vue'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'

mockNuxtImport('useSelectedWorkspaceId', () => () => ref('ws-1'))

mockNuxtImport('useWorkspaceDirectoryQuery', () => () => ({ data: ref([{ id: 'ws-1', name: 'Acme' }]) }))

mockNuxtImport('useAuthSessionQuery', () => () => ({
  data: ref({ id: 'user-1', name: 'Ada', email: 'ada@example.test', workspaceRole: 'admin' }),
  isPending: ref(false),
  isError: ref(false)
}))

mockNuxtImport('useToast', () => () => ({ add: () => {} }))

mockNuxtImport('showError', () => () => {})

const teams = [{ id: 'team-1', key: 'PLA', name: 'Platform' }]

const task = {
  id: 'task-1',
  key: 'PLA-1',
  workspaceId: 'ws-1',
  team: { id: 'team-1', key: 'PLA', name: 'Platform' },
  number: 1,
  title: 'Ship webhook retries',
  acceptanceCriteria: [],
  state: { id: 's2', name: 'Backlog', category: 'backlog', position: 1, color: '#94a3b8', agentPickup: false },
  priority: 'none',
  creator: { type: 'human', id: 'user-1' },
  origin: { kind: 'manual' },
  labels: [],
  type: { id: 'type-feature', name: 'Feature', color: '#5e6ad2', outcome: 'feature', defaultLoop: 'build' },
  sortKey: '0000000001',
  createdAt: '2026-11-14T14:00:00.000Z',
  updatedAt: '2026-11-14T14:00:00.000Z',
  revision: 4
}

const memory = {
  id: 'mem-1',
  workspaceId: 'ws-1',
  scopeType: 'team',
  scopeId: 'team-1',
  content: 'Verify webhook HMAC signatures before retrying.',
  status: 'accepted',
  confidence: 'medium',
  createdByActorType: 'human',
  createdByActorId: 'user-1',
  createdAt: '2026-11-01T12:00:00.000Z',
  updatedAt: '2026-11-01T12:00:00.000Z'
}

const decision = {
  id: 'dec-1',
  workspaceId: 'ws-1',
  scopeType: 'workspace',
  scopeId: 'ws-1',
  title: 'Use exponential backoff for webhooks',
  decision: 'Back off exponentially up to 5 retries.',
  rationale: 'Protects downstream receivers during outages.',
  alternativesJson: [],
  consequencesJson: [],
  status: 'active',
  createdAt: '2026-11-01T12:00:00.000Z',
  updatedAt: '2026-11-01T12:00:00.000Z'
}

const hybridSimilar: SimilarResult = {
  items: [
    {
      kind: 'memory',
      id: 'mem-2',
      title: 'Check idempotency keys on retries',
      owner: { kind: 'workspace' },
      link: '/knowledge?tab=memory#memory-mem-2',
      matchedBy: 'vector',
      rank: 1
    },
    {
      kind: 'task',
      id: 'task-2',
      title: 'Add dead-letter queue alerts',
      owner: { kind: 'team', teamId: 'team-1' },
      link: '/work/tasks/PLA-2',
      matchedBy: 'both',
      rank: 2
    }
  ],
  mode: 'hybrid',
  pageInfo: { limit: 24, hasNextPage: false }
}

const lexicalSimilar: SimilarResult = {
  items: [
    {
      kind: 'decision',
      id: 'dec-2',
      title: 'Log webhook retry attempts',
      owner: { kind: 'team', teamId: 'team-1' },
      link: '/knowledge?tab=decisions#decision-dec-2',
      matchedBy: 'lexical',
      rank: 1
    }
  ],
  mode: 'lexical_only',
  lexicalReason: 'no_embedder',
  pageInfo: { limit: 24, hasNextPage: false }
}

const makeRegistry = (similarResult: SimilarResult) => {
  const similarRequests: SimilarInput[] = []

  const fetchFake = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init)
    const path = new URL(request.url).pathname

    if (request.method === 'POST' && path === '/v1/workspaces/ws-1/similar') {
      // SAFETY: the mocked POST body in this test is serialized from `SimilarInput`.
      similarRequests.push(JSON.parse(await request.text()) as SimilarInput)

      return Response.json(similarResult)
    }

    if (path.endsWith('/tasks/PLA-1')) return Response.json(task)

    if (path.endsWith('/teams')) return Response.json({ items: teams })

    if (path.endsWith('/memories')) {
      const status = new URL(request.url).searchParams.get('status')

      return Response.json({ items: status === 'proposed' ? [] : [memory] })
    }

    if (path.endsWith('/decisions')) return Response.json({ items: [decision] })

    return Response.json({ items: [], files: [] })
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  // SAFETY: an InjectionKey is the symbol Vue provides the value under.
  return { provide: { [registryKey as symbol]: registry }, similarRequests }
}

describe('Related section on Task, Memory, and Decision pages', () => {
  test('Task page renders Related links with kind, title, and owner for hybrid results', async () => {
    const { provide, similarRequests } = makeRegistry(hybridSimilar)

    const wrapper = await mountSuspended(TaskPage, {
      props: { workspaceId: 'ws-1', routeKey: 'PLA-1' },
      global: { provide }
    })

    await flushPromises()

    expect(similarRequests).toEqual([
      {
        scope: 'workspace',
        to: { kind: 'task', id: 'task-1' },
        kinds: ['task', 'memory', 'decision'],
        callSite: 'related'
      }
    ])

    const section = wrapper.get('section[aria-labelledby="related-task-task-1"]')

    expect(section.text()).toContain('Related')
    expect(section.text()).not.toContain('Found by words only')

    const links = section.findAll('a')

    expect(links.map(link => link.attributes('href'))).toEqual([
      '/knowledge?tab=memory#memory-mem-2',
      '/work/tasks/PLA-2'
    ])
    expect(links[0]?.text()).toContain('Memory')
    expect(links[0]?.text()).toContain('Check idempotency keys on retries')
    expect(links[0]?.text()).toContain('Workspace')
    expect(links[1]?.text()).toContain('Task')
    expect(links[1]?.text()).toContain('Add dead-letter queue alerts')
    expect(links[1]?.text()).toContain('Platform')
  })

  test('Memory page opens and renders Related links with Found by words only for lexical_only results', async () => {
    const { provide, similarRequests } = makeRegistry(lexicalSimilar)

    const wrapper = await mountSuspended(KnowledgeMemory, {
      props: { workspaceId: 'ws-1' },
      route: '/knowledge?tab=memory#memory-mem-1',
      global: { provide }
    })

    await flushPromises()

    expect(similarRequests).toEqual([
      {
        scope: 'workspace',
        to: { kind: 'memory', id: 'mem-1' },
        kinds: ['task', 'memory', 'decision'],
        callSite: 'related'
      }
    ])

    const row = wrapper.get('#memory-mem-1')
    const section = row.get('section[aria-labelledby="related-memory-mem-1"]')

    expect(section.text()).toContain('Found by words only')
    expect(section.text()).toContain('Decision')
    expect(section.text()).toContain('Log webhook retry attempts')
    expect(section.text()).toContain('Platform')
    expect(section.find('a').attributes('href')).toBe('/knowledge?tab=decisions#decision-dec-2')
  })

  test('Decision page opens and renders Related links with Found by words only for lexical_only results', async () => {
    const { provide, similarRequests } = makeRegistry(lexicalSimilar)

    const wrapper = await mountSuspended(KnowledgeDecisions, {
      props: { workspaceId: 'ws-1' },
      route: '/knowledge?tab=decisions#decision-dec-1',
      global: { provide }
    })

    await flushPromises()

    expect(similarRequests).toEqual([
      {
        scope: 'workspace',
        to: { kind: 'decision', id: 'dec-1' },
        kinds: ['task', 'memory', 'decision'],
        callSite: 'related'
      }
    ])

    const row = wrapper.get('#decision-dec-1')
    const section = row.get('section[aria-labelledby="related-decision-dec-1"]')

    expect(section.text()).toContain('Found by words only')
    expect(section.text()).toContain('Decision')
    expect(section.text()).toContain('Log webhook retry attempts')
    expect(section.text()).toContain('Platform')
    expect(section.find('a').attributes('href')).toBe('/knowledge?tab=decisions#decision-dec-2')
  })

  test('drops unsafe external links and tolerates malformed route hashes', async () => {
    const { provide } = makeRegistry({
      items: [
        {
          kind: 'memory',
          id: 'mem-safe',
          title: 'Safe internal link',
          owner: { kind: 'workspace' },
          link: '/knowledge?tab=memory#memory-mem-safe',
          matchedBy: 'vector',
          rank: 1
        },
        {
          kind: 'memory',
          id: 'mem-evil',
          title: 'Unsafe external link',
          owner: { kind: 'workspace' },
          link: 'https://evil.test/phish',
          matchedBy: 'vector',
          rank: 2
        }
      ],
      mode: 'hybrid',
      pageInfo: { limit: 24, hasNextPage: false }
    })

    const memoryWrapper = await mountSuspended(KnowledgeMemory, {
      props: { workspaceId: 'ws-1' },
      route: '/knowledge?tab=memory#memory-%E0%A4%A',
      global: { provide }
    })

    await flushPromises()
    expect(memoryWrapper.find('#memory-mem-1').exists()).toBe(true)

    const taskWrapper = await mountSuspended(TaskPage, {
      props: { workspaceId: 'ws-1', routeKey: 'PLA-1' },
      global: { provide }
    })

    await flushPromises()
    const links = taskWrapper.get('section[aria-labelledby="related-task-task-1"]').findAll('a')

    expect(links.map(link => link.attributes('href'))).toEqual(['/knowledge?tab=memory#memory-mem-safe'])
  })
})
