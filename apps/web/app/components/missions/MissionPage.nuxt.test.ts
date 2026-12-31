import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { shownMissionStatus } from '@kitman/core/mission-status.test-support'
import type { ProjectDetail, ProjectProgress } from '@kitman-sh/sdk/effect'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import { missionAtom } from '~/utils/missions'
import MissionPage from './MissionPage.vue'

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
  interruptions: { asked: 1, rated: 1, mine: 0 }
}

const team = { id: 'team-1', key: 'KIT', name: 'Kitman' }

const task = (id: string, milestoneId: string, category: 'completed' | 'unstarted') => ({
  id,
  key: `KIT-${id}`,
  workspaceId: 'ws-1',
  team,
  number: Number(id),
  title: `Task ${id}`,
  acceptanceCriteria: [],
  state: {
    id: `state-${category}`,
    name: category,
    category,
    color: '#888888'
  },
  priority: 'none',
  labels: [],
  projectId: 'project-1',
  milestoneId,
  sortKey: id,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  revision: 1
})

const project = {
  id: 'project-1',
  name: '0.12.0 - Plans',
  status: 'active',
  milestones: [
    { id: 'alpha', name: 'Alpha cut', position: 0, targetDate: '2026-12-01' },
    { id: 'beta', name: 'Beta cut', position: 1 }
  ],
  progress: { completed: 1, total: 3 },
  teams: [team],
  removedVisionLinks: [],
  visibility: 'workspace',
  memberIds: [],
  revision: 1,
  repositories: []
}

const progress = {
  overall: { completed: 1, total: 3 },
  milestones: [
    { milestoneId: 'alpha', completed: 1, total: 2 },
    { milestoneId: 'beta', completed: 0, total: 1 }
  ],
  teams: [{ teamId: team.id, name: team.name, completed: 1, total: 3 }]
}

const delivery = {
  status: 'released',
  changeRequests: [
    {
      changeRequestId: 'cr-1',
      number: '12',
      title: 'Totals',
      url: 'https://gitlab.com/acme/platform/-/merge_requests/12',
      repoBindingId: 'repo-1',
      repository: 'acme/platform',
      branch: 'main',
      status: 'released',
      prereleases: [],
      deployTargets: [],
      release: { id: 'release', tag: 'v0.12.0', version: '0.12.0' }
    }
  ]
}

const tasks = {
  items: [
    { ...task('1', 'alpha', 'completed'), delivery, priority: 'high', assigneeId: 'user-ada' },
    task('2', 'alpha', 'unstarted'),
    task('3', 'beta', 'unstarted')
  ]
}

const teamDetail = {
  ...team,
  visibility: 'workspace',
  memberCount: 1,
  isMember: true,
  states: [],
  defaultStateId: 'state-unstarted',
  milestoneMapping: {},
  members: [{ id: 'user-ada', name: 'Ada', email: 'ada@example.test' }],
  nonMembers: [],
  triageRotation: { memberIds: [] }
}

type Sent = { method: string; path: string; body: unknown }

const sent = new Array<Sent>()

let projectReads = 0

let removedVisionLinks: unknown[] = []

let projectStatus = 200

let tasksStatus = 200

let projectExtra: Pick<ProjectDetail, 'promise' | 'gateTaskId' | 'proposal'> = {}

let mountedRegistry: AtomRegistry.AtomRegistry | undefined

let visionItems: unknown[] = []

/** The refusal a DELETE of the Project gets, if any. */
let deleteRefusal: string | undefined

/** Whether the reader reviews Memory about the Mission; undefined when it has none. */
let memoryReview: { reviewer: boolean; hasReviewer: boolean } | undefined

const missionMemory = (id: string, content: string, status: 'accepted' | 'proposed') => ({
  id,
  workspaceId: 'ws-1',
  scopeType: 'mission',
  scopeId: 'project-1',
  content,
  status,
  confidence: 'medium',
  createdByActorType: 'human',
  createdByActorId: 'user-ada',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z'
})

const memoryOfMission = (url: URL) => {
  if (url.searchParams.get('missionId') !== 'project-1' || memoryReview === undefined) return

  if (url.searchParams.get('status') === 'proposed')
    return memoryReview.reviewer
      ? Response.json({ items: [missionMemory('memory-2', 'Ask support first.', 'proposed')] })
      : Response.json({ message: 'Only reviewers' }, { status: 403 })

  return Response.json({ items: [missionMemory('memory-1', 'Ship behind a flag.', 'accepted')], review: memoryReview })
}

