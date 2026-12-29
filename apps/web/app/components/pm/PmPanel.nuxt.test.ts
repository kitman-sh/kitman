import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import type { PmShow } from '@kitman-sh/sdk/effect'
import { describe, expect, test } from 'vitest'
import { defineComponent, h } from 'vue'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import PmPanel from './PmPanel.vue'
import PmToggle from './PmToggle.vue'

const action = (minute: number, kind: string) => ({
  v: 1,
  at: `2026-12-10T10:0${minute}:00.000Z`,
  kind,
  subject: { type: 'mission', id: 'mission-1' },
  reason: `Because ${kind}`,
  runId: 'run-child-1'
})

const mountWith = async (
  spend: PmShow['spend'],
  newest: readonly object[] = [action(5, 'handed_on')],
  interruptions: PmShow['interruptions'] | null = { asked: 2, rated: 1, mine: 1 }
) => {
  const sent = new Array<string>()

  const respond = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(new Request(input, init).url)
    const cursor = url.searchParams.get('cursor')

    sent.push(`${url.pathname}${url.search}`)

    return Promise.resolve(
      Response.json({
        state: 'paused',
        runId: 'run-pm',
        actions: cursor === null ? { items: newest, nextCursor: 'page-2' } : { items: [action(1, 'child_started')] },
        spend,
        ...(interruptions === null ? undefined : { interruptions })
      })
    )
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', respond))]]
  })

  const wrapper = await mountSuspended(PmPanel, {
    props: { workspaceId: 'ws-1', kind: 'mission', id: 'mission-1' },
    global: { provide: { [registryKey]: registry } }
  })

  await flushPromises()

  return { wrapper, sent }
}

