import { AtomRegistry, registryKey } from '@effect/atom-vue'
import {
  AgentResolveRequest,
  AgentRuleCreate,
  ClassifierCreate,
  ClassifierModelInputs,
  ClassifierRestore,
  type AgentResolveResponse,
  type AgentRule,
  type Classifier,
  type ClassifierHistory,
  type ClassifierRevision,
  type ModelProfile,
  type ProgramAgentList,
  type ProgramLoopList,
  type ResolvedProgramAgent,
  type RunnerModelsList
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { DOMWrapper, flushPromises } from '@vue/test-utils'
import * as Schema from 'effect/Schema'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import AgentPage from './[agentId].vue'
import AgentsPage from './index.vue'

mockNuxtImport('useSelectedWorkspaceId', () => () => computed(() => 'ws-1'))

mockNuxtImport('useAuthSessionQuery', () => () => ({
  data: computed(() => ({
    actorType: 'human',
    userId: 'user-1',
    displayName: 'Ada',
    workspaceRole: 'admin' as const
  })),
  isPending: ref(false),
  isError: ref(false)
}))

const team = {
  id: 'team-1',
  key: 'KIT',
  name: 'Kitman',
  visibility: 'workspace' as const,
  memberCount: 1,
  isMember: true,
  openTaskCount: 0
}

const opusProfile: ModelProfile = {
  id: 'prof-opus',
  owner: { workspaceId: 'ws-1' },
  name: 'opus',
  harness: 'claude',
  model: 'claude-opus-4-6',
  effort: 'high',
  revision: 1,
  createdBy: 'user-1',
  createdAt: '2026-12-30T12:00:00.000Z'
}

const programAgents: ProgramAgentList = {
  items: [
    {
      id: 'reviewer',
      layer: 'workspace',
      kit: 'software',
      harness: 'claude',
      model: 'claude-sonnet-4',
      effort: 'medium'
    }
  ]
}

const programLoops: ProgramLoopList = {
  items: [
    {
      id: 'build',
      title: 'Build',
      layer: 'workspace',
      digest: 'digest-build',
      offers: [],
      schedules: [],
      publishedAt: '2026-11-01T00:00:00.000Z',
      kit: 'software',
      agents: { reviewer: 'reviewer' }
    }
  ]
}

const reviewerResolved: ResolvedProgramAgent = {
  id: 'reviewer',
  layer: 'workspace',
  kit: 'software',
  harness: 'claude',
  model: 'claude-sonnet-4',
  effort: 'medium',
  sources: {
    harness: { kind: 'layer', layer: 'workspace' },
    model: { kind: 'layer', layer: 'workspace' },
    effort: { kind: 'layer', layer: 'workspace' }
  }
}

const decodeClassifierCreate = Schema.decodeUnknownSync(ClassifierCreate)

const decodeClassifierRestore = Schema.decodeUnknownSync(ClassifierRestore)

const decodeRuleCreate = Schema.decodeUnknownSync(AgentRuleCreate)

const decodeResolveRequest = Schema.decodeUnknownSync(AgentResolveRequest)

type RecordedRequest = {
  readonly method: string
  readonly url: URL
  readonly body: unknown
}

const mountedWrappers: Array<{ unmount: () => void }> = []

afterEach(() => {
  while (mountedWrappers.length > 0) {
    mountedWrappers.pop()?.unmount()
  }

  vi.unstubAllGlobals()
  document.body.innerHTML = ''
  useNuxtApp().vueApp.runWithContext(() => useQueryClient().clear())
})

const settle = async () => {
  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 60))
  await flushPromises()
}

const makeRegistry = () => {
  const teamsFetch = async () => Response.json({ items: [team] })

  return AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', teamsFetch))]]
  })
}

const makeAreaClassifier = (overrides: Partial<Classifier> = {}): Classifier => ({
  id: 'clf-area',
  owner: { workspaceId: 'ws-1' },
  name: 'area',
  description: 'Primary product area',
  cardinality: 'one',
  tags: [
    { name: 'frontend', description: 'Web UI' },
    { name: 'backend', description: 'API and DB' }
  ],
  stages: [
    { kind: 'human' },
    {
      kind: 'static',
      entries: [
        { when: { fact: 'work.paths.planned', matchesAny: ['apps/web/**'] }, tags: ['frontend'] },
        { when: { fact: 'work.paths.planned', matchesAny: ['apps/api/**'] }, tags: ['backend'] }
      ]
    }
  ],
  revision: 2,
  createdBy: 'user-1',
  createdAt: '2026-12-31T10:00:00.000Z',
  ...overrides
})

const bodyWrapper = () => new DOMWrapper(document.body)

const readBodyJson = async (input: RequestInfo | URL, init?: RequestInit) => {
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()

  const bodyText = RuntimeType.isString(init?.body)
    ? init.body
    : input instanceof Request && method !== 'GET' && method !== 'HEAD'
      ? await input.clone().text()
      : ''

  return { method, body: bodyText ? JSON.parse(bodyText) : undefined }
}

