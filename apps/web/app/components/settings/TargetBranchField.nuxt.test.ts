import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import TargetBranchField from './TargetBranchField.vue'

type Sent = { method: string; path: string; body: unknown }

const sent = new Array<Sent>()

const respond = async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init)
  const path = new URL(request.url).pathname

  if (request.method === 'PUT') {
    const body = JSON.parse(await request.text())

    sent.push({ method: request.method, path, body })

    return Response.json(body)
  }

  return Response.json(sent.findLast(entry => entry.path === path)?.body ?? { targetBranch: null })
}

afterEach(() => {
  sent.length = 0
})

enableAutoUnmount(afterEach)

describe("a Task's own target branch", () => {
  test('reads none, sets a maintenance line, refuses a name git does not take, and clears it', async () => {
    const registry = AtomRegistry.make({
      initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', respond))]]
    })

    const wrapper = await mountSuspended(TargetBranchField, {
      props: { scope: { kind: 'task', taskId: 'task-12' }, label: 'Target branch' },
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: registry } }
    })

    await flushPromises()

    const field = wrapper.find('input[aria-label="Target branch"]')
    const button = (label: string) => wrapper.findAll('button').find(found => found.text() === label)

    expect(wrapper.text()).toContain("Its work merges into its Milestone's or Project's target branch")

    await field.setValue('two words')
    await flushPromises()

    expect(wrapper.text()).toContain('Give a branch name git accepts')

    await field.setValue('release/1.x')
    await button('Save')?.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('Its work merges into release/1.x, whatever its Milestone and Project say.')

    await button('Clear')?.trigger('click')
    await flushPromises()

    expect(sent).toEqual([
      { method: 'PUT', path: '/v1/tasks/task-12/target-branch', body: { targetBranch: 'release/1.x' } },
      { method: 'PUT', path: '/v1/tasks/task-12/target-branch', body: { targetBranch: null } }
    ])
  })
})