describe('PmPanel', () => {
  test('leaves the PM interruptions out when an older server does not send them', async () => {
    const spend = {
      tokens: { input: '0', output: '0', cached: '0' },
      unreportedAttempts: 0,
      releasedTasks: 0,
      perTask: 'none yet' as const
    }

    const { wrapper } = await mountWith(spend, [], null)

    expect(wrapper.text()).toContain('Tasks released while a PM was on')
    expect(wrapper.text()).not.toContain('PM interruptions')
  })

  test('marks the spend and its per-Task figure incomplete, and shows older actions after the newest', async () => {
    const { wrapper, sent } = await mountWith({
      tokens: { input: '1200', output: '30', cached: '0' },
      unreportedAttempts: 2,
      releasedTasks: 3,
      perTask: { input: '400', output: '10', cached: '0', incomplete: true }
    })

    expect(wrapper.text()).toContain('paused')
    expect(wrapper.text()).toContain('1,200 input, 30 output, 0 cached; incomplete: 2 Step attempts reported no tokens')
    expect(wrapper.text()).toContain('400 input, 10 output, 0 cached (incomplete)')
    expect(wrapper.text()).toContain('PM interruptions2 asked, 1 rated, 1 of 1 yours')

    const button = wrapper.findAll('button').find(item => item.text() === 'Show older actions')

    await button?.trigger('click')
    await flushPromises()

    expect(sent).toEqual([
      '/v1/workspaces/ws-1/missions/mission-1/pm',
      '/v1/workspaces/ws-1/missions/mission-1/pm?cursor=page-2'
    ])
    expect(wrapper.findAll('ol li').map(item => item.text())).toEqual([
      expect.stringContaining('Because handed_on'),
      expect.stringContaining('Because child_started')
    ])
    expect(wrapper.findAll('button').some(item => item.text() === 'Show older actions')).toBe(false)
  })

  test("shows a retried action's original failure, linking its failed Child Run", async () => {
    const { wrapper } = await mountWith(
      {
        tokens: { input: '0', output: '0', cached: '0' },
        unreportedAttempts: 0,
        releasedTasks: 0,
        perTask: 'none yet'
      },
      [
        {
          ...action(5, 'retried'),
          subject: { type: 'run', id: 'build-1' },
          failure: { runId: 'review-child-1', summary: 'The review agent submitted no Output.' }
        }
      ]
    )

    const [retried] = wrapper.findAll('ol li')

    expect(retried?.text()).toContain(
      'Original failure: Child Run review-child-1: The review agent submitted no Output.'
    )
    expect(retried?.find('a').attributes('href')).toBe('/runs/review-child-1')
  })

  test('tells a typed fact as a sentence with the names in it, and keeps an old free-text reason in its details', async () => {
    const spend = {
      tokens: { input: '0', output: '0', cached: '0' },
      unreportedAttempts: 0,
      releasedTasks: 0,
      perTask: 'none yet'
    } as const

    const { wrapper } = await mountWith(spend, [
      {
        ...action(5, 'released'),
        reason: '',
        fact: {
          kind: 'released',
          taskId: 'task-1',
          fromStateId: 'state-1',
          toStateId: 'state-2',
          cause: { kind: 'nothing-blocks' }
        },
        refs: [
          { id: 'task-1', kind: 'task', key: 'KIT-1', name: 'Ship it' },
          { id: 'state-1', kind: 'workflow_state', name: 'Backlog' },
          { id: 'state-2', kind: 'workflow_state', name: 'Ready' }
        ]
      },
      {
        ...action(4, 'released'),
        reason: '',
        fact: { kind: 'legacy', text: 'Released from Backlog to pickup state state-2' },
        refs: []
      }
    ])

    const [released, old] = wrapper.findAll('ol li')

    expect(released?.text()).toContain('PM released KIT-1 Ship it from Backlog to Ready: nothing blocks it')
    expect(released?.text()).not.toContain('state-1')
    expect(old?.find('details').text()).toContain('Released from Backlog to pickup state state-2')
  })

  test('tells what the PM does on deadlines, health, failed Releases, Runner hosts and stuck Tasks', async () => {
    const mission = { id: 'mission-1', kind: 'mission', name: 'Search' } as const
    const release = { id: 'release-1', kind: 'run', name: 'Release' } as const
    const runner = { id: 'runner-1', kind: 'runner', name: 'atlas' } as const
    const stuck = { id: 'task-1', kind: 'task', key: 'KIT-1', name: 'Ship it' } as const

    const { wrapper } = await mountWith(
      {
        tokens: { input: '0', output: '0', cached: '0' },
        unreportedAttempts: 0,
        releasedTasks: 0,
        perTask: 'none yet'
      },
      [
        {
          ...action(5, 'target_date_moved'),
          reason: '',
          fact: {
            kind: 'target_date_moved',
            missionId: mission.id,
            targetDate: '2027-01-10',
            questionId: 'question-1'
          },
          refs: [mission]
        },
        {
          ...action(4, 'update_drafted'),
          reason: '',
          fact: {
            kind: 'update_drafted',
            missionId: mission.id,
            updateId: 'update-1',
            health: 'at_risk',
            lastHealth: 'on_track',
            detail: 'the PM parked KIT-1'
          },
          refs: [mission]
        },
        {
          ...action(3, 'not_retried'),
          reason: '',
          fact: {
            kind: 'release_not_retried',
            runId: release.id,
            questionId: 'question-2',
            cause: { kind: 'refused', detail: 'Admissions are held' }
          },
          refs: [release]
        },
        {
          ...action(2, 'asked'),
          reason: '',
          fact: {
            kind: 'host_asked',
            questionId: 'question-3',
            runs: 2,
            runIds: ['run-1', 'run-2'],
            cause: { kind: 'host', hostCause: 'disk_full', runnerId: runner.id }
          },
          refs: [runner]
        },
        {
          ...action(1, 'parked'),
          reason: 'It waits on a licence.',
          fact: {
            kind: 'task_parked',
            taskId: stuck.id,
            cause: { kind: 'not-converged' },
            detail: 'It waits on a licence.'
          },
          refs: [stuck]
        }
      ]
    )

    const told = wrapper.findAll('ol li').map(item => item.text())

    expect(told).toEqual([
      expect.stringContaining('PM moved the target date of the Mission Search to 2027-01-10, as a person chose'),
      expect.stringContaining('PM drafted an Update on the Mission Search: it went from on track to at risk'),
      expect.stringContaining('PM did not retry the Release Run: Kitman refused its own attempt'),
      expect.stringContaining("PM asked a person about 2 Runs their Runner's host stopped: atlas's disk is full"),
      expect.stringContaining('PM parked KIT-1 Ship it: its work failed again after the PM acted on it')
    ])
    expect(told[4]).toContain('It waits on a licence.')
  })

  test("keeps why Kitman refused in the action's details", async () => {
    const { wrapper } = await mountWith(
      {
        tokens: { input: '0', output: '0', cached: '0' },
        unreportedAttempts: 0,
        releasedTasks: 0,
        perTask: 'none yet'
      },
      [
        {
          ...action(5, 'not_released'),
          reason: '',
          fact: {
            kind: 'not_released',
            missionId: 'mission-1',
            cause: { kind: 'refused', detail: 'Its Team has no Ready state' }
          },
          refs: [{ id: 'mission-1', kind: 'mission', name: 'Search' }]
        }
      ]
    )

    const [refused] = wrapper.findAll('ol li')

    expect(refused?.text()).toContain('PM could not release the Backlog of the Mission Search')
    expect(refused?.find('details').text()).toContain('Its Team has no Ready state')
  })

  test('shows the new state after the PM is turned off on the same page', async () => {
    let on = true

    const respond = (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)

      if (request.method === 'DELETE') {
        on = false

        return Promise.resolve(Response.json({ runId: 'run-pm', status: 'canceled' }))
      }

      return Promise.resolve(
        Response.json({
          state: on ? 'running' : 'off',
          runId: on ? 'run-pm' : null,
          actions: { items: [] },
          spend: {
            tokens: { input: '0', output: '0', cached: '0' },
            unreportedAttempts: 0,
            releasedTasks: 0,
            perTask: 'none yet'
          },
          interruptions: { asked: 0, rated: 0, mine: 0 }
        })
      )
    }

    const registry = AtomRegistry.make({
      initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', respond))]]
    })

    const subject = { workspaceId: 'ws-1', kind: 'vision', id: 'vision-1' } as const

    const page = defineComponent(() => () => [h(PmToggle, subject), h(PmPanel, subject)])

    const wrapper = await mountSuspended(page, { global: { provide: { [registryKey]: registry } } })

    await flushPromises()

    expect(wrapper.get('section[aria-labelledby="pm-panel"]').text()).toContain('Run run-pm')

    await wrapper
      .findAll('button')
      .find(item => item.text() === 'Turn off PM')
      ?.trigger('click')
    await flushPromises()

    const panel = wrapper.get('section[aria-labelledby="pm-panel"]').text()

    expect(panel).toContain('off')
    expect(panel).not.toContain('Run run-pm')
  })

  test('says none yet per released Task when none was released', async () => {
    const { wrapper } = await mountWith({
      tokens: { input: '10', output: '1', cached: '0' },
      unreportedAttempts: 0,
      releasedTasks: 0,
      perTask: 'none yet'
    })

    expect(wrapper.text()).toContain('none yet')
  })
})
