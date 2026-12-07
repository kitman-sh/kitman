import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { decodeJsonStringSync } from '@kitman/core/json'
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

const noDrafts = () => Response.json({ items: [] })

const mountFeedback = async (
  respond: (url: URL) => Response | Promise<Response>,
  drafts: (
    route: string,
    body: ReturnType<typeof decodeJsonStringSync> | undefined
  ) => Response | Promise<Response> = noDrafts
) => {
  const routes: string[] = []

  const fetchFake = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const route = `${init?.method ?? 'GET'} ${url.pathname}${url.search}`

    if (url.pathname.includes('/feedback/drafts') || init?.method === 'POST')
      return drafts(route, init?.body == null ? undefined : decodeJsonStringSync(init.body))

    routes.push(route)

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

describe('Settings › Kitman Feedback › idea drafts', () => {
  const draft = {
    id: 'draft-1',
    kind: 'idea',
    text: 'Let a Loop pin its Kit version',
    runId: 'run-7',
    createdAt: '2026-12-07T09:00:00.000Z'
  }

  const payload = { kind: 'idea', text: 'Let a Loop pin its Kit to 0.62.0', kitmanVersion: '0.12.3', hosting: 'cloud' }

  test("shows an agent's draft, and sends it edited and previewed as the person's own Feedback", async () => {
    const asked: { route: string; body: ReturnType<typeof decodeJsonStringSync> | undefined }[] = []
    let sent = false

    const { wrapper } = await mountFeedback(
      () => Response.json({ items: [] }),
      (route, body) => {
        asked.push({ route, body })

        if (route.endsWith('/feedback/preview')) return Response.json({ payload, previewToken: 'tok' })

        if (route.startsWith('POST') && route.endsWith('/feedback')) {
          sent = true

          return Response.json({ id: 'fb-9', kind: 'idea', status: 'received' })
        }

        return Response.json({ items: sent ? [] : [draft] })
      }
    )

    const shown = wrapper.get('[data-testid="draft-draft-1"]')

    expect(shown.text()).toContain('Let a Loop pin its Kit version')
    expect(shown.text()).toContain('run-7')

    const button = (label: string) => {
      const found = wrapper.findAll('button').find(candidate => candidate.text() === label)

      if (found === undefined) throw new Error(`no ${label} button`)

      return found
    }

    await button('Edit and send as mine').trigger('click')
    expect(wrapper.find('[role="radiogroup"]').exists()).toBe(false)

    const text = wrapper.get('textarea[aria-label="Feedback text"]')

    // SAFETY: the selector matched a textarea.
    expect((text.element as HTMLTextAreaElement).value).toBe('Let a Loop pin its Kit version')
    await text.setValue('Let a Loop pin its Kit to 0.62.0')
    await button('Preview').trigger('click')
    await flushPromises()

    expect(wrapper.get('[data-testid="feedback-preview"]').text()).toContain('Let a Loop pin its Kit to 0.62.0')

    await button('Send to Kitman').trigger('click')
    await flushPromises()

    expect(asked.filter(request => request.route.startsWith('POST'))).toEqual([
      {
        route: 'POST /v1/workspaces/ws-1/feedback/preview',
        body: { kind: 'idea', text: 'Let a Loop pin its Kit to 0.62.0', draftId: 'draft-1' }
      },
      { route: 'POST /v1/workspaces/ws-1/feedback', body: { previewToken: 'tok' } }
    ])
    expect(wrapper.find('[data-testid="draft-draft-1"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('No agent has drafted an idea for you to send.')
  })

  test('discards a draft without sending anything', async () => {
    const asked: string[] = []
    let discarded = false

    const { wrapper } = await mountFeedback(
      () => Response.json({ items: [] }),
      route => {
        asked.push(route)

        if (route.startsWith('DELETE')) {
          discarded = true

          return Response.json({ discarded: true })
        }

        return Response.json({ items: discarded ? [] : [draft] })
      }
    )

    await wrapper
      .findAll('button')
      .find(candidate => candidate.text() === 'Discard')
      ?.trigger('click')
    await flushPromises()

    expect(asked).toContain('DELETE /v1/workspaces/ws-1/feedback/drafts/draft-1')
    expect(asked.some(route => route.startsWith('POST'))).toBe(false)
    expect(wrapper.find('[data-testid="draft-draft-1"]').exists()).toBe(false)
  })

  test('pages drafts on request, and clears a discard failure when the Workspace changes', async () => {
    const older = { ...draft, id: 'draft-0', text: 'Show Run costs' }

    const { wrapper } = await mountFeedback(
      () => Response.json({ items: [] }),
      route => {
        if (route.startsWith('DELETE')) return Response.json({ message: 'Discard failed' }, { status: 500 })

        if (route.includes('cursor=drafts-2')) return Response.json({ items: [older] })

        return route.includes('/ws-1/')
          ? Response.json({ items: [draft], nextCursor: 'drafts-2' })
          : Response.json({ items: [] })
      }
    )

    const button = (label: string) => wrapper.findAll('button').find(candidate => candidate.text() === label)

    await button('Show more drafts')?.trigger('click')
    await flushPromises()

    expect(wrapper.find('[data-testid="draft-draft-0"]').exists()).toBe(true)
    expect(button('Show more drafts')).toBeUndefined()

    await button('Discard')?.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('The draft could not be discarded')

    await wrapper.setProps({ workspaceId: 'ws-2' })
    await flushPromises()

    expect(wrapper.text()).not.toContain('The draft could not be discarded')
    expect(wrapper.text()).toContain('No agent has drafted an idea for you to send.')
  })
})