const respond = async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init)
  const url = new URL(request.url)
  const path = url.pathname

  if (request.method === 'DELETE' && path.endsWith('/missions/project-1') && deleteRefusal !== undefined)
    return Response.json({ message: deleteRefusal }, { status: 403 })

  if (request.method !== 'GET') {
    const text = await request.text()

    const body = text === '' ? undefined : JSON.parse(text)

    sent.push({ method: request.method, path, body })

    if (path === '/v1/workspaces/ws-1/memories')
      return Response.json(missionMemory('memory-3', body.content, 'proposed'))

    if (path.startsWith('/v1/memories/'))
      return Response.json({ memory: missionMemory('memory-2', 'Ask support first.', 'accepted') })

    return Response.json(path.endsWith('/target-branch') ? body : project)
  }

  if (path === '/v1/workspaces/ws-1/memories') {
    const memory = memoryOfMission(url)

    if (memory !== undefined) return memory
  }

  if (path.endsWith('/missions/project-1/target-branch')) return Response.json({ targetBranch: 'release/next' })

  if (path.endsWith('/milestones/alpha/target-branch'))
    return Response.json(sent.findLast(entry => entry.path === path)?.body ?? { targetBranch: null })

  if (path.endsWith('/missions/project-1')) {
    projectReads += 1

    if (projectStatus !== 200) return Response.json({ message: 'Mission not read' }, { status: projectStatus })

    return Response.json({ ...project, ...projectExtra, removedVisionLinks })
  }

  if (path === '/v1/proposals/proposal-1' && url.searchParams.get('revision') === '2')
    return Response.json({
      proposal: {
        id: 'proposal-1',
        workspaceId: 'ws-1',
        teamId: 'team-1',
        target: { type: 'mission', id: 'vision-1' },
        title: 'Faster triage',
        summary: 'Every bug is triaged within a day.',
        status: 'applied',
        riskLevel: 'medium',
        approvalPolicy: {
          mode: 'require_workspace_owner_or_admin',
          autonomousAgentApprovalAllowed: false,
          deniedViolationCodes: []
        },
        proposedByActorType: 'agent',
        proposedByActorId: 'pm',
        missionId: 'project-1',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      },
      revisions: [
        {
          id: 'proposal-1-r2',
          proposalId: 'proposal-1',
          revisionNumber: 2,
          payload: {
            mission: {
              name: 'Faster triage',
              promise: 'Every bug is triaged within a day.',
              scope: { in: ['Triage rules'], out: ['Support tooling'] },
              rationale: 'Open bugs falls when triage is quick.',
              measureIds: [],
              rank: 1,
              teamId: 'team-1'
            }
          },
          renderedDiff: { format: 'summary', title: 'Faster triage', summary: 'Faster triage', sections: [], refs: [] },
          riskSummary: { level: 'medium', summary: 'Creates a Mission.', reasons: [] },
          createdByActorType: 'agent',
          createdByActorId: 'pm',
          createdAt: '2026-12-01T00:00:00.000Z'
        }
      ],
      comments: [],
      checks: []
    })

  if (path.endsWith('/missions/project-1/progress')) return Response.json(progress)

  if (path.endsWith('/missions/project-1/tasks'))
    return tasksStatus === 200
      ? Response.json(tasks)
      : Response.json({ message: 'Tasks not read' }, { status: tasksStatus })

  if (path.endsWith('/teams')) return Response.json({ items: [team] })

  if (path.endsWith('/visions')) return Response.json({ items: visionItems })

  if (path.endsWith('/teams/team-1')) return Response.json(teamDetail)

  if (path.endsWith('/pm')) return Response.json(pmShown)

  if (path.endsWith('/missions/project-1/delivery-grant'))
    return Response.json({
      active: true,
      grantId: 'grant-1',
      ceiling: 'deploy',
      deployTargets: ['staging'],
      grantedBy: 'user-ada',
      grantedAt: '2026-12-01T10:00:00.000Z'
    })

  if (path.endsWith('/missions/project-1/delivery-grant/acts'))
    return Response.json({
      items: [
        {
          id: 'act-1',
          grantId: 'grant-1',
          grantedBy: 'user-ada',
          runId: 'run-tag',
          stepKey: 'tag',
          act: 'tag',
          outcome: 'tagged',
          tag: 'v0.12.0',
          actedAt: '2026-12-02T10:00:00.000Z',
          updatedAt: '2026-12-02T10:00:00.000Z'
        }
      ]
    })

  return Response.json({ items: [] })
}

