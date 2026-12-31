import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { GlobalSearchPage, SimilarInput, SimilarResult } from '@kitman/core'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import GlobalSearchDialog from './GlobalSearchDialog.vue'

mockNuxtImport('useSelectedWorkspaceId', () => () => ref('ws-1'))

mockNuxtImport('useAuthSessionQuery', () => () => ({
  data: ref({
    actorType: 'human',
    actorId: 'actor-1',
    userId: 'user-1',
    credentialType: 'human_session',
    workspaceId: 'ws-1',
    workspaceRole: 'member'
  }),
  isPending: ref(false),
  isError: ref(false)
}))

mockNuxtImport('useToast', () => () => ({ add: vi.fn<() => void>() }))

mockNuxtImport('useAppAddress', () => () => ({ url: (path: string) => `http://app.test${path}` }))

const teams = [{ id: 'team-1', key: 'PLA', name: 'Platform' }]

const settle = async () => {
  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 220))
  await flushPromises()
}

type CapturedCall = {
  readonly path: string
  readonly search: string
  readonly body?: SimilarInput | undefined
}

const mountPalette = async (
  responder: (call: CapturedCall) => Response | Promise<Response>,
  props: { readonly scopeTeamId?: string } = {}
) => {
  const calls: CapturedCall[] = []

  const fetchFake: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init)
    const url = new URL(request.url)

    // SAFETY: the palette sends `SimilarInput` JSON on POST requests to `/similar`.
    const body = request.method === 'POST' ? (JSON.parse(await request.text()) as SimilarInput) : undefined

    const call: CapturedCall = { path: url.pathname, search: url.search, body }

    calls.push(call)

    return responder(call)
  }

  vi.stubGlobal('fetch', fetchFake)

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(GlobalSearchDialog, {
    props: {
      setupGuidance: null,
      workspaceLabel: 'Acme',
      searchTeamId: 'team-1',
      searchTeamKey: 'PLA',
      teams,
      views: [],
      create: vi.fn<() => void>(),
      ...props
    },
    global: {
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      provide: { [registryKey as symbol]: registry }
    }
  })

  await flushPromises()

  return { wrapper, calls }
}

const groupOf = (wrapper: Awaited<ReturnType<typeof mountPalette>>['wrapper'], labelPrefix: string) =>
  wrapper.findAll('[role="group"]').find(group => group.find('.kitman-palette-group').text().startsWith(labelPrefix))

