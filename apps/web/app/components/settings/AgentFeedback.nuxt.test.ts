import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { encodeJsonStringSync } from '@kitman/core/json'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import AgentFeedback from './AgentFeedback.vue'

enableAutoUnmount(afterEach)

const mountAgentFeedback = async (readAfterSave: () => Promise<Response>) => {
  const requests: string[] = []
  let saved = false

  const fetchFake = async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(`${init?.method ?? 'GET'} ${new URL(input instanceof Request ? input.url : input).pathname}`)

    if (init?.method === 'PUT') {
      saved = true

      return new Response(encodeJsonStringSync({ hosting: 'cloud', stored: 'off', agentFeedbackBugs: 'off' }))
    }

    return saved
      ? readAfterSave()
      : new Response(encodeJsonStringSync({ hosting: 'cloud', stored: null, agentFeedbackBugs: 'on' }))
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(AgentFeedback, {
    props: { workspaceId: 'ws-1', canChange: true },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  const toggle = () => wrapper.get('button[role="switch"][aria-label="Agents send Kitman Feedback bugs"]')

  return { wrapper, toggle, requests }
}

describe('Settings › Kitman Feedback', () => {
  test('shows the saved value while the Workspace is read again', async () => {
    const { toggle, requests } = await mountAgentFeedback(() => new Promise<Response>(() => {}))

    expect(toggle().attributes('aria-checked')).toBe('true')

    await toggle().trigger('click')
    await flushPromises()

    expect(requests).toContain('PUT /v1/workspaces/ws-1/feedback/agents')
    expect(toggle().attributes('aria-checked')).toBe('false')
  })

  test('keeps the saved value and offers to read again when reading it again fails', async () => {
    const { wrapper, toggle } = await mountAgentFeedback(async () =>
      Response.json({ error: { code: 'internal', message: 'The database is down' } }, { status: 500 })
    )

    await toggle().trigger('click')
    await flushPromises()

    expect(toggle().attributes('aria-checked')).toBe('false')
    expect(wrapper.get('[role="alert"]').text()).toContain('The Kitman Feedback setting could not be read again')
  })

  test('a save that lands after switching Workspace leaves the new one as it is and shows on its own', async () => {
    const requests: string[] = []
    let finishSave: (response: Response) => void = () => {}

    let saved = false

    const fetchFake = (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(input instanceof Request ? input.url : input).pathname
      requests.push(`${init?.method ?? 'GET'} ${path}`)

      if (init?.method === 'PUT') return new Promise<Response>(resolve => (finishSave = resolve))

      if (path.includes('/ws-2/'))
        return Promise.resolve(Response.json({ hosting: 'cloud', stored: 'on', agentFeedbackBugs: 'on' }))

      return Promise.resolve(
        saved
          ? Response.json({ hosting: 'cloud', stored: 'off', agentFeedbackBugs: 'off' })
          : Response.json({ hosting: 'cloud', stored: null, agentFeedbackBugs: 'on' })
      )
    }

    const registry = AtomRegistry.make({
      initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
    })

    const wrapper = await mountSuspended(AgentFeedback, {
      props: { workspaceId: 'ws-1', canChange: true },
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: registry } }
    })

    await flushPromises()

    const toggle = () => wrapper.get('button[role="switch"][aria-label="Agents send Kitman Feedback bugs"]')

    await toggle().trigger('click')
    await wrapper.setProps({ workspaceId: 'ws-2' })
    await flushPromises()
    saved = true
    finishSave(Response.json({ hosting: 'cloud', stored: 'off', agentFeedbackBugs: 'off' }))
    await flushPromises()

    expect(toggle().attributes('aria-checked')).toBe('true')
    expect(requests.filter(request => request.includes('/ws-2/'))).toEqual(['GET /v1/workspaces/ws-2/feedback/agents'])

    await wrapper.setProps({ workspaceId: 'ws-1' })
    await flushPromises()

    expect(toggle().attributes('aria-checked')).toBe('false')
  })

  /** An API whose every request waits until the test answers it, in any order. */
  const heldApi = () => {
    const held: { request: string; answer: (response: Response) => void }[] = []

    const fetchFake = (input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>(resolve => {
        const path = new URL(input instanceof Request ? input.url : input).pathname
        held.push({ request: `${init?.method ?? 'GET'} ${path}`, answer: resolve })
      })

    const answer = async (request: string, response: Response) => {
      const index = held.findIndex(entry => entry.request === request)

      if (index < 0)
        throw new Error(`${request} is not waiting; waiting: ${held.map(entry => entry.request).join(', ')}`)

      held.splice(index, 1)[0]?.answer(response)
      await flushPromises()
    }

    const registry = AtomRegistry.make({
      initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
    })

    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    return { held, answer, global: { provide: { [registryKey as symbol]: registry } } }
  }

  const setting = (agentFeedbackBugs: 'on' | 'off', stored: 'on' | 'off' | null = agentFeedbackBugs) =>
    Response.json({ hosting: 'cloud', stored, agentFeedbackBugs })

  const failed = () => Response.json({ error: { code: 'internal', message: 'The database is down' } }, { status: 500 })

  const GET_1 = 'GET /v1/workspaces/ws-1/feedback/agents'
  const PUT_1 = 'PUT /v1/workspaces/ws-1/feedback/agents'

  const mountHeld = async () => {
    const api = heldApi()

    const wrapper = await mountSuspended(AgentFeedback, {
      props: { workspaceId: 'ws-1', canChange: true },
      global: api.global
    })

    await api.answer(GET_1, setting('on', null))

    const toggle = () => wrapper.get('button[role="switch"][aria-label="Agents send Kitman Feedback bugs"]')

    return { ...api, wrapper, toggle }
  }

  test('a read that started before a later save lands does not hide what that save committed', async () => {
    const { answer, toggle, wrapper } = await mountHeld()

    await toggle().trigger('click')
    await answer(PUT_1, setting('off'))
    await toggle().trigger('click')
    await flushPromises()
    await answer(GET_1, setting('off'))
    await answer(PUT_1, setting('on'))

    expect(toggle().attributes('aria-checked')).toBe('true')

    await answer(GET_1, failed())

    expect(toggle().attributes('aria-checked')).toBe('true')
    expect(wrapper.get('[role="alert"]').text()).toContain('could not be read again')
  })

  test('a read still waiting when a later save lands does not hide what that save committed', async () => {
    const { held, answer, toggle } = await mountHeld()

    await toggle().trigger('click')
    await answer(PUT_1, setting('off'))
    await toggle().trigger('click')
    await answer(PUT_1, setting('on'))

    expect(toggle().attributes('aria-checked')).toBe('true')

    const reads = held.filter(entry => entry.request === GET_1)

    expect(reads.length).toBeGreaterThan(1)

    for (const read of reads.slice(0, -1)) {
      read.answer(setting('off'))
      await flushPromises()
    }

    expect(toggle().attributes('aria-checked')).toBe('true')
  })

  test('another Workspace cannot be changed while a save in the first is waiting', async () => {
    const { held, answer, toggle, wrapper } = await mountHeld()

    await toggle().trigger('click')
    await wrapper.setProps({ workspaceId: 'ws-2' })
    await answer('GET /v1/workspaces/ws-2/feedback/agents', setting('off'))

    expect(toggle().attributes('disabled')).toBeDefined()

    await toggle().trigger('click')
    await flushPromises()

    expect(held.map(entry => entry.request)).toEqual([PUT_1])

    await answer(PUT_1, setting('off'))

    expect(toggle().attributes('disabled')).toBeUndefined()
    expect(toggle().attributes('aria-checked')).toBe('false')
  })
})