const mountProject = async () => {
  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', respond))]]
  })

  const wrapper = await mountSuspended(MissionPage, {
    props: { workspaceId: 'ws-1', projectId: 'project-1' },
    attachTo: document.body,
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  mountedRegistry = registry

  return wrapper
}

const readAgainAnswering = async (status: number) => {
  projectStatus = status
  mountedRegistry?.refresh(missionAtom('ws-1')('project-1'))
  await flushPromises()
}

const milestoneRows = (wrapper: Awaited<ReturnType<typeof mountProject>>) =>
  wrapper.findAll('ol[aria-label="Milestones"] > li')

const openMenu = async (wrapper: Awaited<ReturnType<typeof mountProject>>, name: string) => {
  await wrapper.find(`button[aria-label="Actions for ${name}"]`).trigger('keydown', { key: 'Enter' })
  await flushPromises()

  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
}

const menuItem = (items: HTMLElement[], label: string) => items.find(item => item.textContent?.trim() === label)

const choose = async (wrapper: Awaited<ReturnType<typeof mountProject>>, name: string, label: string) => {
  menuItem(await openMenu(wrapper, name), label)?.click()
  await flushPromises()
}

afterEach(() => {
  projectExtra = {}
  tasksStatus = 200
  vi.unstubAllGlobals()
  sent.length = 0
  memoryReview = undefined
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

enableAutoUnmount(afterEach)

describe('the head of a Mission page', () => {
  test("shows its PM panel: the PM's state, spend per released Task and the actions of its Child Runs", async () => {
    const wrapper = await mountProject()

    const panel = wrapper.get('section[aria-labelledby="pm-panel"]')

    expect(panel.text()).toContain('running')
    expect(panel.text()).toContain('Run run-pm-1')
    expect(panel.text()).toContain('1,000 input, 100 output, 10 cached')
    expect(panel.text()).toContain('PM interruptions1 asked, 1 rated, 0 of 1 yours')
    expect(panel.text()).toContain('500 input, 50 output, 5 cached')
    expect(panel.get('ol[aria-label="PM actions, newest first"]').text()).toContain(
      'Retried once after AgentBackendRefusal in implement'
    )
  })

  test('shows its Promise under its name and links its gate Task', async () => {
    projectExtra = { promise: 'Plans ship themselves', gateTaskId: '2' }

    const wrapper = await mountProject()

    expect(wrapper.find('[data-testid="mission-promise"]').text()).toBe('Plans ship themselves')

    const gate = wrapper.find('[data-testid="mission-gate"] a')

    expect(gate.text()).toBe('KIT-2 Task 2')
    expect(gate.attributes('href')).toBe('/work/tasks/KIT-2')
  })

  test('says its gate Task could not be read when its Task list fails, not that it is hidden', async () => {
    projectExtra = { gateTaskId: '2' }
    tasksStatus = 500

    const wrapper = await mountProject()

    expect(wrapper.find('[data-testid="mission-gate"]').text()).toBe('Gate Task: could not be read')
  })

  test('shows its scope, rationale and Team from the Proposal revision it was accepted from', async () => {
    projectExtra = { promise: 'Every bug is triaged within a day.', proposal: { id: 'proposal-1', revision: 2 } }

    const wrapper = await mountProject()
    const scope = wrapper.get('section[aria-labelledby="mission-proposal-source"]')

    expect(scope.text()).toContain('Triage rules')
    expect(scope.text()).toContain('Out of scope')
    expect(scope.text()).toContain('Support tooling')
    expect(scope.text()).toContain('Open bugs falls when triage is quick.')
    expect(scope.text()).toContain('Kitman')
  })

  test('shows no Promise or gate Task when it has none', async () => {
    const wrapper = await mountProject()

    expect(wrapper.find('[data-testid="mission-promise"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="mission-gate"]').exists()).toBe(false)
    expect(wrapper.find('section[aria-labelledby="mission-proposal-source"]').exists()).toBe(false)
  })
})

describe('the Memory of a Mission page', () => {
  test('has a Memory section to add Memory about the Mission', async () => {
    const wrapper = await mountProject()
    const section = wrapper.get('section[aria-labelledby="mission-memory"]')

    expect(section.text()).toContain('No Memory about this Mission yet.')
    expect(section.find('textarea#mission-memory-new').exists()).toBe(true)
  })

  test("lists the Mission's Memory, adds to it and lets its reviewer accept a proposal", async () => {
    memoryReview = { reviewer: true, hasReviewer: true }
    const wrapper = await mountProject()
    const section = wrapper.get('section[aria-labelledby="mission-memory"]')

    expect(section.get('ul[aria-label="Memory"]').text()).toContain('Ship behind a flag.')
    expect(section.get('ul[aria-label="Proposed Memory"]').text()).toContain('Ask support first.')

    await section.get('textarea#mission-memory-new').setValue('Measure activation weekly.')
    await section.get('form').trigger('submit')
    await flushPromises()
    await section.get('button[aria-label="Accept Memory: Ask support first."]').trigger('click')
    await flushPromises()

    expect(sent.filter(request => request.path.includes('memories'))).toEqual([
      {
        method: 'POST',
        path: '/v1/workspaces/ws-1/memories',
        body: { missionId: 'project-1', content: 'Measure activation weekly.' }
      },
      { method: 'POST', path: '/v1/memories/memory-2/approve', body: undefined }
    ])
  })

  test('lets a member who does not review propose, with no review actions', async () => {
    memoryReview = { reviewer: false, hasReviewer: true }
    const wrapper = await mountProject()
    const section = wrapper.get('section[aria-labelledby="mission-memory"]')

    expect(section.get('ul[aria-label="Memory"]').text()).toContain('Ship behind a flag.')
    expect(section.find('ul[aria-label="Proposed Memory"]').exists()).toBe(false)
    expect(section.find('button[aria-label^="Accept"]').exists()).toBe(false)
    expect(section.get('button[type="submit"]').text()).toBe('Propose Memory')
  })
})

describe('the Milestones of a Mission page', () => {
  test('says in its Task list where each merged Task’s change is', async () => {
    const wrapper = await mountProject()

    expect(wrapper.findAll('[data-change-delivery]').map(chip => chip.text())).toEqual([
      'merged to main, released in 0.12.0'
    ])
  })

  test('read as a plan: name, target date, Task count and progress as text, with no inputs in the row', async () => {
    const wrapper = await mountProject()
    const [alpha, beta] = milestoneRows(wrapper)

    expect(alpha?.findAll('input')).toEqual([])
    expect(beta?.findAll('input')).toEqual([])
    expect(alpha?.text()).toContain('Alpha cut')
    expect(alpha?.text()).toMatch(/2026-12-01|Dec(ember)? 1\b/)
    expect(alpha?.text()).toMatch(/\b2 Tasks\b/)
    expect(alpha?.text()).toContain('50%')
    expect(beta?.text()).toContain('Beta cut')
    expect(beta?.text()).toMatch(/\b1 Task\b/)
    expect(beta?.text()).not.toMatch(/mm\/dd\/yyyy/i)
  })

  test('take you to their Tasks when clicked', async () => {
    const scrolled = new Array<Element>()

    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
      scrolled.push(this)
    })

    const wrapper = await mountProject()
    const alphaTasks = wrapper.find('section[aria-label="Alpha cut"]')
    const [alpha] = milestoneRows(wrapper)

    const name = alpha
      ?.findAll('a, button, [role="button"], [role="link"]')
      .find(item => item.text().includes('Alpha cut'))

    expect(name, 'the Milestone name is clickable').toBeDefined()

    const hash = name?.attributes('href')?.split('#')[1]

    await name?.trigger('click')
    await flushPromises()

    const scrolledToAlpha = scrolled.some(
      element => element === alphaTasks.element || alphaTasks.element.contains(element)
    )

    const anchored = hash === undefined ? '' : (document.getElementById(hash)?.textContent ?? '')
    const linkedToAlpha = anchored.includes('KIT-1') && !anchored.includes('KIT-3')
    const filteredToAlpha = wrapper.text().includes('KIT-1') && !wrapper.text().includes('KIT-3')

    expect(scrolledToAlpha || linkedToAlpha || filteredToAlpha).toBe(true)
  })

  test('take you to the clicked Milestone’s own Tasks', async () => {
    const scrolled = new Array<Element>()

    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
      scrolled.push(this)
    })

    const wrapper = await mountProject()
    const [, beta] = milestoneRows(wrapper)

    await beta?.find('button[title="Show the Tasks in Beta cut"]').trigger('click')

    expect(scrolled).toEqual([wrapper.find('section[aria-label="Beta cut"]').element])
  })

  test('show no counts while progress has not been read', async () => {
    const registry = AtomRegistry.make({
      initialValues: [
        [
          kitmanRuntime.layer,
          kitmanRuntimeLayer(
            kitmanApiLayer('http://api.test', input =>
              String(input instanceof Request ? input.url : input).endsWith('/progress')
                ? new Promise<Response>(() => undefined)
                : respond(input)
            )
          )
        ]
      ]
    })

    const wrapper = await mountSuspended(MissionPage, {
      props: { workspaceId: 'ws-1', projectId: 'project-1' },
      attachTo: document.body,
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: registry } }
    })

    await flushPromises()
    const [alpha] = milestoneRows(wrapper)

    expect(alpha?.text()).toContain('Alpha cut')
    expect(alpha?.text()).not.toMatch(/Tasks?\b|%/)
  })

  test('offer Move up only below the first and Move down only above the last', async () => {
    const wrapper = await mountProject()

    const first = await openMenu(wrapper, 'Alpha cut')

    expect(menuItem(first, 'Move up')?.hasAttribute('data-disabled')).toBe(true)
    expect(menuItem(first, 'Move down')?.hasAttribute('data-disabled')).toBe(false)

    menuItem(first, 'Move down')?.click()
    await flushPromises()

    expect(sent).toEqual([
      expect.objectContaining({ method: expect.any(String), body: { milestoneIds: ['beta', 'alpha'] } })
    ])

    const last = await openMenu(wrapper, 'Beta cut')

    expect(menuItem(last, 'Move up')?.hasAttribute('data-disabled')).toBe(false)
    expect(menuItem(last, 'Move down')?.hasAttribute('data-disabled')).toBe(true)
  })

  test('edit a name, and clear a target date to none', async () => {
    const wrapper = await mountProject()

    await choose(wrapper, 'Alpha cut', 'Edit')
    await wrapper.find('input[aria-label="Name of Alpha cut"]').setValue('Alpha release')
    await wrapper.find('input[aria-label="Target date of Alpha cut"]').setValue('')
    await wrapper.find('form button[type="submit"]').trigger('submit')
    await flushPromises()

    expect(sent).toEqual([
      expect.objectContaining({ method: 'PATCH', body: { name: 'Alpha release', targetDate: null } })
    ])
    expect(milestoneRows(wrapper)[0]?.findAll('input')).toEqual([])
    expect(document.activeElement?.id).toBe('milestone-alpha-name')
  })

  test("set and clear a Milestone's own target branch while editing it", async () => {
    const wrapper = await mountProject()

    await choose(wrapper, 'Alpha cut', 'Edit')

    const field = wrapper.find('input[aria-label="Target branch of Alpha cut"]')
    const row = milestoneRows(wrapper)[0]

    // The edit form has a Save of its own; the target branch's follows it.
    const button = (label: string) =>
      row
        ?.findAll('button')
        .filter(found => found.text() === label)
        .at(-1)

    expect(row?.text()).toContain("Its work merges into its Mission's target branch")

    await field.setValue('release/next-alpha')
    await button('Save')?.trigger('click')
    await flushPromises()
    await button('Clear')?.trigger('click')
    await flushPromises()

    expect(sent).toEqual([
      {
        method: 'PUT',
        path: '/v1/workspaces/ws-1/missions/project-1/milestones/alpha/target-branch',
        body: { targetBranch: 'release/next-alpha' }
      },
      {
        method: 'PUT',
        path: '/v1/workspaces/ws-1/missions/project-1/milestones/alpha/target-branch',
        body: { targetBranch: null }
      }
    ])
  })

  test('send only the change made, and nothing when nothing changed', async () => {
    const wrapper = await mountProject()

    await choose(wrapper, 'Beta cut', 'Edit')
    await wrapper.find('input[aria-label="Target date of Beta cut"]').setValue('2027-01-15')
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    await choose(wrapper, 'Alpha cut', 'Edit')
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(sent).toEqual([expect.objectContaining({ method: 'PATCH', body: { targetDate: '2027-01-15' } })])
  })

  test('close the edit form on Cancel and on Escape without saving', async () => {
    const wrapper = await mountProject()

    await choose(wrapper, 'Alpha cut', 'Edit')
    await wrapper.find('input[aria-label="Name of Alpha cut"]').setValue('Changed')
    await wrapper
      .findAll('form button')
      .find(button => button.text() === 'Cancel')
      ?.trigger('click')
    await flushPromises()

    expect(milestoneRows(wrapper)[0]?.findAll('input')).toEqual([])
    expect(document.activeElement?.id).toBe('milestone-alpha-name')

    await choose(wrapper, 'Alpha cut', 'Edit')
    await wrapper.find('form').trigger('keydown', { key: 'Escape' })
    await flushPromises()

    expect(milestoneRows(wrapper)[0]?.findAll('input')).toEqual([])
    expect(sent).toEqual([])
  })

  test('ask before deleting, and keep the Milestone on Keep', async () => {
    const wrapper = await mountProject()

    await choose(wrapper, 'Alpha cut', 'Delete')

    expect(document.activeElement?.hasAttribute('data-confirm-keep')).toBe(true)

    await wrapper.find('[data-confirm-keep]').trigger('click')
    await flushPromises()

    expect(sent).toEqual([])
    expect(wrapper.find('[data-confirm-keep]').exists()).toBe(false)
    expect(document.activeElement?.id).toBe('milestone-alpha-actions')

    await choose(wrapper, 'Alpha cut', 'Delete')
    await milestoneRows(wrapper)[0]
      ?.findAll('button')
      .find(button => button.text() === 'Delete Alpha cut, keeping its Tasks in the Mission')
      ?.trigger('click')
    await flushPromises()

    expect(sent).toEqual([expect.objectContaining({ method: 'DELETE' })])
    expect(document.activeElement?.id).toBe('milestone-beta-name')
  })
})