const globalSearchPage = (query: string, items: GlobalSearchPage['items'], nextCursor?: string): GlobalSearchPage => ({
  scope: { workspaceId: 'ws-1', teamId: 'team-1' },
  query,
  items,
  pageInfo: nextCursor === undefined ? { limit: 24, hasNextPage: false } : { limit: 24, hasNextPage: true, nextCursor },
  completeness: nextCursor === undefined ? 'complete' : 'partial'
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('GlobalSearchDialog Related work', () => {
  test('shows a Task returned by both Global Search and similar() once, in navigation, and renders hybrid Related work without lexical notice', async () => {
    const sharedTask = {
      id: 'task-1',
      kind: 'task' as const,
      title: 'Retry webhook deliveries',
      subtitle: 'PLA-142 / In progress',
      to: '/work/tasks/PLA-142',
      task: { key: 'PLA-142', state: { name: 'In progress', category: 'started' as const, color: '#2563eb' } }
    }

    const { wrapper, calls } = await mountPalette(
      call => {
        if (call.path.endsWith('/global-search')) {
          return Response.json(globalSearchPage('webhook', [sharedTask]))
        }

        if (call.path.endsWith('/similar')) {
          const result: SimilarResult = {
            items: [
              {
                kind: 'task',
                id: 'task-1',
                title: 'Retry webhook deliveries',
                owner: { kind: 'team', teamId: 'team-1' },
                link: '/work/tasks/PLA-142',
                matchedBy: 'both',
                rank: 1
              },
              {
                kind: 'memory',
                id: 'mem-1',
                title: 'Verify webhook HMAC before retrying',
                owner: { kind: 'workspace' },
                link: '/knowledge?tab=memory#memory-mem-1',
                matchedBy: 'vector',
                rank: 2
              },
              {
                kind: 'decision',
                id: 'dec-1',
                title: 'Use exponential backoff for webhooks',
                owner: { kind: 'team', teamId: 'team-1' },
                link: '/knowledge?tab=decisions#decision-dec-1',
                matchedBy: 'both',
                rank: 3
              }
            ],
            mode: 'hybrid',
            pageInfo: { limit: 24, hasNextPage: false }
          }

          return Response.json(result)
        }

        return Response.json({ items: [] })
      },
      { scopeTeamId: 'team-1' }
    )

    await wrapper.get('#global-search-input').setValue('webhook')
    await settle()

    const similarCalls = calls.filter(call => call.path === '/v1/workspaces/ws-1/similar')

    expect(similarCalls).toHaveLength(1)
    expect(similarCalls[0]?.body).toEqual({
      scope: { teamId: 'team-1' },
      to: { text: 'webhook' },
      kinds: ['task', 'memory', 'decision'],
      limit: 24,
      callSite: 'search'
    })

    const tasksGroup = groupOf(wrapper, 'Tasks')
    const relatedGroup = groupOf(wrapper, 'Related work')

    expect(tasksGroup?.text()).toContain('PLA-142')
    expect(tasksGroup?.text()).toContain('Retry webhook deliveries')
    expect(relatedGroup).toBeDefined()
    expect(relatedGroup?.find('.kitman-palette-group').text()).toBe('Related work')
    expect(relatedGroup?.text()).not.toContain('Found by words only')
    expect(relatedGroup?.text()).not.toContain('Retry webhook deliveries')
    expect(relatedGroup?.text()).toContain('Verify webhook HMAC before retrying')
    expect(relatedGroup?.text()).toContain('Memory · Workspace')
    expect(relatedGroup?.text()).toContain('Use exponential backoff for webhooks')
    expect(relatedGroup?.text()).toContain('Decision · Platform')

    const matchingOptions = wrapper
      .findAll('[role="option"]')
      .filter(option => option.text().includes('Retry webhook deliveries'))

    expect(matchingOptions).toHaveLength(1)
  })

  test('pages Related work with similar() cursor without re-fetching or altering navigation results', async () => {
    const { wrapper, calls } = await mountPalette(call => {
      if (call.path.endsWith('/global-search')) {
        return Response.json(
          globalSearchPage(
            'retry',
            [
              {
                id: 'task-nav-1',
                kind: 'task',
                title: 'Navigation task result',
                subtitle: 'PLA-10 / Open',
                to: '/work/tasks/PLA-10',
                task: { key: 'PLA-10', state: { name: 'Open', category: 'unstarted', color: '' } }
              }
            ],
            'gs-cursor-1'
          )
        )
      }

      if (call.path.endsWith('/similar')) {
        if (call.body?.cursor === 'sim-cursor-1') {
          const second: SimilarResult = {
            items: [
              {
                kind: 'decision',
                id: 'dec-2',
                title: 'Second page decision',
                owner: { kind: 'workspace' },
                link: '/knowledge?tab=decisions#decision-dec-2',
                matchedBy: 'vector',
                rank: 2
              }
            ],
            mode: 'hybrid',
            pageInfo: { limit: 24, hasNextPage: false }
          }

          return Response.json(second)
        }

        const first: SimilarResult = {
          items: [
            {
              kind: 'memory',
              id: 'mem-1',
              title: 'First page memory',
              owner: { kind: 'workspace' },
              link: '/knowledge?tab=memory#memory-mem-1',
              matchedBy: 'vector',
              rank: 1
            }
          ],
          mode: 'hybrid',
          pageInfo: { limit: 24, hasNextPage: true, nextCursor: 'sim-cursor-1' }
        }

        return Response.json(first)
      }

      return Response.json({ items: [] })
    })

    await wrapper.get('#global-search-input').setValue('retry')
    await settle()

    const globalCallsBefore = calls.filter(call => call.path.endsWith('/global-search')).length
    const loadMore = wrapper.findAll('button').find(button => button.text().includes('Load more related work'))

    expect(globalCallsBefore).toBe(1)
    expect(loadMore).toBeDefined()
    expect(groupOf(wrapper, 'Tasks')?.text()).toContain('Navigation task result')
    expect(groupOf(wrapper, 'Related work')?.text()).toContain('First page memory')

    await loadMore?.trigger('click')
    await flushPromises()

    const globalCallsAfter = calls.filter(call => call.path.endsWith('/global-search'))
    const similarCallsAfter = calls.filter(call => call.path.endsWith('/similar'))

    expect(globalCallsAfter).toHaveLength(1)
    expect(similarCallsAfter).toHaveLength(2)
    expect(similarCallsAfter[0]?.body?.scope).toBe('workspace')
    expect(similarCallsAfter[1]?.body?.cursor).toBe('sim-cursor-1')
    expect(groupOf(wrapper, 'Tasks')?.text()).toContain('Navigation task result')
    expect(groupOf(wrapper, 'Related work')?.text()).toContain('First page memory')
    expect(groupOf(wrapper, 'Related work')?.text()).toContain('Second page decision')
  })

  test('labels Related work as Found by words only when mode is lexical_only and skips similar() when query has no words', async () => {
    const { wrapper, calls } = await mountPalette(call => {
      if (call.path.endsWith('/global-search')) {
        return Response.json(globalSearchPage(new URLSearchParams(call.search).get('query') ?? '', []))
      }

      if (call.path.endsWith('/similar')) {
        const result: SimilarResult = {
          items: [
            {
              kind: 'memory',
              id: 'mem-lex',
              title: 'Retry policy notes',
              owner: { kind: 'team', teamId: 'team-1' },
              link: '/knowledge?tab=memory#memory-mem-lex',
              matchedBy: 'lexical',
              rank: 1
            }
          ],
          mode: 'lexical_only',
          lexicalReason: 'no_embedder',
          pageInfo: { limit: 24, hasNextPage: false }
        }

        return Response.json(result)
      }

      return Response.json({ items: [] })
    })

    await wrapper.get('#global-search-input').setValue('---')
    await settle()

    expect(calls.filter(call => call.path.endsWith('/similar'))).toHaveLength(0)

    await wrapper.get('#global-search-input').setValue('PLA-142')
    await settle()

    expect(calls.filter(call => call.path.endsWith('/similar'))).toHaveLength(0)

    await wrapper.get('#global-search-input').setValue('  kit-883 ')
    await settle()

    expect(calls.filter(call => call.path.endsWith('/similar'))).toHaveLength(0)

    await wrapper.get('#global-search-input').setValue('KIT-883 retry policy')
    await settle()

    expect(calls.filter(call => call.path.endsWith('/similar'))).toHaveLength(1)

    const relatedGroup = groupOf(wrapper, 'Related work')

    expect(relatedGroup).toBeDefined()
    expect(relatedGroup?.text()).toContain('Found by words only')
    expect(relatedGroup?.text()).toContain('Retry policy notes')
    expect(relatedGroup?.text()).toContain('Memory · Platform')
  })

  test('ignores stale continuation responses after an A -> B -> A query flip', async () => {
    let resolveStalePage2: ((response: Response) => void) | undefined

    const { wrapper, calls } = await mountPalette(call => {
      if (call.path.endsWith('/global-search')) {
        return Response.json(globalSearchPage(new URLSearchParams(call.search).get('query') ?? '', []))
      }

      if (call.path.endsWith('/similar')) {
        if (call.body?.cursor === 'cursor-alpha-1') {
          return new Promise<Response>(resolve => {
            resolveStalePage2 = resolve
          })
        }

        const text = call.body && 'text' in call.body.to ? call.body.to.text : ''

        if (text === 'alpha') {
          const result: SimilarResult = {
            items: [
              {
                kind: 'memory',
                id: 'mem-alpha-1',
                title: 'Alpha page 1 memory',
                owner: { kind: 'workspace' },
                link: '/knowledge?tab=memory#memory-mem-alpha-1',
                matchedBy: 'vector',
                rank: 1
              }
            ],
            mode: 'hybrid',
            pageInfo: { limit: 24, hasNextPage: true, nextCursor: 'cursor-alpha-1' }
          }

          return Response.json(result)
        }

        return Response.json({
          items: [
            {
              kind: 'memory',
              id: 'mem-beta-1',
              title: 'Beta page 1 memory',
              owner: { kind: 'workspace' },
              link: '/knowledge?tab=memory#memory-mem-beta-1',
              matchedBy: 'vector',
              rank: 1
            }
          ],
          mode: 'hybrid',
          pageInfo: { limit: 24, hasNextPage: false }
        } satisfies SimilarResult)
      }

      return Response.json({ items: [] })
    })

    const input = wrapper.get('#global-search-input')

    await input.setValue('alpha')
    await settle()

    const loadMore = wrapper.findAll('button').find(button => button.text().includes('Load more related work'))

    expect(loadMore).toBeDefined()
    await loadMore?.trigger('click')
    await flushPromises()
    expect(resolveStalePage2).toBeDefined()

    // Flip A -> B -> A while page 2 of A is still in flight.
    await input.setValue('beta')
    await settle()
    await input.setValue('alpha')
    await settle()

    resolveStalePage2?.(
      Response.json({
        items: [
          {
            kind: 'decision',
            id: 'dec-stale',
            title: 'Stale alpha page 2 decision',
            owner: { kind: 'workspace' },
            link: '/knowledge?tab=decisions#decision-dec-stale',
            matchedBy: 'vector',
            rank: 2
          }
        ],
        mode: 'hybrid',
        pageInfo: { limit: 24, hasNextPage: false }
      } satisfies SimilarResult)
    )
    await flushPromises()

    const relatedGroup = groupOf(wrapper, 'Related work')

    expect(relatedGroup?.text()).toContain('Alpha page 1 memory')
    expect(relatedGroup?.text()).not.toContain('Stale alpha page 2 decision')
    expect(calls.filter(call => call.path.endsWith('/similar') && call.body?.cursor === 'cursor-alpha-1')).toHaveLength(
      1
    )
  })
})
