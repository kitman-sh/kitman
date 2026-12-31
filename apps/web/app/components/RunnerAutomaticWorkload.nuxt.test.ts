import type { Runner, RunnerRoom, RunnerSettings } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { formatKitmanDate } from '~~/shared/types/date-format'
import RunnerAutomaticWorkload from './RunnerAutomaticWorkload.vue'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  useNuxtApp().vueApp.runWithContext(() => useQueryClient().clear())
})

const baseSettings: RunnerSettings = {
  ioConcurrency: 4,
  computeConcurrency: 2,
  priority: 'normal',
  sandbox: 'vm',
  checkSandbox: null,
  dockerImage: null,
  checkHosts: [],
  checkDockerImage: null,
  checkRegistryImage: null,
  failedWorkspaceRetentionHours: 0,
  memoryGib: 'auto',
  cpuCores: 'auto',
  previousHarnesses: [],
  environmentDiskGib: 'auto'
}

const makeRunner = (
  overrides: {
    readonly sandbox?: RunnerSettings['sandbox']
    readonly checkSandbox?: RunnerSettings['checkSandbox']
    readonly appliedSandbox?: RunnerSettings['sandbox']
    readonly appliedCheckSandbox?: RunnerSettings['sandbox'] | null
  } = {}
): Runner => {
  const settings: RunnerSettings = {
    ...baseSettings,
    sandbox: overrides.sandbox ?? 'vm',
    checkSandbox: overrides.checkSandbox ?? null
  }

  // SAFETY: partial Runner fixture; Automatic workload reads only id, settings, and appliedSettings.
  return {
    id: 'runner-vm-1',
    settings,
    appliedSettings: {
      ...settings,
      ioConcurrency: 4,
      computeConcurrency: 2,
      memoryGib: 12,
      cpuCores: 4,
      environmentDiskGib: 200,
      fullAccessAllowed: false,
      sandbox: overrides.appliedSandbox ?? settings.sandbox,
      checkSandbox: overrides.appliedCheckSandbox === undefined ? settings.checkSandbox : overrides.appliedCheckSandbox
    }
  } as Runner
}

const mountWorkload = async (runner: Runner, room: RunnerRoom) => {
  const calls: string[] = []

  vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
    calls.push(input instanceof Request ? input.url : String(input))

    return Promise.resolve(
      new Response(encodeJsonStringSync(room), {
        headers: { 'content-type': 'application/json' }
      })
    )
  })

  const wrapper = await mountSuspended(RunnerAutomaticWorkload, {
    props: { runner }
  })

  await flushPromises()

  return { wrapper, calls }
}

const baseRoom: RunnerRoom = {
  days: 7,
  since: '2026-12-24T14:00:00.000Z',
  note: 'This comparison does not play on what would have followed from starting earlier.',
  items: [],
  hidden: 0,
  heldCount: 0,
  usedMoreThanReserved: 0,
  highestExpected: { memoryMib: 0 },
  highestReal: { memoryMib: 0 },
  otherBackendCount: 0
}

