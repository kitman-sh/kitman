import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import TeamTaskView from './TeamTaskView.vue'

const team = { id: 'team-1', key: 'KIT', name: 'Kitman' } as const

const mountOnTab = async (tab: 'active' | 'backlog' | 'all') => {
  const fetchFake = async () => Response.json({ error: { code: 'NotFound', message: 'Not here' } }, { status: 404 })

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(TeamTaskView, {
    // SAFETY: the view reads only the Team's id, key and name.
    props: { workspaceId: 'ws-1', team: team as never },
    route: tab === 'active' ? '/' : `/?tab=${tab}`,
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return wrapper
}

describe('a team Task list', () => {
  test.each(['active', 'backlog', 'all'] as const)("shows no filter pill for the %s tab's own states", async tab => {
    const wrapper = await mountOnTab(tab)

    expect(wrapper.find('[aria-label="Filters"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('State category')
  })
})
