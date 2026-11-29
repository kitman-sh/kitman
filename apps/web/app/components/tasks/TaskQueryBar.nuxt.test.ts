import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import { presetQuery, type TaskCondition, type TaskQuery } from '~/utils/task-query'
import TaskQueryBar from './TaskQueryBar.vue'

const tabConditions = presetQuery('active').filter.conditions

const high: TaskCondition = { field: 'priority', op: 'in', value: ['high'] }

const mine: TaskCondition = { field: 'assignee', op: 'in', value: ['me'] }

const mountBar = async (conditions: readonly TaskCondition[]) => {
  const fetchFake = async () => Response.json({ error: { code: 'NotFound', message: 'Not here' } }, { status: 404 })

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const published: TaskQuery[] = []

  const wrapper = await mountSuspended(TaskQueryBar, {
    props: {
      workspaceId: 'ws-1',
      teamId: 'team-1',
      tabConditions,
      query: { ...presetQuery('active'), filter: { match: 'all', conditions } },
      'onUpdate:query': (query: TaskQuery) => published.push(query)
    },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return { wrapper, published }
}

describe("a tab's filter bar", () => {
  test("keeps the tab's own condition when a chip is removed", async () => {
    const { wrapper, published } = await mountBar([...tabConditions, high, mine])

    await wrapper.find('[aria-label="Remove Priority filter"]').trigger('click')

    expect(published.at(-1)?.filter).toEqual({ match: 'all', conditions: [...tabConditions, mine] })
  })

  test("offers no Match any while the tab's own condition applies", async () => {
    const { wrapper } = await mountBar([...tabConditions, high, mine])

    expect(wrapper.findAll('[aria-label="Filters"] li')).toHaveLength(2)
    expect(wrapper.find('[aria-label="Match"]').exists()).toBe(false)
  })

  test("shows a chip the person added that equals the tab's own condition", async () => {
    const { wrapper } = await mountBar([...tabConditions, ...tabConditions])

    expect(wrapper.findAll('[aria-label="Filters"] li')).toHaveLength(1)
    expect(wrapper.find('[aria-label="Filters"]').text()).toContain('State category')
  })
})
