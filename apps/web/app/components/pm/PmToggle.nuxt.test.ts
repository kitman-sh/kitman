import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import PmToggle from './PmToggle.vue'

const mountWith = async (kind: 'vision' | 'mission') => {
  const sent = new Array<{ method: string; path: string; body: unknown }>()

  const respond = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const text = await request.text()

    sent.push({
      method: request.method,
      path: new URL(request.url).pathname,
      body: text === '' ? undefined : JSON.parse(text)
    })

    if (request.url.endsWith('/pm/shape')) return Response.json({ eventId: 'shape-requested-1' })

    return Response.json({ runId: 'run-pm', status: request.method === 'POST' ? 'pending' : 'canceled' })
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', respond))]]
  })

  const wrapper = await mountSuspended(PmToggle, {
    props: { workspaceId: 'ws-1', kind, id: 'subject-1' },
    global: { provide: { [registryKey]: registry } }
  })

  return { wrapper, sent }
}

const button = (wrapper: Awaited<ReturnType<typeof mountWith>>['wrapper'], label: string) => {
  const found = wrapper.findAll('button').find(item => item.text() === label)

  if (found === undefined) throw new Error(`No ${label} button`)

  return found
}

describe('PmToggle', () => {
  test("turns a Vision's PM on with one idempotency key, and off", async () => {
    const { wrapper, sent } = await mountWith('vision')

    await button(wrapper, 'Turn on PM').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('PM on: Run run-pm')

    await button(wrapper, 'Turn on PM').trigger('click')
    await button(wrapper, 'Turn off PM').trigger('click')
    await flushPromises()

    expect(sent.map(item => `${item.method} ${item.path}`)).toEqual([
      'POST /v1/workspaces/ws-1/visions/subject-1/pm',
      'POST /v1/workspaces/ws-1/visions/subject-1/pm',
      'DELETE /v1/workspaces/ws-1/visions/subject-1/pm'
    ])
    expect(sent[0]?.body).toEqual(sent[1]?.body)
    expect(wrapper.text()).toContain('PM off: Run run-pm canceled')
  })

  test('turns the PM on again after turning it off, with a new idempotency key', async () => {
    const { wrapper, sent } = await mountWith('vision')

    await button(wrapper, 'Turn on PM').trigger('click')
    await flushPromises()
    await button(wrapper, 'Turn off PM').trigger('click')
    await flushPromises()
    await button(wrapper, 'Turn on PM').trigger('click')
    await flushPromises()

    expect(sent.map(item => item.method)).toEqual(['POST', 'DELETE', 'POST'])
    expect(sent[2]?.body).not.toEqual(sent[0]?.body)
  })

  test("asks a Vision's PM to shape", async () => {
    const { wrapper, sent } = await mountWith('vision')

    await button(wrapper, 'Ask PM to shape').trigger('click')
    await flushPromises()

    expect(sent.map(item => `${item.method} ${item.path}`)).toEqual([
      'POST /v1/workspaces/ws-1/visions/subject-1/pm/shape'
    ])
    expect(wrapper.text()).toContain('Asked the PM to shape')
  })

  test("turns a standalone Mission's PM on, and offers no shaping", async () => {
    const { wrapper, sent } = await mountWith('mission')

    await button(wrapper, 'Turn on PM').trigger('click')
    await flushPromises()

    expect(sent[0]?.path).toBe('/v1/workspaces/ws-1/missions/subject-1/pm')
    expect(wrapper.findAll('button').map(item => item.text())).not.toContain('Ask PM to shape')
  })
})
