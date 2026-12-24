import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { Memory } from '@kitman/core'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import InboxMemory from './InboxMemory.vue'

const proposal: Memory = {
  id: 'memory-1',
  workspaceId: 'ws-1',
  scopeType: 'mission',
  scopeId: 'mission-1',
  kind: 'rule',
  content: 'Ask support before changing billing.',
  status: 'proposed',
  confidence: 'medium',
  createdByActorType: 'human',
  createdByActorId: 'user-ada',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

const sent = new Array<string>()

let status: Memory['status'] = 'proposed'

const respond = async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init)
  const path = new URL(request.url).pathname

  if (request.method === 'POST') {
    sent.push(path)
    status = 'accepted'

    return Response.json({ memory: { ...proposal, status } })
  }

  if (path === '/v1/memories/memory-1') return Response.json({ ...proposal, status })

  return Response.json({ message: 'Not found' }, { status: 404 })
}

const mount = async () => {
  const wrapper = await mountSuspended(InboxMemory, {
    props: { workspaceId: 'ws-1', memoryId: 'memory-1' },
    attachTo: document.body,
    global: {
      provide: {
        // SAFETY: an InjectionKey is the symbol Vue provides the value under.
        [registryKey as symbol]: AtomRegistry.make({
          initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', respond))]]
        })
      }
    }
  })

  await flushPromises()

  return wrapper
}

afterEach(() => {
  sent.length = 0
  status = 'proposed'
  document.body.innerHTML = ''
})

enableAutoUnmount(afterEach)

describe('proposed Memory in the Inbox', () => {
  test('reads the proposal it names, whatever list it is in, and lets its reviewer accept it', async () => {
    const wrapper = await mount()

    expect(wrapper.text()).toContain('Ask support before changing billing.')

    await wrapper
      .findAll('button')
      .find(button => button.text() === 'Accept')
      ?.trigger('click')
    await flushPromises()

    expect(sent).toEqual(['/v1/memories/memory-1/approve'])
    expect(wrapper.text()).toContain('This Memory is reviewed.')
  })
})
