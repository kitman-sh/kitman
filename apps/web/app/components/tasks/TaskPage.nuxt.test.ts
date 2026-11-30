import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import ErrorPage from '~/error.vue'
import { taskAtom } from '~/utils/task-atoms'
import TaskPage from './TaskPage.vue'

const { shown, toasts } = vi.hoisted(() => ({
  shown: new Array<{ readonly statusCode?: number; readonly statusMessage?: string; readonly message?: string }>(),
  toasts: new Array<{ readonly title?: string }>()
}))

mockNuxtImport('showError', () => (error: (typeof shown)[number]) => void shown.push(error))

mockNuxtImport('useToast', () => () => ({ add: (toast: (typeof toasts)[number]) => void toasts.push(toast) }))

mockNuxtImport('useSelectedWorkspaceId', () => () => ref('ws-1'))

mockNuxtImport('useWorkspaceDirectoryQuery', () => () => ({ data: ref([{ id: 'ws-1', name: 'Acme' }]) }))

mockNuxtImport('useAuthSessionQuery', () => () => ({
  data: ref({ id: 'user-1', name: 'Ada', email: 'ada@example.test', workspaceRole: 'admin' }),
  isPending: ref(false),
  isError: ref(false)
}))

afterEach(() => {
  shown.length = 0
  toasts.length = 0
})

const mountUnknownTask = async (props: { inPane?: boolean } = {}, details: { readonly deleted?: boolean } = {}) => {
  const fetchFake = async () =>
    Response.json(
      { error: { code: 'TaskNotFound', message: 'No such Task', details: { taskId: 'KIT-9999', ...details } } },
      { status: 404 }
    )

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(TaskPage, {
    props: { workspaceId: 'ws-1', routeKey: 'KIT-9999', ...props },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return wrapper
}

const taskWithCriteria = {
  id: 'task-1',
  key: 'PLA-1',
  workspaceId: 'ws-1',
  team: { id: 'team-1', key: 'PLA', name: 'Platform' },
  number: 1,
  title: 'Ship it',
  acceptanceCriteria: ['First', 'Second'],
  state: { id: 's2', name: 'Backlog', category: 'backlog', position: 1, color: '#94a3b8', agentPickup: false },
  priority: 'none',
  creator: { type: 'human', id: 'user-1' },
  origin: { kind: 'manual' },
  labels: [],
  type: { id: 'type-feature', name: 'Feature', color: '#5e6ad2', outcome: 'feature', defaultLoop: 'build' },
  sortKey: '0000000001',
  createdAt: '2026-11-14T14:00:00.000Z',
  updatedAt: '2026-11-14T14:00:00.000Z',
  revision: 4
}

const slowRemoval = () => {
  let stored = taskWithCriteria
  let land = () => {}

  const patched = new Array<string>()
  const other = { ...taskWithCriteria, id: 'task-2', key: 'PLA-2', number: 2, title: 'Other', acceptanceCriteria: [] }

  const fetchFake = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)

    if (init?.method !== 'PATCH')
      return Response.json(
        url.pathname.endsWith('/tasks/PLA-1')
          ? stored
          : url.pathname.endsWith('/tasks/PLA-2')
            ? other
            : { items: [], files: [] }
      )

    patched.push(url.pathname.split('/').at(-1) ?? '')

    const edit: { readonly title?: string; readonly acceptanceCriteria?: string[] } = JSON.parse(
      await new Response(init.body).text()
    )

    if (edit.acceptanceCriteria !== undefined) await new Promise<void>(resolve => (land = resolve))

    stored = { ...stored, ...edit, revision: stored.revision + 1 }

    return Response.json(stored)
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  // SAFETY: an InjectionKey is the symbol Vue provides the value under.
  return { land: () => land(), patched, stored: () => stored, provide: { [registryKey as symbol]: registry } }
}

const settle = async () => {
  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 50))
  await flushPromises()
}

