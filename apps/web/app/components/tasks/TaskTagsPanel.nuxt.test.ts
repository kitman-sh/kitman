import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { shownTaskStatus } from '@kitman/core/task-status.test-support'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import type { TaskClassifierTagsResponse } from '@kitman/core'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import TaskTagsPanel from './TaskTagsPanel.vue'

const { toasts } = vi.hoisted(() => ({
  toasts: new Array<{ readonly title?: string }>()
}))

mockNuxtImport('useToast', () => () => ({ add: (toast: (typeof toasts)[number]) => void toasts.push(toast) }))

afterEach(() => {
  toasts.length = 0
})

const task: TeamTask = {
  id: 'task-1',
  key: 'PLA-1',
  workspaceId: 'ws-1',
  team: { id: 'team-1', key: 'PLA', name: 'Platform' },
  number: 1,
  title: 'Ship it',
  acceptanceCriteria: [],
  state: { id: 's1', name: 'Todo', category: 'unstarted', position: 1, color: '#94a3b8', agentPickup: false },
  projectedStatus: shownTaskStatus({ name: 'Todo', category: 'unstarted' }),
  priority: 'none',
  creator: { type: 'human', id: 'user-1' },
  origin: { kind: 'manual' },
  labels: [],
  type: { id: 'type-feature', name: 'Feature', color: '#5e6ad2', outcome: 'feature', defaultLoop: 'build' },
  sortKey: '0000000001',
  createdAt: '2026-11-14T14:00:00.000Z',
  updatedAt: '2026-11-14T14:00:00.000Z',
  revision: 1
}

const buildTagsResponse = (canCorrect: boolean): TaskClassifierTagsResponse => ({
  workspaceId: 'ws-1',
  taskId: 'task-1',
  teamId: 'team-1',
  canCorrect,
  items: [
    {
      classifier: {
        id: 'clf-area',
        owner: { workspaceId: 'ws-1' },
        name: 'area',
        description: 'Engineering area',
        cardinality: 'one',
        tags: [
          { name: 'frontend', description: 'Web UI' },
          { name: 'backend', description: 'API and DB' },
          { name: 'design', description: 'Design' }
        ],
        stages: [
          { kind: 'human' },
          { kind: 'static', entries: [] },
          { kind: 'model', mode: 'live', inputs: ['task.title'] }
        ],
        revision: 2
      },
      stage: 'static',
      tags: ['backend'],
      reasons: [],
      human: { source: 'none', tags: 'unknown', outdated: false, reasons: [] },
      model: {
        runId: 'run-12345678',
        classifierRevision: 1,
        headSha: 'abcdef1234567890',
        runHeadSha: '1111111122222222',
        excerpt: 'none',
        mode: 'live',
        status: 'unknown',
        unknownReason: 'unsure',
        tentativeTags: ['design'],
        at: '2027-01-01T00:00:00.000Z',
        stale: true
      },
      tentativeTags: ['design'],
      neighbours: [
        {
          taskId: 'task-9',
          title: 'Previous auth cleanup',
          link: '/work/tasks/PLA-9',
          tags: ['backend'],
          rank: 1
        }
      ]
    }
  ]
})

const mountPanel = async (canCorrect: boolean) => {
  const posted = new Array<unknown>()

  const fetchFake = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)

    if (url.pathname.endsWith('/tasks/task-1/tags') && init?.method === 'POST') {
      const body = JSON.parse(await new Response(init.body).text())
      posted.push(body)

      return Response.json({
        taskId: 'task-1',
        classifierId: 'clf-area',
        classifierName: body.classifier,
        classifierRevision: 2,
        revision: 1,
        tags: body.tags,
        by: 'user-1',
        at: '2027-01-01T00:00:00.000Z'
      })
    }

    return Response.json(buildTagsResponse(canCorrect))
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(TaskTagsPanel, {
    props: { workspaceId: 'ws-1', task },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 20))
  await flushPromises()

  return { wrapper, posted }
}

describe('TaskTagsPanel (KIT-830)', () => {
  test('renders deciding stage, stale and tentative marks, and sends a correction for an editor', async () => {
    const { wrapper, posted } = await mountPanel(true)

    expect(wrapper.find('[data-stage-badge]').text()).toBe('static')
    expect(wrapper.find('[data-stale-badge]').text()).toBe('stale')
    expect(wrapper.find('[data-tentative-badge]').text()).toContain('design')
    expect(wrapper.find('[data-neighbours="area"]').text()).toContain('Previous auth cleanup')
    expect(wrapper.find('[data-neighbours="area"]').text()).toContain('backend')
    expect(wrapper.find('[data-neighbours="area"] a').attributes('href')).toBe('/work/tasks/PLA-9')

    await wrapper.find('[data-correct-button="area"]').trigger('click')
    await wrapper.find('[data-tag-option="design"]').trigger('click')
    await wrapper.find('[data-save-correction="area"]').trigger('click')
    await flushPromises()
    await new Promise(resolve => setTimeout(resolve, 20))
    await flushPromises()

    expect(posted).toEqual([{ classifier: 'area', tags: ['design'] }])
  })

  test('hides the correction control for a reader who cannot edit the Task', async () => {
    const { wrapper } = await mountPanel(false)

    expect(wrapper.find('[data-stage-badge]').text()).toBe('static')
    expect(wrapper.find('[data-correct-button="area"]').exists()).toBe(false)
    expect(wrapper.find('[data-correction-editor="area"]').exists()).toBe(false)
  })

  test('resets open edit state when task.id changes', async () => {
    const { wrapper } = await mountPanel(true)

    await wrapper.find('[data-correct-button="area"]').trigger('click')
    await wrapper.find('[data-tag-option="design"]').trigger('click')
    expect(wrapper.find('[data-correction-editor="area"]').exists()).toBe(true)

    await wrapper.setProps({ task: { ...task, id: 'task-2', key: 'PLA-2', number: 2 } })
    await flushPromises()
    await new Promise(resolve => setTimeout(resolve, 20))
    await flushPromises()

    expect(wrapper.find('[data-correction-editor="area"]').exists()).toBe(false)
  })
})
