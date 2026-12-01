import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import Schedules from './index.vue'

mockNuxtImport('useSelectedWorkspaceId', () => () => computed(() => 'ws-1'))

const chosen = vi.hoisted(() => ({ teamId: 'team-1' }))

mockNuxtImport('useRouteTeam', () => () => ({
  teams: computed(() => [{ id: chosen.teamId, key: 'KIT', name: 'Kitman' }]),
  team: computed(() => ({ id: chosen.teamId, key: 'KIT', name: 'Kitman' })),
  teamId: computed(() => chosen.teamId),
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

const pathOf = (input: RequestInfo | URL) =>
  new URL(input instanceof Request ? input.url : String(input), 'http://api.test').pathname

const loop = (id: string, title: string) => ({
  id,
  title,
  layer: 'workspace',
  digest: 'sha256:x',
  offers: [],
  publishedAt: '2026-11-01T00:00:00.000Z',
  kit: '@kitman-sh/software-engineering'
})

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

  test('shows when a Schedule runs in the viewer’s time, with UTC on hover', async () => {
    chosen.teamId = 'team-weekly'
    vi.stubGlobal('fetch', () =>
      Promise.resolve(
        Response.json([
          { ...owned, rule: { frequency: 'weekly', daysOfWeek: [1], hour: 9, minute: 0 }, kit: undefined }
        ])
      )
    )

    const wrapper = await mountSuspended(Schedules)

    await flushPromises()

    expect(wrapper.find('[title="weekly on Mon at 09:00 UTC"]').exists()).toBe(true)
  })

  test('with no Schedules, says they come from Kits and links to the docs and the Loops that offer one', async () => {
    chosen.teamId = 'team-without-schedules'
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const path = pathOf(input)

      return Response.json(
        path.endsWith('/workspaces/ws-1/program-loops')
          ? {
              items: [
                {
                  ...loop('hindsight', 'Hindsight'),
                  schedule: { rule: { frequency: 'weekly', daysOfWeek: [1], hour: 9, minute: 0 }, timezone: 'UTC' }
                },
                loop('build', 'Build')
              ]
            }
          : []
      )
    })

    const wrapper = await mountSuspended(Schedules)

    await vi.waitFor(async () => {
      await flushPromises()
      expect(wrapper.text()).toContain('Hindsight')
    })

    expect(wrapper.text()).toContain('This Team has no Schedules yet.')
    expect(wrapper.text()).toContain('Schedules come from Kits')
    expect(wrapper.find('a[href="/knowledge/docs/loop-operations#schedules"]').exists()).toBe(true)
    expect(wrapper.find('a[href="/loops/hindsight"]').text()).toContain('Hindsight')
    expect(wrapper.find('a[href="/loops/build"]').exists()).toBe(false)
  })
})
