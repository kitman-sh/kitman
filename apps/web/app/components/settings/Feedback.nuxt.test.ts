import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import Feedback from './Feedback.vue'

enableAutoUnmount(afterEach)

const bug = {
  id: 'fb-1',
  kind: 'bug',
  payload: { kind: 'bug', text: 'Sync hangs', kitmanVersion: '0.12.3', hosting: 'cloud' },
  status: 'resolved',
  resolution: 'Sync no longer hangs after login',
  fixReleaseTag: '0.12.4',
  createdAt: '2026-12-06T10:00:00.000Z'
}

const othersIdea = { id: 'fb-2', kind: 'idea', status: 'in_progress', createdAt: '2026-12-05T10:00:00.000Z' }

const olderBug = { id: 'fb-3', kind: 'bug', status: 'received', createdAt: '2026-12-01T10:00:00.000Z' }

const mountFeedback = async (respond: (url: URL) => Response | Promise<Response>) => {
  const routes: string[] = []

  const fetchFake = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    routes.push(`${init?.method ?? 'GET'} ${url.pathname}${url.search}`)

    return respond(url)
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(Feedback, {
    props: { workspaceId: 'ws-1' },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return { wrapper, routes }
}

describe('Settings › Kitman Feedback sent', () => {
  test("shows each Feedback's status, when it was sent and its id, the published resolution, and more pages on request", async () => {
    const { wrapper, routes } = await mountFeedback(url =>
      url.searchParams.get('cursor') === 'page-2'
        ? Response.json({ items: [olderBug] })
        : Response.json({ items: [bug, othersIdea], nextCursor: 'page-2' })
    )

    expect(routes).toEqual(['GET /v1/workspaces/ws-1/feedback'])

    const sent = wrapper.get('[data-testid="feedback-fb-1"]').text()

    expect(sent).toContain('Resolved')
    expect(sent).toContain('Sync hangs')
    expect(sent).toContain('2026-12-06')
    expect(sent).toContain('fb-1')
    expect(sent).toContain('Sync no longer hangs after login')
    expect(sent).toContain('0.12.4')

    const others = wrapper.get('[data-testid="feedback-fb-2"]').text()

    expect(others).toContain('In progress')
    expect(others).toContain('Sent by someone else in this Workspace')
    expect(others).not.toContain('Resolution')

    await wrapper.get('button').trigger('click')
    await flushPromises()

    expect(routes).toEqual(['GET /v1/workspaces/ws-1/feedback', 'GET /v1/workspaces/ws-1/feedback?cursor=page-2'])
    expect(wrapper.get('[data-testid="feedback-fb-3"]').text()).toContain('Received')
    expect(wrapper.find('button').exists()).toBe(false)
  })

  test("drops a page still being read for the Workspace it switched from, and continues the new Workspace's list", async () => {
    let releaseOldPage = () => {}

    const oldPage = new Promise<void>(resolve => {
      releaseOldPage = resolve
    })

    const { wrapper, routes } = await mountFeedback(async url => {
      if (url.pathname === '/v1/workspaces/ws-1/feedback')
        return url.searchParams.has('cursor')
          ? oldPage.then(() => Response.json({ items: [olderBug], nextCursor: 'ws-1-page-3' }))
          : Response.json({ items: [bug], nextCursor: 'ws-1-page-2' })

      return url.searchParams.has('cursor')
        ? Response.json({ items: [{ ...olderBug, id: 'fb-5' }] })
        : Response.json({ items: [{ ...othersIdea, id: 'fb-4' }], nextCursor: 'ws-2-page-2' })
    })

    await wrapper.get('button').trigger('click')
    await flushPromises()
    await wrapper.setProps({ workspaceId: 'ws-2' })
    await flushPromises()

    releaseOldPage()
    await flushPromises()

    expect(wrapper.find('[data-testid="feedback-fb-1"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="feedback-fb-3"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="feedback-fb-4"]').exists()).toBe(true)

    await wrapper.get('button').trigger('click')
    await flushPromises()

    expect(routes).toEqual([
      'GET /v1/workspaces/ws-1/feedback',
      'GET /v1/workspaces/ws-1/feedback?cursor=ws-1-page-2',
      'GET /v1/workspaces/ws-2/feedback',
      'GET /v1/workspaces/ws-2/feedback?cursor=ws-2-page-2'
    ])
    expect(wrapper.find('[data-testid="feedback-fb-3"]').exists()).toBe(false)
    expect(wrapper.get('[data-testid="feedback-fb-5"]').text()).toContain('Received')
    expect(wrapper.find('button').exists()).toBe(false)
  })

  test('says a failed read failed and reads again on request, instead of loading forever', async () => {
    let fail = true

    const { wrapper, routes } = await mountFeedback(() =>
      fail
        ? Response.json({ error: { code: 'forbidden', message: 'Workspace membership required' } }, { status: 403 })
        : Response.json({ items: [] })
    )

    const alert = wrapper.get('[role="alert"]').text()

    expect(alert).toContain('Kitman Feedback could not be read')
    expect(alert).toContain('Workspace membership required')
    expect(wrapper.find('[role="status"]').exists()).toBe(false)

    fail = false
    await wrapper.get('[role="alert"] button').trigger('click')
    await flushPromises()

    expect(routes).toHaveLength(2)
    expect(wrapper.text()).toContain('This Workspace has sent no Kitman Feedback.')
  })
})
