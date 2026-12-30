import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { shownMissionStatus } from '@kitman/core/mission-status.test-support'
import { KitmanEffectClient, type Measure, type Vision } from '@kitman-sh/sdk/effect'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import VisionsPage from '~/pages/visions/index.vue'
import VisionRoutePage from '~/pages/visions/[id].vue'
import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { forgetUnheld } from '~~/test/forget-unheld'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import { measureChart, visionAtom, visionMeasuresAtom } from '~/utils/visions'
import VisionPage from './VisionPage.vue'

mockNuxtImport('useSelectedWorkspaceId', () => () => ref('ws-1'))

/** The PM panel's read: a running PM with one action and spend per released Task. */
const pmShown = {
  state: 'running',
  runId: 'run-pm-1',
  actions: {
    items: [
      {
        v: 1,
        at: '2026-12-10T10:05:00.000Z',
        kind: 'retried',
        subject: { type: 'run', id: 'build-1' },
        reason: 'Retried once after AgentBackendRefusal in implement',
        runId: 'run-child-1'
      }
    ]
  },
  spend: {
    tokens: { input: '1000', output: '100', cached: '10' },
    unreportedAttempts: 0,
    releasedTasks: 2,
    perTask: { input: '500', output: '50', cached: '5', incomplete: false }
  },
  interruptions: { asked: 3, rated: 2, mine: 1 }
}

const growth: Vision = {
  id: 'growth',
  name: 'Growth',
  status: 'active',
  progress: { completed: 3, total: 4 },
  health: { off_track: 0, at_risk: 0, on_track: 1, no_update: 0 },
  projects: [
    {
      id: 'launch',
      name: 'Launch',
      status: 'active',
      progress: { completed: 3, total: 4 },
      health: 'on_track',
      projectedStatus: shownMissionStatus('active', { completed: 3, total: 4 })
    }
  ],
  removedVisionLinks: [],
  visibility: 'workspace',
  memberIds: [],
  activatedAt: '2026-01-05T09:00:00.000Z',
  revision: 1
}

const projectOf = (id: string, name: string) => ({
  id,
  name,
  status: 'planned',
  milestones: [],
  progress: { completed: 0, total: 0 },
  teams: [],
  removedVisionLinks: [],
  visibility: 'workspace',
  memberIds: [],
  revision: 1
})

const weeklyUsers: Measure = {
  id: 'users',
  visionId: 'growth',
  name: 'Weekly users',
  unit: 'users',
  direction: 'up',
  target: 100,
  source: 'recorded',
  latest: {
    value: 60,
    at: '2026-12-02T00:00:00.000Z',
    recordedAt: '2026-12-02T00:00:00.000Z',
    recorder: { type: 'human', id: 'ada' }
  },
  values: [
    {
      value: 40,
      at: '2026-12-01T00:00:00.000Z',
      recordedAt: '2026-12-01T00:00:00.000Z',
      recorder: { type: 'human', id: 'ada' }
    },
    {
      value: 60,
      at: '2026-12-02T00:00:00.000Z',
      recordedAt: '2026-12-02T00:00:00.000Z',
      recorder: { type: 'agent', id: 'agent-1' }
    }
  ]
}

const openBugs: Measure = {
  id: 'bugs',
  visionId: 'growth',
  name: 'Open bugs',
  unit: 'bugs',
  direction: 'down',
  target: 0,
  source: 'open_bugs',
  values: []
}

const openBugsCounts = 'Open Tasks of type Bug in the Teams of this Vision'

const overdueFallback = 'A value is overdue because Kitman should have recorded one.'

let measures: Measure[] = [weeklyUsers, openBugs]

const missionProposal = (id: string, name: string, rank: number, status: 'proposed' | 'approved' = 'proposed') => ({
  proposal: {
    id,
    workspaceId: 'ws-1',
    teamId: 'platform',
    target: { type: 'mission', id: 'growth' },
    title: name,
    summary: `${name} promise`,
    status,
    riskLevel: 'medium',
    approvalPolicy: {
      mode: 'require_workspace_owner_or_admin',
      autonomousAgentApprovalAllowed: false,
      deniedViolationCodes: []
    },
    proposedByActorType: 'agent',
    proposedByActorId: 'pm',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z'
  },
  revision: {
    id: `${id}-r1`,
    proposalId: id,
    revisionNumber: 1,
    payload: {
      mission: {
        name,
        promise: `${name} promise`,
        scope: { in: [`${name} in`], out: [`${name} out`] },
        rationale: `${name} moves Weekly users`,
        measureIds: ['users'],
        rank,
        teamId: 'platform'
      }
    },
    renderedDiff: { format: 'summary', title: name, summary: name, sections: [], refs: [] },
    riskSummary: { level: 'medium', summary: 'Creates a Mission.', reasons: [] },
    createdByActorType: 'agent',
    createdByActorId: 'pm',
    createdAt: '2026-12-01T00:00:00.000Z'
  }
})

