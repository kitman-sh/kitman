import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { encodeJsonStringSync } from '@kitman/core/json'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import KnowledgeKits from './KnowledgeKits.vue'

const ownerKits = {
  kits: [
    { name: '@acme/review', version: '1.2.0', source: 'installed' },
    { name: '@acme/house-style', version: '2.0.0', source: 'deployed' },
    { name: '@kitman-sh/go-to-market', version: '0.4.1', source: 'installed' }
  ]
}

const mountKits = async () => {
  const requested: string[] = []

  const fetchFake = async (input: RequestInfo | URL) => {
    requested.push(input instanceof Request ? input.url : String(input))

    return new Response(encodeJsonStringSync(ownerKits))
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(KnowledgeKits, {
    props: { workspaceId: 'ws-1', teamId: 'team-1' },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return { wrapper, requested }
}

describe('Knowledge › Kits', () => {
  test("lists the Team's Kits from its Owner chain with version and whether deployed or installed", async () => {
    const { wrapper, requested } = await mountKits()

    expect(requested).toEqual(['http://api.test/v1/workspaces/ws-1/owner-kits?teamId=team-1'])
    expect(wrapper.findAll('[aria-label="Kits"] li').map(row => row.text().replaceAll(/\s+/g, ' ').trim())).toEqual([
      '@acme/review 1.2.0 Installed',
      '@acme/house-style 2.0.0 Deployed',
      '@kitman-sh/go-to-market 0.4.1 Installed'
    ])
  })
})
