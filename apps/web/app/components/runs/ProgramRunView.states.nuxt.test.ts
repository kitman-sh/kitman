import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { RunActionSummary, RunDisplayState, RunGraphNode, RunShow } from '@kitman/core'
import { shownRunStatus } from '@kitman/core/run-status.test-support'
import { shownTaskStatus } from '@kitman/core/task-status.test-support'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import ProgramRunView from './ProgramRunView.vue'

afterEach(() => vi.unstubAllGlobals())

const at = '2026-11-14T12:00:00.000Z'

const rawFailure =
  'StepFailed: Step "merge-change-request:2" failed: GitLab refused to merge ChangeRequest "01a1ccde-4f1a-7c2e-9b3d-5a6e7f809102": the pipeline must succeed'

const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

const agentStep = (name: string, status: RunGraphNode['status']): RunGraphNode => ({
  id: `agent_work/${name}`,
  name,
  kind: 'agent',
  status,
  startedAt: at,
  ...(status === 'running' ? undefined : { endedAt: at }),
  attempts: [
    {
      id: `attempt-${name}`,
      attempt: 1,
      status: status === 'succeeded' || status === 'running' ? status : 'failed'
    }
  ]
})

let mounted = 0

const runIn = (
  state: RunDisplayState,
  status: RunShow['run']['status'],
  extra: Partial<RunShow> = {},
  run: Partial<RunShow['run']> = {}
): RunShow => ({
  run: {
    id: `run-${state}-${++mounted}`,
    workspaceId: 'ws-1',
    teamId: 'team-1',
    loopId: 'build',
    resourceVersion: 1,
    status,
    trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: at, metadata: {} },
    state: { stepStates: [], resultMetadata: {} },
    startedAt: at,
    createdAt: at,
    updatedAt: at,
    ...run
  },
  header: { loopTitle: 'Build' },
  display: { state, retried: false },
  projectedStatus: shownRunStatus(state),
  graph: { columns: [], needs: [] },
  steps: [],
  questions: [],
  children: [],
  activities: [],
  artifacts: [],
  findings: [],
  events: [],
  evidence: [],
  steers: [],
  waiting: [],
  closures: [],
  ...extra
})

const stop: RunActionSummary = { id: 'stop', title: 'Stop', kind: 'stop' }

const resume: RunActionSummary = { id: 'resume', title: 'Resume', kind: 'resume' }

const handOff: RunActionSummary = {
  id: 'code-quality',
  title: 'Improve code quality',
  kind: 'offer',
  loop: 'code-quality'
}

const teamTask: TeamTask = {
  id: 'task-1',
  key: 'PLA-1',
  workspaceId: 'ws-1',
  team: { id: 'team-1', key: 'PLA', name: 'Platform' },
  number: 1,
  title: 'Ship it',
  acceptanceCriteria: [],
  state: { id: 's1', name: 'Backlog', category: 'backlog', position: 0, color: '#94a3b8', agentPickup: false },
  projectedStatus: shownTaskStatus({ name: 'Backlog', category: 'backlog' }),
  priority: 'none',
  creator: { type: 'human', id: 'user-1' },
  origin: { kind: 'manual' },
  labels: [],
  type: { id: 'type-feature', name: 'Feature', color: '#5e6ad2', outcome: 'feature', defaultLoop: 'build' },
  sortKey: '0000000001',
  createdAt: at,
  updatedAt: at,
  revision: 1
}

const mountRun = async (shown: RunShow, actions: readonly RunActionSummary[]) => {
  const answer = async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : input.toString()

    if (url.includes('/overview')) return Response.json(shown)

    if (url.endsWith('/actions')) return Response.json({ items: actions })

    if (url.includes('/workspaces/') && url.endsWith(`/tasks/${teamTask.id}`)) return Response.json(teamTask)

    return Response.json({ items: [], files: [] })
  }

  vi.stubGlobal('fetch', answer)

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', answer))]]
  })

  const wrapper = await mountSuspended(ProgramRunView, {
    props: { runId: shown.run.id },
    route: `/runs/${shown.run.id}`,
    attachTo: document.body,
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 50))
  await flushPromises()

  return wrapper
}

