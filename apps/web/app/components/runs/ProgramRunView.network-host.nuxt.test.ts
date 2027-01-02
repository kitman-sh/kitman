import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { NetworkHostSummary, Question, RunShow } from '@kitman/core'
import { runDisplay } from '@kitman/core/run-display'
import { shownRunStatus } from '@kitman/core/run-status.test-support'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { ref } from 'vue'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import ProgramRunView from './ProgramRunView.vue'

mockNuxtImport('useAuthSessionQuery', () => () => ({
  data: ref({ actorType: 'human', userId: 'user-1', workspaceRole: 'member' })
}))

afterEach(() => vi.unstubAllGlobals())

const at = '2026-12-14T12:00:00.000Z'

let mounted = 0

const question = (extra: Partial<Question> = {}): Question => ({
  id: 'q-host',
  workspaceId: 'ws-1',
  runId: 'run',
  stepKey: 'research',
  waitId: 'wait-1',
  prompt: 'The prompt in words',
  options: ['This Run', 'This Workspace', 'Refuse'],
  recommended: 'This Run',
  networkHost: { host: 'docs.example.com', reason: 'It holds the API reference.' },
  humanOnly: true,
  acceptsDrafts: false,
  askerWriting: false,
  responderPolicy: { eligibleMemberIds: ['user-1'], allowWorkspaceAdmins: true },
  status: 'open',
  createdAt: at,
  updatedAt: at,
  ...extra
})

/** A Run whose agent Step `research` runs, displayed as Kitman displays it. */
const runAsking = (questions: readonly Question[]): RunShow => {
  const run: RunShow['run'] = {
    id: `run-host-${++mounted}`,
    workspaceId: 'ws-1',
    loopId: 'build',
    resourceVersion: 1,
    status: 'running',
    trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: at, metadata: {} },
    state: { stepStates: [], resultMetadata: {} },
    startedAt: at,
    createdAt: at,
    updatedAt: at
  }

  const steps: RunShow['steps'] = [
    {
      name: 'research',
      status: 'running',
      startedAt: at,
      attempts: [{ id: 'attempt-1', attempt: 1, status: 'running' }]
    }
  ]

  const facts = { run, steps, questions, children: [], waiting: [] }

  return {
    ...facts,
    questions: questions.map(item => ({ ...item, heldTasks: [], heldCount: 0 })),
    header: { loopTitle: 'Build' },
    display: runDisplay({ ...facts, claimed: true, runnerOnline: true, failedChecks: [] }),
    projectedStatus: shownRunStatus(),
    graph: { columns: [], needs: [] },
    activities: [],
    artifacts: [],
    findings: [],
    events: [],
    evidence: [],
    steers: [],
    closures: []
  }
}

const mountRun = async (shown: RunShow, hosts: () => Response) => {
  const requests: { readonly path: string; readonly body?: string }[] = []

  const answer = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const { pathname, search } = new URL(request.url)

    requests.push({
      path: `${pathname}${search}`,
      ...(request.method === 'POST' ? { body: await request.text() } : undefined)
    })

    if (pathname.endsWith('/overview')) return Response.json(shown)

    if (pathname.endsWith('/network-hosts')) return hosts()

    if (pathname.endsWith('/teams'))
      return Response.json({ items: [{ id: 'team-1', name: 'Platform', isMember: true }] })

    if (pathname.endsWith('/teams/team-1'))
      return Response.json({ id: 'team-1', members: [{ id: 'user-2', name: 'Grace' }], nonMembers: [] })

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

  return { wrapper, requests }
}

const noHosts = () => Response.json({ items: [] })

const button = (wrapper: VueWrapper, label: string) =>
  wrapper.findAll('button').filter(candidate => candidate.text() === label)

describe('the page of a Run whose agent asked for a host', () => {
  test('shows the Run as working, not as waiting, beside the open request', async () => {
    const { wrapper } = await mountRun(runAsking([question()]), noHosts)
    const header = wrapper.get('header').text()

    expect(header).toContain('Running')
    expect(header).not.toMatch(/Needs you|Waiting on you/u)
    expect(wrapper.get('[data-host]').text()).toBe('docs.example.com')

    wrapper.unmount()
  })

  test('answers the request with one press, once on the page', async () => {
    const shown = runAsking([question()])
    const { wrapper, requests } = await mountRun(shown, noHosts)

    expect(button(wrapper, 'Allow')).toHaveLength(1)
    await button(wrapper, 'Allow')[0]?.trigger('click')
    await flushPromises()

    const [sent] = requests.filter(({ path }) => path.endsWith('/answer'))

    expect(JSON.parse(sent?.body ?? '{}')).toMatchObject({ value: 'This Run', question: 'q-host' })

    wrapper.unmount()
  })

  test('lists the hosts allowed for the Run, with who allowed them', async () => {
    const shown = runAsking([])

    const allowed: NetworkHostSummary = {
      host: 'docs.example.com',
      effect: 'allow',
      runId: shown.run.id,
      addedByActorType: 'human',
      addedByActorId: 'user-2',
      addedAt: at
    }

    const { wrapper, requests } = await mountRun(shown, () => Response.json({ items: [allowed] }))

    await vi.waitFor(() => expect(wrapper.get('[data-run-hosts]').text()).toContain('Grace'))
    expect(wrapper.get('[data-run-hosts]').text()).toContain('docs.example.com')
    expect(requests.map(({ path }) => path)).toContain(`/v1/workspaces/ws-1/network-hosts?runId=${shown.run.id}`)

    wrapper.unmount()
  })

  test('says so when the hosts could not be read, and nothing when there are none', async () => {
    const none = await mountRun(runAsking([]), noHosts)

    expect(none.wrapper.find('[data-run-hosts]').exists()).toBe(false)
    none.wrapper.unmount()

    const failed = await mountRun(runAsking([]), () => new Response('no', { status: 403 }))

    await vi.waitFor(() => expect(failed.wrapper.get('[data-run-hosts]').text()).toContain('could not be read'), 5_000)
    failed.wrapper.unmount()
  })
})
