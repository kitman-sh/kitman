import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { encodeJsonStringSync } from '@kitman/core/json'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import Teams from './Teams.vue'

const listedTeam = (key: string, name: string) => ({
  id: `team-${key}`,
  key,
  name,
  visibility: 'public',
  memberCount: 2,
  isMember: true
})

const mountTeams = async () => {
  const fetchFake = async () =>
    new Response(encodeJsonStringSync({ items: [listedTeam('KIT', 'Kitman'), listedTeam('OPS', 'Ops & Infra')] }))

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(Teams, {
    props: { workspaceId: 'ws-1' },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return wrapper
}

const links = (wrapper: Awaited<ReturnType<typeof mountTeams>>) =>
  wrapper.findAll('a').map(link => [link.text().replaceAll(/\s+/g, ' ').trim(), link.attributes('href')])

describe('Settings › Teams', () => {
  test("links to each Team's general, members, workflow and triage settings, and to the Teams page for the list", async () => {
    const wrapper = await mountTeams()

    expect(links(wrapper)).toEqual([
      ['Open Teams', '/work/teams'],
      ['General', '/work/teams/KIT/settings?section=general'],
      ['Members', '/work/teams/KIT/settings?section=members'],
      ['Workflow', '/work/teams/KIT/settings?section=workflow'],
      ['Triage', '/work/teams/KIT/settings?section=triage'],
      ['General', '/work/teams/OPS/settings?section=general'],
      ['Members', '/work/teams/OPS/settings?section=members'],
      ['Workflow', '/work/teams/OPS/settings?section=workflow'],
      ['Triage', '/work/teams/OPS/settings?section=triage']
    ])
    expect(wrapper.text()).toContain('Ops & Infra')
    expect(wrapper.find('button').exists()).toBe(false)
  })
})