let missionProposals = [
  missionProposal('second', 'Onboarding', 2),
  missionProposal('first', 'Faster triage', 1, 'approved')
]

type Sent = { method: string; path: string; body: unknown }

const sent = new Array<Sent>()

let visionStatus = 200

let measuresStatus = 200

const registryFor = (vision: Vision) => {
  const respond = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const path = new URL(request.url).pathname

    if (request.method !== 'GET') {
      const text = await request.text()

      sent.push({ method: request.method, path, body: text === '' ? undefined : JSON.parse(text) })

      if (path.startsWith('/v1/proposals/')) {
        const decided = missionProposals.find(item => path.includes(`/${item.proposal.id}/`))

        if (path.endsWith('/approve')) return Response.json({ ...decided?.proposal, status: 'approved' })

        return Response.json({
          id: 'application-1',
          proposalId: decided?.proposal.id,
          revisionId: decided?.revision.id,
          action: path.endsWith('/apply') ? 'applied' : 'rejected',
          target: decided?.proposal.target,
          appliedByActorType: 'human',
          appliedByActorId: 'ada',
          appliedAt: '2026-12-02T00:00:00.000Z',
          ...(path.endsWith('/apply') ? { missionId: 'mission-new' } : undefined)
        })
      }

      return Response.json(path.endsWith('/values') ? { recorded: weeklyUsers.latest, measure: weeklyUsers } : vision)
    }

    if (path === `/v1/workspaces/ws-1/visions/${vision.id}/measures`)
      return measuresStatus === 200
        ? Response.json({ items: measures })
        : Response.json({ message: 'Measures not read' }, { status: measuresStatus })

    if (path === `/v1/visions/${vision.id}/mission-proposals`) return Response.json({ items: missionProposals })

    if (path === '/v1/workspaces/ws-1/teams') return Response.json({ items: [{ id: 'platform', name: 'Platform' }] })

    if (path === `/v1/workspaces/ws-1/visions/${vision.id}`)
      return visionStatus === 200
        ? Response.json(vision)
        : Response.json({ message: 'Vision not read' }, { status: visionStatus })

    if (path.endsWith('/missions'))
      return Response.json({
        items: [
          projectOf('launch', 'Launch'),
          projectOf('docs', 'Docs'),
          { ...projectOf('api', 'API'), visionId: 'quality' }
        ]
      })

    if (path.endsWith('/pm')) return Response.json(pmShown)

    return Response.json({ items: [] })
  }

  return AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', respond))]]
  })
}

// SAFETY: an InjectionKey is the symbol Vue provides the value under.
const providing = (registry: AtomRegistry.AtomRegistry) => ({ provide: { [registryKey as symbol]: registry } })

const mountVision = async (vision: Vision = growth) => {
  const registry = registryFor(vision)

  const wrapper = await mountSuspended(VisionPage, {
    props: { workspaceId: 'ws-1', visionId: vision.id },
    attachTo: document.body,
    global: providing(registry)
  })

  await flushPromises()

  return Object.assign(wrapper, { registry })
}

const shownFor = { 404: 'Vision not read', 503: 'Kitman is having trouble right now' } as const

const mountMeasure = async (measure: Measure) => {
  measures = [measure]

  const wrapper = await mountVision()

  return wrapper.get('ul[aria-label="Measures"] > li')
}

/** Reads the Vision again and waits until the page shows this answer, not an earlier one. */
const readAgainAnswering = async (wrapper: Awaited<ReturnType<typeof mountVision>>, status: keyof typeof shownFor) => {
  await forgetUnheld()
  visionStatus = status
  wrapper.registry.refresh(visionAtom('ws-1')('growth'))
  await vi.waitFor(() => expect(wrapper.text()).toContain(shownFor[status]), { timeout: 10_000 })
}

