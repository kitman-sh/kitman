import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { decodeJsonStringSync } from '@kitman/core/json'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import SendFeedback from './SendFeedback.vue'

enableAutoUnmount(afterEach)

const payload = { kind: 'bug', text: 'Sync hangs', kitmanVersion: '0.12.3', hosting: 'cloud' }

describe('Send feedback', () => {
  test('shows the exact preview and sends it only after confirmation', async () => {
    const requests: Array<{ route: string; body: unknown }> = []

    const fetchFake = async (input: RequestInfo | URL, init?: RequestInit) => {
      const route = `${init?.method ?? 'GET'} ${new URL(input instanceof Request ? input.url : input).pathname}`
      requests.push({ route, body: init?.body === undefined ? undefined : decodeJsonStringSync(init.body) })

      return route.endsWith('/preview')
        ? Response.json({ payload, previewToken: 'tok' })
        : Response.json({ id: 'fb-1', kind: 'bug', status: 'received' })
    }

    const registry = AtomRegistry.make({
      initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
    })

    const wrapper = await mountSuspended(SendFeedback, {
      props: { workspaceId: 'ws-1' },
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: registry } }
    })

    await wrapper.get('textarea[aria-label="Feedback text"]').setValue('Sync hangs')
    await wrapper
      .findAll('button')
      .find(button => button.text() === 'Preview')
      ?.trigger('click')
    await flushPromises()

    expect(JSON.parse(wrapper.get('[data-testid="feedback-preview"]').text())).toEqual(payload)
    expect(requests).toEqual([
      { route: 'POST /v1/workspaces/ws-1/feedback/preview', body: { kind: 'bug', text: 'Sync hangs' } }
    ])

    await wrapper
      .findAll('button')
      .find(button => button.text() === 'Send to Kitman')
      ?.trigger('click')
    await flushPromises()

    expect(requests.at(-1)).toEqual({ route: 'POST /v1/workspaces/ws-1/feedback', body: { previewToken: 'tok' } })
    expect(wrapper.text()).toContain('Sent to Kitman')
  })

  test('attaches no Run ids typed for a bug once the kind is an idea', async () => {
    const bodies: unknown[] = []

    const fetchFake = async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(init?.body === undefined ? undefined : decodeJsonStringSync(init.body))

      return Response.json({ payload: { ...payload, kind: 'idea' }, previewToken: 'tok' })
    }

    const registry = AtomRegistry.make({
      initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
    })

    const wrapper = await mountSuspended(SendFeedback, {
      props: { workspaceId: 'ws-1' },
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: registry } }
    })

    await wrapper.get('input[aria-label="Run ids"]').setValue('01a24bdb-0dcb-7686-9a3a-1326da9e0995')
    await wrapper.get('textarea[aria-label="Feedback text"]').setValue('Let me pin a Loop')
    await wrapper
      .findAll('[role="radio"]')
      .find(radio => radio.attributes('value') === 'idea')
      ?.trigger('click')
    await flushPromises()
    await wrapper
      .findAll('button')
      .find(button => button.text() === 'Preview')
      ?.trigger('click')
    await flushPromises()

    expect(bodies).toEqual([{ kind: 'idea', text: 'Let me pin a Loop' }])
  })

  test('an edit after the preview drops it, so nothing unseen can be sent', async () => {
    const requests: string[] = []

    const fetchFake = async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(`${init?.method ?? 'GET'} ${new URL(input instanceof Request ? input.url : input).pathname}`)

      return Response.json({ payload, previewToken: 'tok' })
    }

    const registry = AtomRegistry.make({
      initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
    })

    const wrapper = await mountSuspended(SendFeedback, {
      props: { workspaceId: 'ws-1' },
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: registry } }
    })

    const textarea = wrapper.get('textarea[aria-label="Feedback text"]')
    await textarea.setValue('Sync hangs')
    await wrapper
      .findAll('button')
      .find(button => button.text() === 'Preview')
      ?.trigger('click')
    await flushPromises()
    await textarea.setValue('Sync hangs forever')
    await flushPromises()

    expect(wrapper.find('[data-testid="feedback-preview"]').exists()).toBe(false)
    expect(wrapper.findAll('button').some(button => button.text() === 'Send to Kitman')).toBe(false)
    expect(requests).toEqual(['POST /v1/workspaces/ws-1/feedback/preview'])
  })
})
