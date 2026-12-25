import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import AgentBoundaries from './AgentBoundaries.vue'

const mountBoundaries = async () => {
  const requests: string[] = []

  const fetchFake = (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input)
    requests.push(`${url.pathname}${url.search}`)

    return Promise.resolve(new Response(encodeJsonStringSync(RuntimeType.toJsonValue({ items: [] }))))
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(AgentBoundaries, {
    props: { workspaceId: 'ws-1', teamId: 'team-1', workspaceAdmin: true },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return { wrapper, requests }
}

describe('Settings › Agent boundaries', () => {
  test("names kitman.config.ts as where a repository's settings come from, and edits only the Team's hosts", async () => {
    const { wrapper, requests } = await mountBoundaries()

    expect(wrapper.text()).toContain('kitman.config.ts')
    expect(requests.filter(path => path.includes('/network-hosts'))).toEqual([
      '/v1/workspaces/ws-1/network-hosts?teamId=team-1&effect=allow'
    ])
    expect(requests.filter(path => /verifications|constraints|repo-bindings/u.test(path))).toEqual([])
  })
})