const hidden = (element: Element) =>
  element instanceof HTMLElement &&
  (element.hidden || element.getAttribute('aria-hidden') === 'true' || getComputedStyle(element).display === 'none')

/** The text a person sees without expanding anything: closed `<details>` show only their summary. */
const visibleText = (element: Element): string =>
  [...element.childNodes]
    .map(child => {
      if (child.nodeType === Node.TEXT_NODE) return child.textContent ?? ''

      if (!(child instanceof Element) || hidden(child)) return ''

      if (child instanceof HTMLDetailsElement && !child.open)
        return [...child.children].flatMap(part => (part.tagName === 'SUMMARY' ? [visibleText(part)] : [])).join(' ')

      return visibleText(child)
    })
    .join(' ')

/** Opens what `selector` holds collapsed, a closed `<details>` or a control with aria-expanded="false". */
const expand = async (wrapper: VueWrapper, selector: string) => {
  const region = wrapper.get(selector)
  const closed = region.find('details:not([open])')
  const details = closed.exists() ? closed.element : undefined

  if (details instanceof HTMLDetailsElement) {
    details.open = true
    details.dispatchEvent(new Event('toggle'))
  } else await region.get('[aria-expanded="false"]').trigger('click')

  await flushPromises()
  await wrapper.vm.$nextTick()
}

const headerActions = (wrapper: VueWrapper) => wrapper.get('header .kitman-run-actions')

const headerButtons = (wrapper: VueWrapper) =>
  headerActions(wrapper)
    .findAll('button, a')
    .map(button => button.text().trim())
    .filter(label => label !== '')

