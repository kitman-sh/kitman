import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import { presetQuery } from '~/utils/task-query'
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

const mountEmpty = async (route: string) => {
  const fetchFake = async () => Response.json({ items: [] })

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(TeamTaskView, {
    // SAFETY: the view reads only the Team's id, key and name.
    props: { workspaceId: 'ws-1', team: team as never },
    route,
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return wrapper
}

const buttonsNamed = (wrapper: Awaited<ReturnType<typeof mountEmpty>>, label: string) =>
  wrapper.findAll('button').filter(button => button.text() === label)

describe('an empty team Task list', () => {
  test('offers to create a Task', async () => {
    const wrapper = await mountEmpty('/')

    expect(wrapper.text()).toContain('Nothing in progress or up next')
    expect(buttonsNamed(wrapper, 'New task')).toHaveLength(2)
  })

  test('offers to clear the filters that hide every Task', async () => {
    const narrowed = JSON.stringify({ ...presetQuery('active'), grouping: 'none' })
    const wrapper = await mountEmpty(`/?q=${encodeURIComponent(narrowed)}`)

    expect(wrapper.text()).toContain('No Tasks match')
    const [clear] = buttonsNamed(wrapper, 'Clear filters')

    await clear?.trigger('click')

    await vi.waitFor(() => expect(wrapper.text()).toContain('Nothing in progress or up next'))
  })

  test('keeps the board when it clears the filters', async () => {
    const narrowed = JSON.stringify({ ...presetQuery('active'), grouping: 'none', layout: 'board' })
    const wrapper = await mountEmpty(`/?q=${encodeURIComponent(narrowed)}`)
    const [clear] = buttonsNamed(wrapper, 'Clear filters')

    await clear?.trigger('click')

    await vi.waitFor(() => expect(wrapper.text()).not.toContain('No Tasks match'))
    expect(wrapper.text()).toContain('Drag a card to another lane')
  })
})

describe('a team Task list', () => {
  test.each(['active', 'backlog', 'all'] as const)("shows no filter pill for the %s tab's own states", async tab => {
    const wrapper = await mountOnTab(tab)

    expect(wrapper.find('[aria-label="Filters"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('State category')
  })
})
