import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { RepoBinding } from '@kitman/core'
import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import ApprovedVerifications from './ApprovedVerifications.vue'

const repoBinding: RepoBinding = {
  id: 'repo-1',
  workspaceId: 'ws-1',
  provider: 'gitlab',
  host: 'gitlab.com',
  owner: 'acme',
  name: 'platform',
  defaultTargetBranch: 'main',
  credentialRefs: [],
  status: 'active',
  createdAt: '2026-11-01T12:00:00.000Z',
  updatedAt: '2026-11-01T12:00:00.000Z'
}

const changelog = {
  id: 'approved-2',
  repoBindingId: 'repo-1',
  name: 'changelog',
  command: '.kitman/changelog',
  kind: 'command',
  approvedByUserId: 'user-1',
  createdAt: '2026-11-01T12:00:00.000Z'
}

const fakeApi = () => {
  const writes: { readonly method: string; readonly path: string; readonly body: unknown }[] = []

  const fetchFake = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const method = init?.method ?? 'GET'

    if (method !== 'GET')
      writes.push({
        method,
        path: url.pathname,
        body: RuntimeType.isString(init?.body) ? decodeJsonStringSync(init.body) : undefined
      })

    const body = method === 'GET' ? { items: [changelog] } : changelog

    return Promise.resolve(new Response(encodeJsonStringSync(RuntimeType.toJsonValue(body))))
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  // SAFETY: an InjectionKey is the symbol Vue provides the value under.
  return { writes, global: { provide: { [registryKey as symbol]: registry } } }
}

describe('Approved verifications', () => {
  test('a person approves a command, which shows as one and leaves verify with no check', async () => {
    const { writes, global } = fakeApi()

    const wrapper = await mountSuspended(ApprovedVerifications, {
      props: { workspaceId: 'ws-1', repoBindings: [repoBinding] },
      global
    })

    await flushPromises()

    expect(wrapper.text()).toContain('Command')
    expect(wrapper.text()).toContain('None approved yet; a verify Step has nothing to run.')

    const [name, command] = wrapper.findAll('input[type="text"], input:not([type])')

    await name?.setValue('smoke')
    await command?.setValue('./smoke.sh')

    const asCommand = wrapper.findAll('button[role="checkbox"]').at(0)

    await asCommand?.trigger('click')
    await flushPromises()
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(writes).toEqual([
      {
        method: 'PUT',
        path: '/v1/workspaces/ws-1/repo-bindings/repo-1/verifications/smoke',
        body: { command: './smoke.sh', kind: 'command' }
      }
    ])
  })
})
