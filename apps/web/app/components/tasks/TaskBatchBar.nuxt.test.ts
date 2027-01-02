import { shownTaskStatus } from '@kitman/core/task-status.test-support'
import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import TaskBatchBar from './TaskBatchBar.vue'

const task: TeamTask = {
  id: 'task-1',
  key: 'KIT-1',
  workspaceId: 'ws-1',
  team: { id: 'team-1', key: 'KIT', name: 'Kitman' },
  number: 1,
  title: 'Add the page',
  acceptanceCriteria: [],
  type: { id: 'type-1', name: 'Feature', color: '#000000' },
  state: { id: 'todo', name: 'Todo', category: 'unstarted', color: '#000000', position: 0, agentPickup: false },
  projectedStatus: shownTaskStatus({ name: 'Todo', category: 'unstarted' }),
  priority: 'none',
  creator: { type: 'agent', id: 'run:1' },
  origin: { kind: 'manual' },
  labels: [],
  sortKey: 'a',
  createdAt: '2026-11-20T00:00:00.000Z',
  updatedAt: '2026-11-20T00:00:00.000Z',
  revision: 1
}

const mountWith = async (tasks: readonly TeamTask[]) => {
  const fetchFake = async () => Response.json({ error: { code: 'NotFound', message: 'Not here' } }, { status: 404 })

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(TaskBatchBar, {
    props: { workspaceId: 'ws-1', teamId: 'team-1', tasks },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return wrapper
}

const countOf = (text: string, count: number) => text.match(new RegExp(`(?<!\\d)${count}(?!\\d)`, 'g'))?.length ?? 0

describe('the bulk action bar', () => {
  test('names how many Tasks are selected once, and labels each action without it', async () => {
    const wrapper = await mountWith([task])
    const bar = wrapper.find('[aria-label="Selected Tasks"]')
    const actions = bar.findAll('button').map(button => button.text().trim())

    expect(countOf(bar.text(), 1)).toBe(1)
    expect(actions.filter(label => /\bTasks?\b/.test(label))).toEqual([])
  })
})