describe('KIT-351: Run pages are consistent across Stopped, Partial, Failed, Queued and Running', () => {
  test('every state leads with its action from the one place in the header', async () => {
    const cases: readonly [RunShow, readonly RunActionSummary[], string][] = [
      [runIn('queued', 'pending'), [stop], 'Stop'],
      [
        runIn('running', 'running', { graph: { columns: [[agentStep('implement', 'running')]], needs: [] } }),
        [stop],
        'Stop'
      ],
      [runIn('stopped', 'canceled'), [resume], 'Resume'],
      [
        runIn('failed', 'failed', { graph: { columns: [[agentStep('implement', 'failed')]], needs: [] } }),
        [resume],
        'Retry'
      ]
    ]

    const leads: Record<string, boolean> = {}

    for (const [shown, actions, lead] of cases) {
      const wrapper = await mountRun(shown, actions)

      leads[shown.display.state] = headerButtons(wrapper).includes(lead)
      wrapper.unmount()
    }

    expect(leads).toEqual({ queued: true, running: true, stopped: true, failed: true })
  })

  test('a Partial Run offers its next action in the header, not only in a menu', async () => {
    const shown = runIn('partial', 'completed', {
      graph: { columns: [[agentStep('implement', 'succeeded')], [agentStep('docs', 'failed')]], needs: [] }
    })

    const wrapper = await mountRun(shown, [handOff])

    expect(headerButtons(wrapper)).toContain('Improve code quality')

    wrapper.unmount()
  })

  test('a Partial Run of a Task with no offer leads with a new Run of its Loop, and can hand the Task to another Loop', async () => {
    const shown = runIn(
      'partial',
      'completed',
      { graph: { columns: [[agentStep('implement', 'succeeded')], [agentStep('docs', 'failed')]], needs: [] } },
      { taskId: teamTask.id }
    )

    const wrapper = await mountRun(shown, [])

    expect(headerButtons(wrapper)).toEqual(expect.arrayContaining(['Run again', 'Another Loop']))

    wrapper.unmount()
  })

  test('a Partial Run without a Task or an offer still leads with a new Run of its Loop and offers another Loop', async () => {
    const shown = runIn('partial', 'completed', {
      graph: { columns: [[agentStep('implement', 'succeeded')], [agentStep('docs', 'failed')]], needs: [] }
    })

    const wrapper = await mountRun(shown, [])

    expect(headerButtons(wrapper)).toEqual(expect.arrayContaining(['Run again', 'Another Loop']))

    wrapper.unmount()
  })

  test.each([
    ['failed', 'failed'],
    ['stopped', 'canceled']
  ] as const)('a %s Run shows nothing called Live', async (state, status) => {
    const wrapper = await mountRun(
      runIn(state, status, { graph: { columns: [[agentStep('implement', 'failed')]], needs: [] } }),
      [resume]
    )

    expect(visibleText(wrapper.element)).not.toMatch(/\bLive\b/)

    wrapper.unmount()
  })

  test('a running Run still shows Live', async () => {
    const wrapper = await mountRun(
      runIn('running', 'running', { graph: { columns: [[agentStep('implement', 'running')]], needs: [] } }),
      [stop]
    )

    expect(visibleText(wrapper.element)).toMatch(/\bLive\b/)

    wrapper.unmount()
  })

  test('a queued Run says which check was ended as stalled, for how long it was silent and on which try', async () => {
    const wrapper = await mountRun(
      runIn('queued', 'running', {
        stalledChecks: [{ step: 'verify', check: 'integration', silentMs: 600_000, attempt: 2, stalledAt: at }]
      }),
      [stop]
    )

    expect(visibleText(wrapper.element)).toContain(
      'verify integration: ended as stalled on try 2, after 10m with no output and no CPU time'
    )

    wrapper.unmount()
  })

  test('a failed Run shows the output tail of a failed deploy command', async () => {
    const wrapper = await mountRun(
      runIn('failed', 'failed', {
        failedDeploys: [
          {
            id: 'verification-deploy-1',
            step: 'run/command',
            status: 'failed',
            exitCode: 1,
            outputTail: 'step 1: building\nerror: migration failed on column foo',
            recordedAt: at
          }
        ]
      }),
      [resume]
    )

    const text = visibleText(wrapper.element)

    expect(text).toContain('A deploy command failed')
    expect(text).toContain('run/command · failed (exit code 1)')
    expect(text).toContain('error: migration failed on column foo')

    wrapper.unmount()
  })

  test('a Stopped Run with no Steps says neither "0 Steps so far" nor "The Run stopped here."', async () => {
    const wrapper = await mountRun(runIn('stopped', 'canceled'), [resume])
    const steps = visibleText(wrapper.get('[aria-label="Steps"]').element)

    expect(steps).not.toContain('so far')
    expect(steps).not.toContain('0 Steps')
    expect(steps).not.toContain('The Run stopped here.')

    wrapper.unmount()
  })

  test('a long Partial summary collapses after a few lines and expands on request', async () => {
    const unsettled = Array.from({ length: 8 }, (_, index) => `Finding ${index + 1}: left open`)

    const shown = runIn(
      'partial',
      'completed',
      { graph: { columns: [[agentStep('implement', 'succeeded')]], needs: [] } },
      { output: { settled: false, unsettled } }
    )

    const wrapper = await mountRun(shown, [])
    const banner = wrapper.get('.kitman-run-banner')

    expect(banner.text()).toContain('Finished with parts missing')
    expect(banner.find('[aria-expanded="false"], details:not([open]) > summary').exists()).toBe(true)

    await expand(wrapper, '.kitman-run-banner')

    expect(wrapper.get('.kitman-run-banner').text()).toContain('Finding 8: left open')

    wrapper.unmount()
  })

  test('a failure banner leads with a human summary and keeps the raw message behind an expander', async () => {
    const shown = runIn(
      'failed',
      'failed',
      {
        graph: {
          columns: [
            [agentStep('implement', 'succeeded')],
            [{ ...agentStep('merge-change-request:2', 'failed'), kind: 'activity' }]
          ],
          needs: []
        }
      },
      { failureSummary: rawFailure }
    )

    const wrapper = await mountRun(shown, [resume])
    const banner = wrapper.get('.kitman-run-banner')
    const lead = visibleText(banner.element)

    expect(lead.trim()).not.toBe('')
    expect(lead).not.toContain('StepFailed')
    expect(lead).not.toMatch(uuid)

    await expand(wrapper, '.kitman-run-banner')

    expect(wrapper.get('.kitman-run-banner').text()).toContain(rawFailure)

    wrapper.unmount()
  })
})
