import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { encodeJsonStringSync } from '@kitman/core/json'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import KnowledgeDecisions from './KnowledgeDecisions.vue'
import KnowledgeProposals from './KnowledgeProposals.vue'

/** Mount options for a Knowledge tab on an API that has nothing to list. */
const emptyApi = () => {
  const registry = AtomRegistry.make({
    initialValues: [
      [
        kitmanRuntime.layer,
        kitmanRuntimeLayer(
          kitmanApiLayer('http://api.test', async () => new Response(encodeJsonStringSync({ items: [] })))
        )
      ]
    ]
  })

  return {
    props: { workspaceId: 'ws-1' },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  }
}

const nextStep = (wrapper: VueWrapper, label: string) =>
  wrapper
    .findAll('a')
    .find(link => link.text() === label)
    ?.attributes('href')

describe('Knowledge empty states', () => {
  test('no Decisions points to the Proposals that would make one', async () => {
    const wrapper = await mountSuspended(KnowledgeDecisions, emptyApi())
    await flushPromises()

    expect(nextStep(wrapper, 'See Proposals')).toBe('/knowledge?tab=proposals')
  })

  test('no Proposals points to the Inbox where they are decided', async () => {
    const wrapper = await mountSuspended(KnowledgeProposals, emptyApi())
    await flushPromises()

    expect(nextStep(wrapper, 'Open the Inbox')).toBe('/inbox')
  })
})