const markdownDescription = [
  '## Scope',
  '',
  'Ship the **launch** behind `launch.enabled`.',
  '',
  '- Launch the page',
  '- Write the docs',
  '',
  '| Milestone | Date |',
  '| --- | --- |',
  '| Beta | December |'
].join('\n')

const markdownProject: ProjectDetail = {
  id: 'launch',
  name: 'Launch',
  description: markdownDescription,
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

const markdownProgress: ProjectProgress = { overall: { completed: 0, total: 0 }, milestones: [], teams: [] }

describe('the Release section of a Mission page', () => {
  test('says a Mission releasing on each merge, its own setting or inherited, never cuts its version', async () => {
    const wrapper = await mountProject()

    expect(wrapper.find('section[aria-labelledby="project-release"]').text()).toContain(
      'On each merge, whether set here or inherited, Release ships each merge under the next version tag and never cuts this Mission’s version'
    )
  })
})

describe('MissionPage markdown description', () => {
  test('renders headings, lists, bold, code and tables in the description', async () => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const path = new URL(input instanceof Request ? input.url : input.toString(), 'http://kitman.test').pathname

      if (path.endsWith('/missions/launch')) return Response.json(markdownProject)

      if (path.endsWith('/missions/launch/progress')) return Response.json(markdownProgress)

      if (path.endsWith('/pm')) return Response.json(pmShown)

      return Response.json({ items: [] })
    })

    const wrapper = await mountSuspended(MissionPage, { props: { workspaceId: 'ws-1', projectId: 'launch' } })
    await flushPromises()

    expect(wrapper.text()).toContain('Launch')
    expect(wrapper.findAll('h1, h2, h3, h4, h5, h6').map(heading => heading.text())).toContain('Scope')
    expect(wrapper.find('strong').text()).toBe('launch')
    expect(wrapper.findAll('code').map(code => code.text())).toContain('launch.enabled')
    expect(wrapper.findAll('li').map(item => item.text())).toEqual(
      expect.arrayContaining(['Launch the page', 'Write the docs'])
    )
    expect(wrapper.findAll('td').map(cell => cell.text())).toEqual(['Beta', 'December'])
  })
})