describe('a Task page', () => {
  test('says a criterion was removed only once its own write lands, not another one', async () => {
    const api = slowRemoval()

    const wrapper = await mountSuspended(TaskPage, {
      props: { workspaceId: 'ws-1', routeKey: 'PLA-1' },
      global: { provide: api.provide }
    })

    await settle()
    await wrapper.get('[aria-label="Remove criterion 1"]').trigger('click')
    await settle()

    const title = wrapper.get('#task-title')

    await title.setValue('Ship it soon')
    await title.trigger('blur')
    await settle()

    expect(toasts).toEqual([])

    api.land()
    await settle()

    expect(toasts.map(toast => toast.title)).toEqual(['Criterion removed'])
  })

  test('writes a change still waiting to the Task it was made on once the page shows another', async () => {
    const api = slowRemoval()

    const wrapper = await mountSuspended(TaskPage, {
      props: { workspaceId: 'ws-1', routeKey: 'PLA-1' },
      global: { provide: api.provide }
    })

    await settle()
    await wrapper.get('[aria-label="Remove criterion 1"]').trigger('click')
    await settle()

    const title = wrapper.get('#task-title')

    await title.setValue('Ship it soon')
    await title.trigger('blur')
    await wrapper.setProps({ routeKey: 'PLA-2' })
    await settle()

    api.land()
    await settle()

    expect(api.patched).toEqual(['task-1', 'task-1'])
    expect(api.stored().title).toBe('Ship it soon')
  })

  test('writes a waiting criterion removal from the Task as it is live, once the page shows another', async () => {
    let stored = taskWithCriteria
    let land = () => {}

    const sent = new Array<readonly string[] | undefined>()
    const other = { ...taskWithCriteria, id: 'task-2', key: 'PLA-2', number: 2, title: 'Other', acceptanceCriteria: [] }

    const fetchFake = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input)

      if (init?.method !== 'PATCH')
        return Response.json(
          url.pathname.endsWith('/tasks/PLA-1') || url.pathname.endsWith('/tasks/task-1')
            ? stored
            : url.pathname.endsWith('/tasks/PLA-2')
              ? other
              : { items: [], files: [] }
        )

      const edit: { readonly title?: string; readonly acceptanceCriteria?: string[] } = JSON.parse(
        await new Response(init.body).text()
      )

      sent.push(edit.acceptanceCriteria)
      stored = { ...stored, ...edit, revision: stored.revision + 1 }

      const answer = stored

      if (edit.title !== undefined) await new Promise<void>(resolve => (land = resolve))

      return Response.json(answer)
    }

    const registry = AtomRegistry.make({
      initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
    })

    const wrapper = await mountSuspended(TaskPage, {
      props: { workspaceId: 'ws-1', routeKey: 'PLA-1' },
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: registry } }
    })

    await settle()

    const title = wrapper.get('#task-title')

    await title.setValue('Ship it soon')
    await title.trigger('blur')
    await settle()
    await wrapper.get('[aria-label="Remove criterion 1"]').trigger('click')
    await wrapper.setProps({ routeKey: 'PLA-2' })
    await settle()

    stored = { ...stored, acceptanceCriteria: [...stored.acceptanceCriteria, 'Third'], revision: stored.revision + 1 }
    registry.refresh(taskAtom('ws-1')('PLA-1'))
    await settle()

    land()
    await settle()

    expect(sent).toEqual([undefined, ['Second', 'Third']])
    expect(stored.acceptanceCriteria).toEqual(['Second', 'Third'])
  })

  test('shows a change at once while an earlier write is still going, and saves the latest one chosen', async () => {
    const api = slowRemoval()

    const wrapper = await mountSuspended(TaskPage, {
      props: { workspaceId: 'ws-1', routeKey: 'PLA-1' },
      global: { provide: api.provide }
    })

    await settle()
    await wrapper.get('[aria-label="Remove criterion 1"]').trigger('click')
    await settle()

    const title = wrapper.get<HTMLTextAreaElement>('#task-title')

    await title.setValue('Ship it soon')
    await title.trigger('blur')
    await settle()

    expect(title.element.value).toBe('Ship it soon')

    await title.setValue('Ship it')
    await title.trigger('blur')
    api.land()
    await settle()

    expect(api.patched).toEqual(['task-1', 'task-1', 'task-1'])
    expect(api.stored().title).toBe('Ship it')
  })

  test('shows the not-found page for a Task key that names no Task', async () => {
    await mountUnknownTask()

    expect(shown).toEqual([expect.objectContaining({ statusCode: 404 })])
  })

  test('keeps an unknown Task inside the pane it was opened in', async () => {
    const wrapper = await mountUnknownTask({ inPane: true })

    expect(shown).toEqual([])
    expect(wrapper.text()).toContain('No Task with this key')
  })

  test('says no Task has a key that never existed, not that it was deleted', async () => {
    const wrapper = await mountUnknownTask({ inPane: true })

    expect(wrapper.text()).toContain('No Task with this key')
    expect(wrapper.text()).not.toContain('deleted')
  })

  test('says a Task the API reports deleted is gone', async () => {
    const wrapper = await mountUnknownTask({ inPane: true }, { deleted: true })

    expect(wrapper.text()).toContain('This Task is gone')
    expect(wrapper.text()).toContain('It was deleted')
  })

  test.each([
    [{}, 'No Task with this key', 'No Task has the key KIT-9999'],
    [{ deleted: true }, 'This Task is gone', 'It was deleted']
  ])('gives the not-found page the same words as a pane, for %o', async (details, title, description) => {
    await mountUnknownTask({}, details)

    expect(shown).toEqual([expect.objectContaining({ statusCode: 404, statusMessage: title })])

    const page = await mountSuspended(ErrorPage, {
      props: { error: createError({ statusCode: 404, statusMessage: title, message: shown[0]?.message }) }
    })

    expect(page.text()).toContain(title)
    expect(page.text()).toContain(description)
  })
})