describe('Classifiers tab, conditional rules, and Try it resolve panel (KIT-824)', () => {
  test('builds an area Classifier with two static entries and a conditional rule sending the expected predicate JSON', async () => {
    let classifiers: Classifier[] = []
    let rules: AgentRule[] = []
    const requests: RecordedRequest[] = []

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://api.test')
      const { method, body } = await readBodyJson(input, init)

      requests.push({ method, url, body })

      if (url.pathname === '/v1/workspaces/ws-1/classifiers' && method === 'GET') {
        return Response.json({ workspaceId: 'ws-1', items: classifiers })
      }

      if (url.pathname === '/v1/workspaces/ws-1/classifiers' && method === 'POST') {
        const payload = decodeClassifierCreate(body)

        const created: Classifier = {
          id: 'clf-area',
          owner: { workspaceId: 'ws-1' },
          name: payload.name,
          description: payload.description,
          cardinality: payload.cardinality,
          tags: [...payload.tags],
          stages: payload.stages.map(stage =>
            stage.kind === 'model' ? { ...stage, mode: stage.mode ?? 'shadow' } : stage
          ),
          revision: 1,
          createdBy: 'user-1',
          createdAt: '2026-12-31T10:00:00.000Z'
        }

        classifiers = [created]

        return Response.json(created)
      }

      if (url.pathname === '/v1/workspaces/ws-1/agent-rules' && method === 'GET') {
        return Response.json({ workspaceId: 'ws-1', items: rules })
      }

      if (url.pathname === '/v1/workspaces/ws-1/agent-rules' && method === 'POST') {
        const payload = decodeRuleCreate(body)

        const candidates = payload.set.candidates?.map(candidate =>
          RuntimeType.isString(candidate)
            ? candidate
            : {
                harness: 'claude' as const,
                ...(candidate.model === undefined ? undefined : { model: candidate.model }),
                ...(candidate.effort === undefined ? undefined : { effort: candidate.effort })
              }
        )

        const created: AgentRule = {
          id: 'rule-cond-1',
          owner: { workspaceId: 'ws-1' },
          match: payload.match,
          set: {
            ...(candidates ? { candidates } : undefined)
          },
          position: rules.length,
          revision: 1,
          flags: [],
          createdBy: 'user-1',
          createdAt: '2026-12-31T10:05:00.000Z'
        }

        rules = [...rules, created]

        return Response.json(created)
      }

      if (url.pathname === '/v1/workspaces/ws-1/model-profiles' && method === 'GET') {
        return Response.json({ workspaceId: 'ws-1', items: [opusProfile] })
      }

      if (url.pathname === '/v1/workspaces/ws-1/program-agents' && method === 'GET') {
        return Response.json(programAgents)
      }

      if (url.pathname === '/v1/workspaces/ws-1/program-loops' && method === 'GET') {
        return Response.json(programLoops)
      }

      if (url.pathname === '/v1/workspaces/ws-1/agents/resolved' && method === 'GET') {
        return Response.json({ error: { message: 'Agent "classifier" not found' } }, { status: 404 })
      }

      if (url.pathname === '/v1/workspaces/ws-1/runners/models' && method === 'GET') {
        return Response.json({ workspaceId: 'ws-1', harnesses: [] })
      }

      return Response.json({ items: [] })
    })

    const wrapper = await mountSuspended(AgentsPage, {
      route: '/loops/-/agents?tab=classifiers',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: makeRegistry() } }
    })

    mountedWrappers.push(wrapper)

    await settle()

    // Open New Classifier modal
    const newClassifierBtn = wrapper.findAll('button').find(button => button.text().includes('New classifier'))

    expect(newClassifierBtn).toBeDefined()
    await newClassifierBtn?.trigger('click')
    await settle()

    const body = bodyWrapper()

    await body.get('input[aria-label="Classifier name"]').setValue('area')
    await body.get('input[aria-label="Description"]').setValue('Primary product area')

    // First tag
    await body.get('input[aria-label="Tag 1 name"]').setValue('frontend')
    await body.get('input[aria-label="Tag 1 description"]').setValue('Web UI')

    // Add second tag
    await body
      .findAll('button')
      .find(button => button.text().trim() === 'Add tag')
      ?.trigger('click')
    await settle()
    await body.get('input[aria-label="Tag 2 name"]').setValue('backend')
    await body.get('input[aria-label="Tag 2 description"]').setValue('API and DB')

    // Verify no regex copy/input in Classifier modal
    expect(body.find('[role="dialog"]').text().toLowerCase()).not.toContain('regex')

    // Add two static entries
    const addEntryBtn = () => body.findAll('button').find(button => button.text().trim() === 'Add entry')

    await addEntryBtn()?.trigger('click')
    await settle()
    await body.get('input[aria-label="Entry 1 when condition 1 value"]').setValue('apps/web/**')
    await body.get('select[aria-label="Entry 1 tag"]').setValue('frontend')

    await addEntryBtn()?.trigger('click')
    await settle()
    await body.get('input[aria-label="Entry 2 when condition 1 value"]').setValue('apps/api/**')
    await body.get('select[aria-label="Entry 2 tag"]').setValue('backend')

    await body.get('#classifier-editor-form').trigger('submit')
    await settle()

    const createClassifierReq = requests.find(
      req => req.method === 'POST' && req.url.pathname === '/v1/workspaces/ws-1/classifiers'
    )

    expect(createClassifierReq?.body).toEqual({
      name: 'area',
      description: 'Primary product area',
      cardinality: 'one',
      tags: [
        { name: 'frontend', description: 'Web UI' },
        { name: 'backend', description: 'API and DB' }
      ],
      stages: [
        { kind: 'human' },
        {
          kind: 'static',
          entries: [
            { when: { fact: 'work.paths.planned', matchesAny: ['apps/web/**'] }, tags: ['frontend'] },
            { when: { fact: 'work.paths.planned', matchesAny: ['apps/api/**'] }, tags: ['backend'] }
          ]
        }
      ]
    })

    // Switch to Rules tab and create a conditional rule reading tag.area is frontend
    const rulesTab = wrapper.findAll('[role="tab"]').find(tab => tab.text() === 'Rules')

    await rulesTab?.trigger('mousedown', { button: 0 })
    await settle()

    const newRuleBtn = wrapper.findAll('button').find(button => button.text().includes('New rule'))

    expect(newRuleBtn).toBeDefined()
    await newRuleBtn?.trigger('click')
    await settle()

    await body.get('input[aria-label="Agents"]').setValue('reviewer')

    // Add a predicate condition reading tag.area is frontend
    await body
      .findAll('button')
      .find(button => button.text().trim() === 'Add condition')
      ?.trigger('click')
    await settle()

    await body.get('select[aria-label="When condition 1 fact"]').setValue('tag.area')
    await settle()
    await body.get('select[aria-label="When condition 1 operator"]').setValue('is')
    await body.get('select[aria-label="When condition 1 value"]').setValue('frontend')

    await body
      .findAll('button')
      .find(button => button.text().trim() === 'Add profile')
      ?.trigger('click')
    await settle()

    await body.get('#agent-rule-editor-form').trigger('submit')
    await settle()

    const createRuleReq = requests.find(
      req => req.method === 'POST' && req.url.pathname === '/v1/workspaces/ws-1/agent-rules'
    )

    expect(createRuleReq?.body).toEqual({
      match: {
        agent: 'reviewer',
        facts: { fact: 'tag.area', is: 'frontend' }
      },
      set: {
        candidates: ['opus']
      }
    })

    expect(wrapper.text()).toContain('Conditional')
    expect(wrapper.text()).toContain('when tag.area is frontend')
  })

  test('predicate builder offers only the operators the chosen Fact type takes', async () => {
    const area = makeAreaClassifier()

    const risk = makeAreaClassifier({
      id: 'clf-risk',
      name: 'risk',
      description: 'Change risk',
      cardinality: 'many',
      tags: [
        { name: 'auth', description: 'Auth' },
        { name: 'billing', description: 'Billing' }
      ],
      stages: [{ kind: 'human' }]
    })

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://api.test')

      if (url.pathname === '/v1/workspaces/ws-1/classifiers') {
        return Response.json({ workspaceId: 'ws-1', items: [area, risk] })
      }

      if (url.pathname === '/v1/workspaces/ws-1/agent-rules') {
        return Response.json({ workspaceId: 'ws-1', items: [] })
      }

      if (url.pathname === '/v1/workspaces/ws-1/model-profiles') {
        return Response.json({ workspaceId: 'ws-1', items: [opusProfile] })
      }

      if (url.pathname === '/v1/workspaces/ws-1/program-agents') return Response.json(programAgents)

      if (url.pathname === '/v1/workspaces/ws-1/program-loops') return Response.json(programLoops)

      return Response.json({ items: [] })
    })

    const wrapper = await mountSuspended(AgentsPage, {
      route: '/loops/-/agents?tab=rules',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: makeRegistry() } }
    })

    mountedWrappers.push(wrapper)

    await settle()

    await wrapper
      .findAll('button')
      .find(button => button.text().includes('New rule'))
      ?.trigger('click')
    await settle()

    const body = bodyWrapper()

    await body
      .findAll('button')
      .find(button => button.text().trim() === 'Add condition')
      ?.trigger('click')
    await settle()

    const operatorValues = () =>
      body
        .get('select[aria-label="When condition 1 operator"]')
        .findAll('option')
        .map(option => option.attributes('value'))

    const factSelect = body.get('select[aria-label="When condition 1 fact"]')

    // enum (task.priority)
    await factSelect.setValue('task.priority')
    await settle()
    expect(operatorValues()).toEqual(['is', 'in', 'unknown'])

    // int (work.diff.lines)
    await factSelect.setValue('work.diff.lines')
    await settle()
    expect(operatorValues()).toEqual(['is', 'in', 'lt', 'lte', 'gt', 'gte', 'unknown'])

    // path_set (work.paths.planned)
    await factSelect.setValue('work.paths.planned')
    await settle()
    expect(operatorValues()).toEqual(['matchesAny', 'unknown'])

    // string_set (tag.risk, many-cardinality Classifier)
    await factSelect.setValue('tag.risk')
    await settle()
    expect(operatorValues()).toEqual(['has', 'hasAny', 'unknown'])

    // enum (tag.area, one-cardinality Classifier)
    await factSelect.setValue('tag.area')
    await settle()
    expect(operatorValues()).toEqual(['is', 'in', 'unknown'])

    // path (repo.path)
    await factSelect.setValue('repo.path')
    await settle()
    expect(operatorValues()).toEqual(['is', 'in', 'matchesAny', 'unknown'])
  })

  test('marks Team shadows on the Classifiers tab and restores an earlier revision from history', async () => {
    const workspaceArea = makeAreaClassifier({ revision: 1 })

    const teamArea = makeAreaClassifier({
      id: 'clf-area-team',
      owner: { workspaceId: 'ws-1', teamId: 'team-1' },
      revision: 2
    })

    const requests: RecordedRequest[] = []

    const historyItems: ClassifierRevision[] = [
      {
        id: 'rev-2',
        classifierId: 'clf-area-team',
        owner: { workspaceId: 'ws-1', teamId: 'team-1' },
        name: 'area',
        revision: 2,
        action: 'updated',
        description: 'Updated description',
        cardinality: 'one',
        tags: teamArea.tags,
        stages: teamArea.stages,
        createdBy: 'user-1',
        createdAt: '2026-12-31T11:00:00.000Z'
      },
      {
        id: 'rev-1',
        classifierId: 'clf-area-team',
        owner: { workspaceId: 'ws-1', teamId: 'team-1' },
        name: 'area',
        revision: 1,
        action: 'created',
        description: 'Initial description',
        cardinality: 'one',
        tags: teamArea.tags,
        stages: [{ kind: 'human' }],
        createdBy: 'user-1',
        createdAt: '2026-12-31T10:00:00.000Z'
      }
    ]

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://api.test')
      const { method, body } = await readBodyJson(input, init)

      requests.push({ method, url, body })

      if (url.pathname === '/v1/workspaces/ws-1/classifiers' && method === 'GET') {
        const isTeam = url.searchParams.get('teamId') === 'team-1'

        return Response.json({
          workspaceId: 'ws-1',
          ...(isTeam ? { teamId: 'team-1' } : undefined),
          items: isTeam ? [teamArea] : [workspaceArea]
        })
      }

      if (url.pathname === '/v1/workspaces/ws-1/classifiers/area/history' && method === 'GET') {
        const history: ClassifierHistory = {
          classifierId: 'clf-area-team',
          owner: { workspaceId: 'ws-1', teamId: 'team-1' },
          name: 'area',
          deleted: false,
          items: historyItems
        }

        return Response.json(history)
      }

      if (url.pathname === '/v1/workspaces/ws-1/classifiers/area/restore' && method === 'POST') {
        const payload = decodeClassifierRestore(body)

        return Response.json({
          ...teamArea,
          description: 'Initial description',
          revision: 3,
          stages: [{ kind: 'human' }],
          restoredFrom: payload.revision
        })
      }

      if (url.pathname === '/v1/workspaces/ws-1/agents/resolved' && method === 'GET') {
        return Response.json({ error: { message: 'Agent "classifier" not found' } }, { status: 404 })
      }

      if (url.pathname === '/v1/workspaces/ws-1/runners/models' && method === 'GET') {
        return Response.json({ workspaceId: 'ws-1', teamId: 'team-1', harnesses: [] })
      }

      return Response.json({ items: [] })
    })

    const wrapper = await mountSuspended(AgentsPage, {
      route: '/loops/-/agents?tab=classifiers&team=KIT',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: makeRegistry() } }
    })

    mountedWrappers.push(wrapper)

    await settle()

    const row = wrapper.get('article[data-classifier="area"]')

    expect(row.text()).toContain('Team shadow')
    expect(row.text()).toContain('one')

    await row
      .findAll('button')
      .find(button => button.text().includes('History'))
      ?.trigger('click')
    await settle()

    const body = bodyWrapper()

    expect(body.text()).toContain('r2')
    expect(body.text()).toContain('r1')

    await body
      .findAll('button')
      .find(button => button.text().includes('Restore r1'))
      ?.trigger('click')
    await settle()

    const restoreReq = requests.find(
      req => req.method === 'POST' && req.url.pathname === '/v1/workspaces/ws-1/classifiers/area/restore'
    )

    expect(restoreReq?.body).toEqual({ teamId: 'team-1', revision: 1 })
    expect(body.text()).toContain('Restored r1 as r3.')
  })

  test('Try it panel sends agents.resolve with the chosen Task and Facts and renders candidates, rules, classifiers, and Fact sources', async () => {
    const area = makeAreaClassifier()
    const resolveRequests: RecordedRequest[] = []

    const resolveResponse: AgentResolveResponse = {
      owner: { workspaceId: 'ws-1', teamId: 'team-1' },
      agent: reviewerResolved,
      task: { id: 'task-42', key: 'KIT-42' },
      candidates: [
        {
          harness: 'claude',
          model: 'claude-opus-4-6',
          effort: 'high',
          source: { kind: 'agent_rule', ruleId: 'rule-fe', revision: 3 }
        }
      ],
      rules: [
        {
          ruleId: 'rule-fe',
          revision: 3,
          owner: { workspaceId: 'ws-1' },
          match: { agent: 'reviewer', facts: { fact: 'tag.area', is: 'frontend' } },
          matched: true,
          conditional: true,
          fields: ['candidates']
        },
        {
          ruleId: 'rule-be',
          revision: 1,
          owner: { workspaceId: 'ws-1' },
          match: { agent: 'reviewer', facts: { fact: 'tag.area', is: 'backend' } },
          matched: false,
          conditional: true,
          fields: []
        }
      ],
      classifiers: [
        {
          name: 'area',
          classifierId: 'clf-area',
          revision: 2,
          cardinality: 'one',
          stage: 'static',
          tags: ['frontend'],
          reasons: [
            { stage: 'static', code: 'entry_matched', entryIndex: 0, tags: ['frontend'], facts: ['work.paths.planned'] }
          ]
        }
      ],
      facts: [
        { name: 'work.diff.lines', value: { status: 'known', value: 180 }, origin: 'given' },
        { name: 'task.type', value: { status: 'known', value: 'feature' }, origin: 'task' },
        { name: 'step.round', value: { status: 'unknown' }, origin: 'unknown' },
        { name: 'work.paths.planned', value: { status: 'redacted', count: 2 }, origin: 'task' }
      ]
    }

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://api.test')
      const { method, body } = await readBodyJson(input, init)

      if (url.pathname === '/v1/workspaces/ws-1/agents/resolved') return Response.json(reviewerResolved)

      if (url.pathname === '/v1/workspaces/ws-1/program-loops') return Response.json(programLoops)

      if (url.pathname === '/v1/workspaces/ws-1/classifiers') {
        return Response.json({ workspaceId: 'ws-1', teamId: 'team-1', items: [area] })
      }

      if (url.pathname === '/v1/workspaces/ws-1/tasks' && method === 'GET') {
        return Response.json({
          items: [
            {
              id: 'task-42',
              key: 'KIT-42',
              title: 'Polish Try it panel',
              state: {
                id: 's-1',
                name: 'Open',
                category: 'unstarted',
                position: 0,
                color: '#888888',
                agentPickup: false
              },
              team: { id: 'team-1', key: 'KIT', name: 'Kitman' }
            }
          ]
        })
      }

      if (url.pathname === '/v1/workspaces/ws-1/agents/resolve' && method === 'POST') {
        const parsed = decodeResolveRequest(body)

        resolveRequests.push({ method, url, body: parsed })

        return Response.json(resolveResponse)
      }

      return Response.json({ items: [] })
    })

    const wrapper = await mountSuspended(AgentPage, {
      route: '/loops/-/agents/reviewer?team=KIT',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: makeRegistry() } }
    })

    mountedWrappers.push(wrapper)

    await settle()

    // Search and pick a Task
    await wrapper.get('input[aria-label="Task search"]').setValue('KIT-42')
    await vi.waitFor(async () => {
      await flushPromises()
      expect(wrapper.find('[role="listbox"] button').exists()).toBe(true)
    })
    await wrapper.get('[role="listbox"] button').trigger('click')
    await settle()

    expect(wrapper.text()).toContain('KIT-42')

    // Add a Fact row: work.diff.lines = 180
    await wrapper
      .findAll('button')
      .find(button => button.text().trim() === 'Add fact')
      ?.trigger('click')
    await settle()

    await wrapper.get('select[aria-label="Fact 1 name"]').setValue('work.diff.lines')
    await wrapper.get('input[aria-label="Fact 1 value"]').setValue('180')

    // Submit Try it
    await wrapper.get('section[aria-labelledby="agent-resolve-heading"] form').trigger('submit')
    await settle()

    expect(resolveRequests).toHaveLength(1)
    expect(resolveRequests[0]?.body).toEqual({
      agent: 'reviewer',
      teamId: 'team-1',
      taskId: 'task-42',
      facts: { 'work.diff.lines': 180 }
    })

    const candidatesSection = wrapper.get('[data-resolve-section="candidates"]').text()

    expect(candidatesSection).toContain('claude · claude-opus-4-6 · high effort')
    expect(candidatesSection).toContain('Agent Rule rule-fe (rev 3)')

    const rulesSection = wrapper.get('[data-resolve-section="rules"]').text()

    expect(rulesSection).toContain('rule-fe@r3')
    expect(rulesSection).toContain('Matched')
    expect(rulesSection).toContain('when tag.area is frontend')
    expect(rulesSection).toContain('rule-be@r1')
    expect(rulesSection).toContain('Did not match')

    const classifiersSection = wrapper.get('[data-resolve-section="classifiers"]').text()

    expect(classifiersSection).toContain('area')
    expect(classifiersSection).toContain('frontend')
    expect(classifiersSection).toContain('via static')

    expect(wrapper.get('[data-fact-name="work.diff.lines"]').text()).toContain('given')
    expect(wrapper.get('[data-fact-name="task.type"]').text()).toContain('task')
    expect(wrapper.get('[data-fact-name="step.round"]').text()).toContain('unknown')
    expect(wrapper.get('[data-fact-name="work.paths.planned"]').text()).toContain('redacted')
    expect(wrapper.get('[data-fact-name="work.paths.planned"]').text()).toContain('2 (paths hidden)')
  })

  test('Try it panel ignores a stale resolveAgent response after switching Agent/Team', async () => {
    let resolveFirst: ((response: Response) => void) | undefined
    let callCount = 0

    const makeResolveResponse = (agentId: string, model: string, teamId?: string): AgentResolveResponse => ({
      owner: { workspaceId: 'ws-1', ...(teamId ? { teamId } : undefined) },
      agent: { ...reviewerResolved, id: agentId },
      candidates: [
        {
          harness: 'claude',
          model,
          effort: 'medium',
          source: {
            kind: 'kit_agent',
            kit: 'software',
            agent: agentId,
            fields: { harness: agentId, model: agentId, effort: agentId }
          }
        }
      ],
      rules: [],
      classifiers: [],
      facts: []
    })

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://api.test')
      const { method } = await readBodyJson(input, init)

      if (url.pathname === '/v1/workspaces/ws-1/agents/resolved') return Response.json(reviewerResolved)

      if (url.pathname === '/v1/workspaces/ws-1/program-loops') return Response.json(programLoops)

      if (url.pathname === '/v1/workspaces/ws-1/classifiers') {
        return Response.json({ workspaceId: 'ws-1', items: [] })
      }

      if (url.pathname === '/v1/workspaces/ws-1/agents/resolve' && method === 'POST') {
        callCount += 1

        if (callCount === 1) {
          return new Promise<Response>(resolve => {
            resolveFirst = resolve
          })
        }

        return Response.json(makeResolveResponse('coder', 'fresh-model', 'team-1'))
      }

      return Response.json({ items: [] })
    })

    const wrapper = await mountSuspended(AgentPage, {
      route: '/loops/-/agents/reviewer?team=KIT',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: makeRegistry() } }
    })

    mountedWrappers.push(wrapper)

    await settle()

    // Start first request for reviewer
    await wrapper.get('section[aria-labelledby="agent-resolve-heading"] form').trigger('submit')
    await flushPromises()
    expect(callCount).toBe(1)

    // Switch target Agent while first request is still pending
    await navigateTo('/loops/-/agents/coder?team=KIT')
    await settle()

    // Resolve the second target cleanly
    await wrapper.get('section[aria-labelledby="agent-resolve-heading"] form').trigger('submit')
    await settle()
    expect(callCount).toBe(2)
    expect(wrapper.get('[data-resolve-section="candidates"]').text()).toContain('fresh-model')

    // Now resolve the stale first request — it must NOT overwrite the current result
    resolveFirst?.(Response.json(makeResolveResponse('reviewer', 'stale-model', 'team-1')))
    await settle()

    const candidatesText = wrapper.get('[data-resolve-section="candidates"]').text()

    expect(candidatesText).toContain('fresh-model')
    expect(candidatesText).not.toContain('stale-model')
  })

  test('surfaces Classifiers load failure on Rules tab, Rules editor, and Try it panel', async () => {
    const conditionalRule: AgentRule = {
      id: 'rule-tag-1',
      owner: { workspaceId: 'ws-1' },
      match: { agent: 'reviewer', facts: { fact: 'tag.area', is: 'frontend' } },
      set: { candidates: ['opus'] },
      position: 0,
      revision: 1,
      flags: [],
      createdBy: 'user-1',
      createdAt: '2026-12-31T10:05:00.000Z'
    }

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://api.test')

      if (url.pathname === '/v1/workspaces/ws-1/classifiers') {
        return Response.json({ error: { message: 'Classifier service offline' } }, { status: 503 })
      }

      if (url.pathname === '/v1/workspaces/ws-1/agent-rules') {
        return Response.json({ workspaceId: 'ws-1', items: [conditionalRule] })
      }

      if (url.pathname === '/v1/workspaces/ws-1/model-profiles') {
        return Response.json({ workspaceId: 'ws-1', items: [opusProfile] })
      }

      if (url.pathname === '/v1/workspaces/ws-1/program-agents') return Response.json(programAgents)

      if (url.pathname === '/v1/workspaces/ws-1/program-loops') return Response.json(programLoops)

      if (url.pathname === '/v1/workspaces/ws-1/agents/resolved') return Response.json(reviewerResolved)

      return Response.json({ items: [] })
    })

    const rulesWrapper = await mountSuspended(AgentsPage, {
      route: '/loops/-/agents?tab=rules',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: makeRegistry() } }
    })

    mountedWrappers.push(rulesWrapper)

    await settle()

    expect(rulesWrapper.text()).toContain('Classifiers failed to load')
    expect(rulesWrapper.text()).toContain('Kitman is having trouble right now. Try again in a moment.')
    expect(rulesWrapper.text()).toContain('tag.* Facts cannot be loaded or validated until Classifiers load.')

    // Opening and saving the conditional tag.area rule reports the real failure instead of "Choose a valid Fact"
    const editBtn = rulesWrapper
      .get('article[data-rule-id="rule-tag-1"]')
      .findAll('button')
      .find(button => button.text().trim() === 'Edit')

    await editBtn?.trigger('click')
    await settle()

    const body = bodyWrapper()

    expect(body.text()).toContain('Classifiers failed to load')

    await body.get('#agent-rule-editor-form').trigger('submit')
    await settle()

    expect(body.text()).toContain('Cannot validate "tag.area" because Classifiers failed to load.')
    expect(body.text()).not.toContain('Choose a valid Fact instead of "tag.area"')

    // Close modal before mounting Agent detail page
    rulesWrapper.unmount()
    document.body.innerHTML = ''

    const agentWrapper = await mountSuspended(AgentPage, {
      route: '/loops/-/agents/reviewer?team=KIT',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: makeRegistry() } }
    })

    mountedWrappers.push(agentWrapper)

    await settle()

    expect(agentWrapper.text()).toContain('Classifiers failed to load')
    expect(agentWrapper.text()).toContain('Kitman is having trouble right now. Try again in a moment.')
    expect(agentWrapper.text()).toContain('tag.* Facts are unavailable until Classifiers load.')
  })

  test('adding a model stage with mode shadow and two inputs sends the expected Classifier JSON', async () => {
    let classifiers: Classifier[] = []
    const requests: RecordedRequest[] = []

    const classifierAgentResolved: ResolvedProgramAgent = {
      id: 'classifier',
      layer: 'workspace',
      kit: 'software',
      harness: 'claude',
      model: 'claude-haiku-4-5',
      effort: 'low',
      fallbacks: [{ harness: 'pi', model: 'anthropic/claude-haiku-4-5' }],
      sources: {
        harness: { kind: 'layer', layer: 'workspace' },
        model: { kind: 'layer', layer: 'workspace' },
        effort: { kind: 'layer', layer: 'workspace' }
      }
    }

    const toollessRunnerModels: RunnerModelsList = {
      workspaceId: 'ws-1',
      harnesses: [
        {
          harness: 'claude',
          models: [
            {
              id: 'claude-haiku-4-5',
              runners: [{ runnerId: 'r-1', name: 'ci-runner' }]
            }
          ],
          unknownOn: [],
          toollessRunners: [{ runnerId: 'r-1', name: 'ci-runner' }]
        }
      ]
    }

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://api.test')
      const { method, body } = await readBodyJson(input, init)

      requests.push({ method, url, body })

      if (url.pathname === '/v1/workspaces/ws-1/classifiers' && method === 'GET') {
        return Response.json({ workspaceId: 'ws-1', items: classifiers })
      }

      if (url.pathname === '/v1/workspaces/ws-1/classifiers' && method === 'POST') {
        const payload = decodeClassifierCreate(body)

        const created: Classifier = {
          id: 'clf-area',
          owner: { workspaceId: 'ws-1' },
          name: payload.name,
          description: payload.description,
          cardinality: payload.cardinality,
          tags: [...payload.tags],
          stages: payload.stages.map(stage =>
            stage.kind === 'model' ? { ...stage, mode: stage.mode ?? 'shadow' } : stage
          ),
          revision: 1,
          createdBy: 'user-1',
          createdAt: '2026-12-31T10:00:00.000Z'
        }

        classifiers = [created]

        return Response.json(created)
      }

      if (url.pathname === '/v1/workspaces/ws-1/agents/resolved' && method === 'GET') {
        return Response.json(classifierAgentResolved)
      }

      if (url.pathname === '/v1/workspaces/ws-1/runners/models' && method === 'GET') {
        return Response.json(toollessRunnerModels)
      }

      return Response.json({ items: [] })
    })

    const wrapper = await mountSuspended(AgentsPage, {
      route: '/loops/-/agents?tab=classifiers',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: makeRegistry() } }
    })

    mountedWrappers.push(wrapper)

    await settle()

    // Shows resolved classifier Agent candidates and ready toolless Runner
    const statusSection = wrapper.get('[data-classifier-agent-status]').text()

    expect(statusSection).toContain('claude · claude-haiku-4-5 · low effort')
    expect(statusSection).toContain('pi · anthropic/claude-haiku-4-5')
    expect(statusSection).toContain('Toolless ready')
    expect(statusSection).toContain('ci-runner')
    expect(statusSection).not.toContain('No counted Runner can run the classifier Agent toolless')

    await wrapper
      .findAll('button')
      .find(button => button.text().includes('New classifier'))
      ?.trigger('click')
    await settle()

    const body = bodyWrapper()

    await body.get('input[aria-label="Classifier name"]').setValue('area')
    await body.get('input[aria-label="Description"]').setValue('Primary product area')
    await body.get('input[aria-label="Tag 1 name"]').setValue('frontend')
    await body.get('input[aria-label="Tag 1 description"]').setValue('Web UI')

    await body
      .findAll('button')
      .find(button => button.text().trim() === 'Add model stage')
      ?.trigger('click')
    await settle()

    // Defaults to shadow mode
    expect(body.get<HTMLSelectElement>('select[aria-label="Model stage mode"]').element.value).toBe('shadow')

    // Select two inputs
    await body.get('input[aria-label="Model input task.title"]').setValue(true)
    await body.get('input[aria-label="Model input work.diff.excerpt"]').setValue(true)

    await body.get('#classifier-editor-form').trigger('submit')
    await settle()

    const createReq = requests.find(
      req => req.method === 'POST' && req.url.pathname === '/v1/workspaces/ws-1/classifiers'
    )

    expect(createReq?.body).toEqual({
      name: 'area',
      description: 'Primary product area',
      cardinality: 'one',
      tags: [{ name: 'frontend', description: 'Web UI' }],
      stages: [
        { kind: 'human' },
        {
          kind: 'model',
          mode: 'shadow',
          inputs: ['task.title', 'work.diff.excerpt'],
          agreementErrorRate: 0.05
        }
      ]
    })

    // Row displays the saved model stage summary
    const row = wrapper.get('article[data-classifier="area"]').text()

    expect(row).toContain('Model stage')
    expect(row).toContain('shadow')
    expect(row).toContain('task.title, work.diff.excerpt')
  })

  test('editor offers only the closed input list and warns when no counted Runner can run the classifier Agent toolless', async () => {
    const classifierAgentResolved: ResolvedProgramAgent = {
      id: 'classifier',
      layer: 'workspace',
      kit: 'software',
      harness: 'antigravity',
      model: 'gemini-4-neon',
      fallbacks: [{ harness: 'claude', model: 'claude-haiku-4-5' }],
      sources: {
        harness: { kind: 'layer', layer: 'workspace' },
        model: { kind: 'layer', layer: 'workspace' }
      }
    }

    const noToollessModels: RunnerModelsList = {
      workspaceId: 'ws-1',
      harnesses: [
        {
          harness: 'antigravity',
          models: [{ id: 'gemini-4-neon', runners: [{ runnerId: 'r-1', name: 'host-runner' }] }],
          unknownOn: [],
          toollessRunners: []
        },
        {
          harness: 'claude',
          models: [{ id: 'claude-haiku-4-5', runners: [{ runnerId: 'r-1', name: 'host-runner' }] }],
          unknownOn: [],
          toollessRunners: []
        }
      ]
    }

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://api.test')

      if (url.pathname === '/v1/workspaces/ws-1/classifiers') {
        return Response.json({ workspaceId: 'ws-1', items: [] })
      }

      if (url.pathname === '/v1/workspaces/ws-1/agents/resolved') {
        return Response.json(classifierAgentResolved)
      }

      if (url.pathname === '/v1/workspaces/ws-1/runners/models') {
        return Response.json(noToollessModels)
      }

      return Response.json({ items: [] })
    })

    const wrapper = await mountSuspended(AgentsPage, {
      route: '/loops/-/agents?tab=classifiers',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: makeRegistry() } }
    })

    mountedWrappers.push(wrapper)

    await settle()

    // Main Classifiers view warns clearly and shows candidates
    const statusSection = wrapper.get('[data-classifier-agent-status]').text()

    expect(statusSection).toContain('No counted Runner can run the classifier Agent toolless')
    expect(statusSection).toContain('antigravity · gemini-4-neon')
    expect(statusSection).toContain('claude · claude-haiku-4-5')
    expect(statusSection).toContain('No toolless Runner')

    // Open editor and add model stage
    await wrapper
      .findAll('button')
      .find(button => button.text().includes('New classifier'))
      ?.trigger('click')
    await settle()

    const body = bodyWrapper()

    await body
      .findAll('button')
      .find(button => button.text().trim() === 'Add model stage')
      ?.trigger('click')
    await settle()

    const editor = body.get('[data-model-stage-editor]')

    // Shows warning inside the editor too
    expect(editor.text()).toContain('No counted Runner can run the classifier Agent toolless')

    // Offers strictly the closed ClassifierModelInputs list
    const offeredInputs = editor
      .findAll('[role="group"][aria-label="Model stage inputs"] input[type="checkbox"]')
      .map(input => input.attributes('value'))

    expect(offeredInputs).toEqual([...ClassifierModelInputs])

    // Discloses that work.diff.excerpt is repository content
    const excerptNote = editor.get('[data-model-input="work.diff.excerpt"]').text().toLowerCase()

    expect(excerptNote).toContain('repository content')
  })
})
