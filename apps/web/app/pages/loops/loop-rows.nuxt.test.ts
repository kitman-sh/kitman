import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { ProgramLoopList } from '@kitman/core'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import LoopsPage from './index.vue'

mockNuxtImport('useSelectedWorkspaceId', () => () => computed(() => 'ws-rows'))

const live = { refresh: () => {} }

mockNuxtImport('useRunScopeLive', () => (input: { readonly refresh: () => void }) => {
  live.refresh = input.refresh
})

mockNuxtImport('useRouteTeam', () => () => ({
  teams: computed(() => []),
  team: computed(() => undefined),
  teamId: computed(() => ''),
  pending: computed(() => false),
  choose: () => undefined
}))

const loop = (id: string, title: string, description?: string): ProgramLoopList['items'][number] => ({
  id,
  title,
  version: '1.0.0',
  ...(description === undefined ? undefined : { description }),
  layer: 'workspace',
  digest: `digest-${id}`,
  offers: [],
  publishedAt: '2026-11-01T00:00:00.000Z',
  kit: '@acme/kit'
})

const lastRun = (loopId: string, at: string) => ({ loopId, runId: `run-${loopId}`, createdAt: at, startedAt: at })

afterEach(() => vi.unstubAllGlobals())

describe('a Loop row', () => {
  test('describes the Loop in one line and says when it last ran', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({
        items: [loop('build', 'Build', 'Implements a Task and opens a ChangeRequest.'), loop('tidy', 'Tidy')]
      } satisfies ProgramLoopList)
    )

    const asked: string[] = []
    let latest = [lastRun('build', '2026-11-28T09:00:00.000Z')]

    const runs = async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      asked.push(`${url.pathname}?${url.searchParams.toString()}`)

      return Response.json({ items: latest })
    }

    const registry = AtomRegistry.make({
      initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', runs))]]
    })

    const wrapper = await mountSuspended(LoopsPage, {
      route: '/loops',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: registry } }
    })

    await vi.waitFor(async () => {
      await flushPromises()
      expect(wrapper.findAll('li.kitman-resource-row time')).toHaveLength(1)
    })

    const [build, tidy] = wrapper.findAll('li.kitman-resource-row')

    expect(build?.text()).toContain('Implements a Task and opens a ChangeRequest.')
    expect(build?.text()).toContain('Last run')
    expect(build?.find('time').attributes('datetime')).toBe('2026-11-28T09:00:00.000Z')
    expect(tidy?.text()).toContain('Not run yet')
    expect(asked).toEqual(['/v1/workspaces/ws-rows/loop-runs?loops=build%2Ctidy'])

    latest = [...latest, lastRun('tidy', '2026-11-29T10:00:00.000Z')]
    live.refresh()
    await flushPromises()
    expect(asked).toHaveLength(2)

    await vi.waitFor(async () => {
      await flushPromises()
      expect(wrapper.findAll('li.kitman-resource-row time')).toHaveLength(2)
    })
  })
})
