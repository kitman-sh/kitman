import { shownTaskStatus } from '@kitman/core/task-status.test-support'
import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, expect, test, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import TaskPage from '~/components/tasks/TaskPage.vue'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'

mockNuxtImport('useSelectedWorkspaceId', () => () => ref('ws-1'))

mockNuxtImport('useAuthSessionQuery', () => () => ({
  data: ref({ actorType: 'human', userId: 'user-1', name: 'Ada', workspaceRole: 'admin' }),
  isPending: ref(false),
  isError: ref(false)
}))

const at = '2026-11-14T14:00:00.000Z'

const backlog = {
  id: 's2',
  name: 'Backlog',
  category: 'backlog' as const,
  position: 1,
  color: '#94a3b8',
  agentPickup: false
}

const task: TeamTask = {
  id: 'task-1',
  key: 'PLA-1',
  workspaceId: 'ws-1',
  team: { id: 'team-1', key: 'PLA', name: 'Platform' },
  number: 1,
  title: 'Ship it',
  acceptanceCriteria: [],
  state: backlog,
  projectedStatus: shownTaskStatus(backlog),
  priority: 'none',
  creator: { type: 'human', id: 'user-1' },
  origin: { kind: 'manual' },
  labels: [],
  type: { id: 'type-feature', name: 'Feature', color: '#5e6ad2', outcome: 'feature', defaultLoop: 'build' },
  sortKey: '0000000001',
  createdAt: at,
  updatedAt: at,
  revision: 1
}

const answers = (path: string) => {
  if (path.endsWith('/tasks/PLA-1')) return task

  if (path.endsWith('/teams/team-1'))
    return { id: 'team-1', key: 'PLA', name: 'Platform', states: [backlog], defaultStateId: 's2' }

  return { items: [], files: [] }
}

/** A wide Task page: the main column, then the Properties panel, under a bar whose right end holds the Loop menu's chevron. */
const mainColumn = new DOMRect(0, 64, 680, 900)

const properties = new DOMRect(708, 64, 280, 600)

const chevron = new DOMRect(956, 16, 32, 32)

const layout = [
  ['.kitman-task-body', mainColumn],
  ['.kitman-task-side', properties],
  ['[aria-label="Start another Loop"]', chevron]
] as const

const menuSize = { width: 320, height: 320 }

const placed = (element: Element) => layout.find(([selector]) => element.matches(selector))?.[1]

afterEach(() => vi.restoreAllMocks())

const overlaps = (a: DOMRect, b: DOMRect) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom

test('the open Start another Loop menu stays over the main column, clear of the Properties panel', async () => {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return placed(this) ?? new DOMRect(0, 0, 0, 0)
  })
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.matches('[data-reka-popper-content-wrapper]') ? menuSize.width : 0
  })
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.matches('[data-reka-popper-content-wrapper]') ? menuSize.height : 0
  })
  vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(1024)
  vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(1000)

  const fetchFake = async (input: RequestInfo | URL) =>
    Response.json(answers(new URL(input instanceof Request ? input.url : input).pathname))

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(
    defineComponent({ render: () => h(TaskPage, { workspaceId: 'ws-1', routeKey: 'PLA-1' }) }),
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    { attachTo: document.body, global: { provide: { [registryKey as symbol]: registry } } }
  )

  await vi.waitFor(() => expect(wrapper.find('[aria-label="Start another Loop"]').exists()).toBe(true))
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r' }))
  await flushPromises()

  const menu = await vi.waitFor(() => {
    const element = document.querySelector<HTMLElement>('[data-reka-popper-content-wrapper]')
    const at = element?.style.transform.match(/translate\((-?[\d.]+)px, (-?[\d.]+)px\)/)

    if (!at) throw new Error('The menu is not placed yet')

    return new DOMRect(Number(at[1]), Number(at[2]), menuSize.width, menuSize.height)
  })

  expect(overlaps(menu, properties)).toBe(false)
  expect(menu.right).toBe(mainColumn.right)
  expect(menu.top).toBeGreaterThan(chevron.bottom)
  expect(document.querySelector('[data-reka-popper-content-wrapper] > [data-slot="content"]')?.className).toContain(
    'w-[min(20rem,calc(100vw-2rem))]'
  )

  wrapper.unmount()
})
