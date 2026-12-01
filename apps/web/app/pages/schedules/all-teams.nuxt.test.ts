import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import Schedules from './index.vue'

const listed = vi.hoisted(() => ({
  teams: [
    { id: 'team-1', name: 'Kitman' },
    { id: 'team-2', name: 'Platform' }
  ]
}))

mockNuxtImport('useRouteTeam', () => () => ({
  teams: computed(() => listed.teams.map(({ id, name }) => ({ id, key: id.toUpperCase(), name }))),
  team: computed(() => undefined),
  teamId: computed(() => ''),
  pending: computed(() => false),
  choose: () => undefined
}))

const schedule = (teamId: string, name: string) => ({
  scheduleId: `schedule-${teamId}`,
  version: 1,
  teamId,
  loopId: 'triage',
  name,
  timezone: 'UTC',
  rule: { cron: '0 2 * * *' },
  misfirePolicy: 'skip',
  overlapPolicy: 'skip',
  maxCatchUp: 5,
  status: 'published'
})

afterEach(() => vi.unstubAllGlobals())

describe('Schedules with no Team chosen', () => {
  test('lists every Team’s Schedules, each under its Team', async () => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const path = new URL(input instanceof Request ? input.url : String(input), 'http://api.test').pathname

      return Response.json(
        path.endsWith('/teams/team-1/schedules')
          ? [schedule('team-1', 'Nightly triage')]
          : path.endsWith('/teams/team-2/schedules')
            ? [schedule('team-2', 'Weekly sweep')]
            : []
      )
    })

    const wrapper = await mountSuspended(Schedules)

    await vi.waitFor(async () => {
      await flushPromises()
      expect(wrapper.findAll('li.kitman-resource-row')).toHaveLength(2)
    })

    const [kitman, platform] = wrapper.findAll('li.kitman-resource-row')

    expect(wrapper.text()).not.toContain('Choose a Team')
    expect(kitman?.text()).toContain('Nightly triage')
    expect(kitman?.text()).toContain('Kitman')
    expect(platform?.text()).toContain('Weekly sweep')
    expect(platform?.text()).toContain('Platform')
  })

  test('keeps the other Teams’ Schedules when one Team’s fail to load', async () => {
    listed.teams = [
      { id: 'team-3', name: 'Kitman' },
      { id: 'team-4', name: 'Platform' }
    ]
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const path = new URL(input instanceof Request ? input.url : String(input), 'http://api.test').pathname

      return path.endsWith('/teams/team-3/schedules')
        ? Response.json([schedule('team-3', 'Nightly triage')])
        : Response.json({ error: { code: 'unavailable', message: 'Try again' } }, { status: 503 })
    })

    const wrapper = await mountSuspended(Schedules)

    await vi.waitFor(async () => {
      await flushPromises()
      expect(wrapper.findAll('li.kitman-resource-row')).toHaveLength(1)
    })

    expect(wrapper.text()).toContain('Nightly triage')
    expect(wrapper.text()).toContain('Could not load the Schedules of Platform.')
    expect(wrapper.text()).not.toContain('Try again')
  })
})