describe('MissionPage markdown description editing', () => {
  const serve = (projectId: string, saved: (body: { description?: string }) => Response) => {
    let current = { ...markdownProject, id: projectId }

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(new URL(input.toString(), 'http://kitman.test'), init)

      const path = new URL(request.url).pathname

      if (path.endsWith(`/missions/${projectId}`) && request.method !== 'GET') {
        const body = await request.json()
        const response = saved(body)

        if (response.ok) current = await response.clone().json()

        return response
      }

      if (path.endsWith(`/missions/${projectId}`)) return Response.json(current)

      if (path.endsWith(`/missions/${projectId}/progress`)) return Response.json(markdownProgress)

      if (path.endsWith('/pm')) return Response.json(pmShown)

      return Response.json({ items: [] })
    })
  }

  const editTo = async (projectId: string, text: string) => {
    const wrapper = await mountSuspended(MissionPage, { props: { workspaceId: 'ws-1', projectId } })
    await flushPromises()

    expect(wrapper.find('#project-description').exists()).toBe(false)
    await wrapper.get('button[aria-label="Edit the description"]').trigger('click')
    const field = wrapper.get<HTMLTextAreaElement>('#project-description')

    expect(field.element.value).toBe(markdownDescription)
    await field.setValue(text)
    await field.trigger('blur')
    await flushPromises()

    return wrapper
  }

  test('saves the edited description and shows it as markdown', async () => {
    serve('saved', body => Response.json({ ...markdownProject, id: 'saved', description: body.description }))
    const wrapper = await editTo('saved', '## Revised')

    expect(wrapper.find('#project-description').exists()).toBe(false)
    expect(wrapper.findAll('h2').map(heading => heading.text())).toContain('Revised')
  })

  test('keeps the editor and the typed text when the save fails', async () => {
    serve('unsaved', () => Response.json({ message: 'The server is down' }, { status: 500 }))
    const wrapper = await editTo('unsaved', '## Revised')

    expect(wrapper.get<HTMLTextAreaElement>('#project-description').element.value).toBe('## Revised')
  })
})

