import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { encodeJsonStringSync } from '@kitman/core/json'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import SavedViewDirectory from './SavedViewDirectory.vue'

const team = (key: string, name: string, isMember: boolean) => ({
  id: `team-${key}`,
  key,
  name,
  visibility: 'workspace' as const,
  memberCount: 1,
  isMember
})

const mountDirectory = async (teams: readonly ReturnType<typeof team>[]) => {
  const fetchFake = (input: RequestInfo | URL) => {
    const path = new URL(input instanceof Request ? input.url : input).pathname

    return Promise.resolve(new Response(encodeJsonStringSync({ items: path.endsWith('/teams') ? teams : [] })))
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(SavedViewDirectory, {
    props: { workspaceId: 'ws-1' },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return wrapper
}

const actionLink = (wrapper: Awaited<ReturnType<typeof mountDirectory>>) =>
  wrapper.findAll('a').find(link => link.text().startsWith('Open'))

describe('Views with none saved', () => {
  test('offers to open the Tasks of a Team the person is in, to filter and save a View there', async () => {
    const wrapper = await mountDirectory([team('OPS', 'Operations', false), team('PLA', 'Platform', true)])

    expect(wrapper.text()).toContain('No saved Views')
    expect(actionLink(wrapper)?.text()).toBe('Open Platform Tasks')
    expect(actionLink(wrapper)?.attributes('href')).toBe('/work/teams/PLA')
  })

  test('offers the Teams list when no Team can be opened', async () => {
    const wrapper = await mountDirectory([])

    expect(actionLink(wrapper)?.text()).toBe('Open Teams')
    expect(actionLink(wrapper)?.attributes('href')).toBe('/work/teams')
  })
})