afterEach(() => {
  visionStatus = 200
  measuresStatus = 200
  measures = [weeklyUsers, openBugs]
  missionProposals = [
    missionProposal('second', 'Onboarding', 2),
    missionProposal('first', 'Faster triage', 1, 'approved')
  ]
  sent.length = 0
  document.body.innerHTML = ''
})

enableAutoUnmount(afterEach)

describe('a Vision page', () => {
  test("shows its PM panel: the PM's state, spend per released Task and actions", async () => {
    const wrapper = await mountVision()

    const panel = wrapper.get('section[aria-labelledby="pm-panel"]')

    expect(panel.text()).toContain('running')
    expect(panel.text()).toContain('Run run-pm-1')
    expect(panel.text()).toContain('1,000 input, 100 output, 10 cached')
    expect(panel.text()).toContain('PM interruptions3 asked, 2 rated, 1 of 2 yours')
    expect(panel.text()).toContain('500 input, 50 output, 5 cached')
    expect(panel.get('ol[aria-label="PM actions, newest first"]').text()).toContain(
      'Retried once after AgentBackendRefusal in implement'
    )
  })

  test('saves a new name, sending only the name', async () => {
    const wrapper = await mountVision()
    const name = wrapper.get('input#vision-name')

    await name.setValue('Growth 2027')
    await flushPromises()

    expect(sent).toEqual([
      { method: 'PATCH', path: '/v1/workspaces/ws-1/visions/growth', body: { name: 'Growth 2027' } }
    ])
  })

  test('lists its open mission Proposals by rank, each with its Promise, scope, rationale and Team', async () => {
    const wrapper = await mountVision()
    const listed = wrapper.findAll('ol[aria-label="Proposed Missions"] > li')

    expect(listed.map(item => item.get('.font-medium').text())).toEqual(['Faster triage', 'Onboarding'])
    expect(listed[0]?.text()).toContain('#1')
    expect(listed[0]?.text()).toContain('Faster triage promise')
    expect(listed[0]?.text()).toContain('Faster triage in')
    expect(listed[0]?.text()).toContain('Faster triage out')
    expect(listed[0]?.text()).toContain('Faster triage moves Weekly users')
    expect(listed[0]?.text()).toContain('Platform')
    expect(listed[1]?.find('button[aria-label="Accept Onboarding"]').exists()).toBe(true)
    expect(listed[1]?.find('button[aria-label="Reject Onboarding"]').exists()).toBe(true)
    expect(listed[0]?.find('button[aria-label="Reject Faster triage"]').exists()).toBe(false)
  })

  test('accepts a proposed Mission by approving it and applying its latest revision', async () => {
    const wrapper = await mountVision()

    await wrapper.get('button[aria-label="Accept Onboarding"]').trigger('click')
    await flushPromises()

    expect(sent).toEqual([
      { method: 'POST', path: '/v1/proposals/second/approve', body: { revisionId: 'second-r1' } },
      { method: 'POST', path: '/v1/proposals/second/apply', body: { revisionId: 'second-r1' } }
    ])
  })

  test("accepts a proposed Mission through the SDK's acceptMissionProposal, as the CLI does", async () => {
    const accept = vi.spyOn(KitmanEffectClient.prototype, 'acceptMissionProposal')

    try {
      const wrapper = await mountVision()

      await wrapper.get('button[aria-label="Accept Onboarding"]').trigger('click')
      await flushPromises()

      expect(accept).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'second' }), 'second-r1')
    } finally {
      accept.mockRestore()
    }
  })

  test('applies an approved proposed Mission without approving it again', async () => {
    const wrapper = await mountVision()

    await wrapper.get('button[aria-label="Accept Faster triage"]').trigger('click')
    await flushPromises()

    expect(sent).toEqual([{ method: 'POST', path: '/v1/proposals/first/apply', body: { revisionId: 'first-r1' } }])
  })

  test('rejects a proposed Mission, sending its latest revision', async () => {
    const wrapper = await mountVision()

    await wrapper.get('button[aria-label="Reject Onboarding"]').trigger('click')
    await flushPromises()

    expect(sent).toEqual([{ method: 'POST', path: '/v1/proposals/second/reject', body: { revisionId: 'second-r1' } }])
  })

  test('says so when no Mission is proposed for it', async () => {
    missionProposals = []

    const wrapper = await mountVision()

    expect(wrapper.text()).toContain('No Missions proposed for this Vision.')
  })

  test('has a Memory section to add Memory about the Vision', async () => {
    const wrapper = await mountVision()
    const section = wrapper.get('section[aria-labelledby="vision-memory"]')

    expect(section.text()).toContain('No Memory about this Vision yet.')
    expect(section.find('textarea#vision-memory-new').exists()).toBe(true)
  })

  test('labels its status, owner and target date', async () => {
    const wrapper = await mountVision()
    const labels = wrapper.findAll('label').map(label => label.text())

    expect(labels).toEqual(expect.arrayContaining(['Status', 'Owner', 'Target date']))
  })

  test('says what its progress counts', async () => {
    const wrapper = await mountVision()

    expect(wrapper.text()).toContain('3 of 4 Tasks done')
  })

  test('links each of its Missions to the Mission page, and takes one out', async () => {
    const wrapper = await mountVision()
    const launch = wrapper.get('ul[aria-label="Missions in Growth"] a')

    expect(launch.attributes('href')).toBe('/missions/launch')

    await wrapper.get('button[aria-label="Take Launch out of Growth"]').trigger('click')
    await flushPromises()

    expect(sent).toEqual([
      { method: 'DELETE', path: '/v1/workspaces/ws-1/visions/growth/missions/launch', body: undefined }
    ])
  })

  test('offers only the Missions not in it to add, saying adding one moves it from another Vision', async () => {
    const wrapper = await mountVision()

    expect(wrapper.get('#vision-add-replaces').text()).toBe(
      'A Mission serves one Vision, so adding one here takes it out of any other.'
    )

    await wrapper.get('button[aria-label="Add a Mission"]').trigger('click')
    await flushPromises()

    const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')]

    expect(options.map(option => option.textContent?.trim())).toEqual(['Docs', 'APILeaves the Vision it serves'])

    options[0]?.click()
    await flushPromises()

    expect(sent).toEqual([{ method: 'PUT', path: '/v1/workspaces/ws-1/visions/growth/missions/docs', body: undefined }])
  })

  test('shows an empty state, not a 0% meter, when it has no Missions', async () => {
    const wrapper = await mountVision({ ...growth, projects: [], progress: { completed: 0, total: 0 } })

    expect(wrapper.text()).toContain('No Missions in this Vision yet')
    expect(wrapper.text()).not.toContain('0%')
    expect(wrapper.find('[role="progressbar"]').exists()).toBe(false)
  })

  test('lists the removed links the API shows its reader, each to its Mission', async () => {
    const wrapper = await mountVision({
      ...growth,
      removedVisionLinks: [
        {
          projectId: 'docs',
          projectName: 'Docs',
          visionId: 'growth',
          visionName: 'Growth',
          linkedAt: '2026-01-01T00:00:00.000Z',
          removedAt: '2026-02-01T00:00:00.000Z'
        }
      ]
    })

    const removed = wrapper.get('ul[aria-labelledby="vision-removed-links"]')

    expect(removed.text()).toBe('Docs')
    expect(removed.get('a').attributes('href')).toBe('/missions/docs')
  })

  test('stops showing the Vision and its removed links once the API no longer shows it, even after another failure', async () => {
    const wrapper = await mountVision({
      ...growth,
      removedVisionLinks: [
        {
          projectId: 'docs',
          projectName: 'Docs',
          visionId: 'growth',
          visionName: 'Growth',
          linkedAt: '2026-01-01T00:00:00.000Z',
          removedAt: '2026-02-01T00:00:00.000Z'
        }
      ]
    })

    expect(wrapper.find('#vision-removed-links').exists()).toBe(true)

    for (const status of [404, 503] as const) {
      await readAgainAnswering(wrapper, status)

      expect(wrapper.find('#vision-removed-links').exists()).toBe(false)
      expect(wrapper.text()).toContain('The Vision could not be read')
    }
  })

  test('shows no removed links from a Vision as last read, when reading it again failed', async () => {
    const wrapper = await mountVision({
      ...growth,
      removedVisionLinks: [
        {
          projectId: 'docs',
          projectName: 'Docs',
          visionId: 'growth',
          visionName: 'Growth',
          linkedAt: '2026-01-01T00:00:00.000Z',
          removedAt: '2026-02-01T00:00:00.000Z'
        }
      ]
    })

    await readAgainAnswering(wrapper, 503)

    expect(wrapper.text()).toContain('Showing the Vision as last read')
    expect(wrapper.find('#vision-removed-links').exists()).toBe(false)
  })

  test('shows nothing of removed links when the API shows the reader none', async () => {
    const wrapper = await mountVision()

    expect(wrapper.find('#vision-removed-links').exists()).toBe(false)
  })
})