describe("a Mission page's target branch", () => {
  test('reads it, sets another, refuses a name git does not take, and clears it', async () => {
    const wrapper = await mountProject()
    const field = wrapper.find('input[aria-label="Target branch"]')
    const button = (label: string) => wrapper.findAll('button').find(found => found.text() === label)

    // SAFETY: the field is found by its input selector, so its element is an input.
    expect((field.element as HTMLInputElement).value).toBe('release/next')

    await field.setValue('two words')
    await flushPromises()

    expect(wrapper.text()).toContain('Give a branch name git accepts')
    expect(button('Save')?.attributes('disabled')).toBeDefined()

    await field.setValue('release/0.14')
    await button('Save')?.trigger('click')
    await flushPromises()
    await button('Clear')?.trigger('click')
    await flushPromises()

    expect(sent).toEqual([
      {
        method: 'PUT',
        path: '/v1/workspaces/ws-1/missions/project-1/target-branch',
        body: { targetBranch: 'release/0.14' }
      },
      { method: 'PUT', path: '/v1/workspaces/ws-1/missions/project-1/target-branch', body: { targetBranch: null } }
    ])
  })

  test('reads the Mission again once it is saved, so where its work is shows the new branch', async () => {
    const wrapper = await mountProject()
    const field = wrapper.find('input[aria-label="Target branch"]')
    const before = projectReads

    await field.setValue('release/0.14')
    await wrapper
      .findAll('button')
      .find(found => found.text() === 'Save')
      ?.trigger('click')
    await flushPromises()

    expect(projectReads).toBeGreaterThan(before)
  })
})

