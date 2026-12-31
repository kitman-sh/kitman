import { shownMissionStatus } from '@kitman/core/mission-status.test-support'
import type { ProjectDetail, ProjectProgress } from '@kitman-sh/sdk/effect'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { missionCopy, missionPath, missionsPath } from '~~/shared/types/mission-copy'
import MissionPage from './MissionPage.vue'

const launch: ProjectDetail = {
  id: 'launch',
  name: 'Launch',
  status: 'active',
  projectedStatus: shownMissionStatus('active', { completed: 0, total: 0 }),
  milestones: [],
  progress: { completed: 0, total: 0 },
  teams: [],
  removedVisionLinks: [],
  visibility: 'workspace',
  memberIds: [],
  revision: 1,
  repositories: []
}

const progress: ProjectProgress = { overall: { completed: 0, total: 0 }, milestones: [], teams: [] }

afterEach(() => vi.unstubAllGlobals())

enableAutoUnmount(afterEach)

describe('a Mission page', () => {
  test('takes its noun and route segment from the copy module', async () => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const path = new URL(input instanceof Request ? input.url : input.toString(), 'http://kitman.test').pathname

      if (path.endsWith('/missions/launch')) return Response.json(launch)

      if (path.endsWith('/missions/launch/progress')) return Response.json(progress)

      if (path.endsWith('/missions/launch/pm'))
        return Response.json({
          state: 'off',
          runId: null,
          actions: { items: [] },
          spend: {
            tokens: { input: '0', output: '0', cached: '0' },
            unreportedAttempts: 0,
            releasedTasks: 0,
            perTask: 'none yet'
          },
          interruptions: { asked: 0, rated: 0, mine: 0 }
        })

      return Response.json({ items: [] })
    })

    const wrapper = await mountSuspended(MissionPage, { props: { workspaceId: 'ws-1', projectId: 'launch' } })
    await flushPromises()

    const breadcrumb = wrapper.find(`a[href="${missionsPath}"]`)

    expect(missionsPath).toBe(`/${missionCopy.routeSegment}`)
    expect(missionPath('launch')).toBe(`/${missionCopy.routeSegment}/launch`)
    expect(breadcrumb.text()).toBe(missionCopy.plural)
    expect(wrapper.find(`button[aria-label="${missionCopy.noun} actions"]`).exists()).toBe(true)
    expect(wrapper.text()).toContain(`Choose this ${missionCopy.noun} in a Task`)
  })
})