describe('the Vision routes', () => {
  test('serve the Vision list and page under /visions, and /initiatives is no route', () => {
    const router = useRouter()

    expect(router.resolve('/visions').matched.map(route => route.path)).toEqual(['/visions'])
    expect(router.resolve('/visions/growth').matched.map(route => route.path)).toEqual(['/visions/:id()'])
    expect(router.resolve('/initiatives').matched).toEqual([])
    expect(router.resolve('/initiatives/growth').matched).toEqual([])
  })

  test('renders the Vision the API gives for /visions/growth in the selected Workspace', async () => {
    const wrapper = await mountSuspended(VisionRoutePage, {
      route: '/visions/growth',
      global: providing(registryFor(growth))
    })

    await flushPromises()

    expect(wrapper.get<HTMLInputElement>('input#vision-name').element.value).toBe('Growth')
    expect(wrapper.get('ul[aria-label="Missions in Growth"] a').attributes('href')).toBe('/missions/launch')
  })

  test('renders the Vision list page', async () => {
    const wrapper = await mountSuspended(VisionsPage, {
      route: '/visions',
      global: providing(registryFor(growth))
    })

    expect(wrapper.get('h1').text()).toBe('Visions')
  })

  test('shows each measure with its latest value, target, direction and a chart of its values', async () => {
    const wrapper = await mountVision()
    const list = wrapper.get('ul[aria-label="Measures"]')

    expect(list.text()).toContain('Weekly users')
    expect(list.text()).toContain('Latest: 60 users')
    expect(list.text()).toContain('Target: 100')
    expect(list.text()).toContain('Higher is better')
    expect(list.find('svg[aria-label="Weekly users: 2 values since the Vision first became active"]').exists()).toBe(
      true
    )
    expect(list.text()).toContain('Open bugs')
    expect(list.text()).toContain('Latest: none yet')
    expect(list.text()).toContain('Lower is better')
    expect(list.text()).toContain('Kitman records this')
    expect(wrapper.find('input#measure-value-bugs').exists()).toBe(false)
  })

  test('shows what a catalog measure counts beside its value', async () => {
    const row = await mountMeasure({
      ...openBugs,
      unit: 'count',
      counts: openBugsCounts,
      latest: {
        value: 2,
        at: '2026-12-02T00:00:00.000Z',
        recordedAt: '2026-12-02T00:00:00.000Z',
        recorder: { type: 'system', id: 'kitman' }
      }
    })

    expect(row.text()).toContain('Latest: 2 count')
    expect(row.text()).toContain('Target: 0')
    expect(row.text()).toContain('Lower is better')
    expect(row.get('[data-measure-counts]').text()).toBe(openBugsCounts)
    expect(row.get('[data-measure-counts]').classes()).toContain('text-muted')
    expect(row.find('.text-warning').exists()).toBe(false)
  })

  test.each([
    { given: 'its reason', reason: { overdueReason: 'A Bug closed an hour ago.' }, shown: 'A Bug closed an hour ago.' },
    { given: 'no reason', reason: {}, shown: overdueFallback }
  ])('warns that a catalog measure is overdue, given $given', async ({ reason, shown }) => {
    const row = await mountMeasure({ ...openBugs, counts: openBugsCounts, noValue: 'overdue', ...reason })

    expect(row.findAll('.text-warning').map(warning => warning.text())).toEqual(['Latest: overdue', shown])
    expect(row.get('[data-measure-counts]').text()).toBe(openBugsCounts)
  })

  test.each([
    { noValue: 'no_change', shown: 'Latest: no counted change yet' },
    { noValue: 'awaiting_schedule', shown: 'Latest: awaiting recording schedule' },
    { noValue: 'hidden', shown: 'Latest: values hidden from some Vision readers' }
  ] as const)('says why a catalog measure has no value: $noValue', async ({ noValue, shown }) => {
    const row = await mountMeasure({ ...openBugs, counts: openBugsCounts, noValue })

    expect(row.text()).toContain(shown)
    expect(row.get('[data-measure-counts]').text()).toBe(openBugsCounts)
    expect(row.find('.text-warning').exists()).toBe(false)
  })

  test.each([{ noValue: 'unrecorded' as const }, {}])(
    'offers to record a value of a recorded measure without one, given %o',
    async why => {
      const { latest: _, ...unrecorded } = weeklyUsers
      const row = await mountMeasure({ ...unrecorded, values: [], ...why })

      expect(row.text()).toContain('Latest: none yet')
      expect(row.find('input#measure-value-users').exists()).toBe(true)
      expect(row.find('[data-measure-counts]').exists()).toBe(false)
      expect(row.find('.text-warning').exists()).toBe(false)
    }
  )

  test('records a value inline, sending only the value', async () => {
    const wrapper = await mountVision()

    await wrapper.get('input#measure-value-users').setValue('75')
    await wrapper.get('ul[aria-label="Measures"] form').trigger('submit')
    await flushPromises()

    expect(sent).toEqual([
      { method: 'POST', path: '/v1/workspaces/ws-1/visions/growth/measures/users/values', body: { value: 75 } }
    ])
  })

  test('says so when the Vision has no measures yet', async () => {
    measures = []

    const wrapper = await mountVision()

    expect(wrapper.text()).toContain('No measures yet')
  })

  test('charts a measure with one value, marking it', async () => {
    measures = [{ ...weeklyUsers, values: weeklyUsers.values.slice(1) }]

    const wrapper = await mountVision()
    const chart = wrapper.get('svg[aria-label="Weekly users: 1 value since the Vision first became active"]')

    expect(chart.find('circle').exists()).toBe(true)
  })

  test('counts the values it charts without dating them from activation, for a Vision never active', async () => {
    const { activatedAt: _, ...neverActive } = growth
    const wrapper = await mountVision({ ...neverActive, status: 'planned' })

    expect(wrapper.find('svg[aria-label="Weekly users: 2 values"]').exists()).toBe(true)
  })

  test('offers to read the measures again when reading them failed, rather than saying there are none', async () => {
    measuresStatus = 503

    const wrapper = await mountVision()

    expect(wrapper.text()).toContain('The measures could not be read')
    expect(wrapper.text()).not.toContain('No measures yet')
    expect(wrapper.find('button').exists()).toBe(true)
  })

  test('stops showing the measures once the API refuses them, even after another failure', async () => {
    const wrapper = await mountVision()
    const measuresRead = visionMeasuresAtom('ws-1')('growth')

    expect(wrapper.find('ul[aria-label="Measures"]').exists()).toBe(true)

    for (const status of [403, 503]) {
      await forgetUnheld()
      measuresStatus = status
      wrapper.registry.refresh(measuresRead)
      await vi.waitFor(() => expect(wrapper.registry.get(measuresRead).waiting).toBe(false))
      await flushPromises()

      await vi.waitFor(() => {
        expect(wrapper.find('ul[aria-label="Measures"]').exists()).toBe(false)
        expect(wrapper.find('input#measure-value-users').exists()).toBe(false)
        expect(wrapper.text()).toContain('The measures could not be read')
      })
    }
  })
})

describe('a measure chart', () => {
  const value = (number: number, at: string) => ({
    value: number,
    at,
    recordedAt: at,
    recorder: { type: 'human' as const, id: 'ada' }
  })

  test('marks a value, and values that all fall on one point', () => {
    const one = measureChart({ ...weeklyUsers, values: [value(60, '2026-12-01T00:00:00.000Z')] })

    const same = measureChart({
      ...weeklyUsers,
      target: 60,
      values: [value(60, '2026-12-01T00:00:00.000Z'), value(60, '2026-12-01T00:00:00.000Z')]
    })

    expect(one?.newest).toEqual({ x: 80, y: expect.any(Number) })
    expect(same?.newest).toEqual({ x: 80, y: 20 })
  })

  test('keeps finite coordinates for the widest finite range', () => {
    const chart = measureChart({
      ...weeklyUsers,
      target: 0,
      values: [value(-1e308, '2026-12-01T00:00:00.000Z'), value(1e308, '2026-12-02T00:00:00.000Z')]
    })

    expect(chart?.points).toBe('0,40 160,0')
    expect(chart?.targetY).toBe(20)
  })

  test('draws nothing for a measure with no value', () => {
    expect(measureChart(openBugs)).toBeUndefined()
  })
})
