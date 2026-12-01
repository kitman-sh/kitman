import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { RepoBinding } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import AgentBoundaries from './AgentBoundaries.vue'

const binding = (id: string, name: string): RepoBinding => ({
  id,
  workspaceId: 'ws-1',
  provider: 'gitlab',
  host: 'gitlab.com',
  owner: 'acme',
  name,
  defaultTargetBranch: 'main',
  credentialRefs: [],
  status: 'active',
  createdAt: '2026-11-01T12:00:00.000Z',
  updatedAt: '2026-11-01T12:00:00.000Z'
})

const mountBoundaries = async () => {
  const requests: string[] = []

  const fetchFake = (input: RequestInfo | URL) => {
    requests.push(new URL(input instanceof Request ? input.url : input).pathname)

    return Promise.resolve(new Response(encodeJsonStringSync(RuntimeType.toJsonValue({ items: [] }))))
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(AgentBoundaries, {
    props: {
      workspaceId: 'ws-1',
      repoBindings: [binding('repo-1', 'platform'), binding('repo-2', 'web')],
      workspaceAdmin: true
    },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return { wrapper, requests }
}

describe('Settings › Agent boundaries', () => {
  test('one Repository selector chooses the repository every section edits', async () => {
    const { wrapper, requests } = await mountBoundaries()

    expect(wrapper.findAll('label').filter(label => label.text() === 'Repository')).toHaveLength(1)
    expect(requests.filter(path => path.includes('/repo-bindings/repo-1/'))).not.toHaveLength(0)
    expect(requests.filter(path => path.includes('repo-2'))).toEqual([])
    expect(wrapper.text()).toContain('acme/platform')
  })
})
