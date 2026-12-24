import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { LoopDetail } from '@kitman/core'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { RouteLocationRaw } from 'vue-router'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import LoopPage from './LoopPage.vue'

const { shown, navigated } = vi.hoisted(() => ({
  shown: new Array<{ readonly statusCode?: number }>(),
  navigated: new Array<RouteLocationRaw>()
}))

mockNuxtImport('showError', () => (error: { readonly statusCode?: number }) => void shown.push(error))

mockNuxtImport('navigateTo', () => (to: RouteLocationRaw) => void navigated.push(to))

afterEach(() => {
  vi.unstubAllGlobals()
  shown.length = 0
  navigated.length = 0
})

describe('a Loop page', () => {
  test('shows the not-found page for a Loop no deployed Kit declares', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ id: 'missing', items: [] })))

    await mountSuspended(LoopPage, { props: { workspaceId: 'ws-1', teamId: 'team-1', loopId: 'missing' } })
    await flushPromises()

    expect(shown).toEqual([expect.objectContaining({ statusCode: 404 })])
    expect(navigated).toEqual([])
  })

  test('sends the former Agents path to Agents, keeping the Team, while no Loop is called agents', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ id: 'agents' })))

    await mountSuspended(LoopPage, {
      route: '/loops/agents?team=KIT',
      props: { workspaceId: 'ws-1', teamId: 'team-1', loopId: 'agents' }
    })
    await flushPromises()

    expect(navigated).toEqual([{ path: '/loops/-/agents', query: { team: 'KIT' } }])
    expect(shown).toEqual([])
  })

  test('shows no not-found page while the Loop cannot be read', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ message: 'unavailable' }, { status: 503 })))

    await mountSuspended(LoopPage, { props: { workspaceId: 'ws-1', teamId: 'team-1', loopId: 'unreadable' } })
    await flushPromises()

    expect(shown).toEqual([])
  })

  test('describes the Loop, says when it last ran, and names an Agent its role shares once', async () => {
    const detail = {
      id: 'build',
      resolved: {
        id: 'build',
        title: 'Build',
        version: '3.1.0',
        description: 'Implements a Task and opens a ChangeRequest.',
        layer: 'workspace',
        digest: 'digest-build',
        offers: [{ id: 'full-review', title: 'Build it with a full review', loop: 'pr-review' }],
        publishedAt: '2026-11-01T00:00:00.000Z',
        kit: '@acme/kit',
        agents: { implementer: 'implementer', 'code-review': 'code-reviewer' },
        input: [],
        inputSchema: {},
        output: {},
        capabilities: [],
        when: [],
        schedules: []
      }
    } satisfies LoopDetail

    vi.stubGlobal('fetch', () => Promise.resolve(Response.json(detail)))

    const lastRun = {
      run: {
        id: 'run-build',
        workspaceId: 'ws-1',
        loopId: 'build',
        resourceVersion: 1,
        status: 'succeeded',
        trigger: {
          event: 'manual.requested',
          eventId: 'event-1',
          occurredAt: '2026-11-28T09:00:00.000Z',
          metadata: {}
        },
        state: { stepStates: [], resultMetadata: {} },
        createdAt: '2026-11-28T09:00:00.000Z',
        startedAt: '2026-11-28T09:00:00.000Z',
        completedAt: '2026-11-28T09:30:00.000Z',
        updatedAt: '2026-11-28T09:30:00.000Z'
      },
      loop: { id: 'build', title: 'Build' },
      display: { state: 'succeeded', retried: false },
      miniGraph: [],
      steps: []
    }

    const registry = AtomRegistry.make({
      initialValues: [
        [
          kitmanRuntime.layer,
          kitmanRuntimeLayer(
            kitmanApiLayer('http://api.test', async input =>
              new URL(input instanceof Request ? input.url : String(input)).pathname.endsWith('/runs')
                ? Response.json({ items: [lastRun] })
                : Response.json({ error: { code: 'NotFound', message: 'Not here' } }, { status: 404 })
            )
          )
        ]
      ]
    })

    const wrapper = await mountSuspended(LoopPage, {
      props: { workspaceId: 'ws-1', teamId: '', loopId: 'build' },
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: registry }, stubs: { LoopsInputDefaults: true } }
    })

    await vi.waitFor(async () => {
      await flushPromises()
      expect(wrapper.find('header').text()).toContain('Last run')
    })

    const header = wrapper.find('header')

    expect(header.text()).toContain('Implements a Task and opens a ChangeRequest.')
    expect(header.find('time').attributes('datetime')).toBe('2026-11-28T09:00:00.000Z')

    const agents = wrapper.find('section[aria-labelledby="loop-agents"]')

    const offer = wrapper.find('section[aria-labelledby="loop-offers"] li')

    expect(offer.text().replace(/\s+/g, ' ')).toBe('Build it with a full review Starts Pr review')
    expect(offer.find('a').attributes('href')).toBe('/loops/pr-review')
    expect(wrapper.find('section[aria-labelledby="loop-typical-run"]').exists()).toBe(false)

    expect(agents.text()).not.toMatch(/implementer\s*implementer/)
    expect(agents.findAll('li').map(item => item.text().replace(/\s+/g, ' '))).toEqual([
      'implementer',
      'code-reviewer as code-review'
    ])
  })
})
