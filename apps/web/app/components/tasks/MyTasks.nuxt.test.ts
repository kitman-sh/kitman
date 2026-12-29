import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import MyTasks from './MyTasks.vue'
// The pane imports this lazily, which can outlast vi.waitFor on a loaded machine.
import './TaskPage.vue'

const notFound = () => Response.json({ error: { code: 'NotFound', message: 'Not here' } }, { status: 404 })

const state = (id: string, name: string, category: string, position: number) => ({
  id,
  name,
  category,
  position,
  color: '#888888',
  agentPickup: false
})

const task = (key: string, taskState: ReturnType<typeof state>) => ({
  id: `id-${key}`,
  key,
  workspaceId: 'ws-1',
  team: { id: 'team-1', key: 'PLA', name: 'Platform' },
  number: 1,
  title: `Title of ${key}`,
  acceptanceCriteria: [],
  labels: [],
  type: { id: 'type-feature', name: 'Feature', color: '#5e6ad2' },
  state: taskState,
  priority: 'none',
  assigneeId: 'ada',
  creator: { type: 'human', id: 'ada' },
  origin: { kind: 'manual' },
  sortKey: 'a',
  createdAt: '2026-10-13T00:00:00.000Z',
  updatedAt: '2026-10-13T00:00:00.000Z',
  revision: 1
})

const workingRun = {
  run: {
    id: 'run-mine',
    workspaceId: 'ws-1',
    loopId: 'build',
    resourceVersion: 1,
    status: 'running',
    trigger: {
      event: 'manual.requested',
      eventId: 'event-run-mine',
      occurredAt: '2026-10-14T00:00:00.000Z',
      metadata: { requestedByUserId: 'ada' }
    },
    state: { stepStates: [], resultMetadata: {} },
    createdAt: '2026-10-14T00:00:00.000Z',
    updatedAt: '2026-10-14T00:00:00.000Z'
  },
  loop: { id: 'build', title: 'Build the thing' },
  display: { state: 'running', retried: false },
  miniGraph: [],
  steps: []
}

const mountAt = async (route: string, respond: (path: string) => Response = notFound, attachTo?: HTMLElement) => {
  const asked: string[] = []

  const fetchFake = async (input: RequestInfo | URL) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname

    asked.push(path)

    return respond(path)
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(MyTasks, {
    props: { workspaceId: 'ws-1', userId: 'ada' },
    route,
    attachTo,
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return { wrapper, asked }
}

const someWork = (path: string) => {
  if (path.endsWith('/my-tasks/assigned'))
    return Response.json({
      items: [
        task('PLA-1', state('done', 'Done', 'completed', 5)),
        task('PLA-2', state('doing', 'In Progress', 'started', 3))
      ]
    })

  if (path === '/v1/workspaces/ws-1/runs') return Response.json({ items: [workingRun] })

  return notFound()
}

const workWithOpenTask = (path: string) =>
  path.endsWith('/tasks/PLA-2')
    ? Response.json(task('PLA-2', state('doing', 'In Progress', 'started', 3)))
    : someWork(path)

afterEach(() => vi.restoreAllMocks())

const onWideScreen = () => {
  // SAFETY: useWideLayout reads only `matches` and listens for `change`, which this stand-in has.
  vi.spyOn(window, 'matchMedia').mockReturnValue(Object.assign(new EventTarget(), { matches: true }) as never)
}

describe('My work', () => {
  test('keeps the open Task pane, with what is typed in it, across a switch of tab', async () => {
    onWideScreen()

    const { wrapper } = await mountAt('/?task=PLA-2', workWithOpenTask)

    const comment = () => wrapper.find('aside[aria-label="Task"] textarea[aria-label="Comment"]')

    await vi.waitFor(() => expect(comment().exists()).toBe(true))

    const typedInto = comment().element

    await comment().setValue('Half a thought')

    for (const name of ['Runs', 'Created', 'Assigned']) {
      await wrapper
        .findAll('[role="tab"]')
        .find(tab => tab.text().startsWith(name))
        ?.trigger('keydown', { key: 'Enter' })
      await vi.waitFor(() => expect(wrapper.find('[role="tab"][aria-selected="true"]').text()).toContain(name))
      expect(comment().element).toBe(typedInto)
      expect(comment().element).toHaveProperty('value', 'Half a thought')
    }
  })

  test('gives focus back to the open tab when the closed Task has no row on it', async () => {
    onWideScreen()

    const { wrapper } = await mountAt('/?list=runs&task=PLA-2', workWithOpenTask, document.body)

    await wrapper.get('button[aria-label="Close the Task pane"]').trigger('click')
    await vi.waitFor(() => expect(wrapper.find('aside[aria-label="Task"]').exists()).toBe(false))

    expect(document.activeElement?.textContent).toContain('Runs')
    expect(document.activeElement?.getAttribute('aria-selected')).toBe('true')

    wrapper.unmount()
  })

  test('keeps Runs on their own tab, out of the Assigned Task list', async () => {
    const { wrapper } = await mountAt('/')

    expect(wrapper.findAll('[role="tab"]').map(tab => tab.text())).toEqual([
      'Assigned',
      'Created',
      'Subscribed',
      'Runs'
    ])
    expect(wrapper.text()).toContain('Tasks could not be read')
    expect(wrapper.text()).not.toContain('Your Runs could not be read')
  })

  test('shows your Runs on the Runs tab, without the Task list', async () => {
    const { wrapper } = await mountAt('/?list=runs')

    expect(wrapper.text()).toContain('Your Runs could not be read')
    expect(wrapper.text()).not.toContain('Tasks could not be read')
  })

  test('lists assigned work under way first and Done last, closed, with no Runs among the Tasks', async () => {
    const { wrapper } = await mountAt('/', someWork)

    const panel = wrapper.get('[role="tabpanel"][data-state="active"]')

    expect(panel.findAll('h2').map(heading => heading.text())).toEqual(['In Progress1', 'Done1'])
    expect(panel.get('details').attributes('open')).toBeUndefined()
    expect(panel.get('details').text()).toContain('PLA-1')
    expect(panel.text()).not.toContain('Build the thing')
    expect(wrapper.find('[role="tab"][aria-selected="true"]').text()).toBe('Assigned')
  })

  test('shows its own empty state on Subscribed when no Task is subscribed to, and no Runs', async () => {
    const { wrapper } = await mountAt('/?list=subscribed', path =>
      path.endsWith('/my-tasks/subscribed') ? Response.json({ items: [] }) : someWork(path)
    )

    const panel = wrapper.get('[role="tabpanel"][data-state="active"]')

    expect(panel.text()).toContain('You follow no Tasks')
    expect(panel.text()).toContain('Tasks you follow show here grouped by state, open work first.')
    expect(panel.text()).not.toContain('Your Tasks show here grouped by state')
    expect(panel.text()).not.toContain('Build the thing')
    expect(panel.find('table').exists()).toBe(false)
  })

  test('reads only Runs on the Runs tab, and counts them on it', async () => {
    const { wrapper, asked } = await mountAt('/?list=runs', someWork)

    const panel = wrapper.get('[role="tabpanel"][data-state="active"]')

    expect(panel.text()).toContain('Build the thing')
    expect(panel.find('.kitman-runs-frame > table').exists()).toBe(true)
    expect(panel.text()).not.toContain('PLA-2')
    expect(asked.some(path => path.includes('/my-tasks/'))).toBe(false)
    expect(wrapper.findAll('[role="tab"]').at(-1)?.text()).toBe('Runs1')
  })
})
