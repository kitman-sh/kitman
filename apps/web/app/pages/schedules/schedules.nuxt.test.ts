import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import Schedules from './index.vue'

mockNuxtImport('useRouteTeam', () => () => ({
  teams: computed(() => [{ id: 'team-1', key: 'KIT', name: 'Kitman' }]),
  team: computed(() => ({ id: 'team-1', key: 'KIT', name: 'Kitman' })),
  teamId: computed(() => 'team-1'),
  pending: computed(() => false),
  choose: () => undefined
}))

const owned = {
  scheduleId: 'schedule-1',
  version: 1,
  teamId: 'team-1',
  loopId: 'triage',
  name: 'Nightly triage',
  timezone: 'UTC',
  rule: { cron: '0 2 * * *' },
  misfirePolicy: 'skip',
  overlapPolicy: 'skip',
  maxCatchUp: 5,
  status: 'published',
  kit: '@acme/config'
}

afterEach(() => vi.unstubAllGlobals())

describe('Schedules', () => {
  test('marks a Kit-owned Schedule with its Kit and says an edit lasts until the next deploy', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(Response.json([owned, { ...owned, scheduleId: 'schedule-2', kit: undefined }]))
    )

    const wrapper = await mountSuspended(Schedules)

    await flushPromises()

    const [kitOwned, own] = wrapper.findAll('li.kitman-resource-row')

    expect(kitOwned?.text()).toContain('from @acme/config')
    expect(kitOwned?.text()).toContain(
      "Kit @acme/config owns this Schedule. An edit lasts until the Kit's next deploy resets it."
    )
    expect(own?.text()).not.toContain('owns this Schedule')
  })
})