describe('a Mission page', () => {
  const openActions = async (wrapper: Awaited<ReturnType<typeof mountProject>>) => {
    await wrapper.get('article > header button[aria-label="Mission actions"]').trigger('keydown', { key: 'Enter' })
    await flushPromises()

    return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
  }

  const confirmDelete = async (wrapper: Awaited<ReturnType<typeof mountProject>>) => {
    menuItem(await openActions(wrapper), 'Delete mission')?.click()
    await flushPromises()
    await wrapper
      .get('article > header')
      .findAll('button')
      .find(button => button.text() === 'Delete, taking its Tasks out of it')
      ?.trigger('click')
    await flushPromises()
  }

  test('keeps Delete in its header’s overflow menu, asking before it deletes', async () => {
    const wrapper = await mountProject()
    const header = wrapper.get('article > header')

    expect(header.findAll('button').some(button => button.text() === 'Delete')).toBe(false)
    expect(wrapper.text()).not.toContain('Danger zone')

    await confirmDelete(wrapper)

    expect(sent).toEqual([
      expect.objectContaining({ method: 'DELETE', path: '/v1/workspaces/ws-1/missions/project-1' })
    ])
  })

  test('says a refused Delete in its header, where it was pressed', async () => {
    deleteRefusal = 'Only Mission leads delete Missions'

    try {
      const wrapper = await mountProject()

      await confirmDelete(wrapper)

      expect(wrapper.get('article > header [role="alert"]').text()).toContain('Not deleted')
    } finally {
      deleteRefusal = undefined
    }
  })
})

