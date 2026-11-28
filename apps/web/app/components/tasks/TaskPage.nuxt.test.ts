import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import ErrorPage from '~/error.vue'
import TaskPage from './TaskPage.vue'

const { shown } = vi.hoisted(() => ({
  shown: new Array<{ readonly statusCode?: number; readonly statusMessage?: string; readonly message?: string }>()
}))

mockNuxtImport('showError', () => (error: (typeof shown)[number]) => void shown.push(error))

afterEach(() => {
  shown.length = 0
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

describe('a Task page', () => {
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
