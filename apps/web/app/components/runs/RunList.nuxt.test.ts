import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { RunListItem } from '@kitman/core'
import { shownRunStatus } from '@kitman/core/run-status.test-support'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { forgetUnheld } from '~~/test/forget-unheld'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import RunList from './RunList.vue'

const live = { refresh: () => {} }

mockNuxtImport('useRunScopeLive', () => (input: { readonly refresh: () => void }) => {
  live.refresh = input.refresh
})

const run = (id: string): RunListItem => ({
  run: {
    id,
    workspaceId: 'ws-1',
    loopId: 'build',
    resourceVersion: 1,
    status: 'running',
    trigger: {
      event: 'manual.requested',
      eventId: `event-${id}`,
      occurredAt: '2026-11-28T09:00:00.000Z',
      metadata: {}
    },
    state: { stepStates: [], resultMetadata: {} },
    createdAt: '2026-11-28T09:00:00.000Z',
    updatedAt: '2026-11-28T09:00:00.000Z'
  },
  loop: { id: 'build', title: 'Build' },
  task: { id: `task-${id}`, key: id, title: '' },
  display: { state: 'running', retried: false },
  projectedStatus: shownRunStatus('running'),
  miniGraph: [],
  steps: []
})

/** The list, whose API has `newest` on its first page, which it sends once `ready`, and one older Run on its second. */
const mountRuns = async (newest: () => readonly RunListItem[], ready = async () => {}) => {
  const api = async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input))

    if (!url.pathname.endsWith('/runs')) return Response.json({ items: [] })

    if (url.searchParams.has('cursor')) return Response.json({ items: [run('oldest')] })
    const items = newest()
    await ready()

    return Response.json({ items, next: 'older' })
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', api))]]
  })

  const wrapper = await mountSuspended(RunList, {
    props: { workspaceId: 'ws-1' },
    route: '/runs',
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return wrapper
}

enableAutoUnmount(afterEach)

const listed = (wrapper: Awaited<ReturnType<typeof mountRuns>>) =>
  wrapper.findAll('[data-run-link]').map(link => link.text())

describe('the list of Runs', () => {
  test('follows a live change after a garbage collection, with the pages it had loaded', async () => {
    let newest = [run('first')]
    const wrapper = await mountRuns(() => newest)

    await wrapper
      .findAll('button')
      .find(button => button.text() === 'Load more')
      ?.trigger('click')

    await vi.waitFor(() => expect(listed(wrapper)).toEqual(['first', 'oldest']))

    await forgetUnheld()
    newest = [run('second'), run('first')]
    live.refresh()

    await vi.waitFor(() => expect(listed(wrapper)).toEqual(['second', 'first', 'oldest']))
  })

  test('shows a Run that started while changes keep coming faster than the list is read', async () => {
    const answerSlowly = () => new Promise<void>(resolve => setTimeout(resolve, 50))
    let newest = [run('first')]
    const wrapper = await mountRuns(() => newest, answerSlowly)

    await vi.waitFor(() => expect(listed(wrapper)).toEqual(['first']))

    const changes = setInterval(() => live.refresh(), 10)
    newest = [run('second'), run('first')]

    await vi.waitFor(() => expect(listed(wrapper)).toEqual(['second', 'first'])).finally(() => clearInterval(changes))
  })
})
