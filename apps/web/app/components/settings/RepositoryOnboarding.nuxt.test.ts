import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { RepoBinding, RepositoryReadiness } from '@kitman/core'
import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import RepositoryOnboarding from './RepositoryOnboarding.vue'

const repoBinding: RepoBinding = {
  id: 'repo-1',
  workspaceId: 'ws-1',
  teamId: 'team-1',
  provider: 'github',
  host: 'github.com',
  owner: 'acme',
  name: 'api',
  defaultTargetBranch: 'main',
  credentialRefs: [],
  status: 'active',
  createdAt: '2026-11-01T12:00:00.000Z',
  updatedAt: '2026-11-01T12:00:00.000Z'
}

const fakeApi = (readiness: RepositoryReadiness) => {
  const writes: { readonly method: string; readonly path: string; readonly body: unknown }[] = []

  const fetchFake = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const method = init?.method ?? 'GET'
    const body = RuntimeType.isString(init?.body) ? decodeJsonStringSync(init.body) : undefined

    if (method !== 'GET') writes.push({ method, path: url.pathname, body })

    const answer =
      url.pathname === '/v1/workspaces/ws-1/repo-bindings/repo-1/readiness'
        ? readiness
        : url.pathname === '/v1/workspaces/ws-1/tasks' && method === 'POST'
          ? { id: 'task-9', key: 'API-9' }
          : { items: [] }

    return Promise.resolve(new Response(encodeJsonStringSync(RuntimeType.toJsonValue(answer))))
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  // SAFETY: an InjectionKey is the symbol Vue provides the value under.
  return { writes, global: { provide: { [registryKey as symbol]: registry } } }
}

describe('Repository onboarding', () => {
  test('offers a Task for a repository with no checks, and files it only once the person accepts', async () => {
    const { writes, global } = fakeApi({ checks: 'none', sources: [] })

    const wrapper = await mountSuspended(RepositoryOnboarding, { props: { workspaceId: 'ws-1', repoBinding }, global })

    await flushPromises()

    expect(wrapper.text()).toContain("Kitman can't check acme/api yet")
    expect(writes).toEqual([])

    await wrapper.get('button').trigger('click')
    await flushPromises()

    expect(writes).toEqual([
      {
        method: 'POST',
        path: '/v1/workspaces/ws-1/tasks',
        body: expect.objectContaining({
          teamId: 'team-1',
          repoBindingId: 'repo-1',
          title: 'Make acme/api ready for agents'
        })
      }
    ])
    expect(wrapper.text()).toContain('API-9 filed')
  })

  test('offers nothing for a repository that resolves checks, or one Kitman could not read', async () => {
    for (const readiness of [
      { checks: 'resolved', sources: ['mise.toml'] },
      { checks: 'unknown', sources: [] }
    ] as const) {
      const { global } = fakeApi(readiness)

      const wrapper = await mountSuspended(RepositoryOnboarding, {
        props: { workspaceId: 'ws-1', repoBinding },
        global
      })

      await flushPromises()

      expect(wrapper.text()).not.toContain('ready for agents')
      expect(wrapper.find('button').exists()).toBe(false)
    }
  })
})