describe('RunnerAutomaticWorkload', () => {
  test('renders both times, the reason, summary metrics, hidden count, and excluded backend count', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-31T14:00:00.000Z'))

    const autoStartedAt = '2026-12-31T12:15:00.000Z'
    const startedAt = '2026-12-31T12:18:00.000Z'

    const { wrapper, calls } = await mountWorkload(makeRunner(), {
      ...baseRoom,
      earlierOrLaterMedianMillis: -180_000,
      earlierOrLaterTotalMillis: -180_000,
      heldCount: 2,
      usedMoreThanReserved: 1,
      hidden: 3,
      otherBackendCount: 2,
      highestExpected: { memoryMib: 10_240, mayUseMemoryMib: 12_288 },
      highestReal: { memoryMib: 8_192, mayUseMemoryMib: 12_288 },
      items: [
        {
          id: 'wu-1',
          kind: 'agent',
          workUnitId: 'wu-1',
          step: 'build',
          repository: { repoBindingId: 'rb-1', host: 'github.com', owner: 'kitman-sh', name: 'kitman' },
          backend: 'vm',
          autoStartedAt,
          waitedFor: 'memory',
          startedAt,
          differenceMillis: -180_000
        },
        {
          id: 'wu-2',
          kind: 'verification',
          workUnitId: 'wu-2',
          step: 'unit-tests',
          backend: 'vm',
          startedAt: '2026-12-31T12:20:00.000Z',
          heldReason: 'processor'
        }
      ]
    })

    expect(calls.some(url => url.includes('/runners/runner-vm-1/room'))).toBe(true)

    const text = wrapper.text()
    const times = wrapper.findAll('time').map(node => node.attributes('datetime'))

    expect(times).toContain(autoStartedAt)
    expect(times).toContain(startedAt)

    expect(text).toContain('Agent · build')
    expect(text).toContain('Waited for memory')
    expect(text).toContain('Held for processor')
    expect(text).toContain('3.0 min earlier')
    expect(text).toContain('8.0 GiB of 12.0 GiB')
    expect(text).toContain('10.0 GiB of 12.0 GiB')
    expect(text).toContain('2 Work Units in another backend excluded')
    expect(text).toContain('3 Work Units in work you may not see')
    expect(text).toContain('1 for processor, 1 in work you may not see')
  })

  test('shows the comparison-only notice that set numbers still decide before the data', async () => {
    const { wrapper } = await mountWorkload(makeRunner(), {
      ...baseRoom,
      items: [
        {
          id: 'wu-1',
          kind: 'agent',
          step: 'implement',
          backend: 'vm',
          autoStartedAt: '2026-12-31T12:00:00.000Z',
          startedAt: '2026-12-31T12:01:00.000Z',
          differenceMillis: -60_000
        }
      ]
    })

    const text = wrapper.text()
    const noticeIndex = text.indexOf('This is a comparison. The set numbers still decide what starts and when.')
    const rowIndex = text.indexOf('Agent · implement')

    expect(noticeIndex).toBeGreaterThan(-1)
    expect(noticeIndex).toBeLessThan(rowIndex)
    expect(text).toContain(baseRoom.note)
  })

  test('renders no panel and makes no room request for Runners not running both agents and checks in vm', async () => {
    for (const runner of [
      makeRunner({ sandbox: 'srt', appliedSandbox: 'srt' }),
      makeRunner({ sandbox: 'docker', appliedSandbox: 'docker' }),
      makeRunner({ sandbox: 'vm', checkSandbox: 'docker', appliedSandbox: 'vm', appliedCheckSandbox: 'docker' })
    ]) {
      const { wrapper, calls } = await mountWorkload(runner, baseRoom)

      expect(wrapper.find('section').exists()).toBe(false)
      expect(wrapper.text()).toBe('')
      expect(calls).toEqual([])
    }
  })

  test('shows the empty state when there are no records', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-31T14:00:00.000Z'))

    const { wrapper } = await mountWorkload(makeRunner(), baseRoom)

    expect(wrapper.find('section').exists()).toBe(true)
    expect(wrapper.text()).toContain('No Work Units recorded in the last 7 days.')
  })

  test('says since when it records when less than a day has passed', async () => {
    vi.useFakeTimers()
    const now = new Date('2026-12-31T14:00:00.000Z')
    const since = '2026-12-31T08:30:00.000Z'

    vi.setSystemTime(now)

    const { wrapper } = await mountWorkload(makeRunner(), {
      ...baseRoom,
      since
    })

    expect(wrapper.text()).toContain('less than a day of records')
    expect(wrapper.text()).toContain('Recording since')
    expect(wrapper.findAll('time').map(node => node.attributes('datetime'))).toContain(since)
    expect(wrapper.text()).toContain('No Work Units recorded yet.')
    expect(wrapper.find('time').attributes('title')).toContain(formatKitmanDate(since, 'date'))
  })
})