describe("a Mission page's Vision", () => {
  test('lists the removed Vision links the API shows its reader', async () => {
    removedVisionLinks = [
      {
        projectId: 'project-1',
        projectName: project.name,
        visionId: 'growth',
        visionName: 'Growth',
        linkedAt: '2026-01-01T00:00:00.000Z',
        removedAt: '2026-02-01T00:00:00.000Z'
      }
    ]

    try {
      const wrapper = await mountProject()
      const removed = wrapper.get('ul[aria-labelledby="project-removed-visions"]')

      expect(removed.text()).toBe('Growth')
      expect(removed.get('a').attributes('href')).toBe('/visions/growth')
    } finally {
      removedVisionLinks = []
    }
  })

  test('stops showing its removed Vision links once the API no longer shows the Mission, even after another failure', async () => {
    removedVisionLinks = [
      {
        projectId: 'project-1',
        projectName: project.name,
        visionId: 'growth',
        visionName: 'Growth',
        linkedAt: '2026-01-01T00:00:00.000Z',
        removedAt: '2026-02-01T00:00:00.000Z'
      }
    ]

    try {
      const wrapper = await mountProject()

      expect(wrapper.find('#project-removed-visions').exists()).toBe(true)

      for (const status of [404, 503]) {
        await readAgainAnswering(status)

        await vi.waitFor(() => {
          expect(wrapper.find('#project-removed-visions').exists()).toBe(false)
          expect(wrapper.text()).not.toContain('Growth')
        })
      }
    } finally {
      removedVisionLinks = []
      projectStatus = 200
    }
  })

  test('shows no removed Vision links from the Mission as last read, when reading it again failed', async () => {
    removedVisionLinks = [
      {
        projectId: 'project-1',
        projectName: project.name,
        visionId: 'growth',
        visionName: 'Growth',
        linkedAt: '2026-01-01T00:00:00.000Z',
        removedAt: '2026-02-01T00:00:00.000Z'
      }
    ]

    try {
      const wrapper = await mountProject()

      await readAgainAnswering(503)

      expect(wrapper.text()).toContain(project.name)
      expect(wrapper.find('#project-removed-visions').exists()).toBe(false)
    } finally {
      removedVisionLinks = []
      projectStatus = 200
    }
  })

  test('says choosing a Vision replaces any it serves, as one it serves may be hidden from the reader', async () => {
    visionItems = [
      {
        id: 'growth',
        name: 'Growth',
        status: 'active',
        progress: { completed: 0, total: 0 },
        health: { off_track: 0, at_risk: 0, on_track: 0, no_update: 0 },
        projects: [],
        removedVisionLinks: [],
        visibility: 'workspace',
        memberIds: [],
        revision: 1
      }
    ]

    try {
      const wrapper = await mountProject()

      expect(wrapper.get('#project-vision-replaces').text()).toBe(
        'A Mission serves one Vision; choosing one replaces any it serves.'
      )
    } finally {
      visionItems = []
    }
  })

  test('shows nothing of removed links, not even a heading, when the API shows the reader none', async () => {
    const wrapper = await mountProject()

    expect(wrapper.find('#project-removed-visions').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Removed when')
  })
})

describe('the Mission page header', () => {
  test('labels its status, health, lead, target date, visibility and Teams', async () => {
    const wrapper = await mountProject()
    const meta = wrapper.get('article > header .kitman-plan-meta')

    for (const label of ['Status', 'Health', 'Lead', 'Target date', 'Visibility', 'Teams'])
      expect(meta.text()).toContain(label)
    expect(meta.findAll('label').map(label => label.text())).toEqual(
      expect.arrayContaining(['Status', 'Lead', 'Target date', 'Visibility'])
    )
  })

  test('says what its progress counts', async () => {
    const wrapper = await mountProject()

    expect(wrapper.get('article > header').text()).toContain('1 of 3 Tasks done')
  })

  test('shows the shared breadcrumbs, Missions then this Mission', async () => {
    const wrapper = await mountProject()
    const crumbs = wrapper.get('nav[aria-label="Breadcrumb"]')

    expect(crumbs.classes()).toContain('kitman-crumbs')
    expect(crumbs.get('a').attributes('href')).toBe('/missions')
    expect(crumbs.get('[aria-current="page"]').text()).toBe(project.name)
  })
})

describe('the Delivery section of a Mission page', () => {
  test('shows the active delivery grant and what was done under it', async () => {
    const wrapper = await mountProject()
    const section = wrapper.get('section[aria-labelledby="project-delivery"]')
    const grant = section.get('[data-delivery-grant]').text()

    expect(grant).toContain('Merge, tag, and deploy')
    expect(grant).toContain('staging')
    expect(grant).toContain('Ada')
    expect(section.get('ul[aria-label="Recorded acts"]').text()).toContain('v0.12.0')
    expect(section.find('a[href="/runs/run-tag"]').exists()).toBe(true)
  })
})

describe('the Tasks of a Mission page', () => {
  const taskRow = (wrapper: Awaited<ReturnType<typeof mountProject>>, key: string) =>
    wrapper.findAll('.kitman-project-tasks li').find(row => row.text().includes(key))

  test('show each row’s state, priority and assignee', async () => {
    const wrapper = await mountProject()
    const done = taskRow(wrapper, 'KIT-1')
    const open = taskRow(wrapper, 'KIT-2')

    expect(done?.text()).toContain('completed')
    expect(done?.find('[aria-label="High"]').exists()).toBe(true)
    expect(done?.text()).toContain('Ada')
    expect(open?.text()).toContain('unstarted')
    expect(open?.get('[aria-label="No priority"]').classes()).toContain('kitman-task-row-placeholder')
    expect(done?.get('[aria-label="High"]').classes()).not.toContain('kitman-task-row-placeholder')
    expect(open?.text()).toContain('Unassigned')
  })

  test('leave out the Team when the Mission is in one Team', async () => {
    const wrapper = await mountProject()

    expect(wrapper.find('.kitman-project-tasks').text()).not.toContain('Kitman')
  })

  test('show the Team when the Mission spans several Teams', async () => {
    const design = { id: 'team-2', key: 'DES', name: 'Design' }

    tasks.items.push({ ...task('4', 'beta', 'unstarted'), team: design })

    try {
      const wrapper = await mountProject()

      expect(taskRow(wrapper, 'KIT-4')?.text()).toContain('Design')
      expect(taskRow(wrapper, 'KIT-1')?.text()).toContain('Kitman')
    } finally {
      tasks.items.pop()
    }
  })
})

describe('the Mission routes', () => {
  test('serve the Mission list and page under /missions, and /projects is no route', () => {
    const router = useRouter()

    expect(router.resolve('/missions').matched.map(route => route.path)).toEqual(['/missions'])
    expect(router.resolve('/missions/launch').matched.map(route => route.path)).toEqual(['/missions/:id()'])
    expect(router.resolve('/projects').matched).toEqual([])
    expect(router.resolve('/projects/launch').matched).toEqual([])
  })
})
