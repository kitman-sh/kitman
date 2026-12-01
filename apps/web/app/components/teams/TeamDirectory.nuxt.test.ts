import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { TeamList } from '@kitman-sh/sdk/effect'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import TeamDirectory from './TeamDirectory.vue'

type Team = TeamList['items'][number]

const listed = (change: Partial<Team>): Team => ({
  id: 'team-1',
  key: 'KIT',
  name: 'Kitman',
  visibility: 'workspace',
  memberCount: 2,
  isMember: true,
  openTaskCount: 0,
  ...change
})

const mountListing = async (teams: readonly Team[]) => {
  const fetchFake = () => Promise.resolve(new Response(encodeJsonStringSync(RuntimeType.toJsonValue({ items: teams }))))

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(TeamDirectory, {
    props: { workspaceId: 'ws-1' },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return wrapper
}

const row = (wrapper: Awaited<ReturnType<typeof mountListing>>, name: string) => {
  const found = wrapper.findAll('li').find(item => item.find('h3').text() === name)

  if (found === undefined) throw new Error(`No row for ${name}`)

  return found
}

describe('TeamDirectory', () => {
  test('marks only the Teams you are not in, which offer Join, and keeps member rows free of a badge', async () => {
    const wrapper = await mountListing([
      listed({ id: 'team-1', name: 'Kitman', isMember: true }),
      listed({ id: 'team-2', key: 'OPS', name: 'Ops', isMember: false })
    ])

    expect(row(wrapper, 'Kitman').text()).not.toContain('Member')
    expect(row(wrapper, 'Kitman').find('button[aria-label="Actions for Kitman"]').exists()).toBe(true)
    expect(row(wrapper, 'Ops').find('button[aria-label="Join Ops"]').exists()).toBe(true)
    expect(row(wrapper, 'Ops').find('button[aria-label="Actions for Ops"]').exists()).toBe(false)
  })

  test("shows each Team's open Task count beside its members", async () => {
    const wrapper = await mountListing([
      listed({ id: 'team-1', name: 'Kitman', memberCount: 3, openTaskCount: 12 }),
      listed({ id: 'team-2', key: 'OPS', name: 'Ops', memberCount: 1, openTaskCount: 1 })
    ])

    expect(row(wrapper, 'Kitman').text()).toContain('3 members · 12 open Tasks')
    expect(row(wrapper, 'Ops').text()).toContain('1 member · 1 open Task')
  })
})
