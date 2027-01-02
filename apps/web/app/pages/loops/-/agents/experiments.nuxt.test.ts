import { AtomRegistry, registryKey } from '@effect/atom-vue'
import {
  ClassifierCreate,
  Experiment,
  ExperimentCreate,
  ExperimentUpdate,
  type Classifier,
  type ExperimentHistory,
  type ExperimentShow,
  type ModelProfile,
  type ProgramAgentList,
  type ProgramLoopList,
  type Proposal
} from '@kitman/core'
import { ExperimentErrorRateHelp } from '@kitman/core/browser'
import * as RuntimeType from '@kitman/core/runtime-type'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { DOMWrapper, flushPromises } from '@vue/test-utils'
import * as Schema from 'effect/Schema'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import ExperimentDetailPage from './experiments/[id].vue'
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

const sonnetProfile: ModelProfile = {
  id: 'prof-sonnet',
  owner: { workspaceId: 'ws-1' },
  name: 'sonnet',
  harness: 'claude',
  model: 'claude-sonnet-4',
  effort: 'medium',
  revision: 1,
  createdBy: 'user-1',
  createdAt: '2026-12-20T12:00:00.000Z'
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
  createdAt: '2026-12-20T12:00:00.000Z'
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

const decodeExperiment = Schema.decodeUnknownSync(Experiment)

const decodeExperimentCreate = Schema.decodeUnknownSync(ExperimentCreate)

const decodeExperimentUpdate = Schema.decodeUnknownSync(ExperimentUpdate)

const decodeClassifierCreate = Schema.decodeUnknownSync(ClassifierCreate)

type RecordedRequest = {
  readonly method: string
  readonly url: URL
  readonly body: unknown
  readonly headers?: Headers
}

const mountedWrappers: Array<{ unmount: () => void }> = []

const bodyWrapper = () => new DOMWrapper(document.body)

const makeRegistry = () =>
  AtomRegistry.make({
    initialValues: [
      [
        kitmanRuntime.layer,
        kitmanRuntimeLayer(kitmanApiLayer('http://api.test', async () => Response.json({ items: [team] })))
      ]
    ]
  })

const settle = async () => {
  await flushPromises()
  await nextTick()
  await flushPromises()
}

const parseBody = (init?: RequestInit): RuntimeType.JsonValue | undefined => {
  if (!RuntimeType.isString(init?.body)) return undefined

  return Schema.decodeSync(Schema.fromJsonString(Schema.Json))(init.body)
}

const makeExperiment = (overrides: Partial<Experiment> = {}): Experiment => ({
  id: 'exp-1',
  owner: { workspaceId: 'ws-1' },
  name: 'Reviewer replay',
  match: { agent: 'reviewer', role: 'reviewer' },
  arms: [
    { name: 'control', set: { candidates: ['sonnet'] } },
    { name: 'challenger', set: { candidates: ['opus'] } }
  ],
  baseline: 'control',
  design: 'replay',
  sample: {
    since: '2026-12-01T00:00:00.000Z',
    until: '2026-12-15T00:00:00.000Z',
    limit: 20
  },
  unit: 'step',
  measure: { signals: ['latency.ms'], quality: 'finding_fates' },
  errorRate: 0.05,
  stop: 'auto',
  status: 'draft',
  revision: 1,
  createdBy: 'user-1',
  createdAt: '2026-12-20T10:00:00.000Z',
  updatedAt: '2026-12-20T10:00:00.000Z',
  ...overrides
})

afterEach(() => {
  while (mountedWrappers.length > 0) mountedWrappers.pop()?.unmount()
  vi.unstubAllGlobals()
  useNuxtApp().vueApp.runWithContext(() => useQueryClient().clear())
  document.body.innerHTML = ''
})

describe('Experiments tab, detail page, and Classifier agreementErrorRate (KIT-844)', () => {
  test('AC1 & AC4: creates a replay Experiment with two arms, defaults to 5%, updates per-interval live, refuses 0/1, and shows A/A refusal on start', async () => {
    const requests: RecordedRequest[] = []
    let items: Experiment[] = []

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://api.test')
      const method = (init?.method ?? 'GET').toUpperCase()
      const body = parseBody(init)
      const headers = new Headers(init?.headers)

      requests.push({ method, url, body, headers })

      if (url.pathname === '/v1/workspaces/ws-1/experiments' && method === 'GET') {
        return Response.json({ workspaceId: 'ws-1', items })
      }

      if (url.pathname === '/v1/workspaces/ws-1/experiments' && method === 'POST') {
        const parsed = decodeExperimentCreate(body)

        const created = decodeExperiment({
          ...makeExperiment({
            id: 'exp-created',
            name: parsed.name,
            match: parsed.match,
            baseline: parsed.baseline,
            design: parsed.design,
            ...(parsed.sample === undefined ? undefined : { sample: parsed.sample }),
            unit: parsed.unit,
            measure: parsed.measure,
            errorRate: parsed.errorRate ?? 0.05
          }),
          arms: parsed.arms
        })

        items = [created]

        return Response.json(created, { status: 201 })
      }

      if (url.pathname === '/v1/workspaces/ws-1/experiments/exp-created/start' && method === 'POST') {
        return Response.json(
          {
            error: {
              code: 'experiment_aa_required',
              message:
                'Cannot start quality A/B Experiment "Reviewer replay" until an A/A Experiment on the same match and baseline arm has concluded.'
            }
          },
          { status: 409 }
        )
      }

      if (url.pathname === '/v1/workspaces/ws-1/model-profiles') {
        return Response.json({ workspaceId: 'ws-1', items: [sonnetProfile, opusProfile] })
      }

      if (url.pathname === '/v1/workspaces/ws-1/classifiers') {
        return Response.json({ workspaceId: 'ws-1', items: [] })
      }

      if (url.pathname === '/v1/workspaces/ws-1/program-agents') {
        return Response.json(programAgents)
      }

      if (url.pathname === '/v1/workspaces/ws-1/program-loops') {
        return Response.json(programLoops)
      }

      if (url.pathname === '/v1/workspaces/ws-1/runners/models') {
        return Response.json({ workspaceId: 'ws-1', harnesses: [] })
      }

      if (url.pathname === '/v1/workspaces/ws-1/agents/resolved') {
        return Response.json({ error: { code: 'not_found', message: 'Not found' } }, { status: 404 })
      }

      return Response.json({ items: [] })
    })

    const wrapper = await mountSuspended(AgentsPage, {
      route: '/loops/-/agents?tab=experiments',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: makeRegistry() } }
    })

    mountedWrappers.push(wrapper)
    await settle()

    expect(wrapper.text()).toContain('No Experiments yet')

    await wrapper
      .findAll('button')
      .find(button => button.text().includes('New experiment'))
      ?.trigger('click')
    await settle()

    const body = bodyWrapper()

    // AC4: fills in 5% (0.05) and displays trade-off text
    const errorRateInput = body.get<HTMLInputElement>('input[aria-label="Error rate"]')

    expect(errorRateInput.element.value).toBe('0.05')
    expect(body.text()).toContain(ExperimentErrorRateHelp)

    // Fill name, match, replay sample, and two measures (latency.ms already checked + finding_fates)
    await body.get('input[aria-label="Experiment name"]').setValue('Reviewer replay')
    await body.get('input[aria-label="Match agents"]').setValue('reviewer')
    await body.get('input[aria-label="Match role"]').setValue('reviewer')
    await body.get('input[aria-label="Replay sample since"]').setValue('2026-12-01T00:00:00.000Z')
    await body.get('input[aria-label="Replay sample until"]').setValue('2026-12-15T00:00:00.000Z')
    await body.get('input[aria-label="Replay sample limit"]').setValue('20')
    await body.get('select[aria-label="Quality measure"]').setValue('finding_fates')
    await settle()

    // 2 measures and 1 challenger -> per-interval rate is half the error rate (0.025 = 2.5%)
    expect(body.get('[data-per-interval-rate]').text()).toContain('2.5% (0.025)')

    // Edit errorRate to 0.08 -> per-interval updates live to 0.04 (4%)
    await errorRateInput.setValue('0.08')
    await settle()
    expect(body.get('[data-per-interval-rate]').text()).toContain('4% (0.04)')

    // Add profiles to both arms using the rule editor controls
    const arm0 = body.get('[data-arm-index="0"]')
    const arm1 = body.get('[data-arm-index="1"]')

    await arm0
      .findAll('button')
      .find(button => button.text().includes('Add profile'))
      ?.trigger('click')
    await arm1
      .findAll('button')
      .find(button => button.text().includes('Add profile'))
      ?.trigger('click')
    await settle()

    await body.get('select[aria-label="Arm 1 candidate 1 profile"]').setValue('sonnet')
    await body.get('select[aria-label="Arm 2 candidate 1 profile"]').setValue('opus')

    // AC4: refuses to submit 0 or 1
    await errorRateInput.setValue('0')
    await body.get('#experiment-editor-form').trigger('submit')
    await settle()
    expect(body.text()).toContain('strictly between 0 and 1')
    expect(requests.filter(req => req.method === 'POST')).toHaveLength(0)

    await errorRateInput.setValue('1')
    await body.get('#experiment-editor-form').trigger('submit')
    await settle()
    expect(body.text()).toContain('strictly between 0 and 1')
    expect(requests.filter(req => req.method === 'POST')).toHaveLength(0)

    // Restore valid edited rate 0.08 and submit
    await errorRateInput.setValue('0.08')
    await settle()
    await body.get('#experiment-editor-form').trigger('submit')
    await settle()

    const createReq = requests.find(
      req => req.method === 'POST' && req.url.pathname === '/v1/workspaces/ws-1/experiments'
    )

    expect(createReq?.headers?.get('content-type')).toBe('application/json')
    expect(createReq?.body).toEqual({
      name: 'Reviewer replay',
      match: { agent: 'reviewer', role: 'reviewer' },
      arms: [
        { name: 'control', set: { candidates: ['sonnet'] } },
        { name: 'challenger', set: { candidates: ['opus'] } }
      ],
      baseline: 'control',
      design: 'replay',
      sample: {
        since: '2026-12-01T00:00:00.000Z',
        until: '2026-12-15T00:00:00.000Z',
        limit: 20
      },
      unit: 'step',
      measure: { signals: ['latency.ms'], quality: 'finding_fates' },
      errorRate: 0.08,
      stop: 'auto'
    })

    // AC1: Starting a quality A/B shows the A/A refusal message when API returns 409 experiment_aa_required
    const row = wrapper.get('article[data-experiment-id="exp-created"]')

    await row
      .findAll('button')
      .find(button => button.text().includes('Start'))
      ?.trigger('click')
    await settle()

    expect(wrapper.text()).toContain('A/A Experiment required first')
    expect(wrapper.text()).toContain('until an A/A Experiment on the same match and baseline arm has concluded')
  })

  test('AC2: detail page renders verdicts with interval, n, A/A floor, progress with skips, history, propose action, and opened Proposal link', async () => {
    const requests: RecordedRequest[] = []

    const show: ExperimentShow = {
      ...makeExperiment({
        id: 'exp-detail',
        status: 'concluded',
        concludedReason: 'all_decided',
        aaFloor: 0.085,
        aaExperimentId: 'exp-aa-1',
        aaErrorRate: 0.05,
        errorRate: 0.08,
        revision: 3,
        startedAt: '2026-12-20T11:00:00.000Z',
        stoppedAt: '2026-12-22T12:00:00.000Z'
      }),
      perInterval: 0.04,
      replay: {
        arms: [
          { arm: 'control', done: 18, total: 20 },
          { arm: 'challenger', done: 17, total: 20 }
        ],
        skips: [{ reason: 'commit_gone', count: 2 }]
      },
      verdicts: {
        errorRate: 0.08,
        perInterval: 0.04,
        isAA: false,
        concludedReason: 'all_decided',
        aaFloor: {
          experimentId: 'exp-aa-1',
          floor: 0.085,
          errorRate: 0.05,
          nClusters: 15
        },
        measures: [
          {
            challenger: 'challenger',
            baseline: 'control',
            measure: 'finding_fates',
            kind: 'quality',
            direction: 'higher_is_better',
            verdict: 'not_worse',
            interval: { low: -0.0412, high: 0.1234 },
            nClusters: 16,
            excluded: { incomplete: 1, armUnavailable: 0, skipped: 2, missingData: 1, total: 4 },
            floor: { experimentId: 'exp-aa-1', floor: 0.085, errorRate: 0.05, nClusters: 15 }
          },
          {
            challenger: 'challenger',
            baseline: 'control',
            measure: 'latency.ms',
            kind: 'sign',
            direction: 'lower_is_better',
            verdict: 'better',
            interval: { low: 0.6123, high: 0.9456 },
            nClusters: 18,
            excluded: { incomplete: 0, armUnavailable: 0, skipped: 2, missingData: 0, total: 2 }
          }
        ],
        proposalOutcome: 'proposed',
        qualifyingArms: ['challenger'],
        proposalMessage: 'Opened Proposal prop-42 for arm "challenger".',
        proposalId: 'prop-42'
      }
    }

    const history: ExperimentHistory = {
      experimentId: 'exp-detail',
      owner: { workspaceId: 'ws-1' },
      deleted: false,
      items: [
        {
          id: 'rev-1',
          experimentId: 'exp-detail',
          owner: { workspaceId: 'ws-1' },
          revision: 1,
          action: 'created',
          name: 'Reviewer replay',
          match: show.match,
          arms: show.arms,
          baseline: 'control',
          design: 'replay',
          sample: show.sample,
          unit: 'step',
          measure: show.measure,
          errorRate: 0.08,
          stop: 'auto',
          status: 'draft',
          createdBy: 'user-1',
          createdAt: '2026-12-20T10:00:00.000Z'
        },
        {
          id: 'rev-2',
          experimentId: 'exp-detail',
          owner: { workspaceId: 'ws-1' },
          revision: 2,
          action: 'started',
          name: 'Reviewer replay',
          match: show.match,
          arms: show.arms,
          baseline: 'control',
          design: 'replay',
          sample: show.sample,
          unit: 'step',
          measure: show.measure,
          errorRate: 0.08,
          stop: 'auto',
          status: 'running',
          createdBy: 'user-1',
          createdAt: '2026-12-20T11:00:00.000Z'
        }
      ]
    }

    const proposalResponse: Proposal = {
      id: 'prop-99',
      workspaceId: 'ws-1',
      target: { type: 'agent_rule' },
      title: 'Apply challenger arm',
      summary: 'Manual proposal',
      status: 'proposed',
      riskLevel: 'low',
      approvalPolicy: {
        mode: 'require_other_team_member',
        autonomousAgentApprovalAllowed: false,
        deniedViolationCodes: []
      },
      proposedByActorType: 'human',
      proposedByActorId: 'user-1',
      createdAt: '2026-12-22T12:05:00.000Z',
      updatedAt: '2026-12-22T12:05:00.000Z'
    }

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://api.test')
      const method = (init?.method ?? 'GET').toUpperCase()
      const body = parseBody(init)

      requests.push({ method, url, body })

      if (url.pathname === '/v1/workspaces/ws-1/experiments/exp-detail' && method === 'GET') {
        return Response.json(show)
      }

      if (url.pathname === '/v1/workspaces/ws-1/experiments/exp-detail/history') {
        return Response.json(history)
      }

      if (url.pathname === '/v1/workspaces/ws-1/experiments/exp-detail/propose' && method === 'POST') {
        return Response.json(proposalResponse, { status: 201 })
      }

      if (url.pathname === '/v1/workspaces/ws-1/runners/models') {
        return Response.json({ workspaceId: 'ws-1', harnesses: [] })
      }

      if (url.pathname === '/v1/workspaces/ws-1/agents/resolved') {
        return Response.json({ error: { code: 'not_found', message: 'Not found' } }, { status: 404 })
      }

      return Response.json({ items: [] })
    })

    const wrapper = await mountSuspended(ExperimentDetailPage, {
      route: '/loops/-/agents/experiments/exp-detail',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: makeRegistry() } }
    })

    mountedWrappers.push(wrapper)
    await settle()

    // Error rate & per-interval rate
    expect(wrapper.get('[data-experiment-error-rate]').text()).toContain('8% (0.08)')
    expect(wrapper.get('[data-experiment-per-interval]').text()).toContain('4% (0.04)')
    expect(wrapper.get('[data-experiment-aa-floor]').text()).toContain('0.0850')
    expect(wrapper.get('[data-experiment-aa-floor]').text()).toContain('aaErrorRate 0.05')

    // Progress & skips
    const progressText = wrapper.get('[data-experiment-progress]').text()

    expect(progressText).toContain('18')
    expect(progressText).toContain('17')
    expect(progressText).toContain('commit_gone')
    expect(progressText).toContain('2')

    // Verdicts with interval, n, and A/A floor
    const qualityRow = wrapper.get('[data-verdict-measure="finding_fates"]').text()

    expect(qualityRow).toContain('Not worse')
    expect(qualityRow).toContain('[-0.0412, 0.1234]')
    expect(qualityRow).toContain('16')
    expect(qualityRow).toContain('0.0850')
    expect(qualityRow).toContain('aaErrorRate 0.05')

    const latencyRow = wrapper.get('[data-verdict-measure="latency.ms"]').text()

    expect(latencyRow).toContain('Better')
    expect(latencyRow).toContain('[0.6123, 0.9456]')
    expect(latencyRow).toContain('18')

    // Opened Proposal link
    const proposalLink = wrapper.get('[data-experiment-proposal] a')

    expect(proposalLink.attributes('href')).toBe('/knowledge?tab=proposals')
    expect(proposalLink.text()).toContain('prop-42')

    // History
    const historyText = wrapper.get('[data-experiment-history]').text()

    expect(historyText).toContain('r2')
    expect(historyText).toContain('started')
    expect(historyText).toContain('r1')
    expect(historyText).toContain('created')

    // Propose action per arm
    const proposeButton = wrapper
      .get('[data-experiment-arm="challenger"]')
      .findAll('button')
      .find(button => button.text().includes('Propose challenger'))

    expect(proposeButton).toBeDefined()
    await proposeButton?.trigger('click')
    await settle()

    const proposeReq = requests.find(
      req => req.method === 'POST' && req.url.pathname === '/v1/workspaces/ws-1/experiments/exp-detail/propose'
    )

    expect(proposeReq?.body).toEqual({ arm: 'challenger' })
    expect(wrapper.text()).toContain('Opened Proposal prop-99')
  })

  test('AC3: running Experiment offers Stop and NO Edit on both the list tab and detail page', async () => {
    const running = makeExperiment({ id: 'exp-run', name: 'Running exp', status: 'running', revision: 2 })
    const runningShow: ExperimentShow = { ...running, perInterval: 0.025 }
    const requests: RecordedRequest[] = []

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://api.test')
      const method = (init?.method ?? 'GET').toUpperCase()

      requests.push({ method, url, body: parseBody(init) })

      if (url.pathname === '/v1/workspaces/ws-1/experiments' && method === 'GET') {
        return Response.json({ workspaceId: 'ws-1', items: [running] })
      }

      if (url.pathname === '/v1/workspaces/ws-1/experiments/exp-run' && method === 'GET') {
        return Response.json(runningShow)
      }

      if (url.pathname === '/v1/workspaces/ws-1/experiments/exp-run/history') {
        return Response.json({ experimentId: 'exp-run', owner: { workspaceId: 'ws-1' }, deleted: false, items: [] })
      }

      if (url.pathname === '/v1/workspaces/ws-1/experiments/exp-run/stop' && method === 'POST') {
        return Response.json({ ...running, status: 'stopped', revision: 3 })
      }

      if (url.pathname === '/v1/workspaces/ws-1/runners/models') {
        return Response.json({ workspaceId: 'ws-1', harnesses: [] })
      }

      if (url.pathname === '/v1/workspaces/ws-1/agents/resolved') {
        return Response.json({ error: { code: 'not_found', message: 'Not found' } }, { status: 404 })
      }

      return Response.json({ items: [] })
    })

    const listWrapper = await mountSuspended(AgentsPage, {
      route: '/loops/-/agents?tab=experiments',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: makeRegistry() } }
    })

    mountedWrappers.push(listWrapper)
    await settle()

    const listRow = listWrapper.get('article[data-experiment-id="exp-run"]')
    const listButtons = listRow.findAll('button').map(button => button.text().trim())

    expect(listButtons).toContain('Stop')
    expect(listButtons).not.toContain('Edit')

    const detailWrapper = await mountSuspended(ExperimentDetailPage, {
      route: '/loops/-/agents/experiments/exp-run',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: makeRegistry() } }
    })

    mountedWrappers.push(detailWrapper)
    await settle()

    const headerButtons = detailWrapper
      .get('header')
      .findAll('button')
      .map(button => button.text().trim())

    expect(headerButtons).toContain('Stop')
    expect(headerButtons).not.toContain('Edit')

    await detailWrapper
      .get('header')
      .findAll('button')
      .find(button => button.text().trim() === 'Stop')
      ?.trigger('click')
    await settle()

    expect(
      requests.some(req => req.method === 'POST' && req.url.pathname === '/v1/workspaces/ws-1/experiments/exp-run/stop')
    ).toBe(true)
  })

  test('AC5: Classifier model stage editor defaults agreementErrorRate to 0.05, shows trade-off text, refuses 0/1, sends edited value, and hides skipped notice when already live', async () => {
    const requests: RecordedRequest[] = []

    const liveClassifier: Classifier = {
      id: 'clf-live',
      owner: { workspaceId: 'ws-1' },
      name: 'already-live',
      description: 'Already live classifier',
      cardinality: 'one',
      tags: [{ name: 'frontend', description: 'UI' }],
      stages: [{ kind: 'human' }, { kind: 'model', mode: 'live', inputs: ['task.title'] }],
      revision: 2,
      createdBy: 'user-1',
      createdAt: '2026-12-20T10:00:00.000Z'
    }

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://api.test')
      const method = (init?.method ?? 'GET').toUpperCase()
      const body = parseBody(init)

      requests.push({ method, url, body })

      if (url.pathname === '/v1/workspaces/ws-1/classifiers' && method === 'GET') {
        return Response.json({ workspaceId: 'ws-1', items: [liveClassifier] })
      }

      if (url.pathname === '/v1/workspaces/ws-1/classifiers' && method === 'POST') {
        const parsed = decodeClassifierCreate(body)

        return Response.json(
          {
            id: 'clf-new',
            owner: { workspaceId: 'ws-1' },
            name: parsed.name,
            description: parsed.description,
            cardinality: parsed.cardinality,
            tags: parsed.tags,
            stages: parsed.stages,
            revision: 1,
            createdBy: 'user-1',
            createdAt: '2026-12-22T10:00:00.000Z'
          },
          { status: 201 }
        )
      }

      if (url.pathname === '/v1/workspaces/ws-1/runners/models') {
        return Response.json({ workspaceId: 'ws-1', harnesses: [] })
      }

      if (url.pathname === '/v1/workspaces/ws-1/agents/resolved') {
        return Response.json({ error: { code: 'not_found', message: 'Not found' } }, { status: 404 })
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

    // Editing an already-live classifier should NOT falsely show "Shadow period skipped"
    await wrapper
      .get('article[data-classifier="already-live"]')
      .findAll('button')
      .find(button => button.text().includes('Edit'))
      ?.trigger('click')
    await settle()

    expect(bodyWrapper().text()).not.toContain('Shadow period skipped')

    // Changing inputs on a live stage resets to shadow; switching back to live in the same edit MUST warn
    await bodyWrapper().get('input[aria-label="Model input work.paths"]').setValue(true)
    await settle()
    expect(bodyWrapper().text()).toContain('Mode reset to shadow')

    await bodyWrapper().get('select[aria-label="Model stage mode"]').setValue('live')
    await settle()
    expect(bodyWrapper().text()).toContain('Shadow period skipped')

    await bodyWrapper()
      .findAll('button')
      .find(button => button.text().trim() === 'Cancel')
      ?.trigger('click')
    await settle()

    // Creating a new Classifier with a model stage shows agreementErrorRate=0.05 and trade-off text
    await wrapper
      .findAll('button')
      .find(button => button.text().includes('New classifier'))
      ?.trigger('click')
    await settle()

    const body = bodyWrapper()

    await body.get('input[aria-label="Classifier name"]').setValue('area')
    await body.get('input[aria-label="Description"]').setValue('Product area')
    await body.get('input[aria-label="Tag 1 name"]').setValue('frontend')
    await body.get('input[aria-label="Tag 1 description"]').setValue('Web UI')
    await body
      .findAll('button')
      .find(button => button.text().trim() === 'Add model stage')
      ?.trigger('click')
    await settle()

    const rateInput = body.get<HTMLInputElement>('input[aria-label="Agreement error rate"]')

    expect(rateInput.element.value).toBe('0.05')
    expect(body.text()).toContain(ExperimentErrorRateHelp)

    // Switching a new stage to live DOES show "Shadow period skipped"
    await body.get('select[aria-label="Model stage mode"]').setValue('live')
    await settle()
    expect(body.text()).toContain('Shadow period skipped')

    // Switch back to shadow, select input, refuse 0/1, send 0.1
    await body.get('select[aria-label="Model stage mode"]').setValue('shadow')
    await settle()
    await body.get('input[aria-label="Model input task.title"]').setValue(true)

    await body.get<HTMLInputElement>('input[aria-label="Agreement error rate"]').setValue('0')
    await body.get('#classifier-editor-form').trigger('submit')
    await settle()
    expect(body.text()).toContain('strictly between 0 and 1')

    await body.get<HTMLInputElement>('input[aria-label="Agreement error rate"]').setValue('0.1')
    await body.get('#classifier-editor-form').trigger('submit')
    await settle()

    const createReq = requests.find(
      req => req.method === 'POST' && req.url.pathname === '/v1/workspaces/ws-1/classifiers'
    )

    expect(createReq?.body).toEqual({
      name: 'area',
      description: 'Product area',
      cardinality: 'one',
      tags: [{ name: 'frontend', description: 'Web UI' }],
      stages: [
        { kind: 'human' },
        {
          kind: 'model',
          mode: 'shadow',
          inputs: ['task.title'],
          agreementErrorRate: 0.1
        }
      ]
    })
  })

  test('Team-scoped Experiment detail page preserves ?team=<id> on all Proposal links and avoids double-refetching on mutations', async () => {
    let detailGets = 0
    let historyGets = 0

    const show: ExperimentShow = {
      ...makeExperiment({
        id: 'exp-team',
        owner: { workspaceId: 'ws-1', teamId: 'team-1' },
        status: 'concluded',
        concludedReason: 'all_decided'
      }),
      perInterval: 0.025,
      verdicts: {
        errorRate: 0.05,
        perInterval: 0.025,
        isAA: false,
        concludedReason: 'all_decided',
        measures: [],
        proposalOutcome: 'proposed',
        qualifyingArms: ['challenger'],
        proposalMessage: 'Opened Proposal prop-team-1.',
        proposalId: 'prop-team-1'
      }
    }

    const proposalResponse: Proposal = {
      id: 'prop-team-2',
      workspaceId: 'ws-1',
      target: { type: 'agent_rule' },
      title: 'Apply challenger arm',
      summary: 'Manual proposal',
      status: 'proposed',
      riskLevel: 'low',
      approvalPolicy: {
        mode: 'require_other_team_member',
        autonomousAgentApprovalAllowed: false,
        deniedViolationCodes: []
      },
      proposedByActorType: 'human',
      proposedByActorId: 'user-1',
      createdAt: '2026-12-22T12:05:00.000Z',
      updatedAt: '2026-12-22T12:05:00.000Z'
    }

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://api.test')
      const method = (init?.method ?? 'GET').toUpperCase()

      if (url.pathname === '/v1/workspaces/ws-1/experiments/exp-team' && method === 'GET') {
        detailGets += 1

        return Response.json(show)
      }

      if (url.pathname === '/v1/workspaces/ws-1/experiments/exp-team/history' && method === 'GET') {
        historyGets += 1

        return Response.json({
          experimentId: 'exp-team',
          owner: { workspaceId: 'ws-1', teamId: 'team-1' },
          deleted: false,
          items: []
        })
      }

      if (url.pathname === '/v1/workspaces/ws-1/experiments/exp-team/propose' && method === 'POST') {
        return Response.json(proposalResponse, { status: 201 })
      }

      if (url.pathname === '/v1/workspaces/ws-1/runners/models') {
        return Response.json({ workspaceId: 'ws-1', harnesses: [] })
      }

      return Response.json({ items: [] })
    })

    const wrapper = await mountSuspended(ExperimentDetailPage, {
      route: '/loops/-/agents/experiments/exp-team?team=team-1',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: makeRegistry() } }
    })

    mountedWrappers.push(wrapper)
    await settle()

    expect(wrapper.get('[data-experiment-proposal] a').attributes('href')).toBe('/knowledge?tab=proposals&team=team-1')
    expect(wrapper.get('[data-experiment-verdicts] a').attributes('href')).toBe('/knowledge?tab=proposals&team=team-1')
    expect(
      wrapper
        .findAll('a')
        .find(link => link.text().trim() === 'Experiments')
        ?.attributes('href')
    ).toBe('/loops/-/agents?tab=experiments&team=team-1')

    detailGets = 0
    historyGets = 0

    const proposeButton = wrapper
      .get('[data-experiment-arm="challenger"]')
      .findAll('button')
      .find(button => button.text().includes('Propose challenger'))

    await proposeButton?.trigger('click')
    await settle()

    const noticeLink = wrapper.get('[role="status"] a')

    expect(noticeLink.attributes('href')).toBe('/knowledge?tab=proposals&team=team-1')
    expect(detailGets).toBe(1)
    expect(historyGets).toBe(1)
  })

  test('Experiment editor tracks baseline by arm key so empty or colliding intermediate names do not transfer baseline', async () => {
    const requests: RecordedRequest[] = []

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://api.test')
      const method = (init?.method ?? 'GET').toUpperCase()
      const body = parseBody(init)

      requests.push({ method, url, body })

      if (url.pathname === '/v1/workspaces/ws-1/experiments' && method === 'GET') {
        return Response.json({ workspaceId: 'ws-1', items: [] })
      }

      if (url.pathname === '/v1/workspaces/ws-1/experiments' && method === 'POST') {
        const parsed = decodeExperimentCreate(body)

        return Response.json(
          decodeExperiment({
            ...makeExperiment({
              id: 'exp-baseline',
              name: parsed.name,
              match: parsed.match,
              baseline: parsed.baseline,
              design: parsed.design,
              ...(parsed.sample === undefined ? undefined : { sample: parsed.sample }),
              unit: parsed.unit,
              measure: parsed.measure,
              errorRate: parsed.errorRate ?? 0.05
            }),
            arms: parsed.arms
          }),
          { status: 201 }
        )
      }

      if (url.pathname === '/v1/workspaces/ws-1/model-profiles') {
        return Response.json({ workspaceId: 'ws-1', items: [sonnetProfile, opusProfile] })
      }

      if (url.pathname === '/v1/workspaces/ws-1/classifiers') {
        return Response.json({ workspaceId: 'ws-1', items: [] })
      }

      if (url.pathname === '/v1/workspaces/ws-1/program-agents') {
        return Response.json(programAgents)
      }

      if (url.pathname === '/v1/workspaces/ws-1/program-loops') {
        return Response.json(programLoops)
      }

      return Response.json({ items: [] })
    })

    const wrapper = await mountSuspended(AgentsPage, {
      route: '/loops/-/agents?tab=experiments',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: makeRegistry() } }
    })

    mountedWrappers.push(wrapper)
    await settle()

    await wrapper
      .findAll('button')
      .find(button => button.text().includes('New experiment'))
      ?.trigger('click')
    await settle()

    const body = bodyWrapper()

    await body.get('input[aria-label="Experiment name"]').setValue('Baseline rename test')
    await body.get('select[aria-label="Design"]').setValue('live')
    await settle()

    const arm1Name = body.get<HTMLInputElement>('input[aria-label="Arm 1 name"]')
    const arm2Name = body.get<HTMLInputElement>('input[aria-label="Arm 2 name"]')

    // Rename baseline through empty and colliding intermediate names
    await arm1Name.setValue('')
    await arm2Name.setValue('')
    await arm2Name.setValue('variant-b')
    await arm1Name.setValue('variant-a')
    await settle()

    // Arm 1 must remain Baseline; Arm 2 must remain Challenger
    expect(body.get('[data-arm-index="0"]').text()).toContain('Baseline')
    expect(body.get('[data-arm-index="1"]').text()).toContain('Challenger')

    // Also test direct collision: rename baseline to match arm 2, then rename arm 2
    await arm1Name.setValue('variant-b')
    await arm2Name.setValue('variant-c')
    await settle()

    expect(body.get('[data-arm-index="0"]').text()).toContain('Baseline')
    expect(body.get('[data-arm-index="1"]').text()).toContain('Challenger')

    await body.get('#experiment-editor-form').trigger('submit')
    await settle()

    const createReq = requests.find(
      req => req.method === 'POST' && req.url.pathname === '/v1/workspaces/ws-1/experiments'
    )

    expect(createReq?.body).toMatchObject({
      baseline: 'variant-b',
      arms: [
        { name: 'variant-b', set: {} },
        { name: 'variant-c', set: {} }
      ]
    })
  })
})

describe('Split and canary Experiments (KIT-851)', () => {
  test('AC1: creates a canary Experiment with steps and a guardrail margin, offers only allowed guardrail Signals, and refuses submit without a margin', async () => {
    const requests: RecordedRequest[] = []
    let items: Experiment[] = []

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://api.test')
      const method = (init?.method ?? 'GET').toUpperCase()
      const body = parseBody(init)
      const headers = new Headers(init?.headers)

      requests.push({ method, url, body, headers })

      if (url.pathname === '/v1/workspaces/ws-1/experiments' && method === 'GET') {
        return Response.json({ workspaceId: 'ws-1', items })
      }

      if (url.pathname === '/v1/workspaces/ws-1/experiments' && method === 'POST') {
        const parsed = decodeExperimentCreate(body)

        const { sample: _sample, ...base } = makeExperiment({
          id: 'exp-canary-1',
          name: parsed.name,
          match: parsed.match,
          baseline: parsed.baseline,
          design: parsed.design,
          unit: parsed.unit,
          measure: parsed.measure,
          errorRate: parsed.errorRate ?? 0.05,
          ...(parsed.steps === undefined ? undefined : { steps: parsed.steps }),
          ...(parsed.guardrails === undefined ? undefined : { guardrails: parsed.guardrails })
        })

        const created = decodeExperiment({
          ...base,
          arms: parsed.arms
        })

        items = [created]

        return Response.json(created, { status: 201 })
      }

      if (url.pathname === '/v1/workspaces/ws-1/experiments/exp-canary-1' && method === 'PATCH') {
        const parsed = decodeExperimentUpdate(body)
        const existing = items[0]

        if (!existing) return Response.json({ error: { code: 'not_found', message: 'Not found' } }, { status: 404 })

        const updated = decodeExperiment({
          ...existing,
          name: parsed.name ?? existing.name,
          revision: existing.revision + 1
        })

        items = [updated]

        return Response.json(updated)
      }

      if (url.pathname === '/v1/workspaces/ws-1/model-profiles') {
        return Response.json({ workspaceId: 'ws-1', items: [sonnetProfile, opusProfile] })
      }

      if (url.pathname === '/v1/workspaces/ws-1/classifiers') {
        return Response.json({ workspaceId: 'ws-1', items: [] })
      }

      if (url.pathname === '/v1/workspaces/ws-1/program-agents') {
        return Response.json(programAgents)
      }

      if (url.pathname === '/v1/workspaces/ws-1/program-loops') {
        return Response.json(programLoops)
      }

      if (url.pathname === '/v1/workspaces/ws-1/runners/models') {
        return Response.json({ workspaceId: 'ws-1', harnesses: [] })
      }

      return Response.json({ items: [] })
    })

    const wrapper = await mountSuspended(AgentsPage, {
      route: '/loops/-/agents?tab=experiments',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: makeRegistry() } }
    })

    mountedWrappers.push(wrapper)
    await settle()

    await wrapper
      .findAll('button')
      .find(button => button.text().includes('New experiment'))
      ?.trigger('click')
    await settle()

    const body = bodyWrapper()

    await body.get('input[aria-label="Experiment name"]').setValue('Reviewer canary')
    await body.get('select[aria-label="Design"]').setValue('canary')
    await settle()

    // Quality measure is disabled on canary
    const qualitySelect = body.get<HTMLSelectElement>('select[aria-label="Quality measure"]')

    expect(qualitySelect.element.disabled).toBe(true)

    // Guardrail signal options include numeric/boolean Signals (including price.usd) and exclude enum Signals
    const guardrailSelect = body.get<HTMLSelectElement>('select[aria-label="Guardrail 1 signal"]')
    const optionValues = [...guardrailSelect.element.options].map(option => option.value)

    expect(optionValues).toContain('served')
    expect(optionValues).toContain('latency.ms')
    expect(optionValues).toContain('price.usd')
    expect(optionValues).not.toContain('failed.reason')
    expect(optionValues).not.toContain('finding.fate')

    // Select 'served', fill canary steps, leave margin blank -> refuse to submit
    await guardrailSelect.setValue('served')
    await body.get('input[aria-label="Canary steps"]').setValue('5, 25, 100')
    await body.get('#experiment-editor-form').trigger('submit')
    await settle()

    expect(body.get('[data-experiment-guardrails]').text()).toContain('requires a margin')
    expect(requests.filter(req => req.method === 'POST')).toHaveLength(0)

    // Fill guardrail margin and submit -> sends expected JSON
    await body.get('input[aria-label="Guardrail 1 margin"]').setValue('0.05')
    await body.get('#experiment-editor-form').trigger('submit')
    await settle()

    const createReq = requests.find(
      req => req.method === 'POST' && req.url.pathname === '/v1/workspaces/ws-1/experiments'
    )

    expect(createReq?.headers?.get('content-type')).toBe('application/json')
    expect(createReq?.body).toEqual({
      name: 'Reviewer canary',
      match: {},
      arms: [
        { name: 'control', set: {} },
        { name: 'challenger', set: {} }
      ],
      baseline: 'control',
      design: 'canary',
      steps: [5, 25, 100],
      guardrails: [{ signal: 'served', margin: 0.05 }],
      unit: 'step',
      measure: { signals: ['latency.ms'] },
      errorRate: 0.05,
      stop: 'auto'
    })

    // Editing the created draft canary sends PATCH with application/json content-type
    const row = wrapper.get('article[data-experiment-id="exp-canary-1"]')

    await row
      .findAll('button')
      .find(button => button.text().includes('Edit'))
      ?.trigger('click')
    await settle()

    const editBody = bodyWrapper()

    await editBody.get('input[aria-label="Experiment name"]').setValue('Reviewer canary v2')
    await editBody.get('#experiment-editor-form').trigger('submit')
    await settle()

    const updateReq = requests.find(
      req => req.method === 'PATCH' && req.url.pathname === '/v1/workspaces/ws-1/experiments/exp-canary-1'
    )

    expect(updateReq?.headers?.get('content-type')).toBe('application/json')
    expect(updateReq?.body).toMatchObject({ name: 'Reviewer canary v2' })
  })

  test('AC2: detail page shows current canary step and shares, Advance calls experiments.advance with JSON content-type and teamId, disables while acting, and disables at last step or when vetoed', async () => {
    const requests: RecordedRequest[] = []
    const advanceDeferred = Promise.withResolvers<Response>()

    let current: ExperimentShow = {
      ...makeExperiment({
        id: 'exp-canary-adv',
        owner: { workspaceId: 'ws-1', teamId: 'team-1' },
        name: 'Canary rollout',
        design: 'canary',
        sample: undefined,
        measure: { signals: ['latency.ms'] },
        steps: [5, 25, 100],
        currentStepIndex: 1,
        guardrails: [{ signal: 'served', margin: 0.05 }],
        status: 'running',
        revision: 2
      }),
      perInterval: 0.05
    }

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://api.test')
      const method = (init?.method ?? 'GET').toUpperCase()
      const body = parseBody(init)
      const headers = new Headers(init?.headers)

      requests.push({ method, url, body, headers })

      if (url.pathname === '/v1/workspaces/ws-1/experiments/exp-canary-adv' && method === 'GET') {
        return Response.json(current)
      }

      if (url.pathname === '/v1/workspaces/ws-1/experiments/exp-canary-adv/history') {
        return Response.json({
          experimentId: 'exp-canary-adv',
          owner: { workspaceId: 'ws-1', teamId: 'team-1' },
          deleted: false,
          items: []
        })
      }

      if (url.pathname === '/v1/workspaces/ws-1/experiments/exp-canary-adv/advance' && method === 'POST') {
        return advanceDeferred.promise
      }

      if (url.pathname === '/v1/workspaces/ws-1/runners/models') {
        return Response.json({ workspaceId: 'ws-1', harnesses: [] })
      }

      return Response.json({ items: [] })
    })

    const wrapper = await mountSuspended(ExperimentDetailPage, {
      route: '/loops/-/agents/experiments/exp-canary-adv?team=KIT',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: makeRegistry() } }
    })

    mountedWrappers.push(wrapper)
    await settle()

    expect(wrapper.get('[data-experiment-traffic]').text()).toContain('Step 2/3 (25%)')
    expect(wrapper.get('[data-experiment-traffic]').text()).toContain('control 75% / challenger 25%')

    const headerButton = (label: string) =>
      wrapper
        .get('header')
        .findAll('button')
        .find(button => button.text().trim() === label)

    expect(headerButton('Advance')?.attributes('disabled')).toBeUndefined()

    await headerButton('Advance')?.trigger('click')
    await nextTick()

    // While actingKind === 'advance', both Advance and Stop must be disabled
    expect(headerButton('Advance')?.attributes('disabled')).toBeDefined()
    expect(headerButton('Stop')?.attributes('disabled')).toBeDefined()

    current = { ...current, currentStepIndex: 2, revision: 3 }
    advanceDeferred.resolve(Response.json(current))
    await settle()

    const advanceRequest = requests.find(
      req => req.method === 'POST' && req.url.pathname === '/v1/workspaces/ws-1/experiments/exp-canary-adv/advance'
    )

    expect(advanceRequest).toBeDefined()
    expect(advanceRequest?.headers?.get('content-type')).toBe('application/json')
    expect(advanceRequest?.body).toEqual({ teamId: 'team-1' })

    expect(wrapper.get('[data-experiment-traffic]').text()).toContain('Step 3/3 (100%)')
    expect(headerButton('Advance')?.attributes('disabled')).toBeDefined()
    expect(headerButton('Advance')?.attributes('title')).toContain('last canary step')
  })

  test('AC2: Advance is disabled when a running canary is vetoed and shows 403/409 error alerts on advance failure', async () => {
    let advanceErrorStatus: 403 | 409 = 403

    let current: ExperimentShow = {
      ...makeExperiment({
        id: 'exp-canary-err',
        name: 'Canary error test',
        design: 'canary',
        sample: undefined,
        measure: { signals: ['latency.ms'] },
        steps: [5, 25, 100],
        currentStepIndex: 1,
        guardrails: [{ signal: 'served', margin: 0.05 }],
        status: 'running',
        revision: 2
      }),
      perInterval: 0.05
    }

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://api.test')
      const method = (init?.method ?? 'GET').toUpperCase()

      if (url.pathname === '/v1/workspaces/ws-1/experiments/exp-canary-err' && method === 'GET') {
        return Response.json(current)
      }

      if (url.pathname === '/v1/workspaces/ws-1/experiments/exp-canary-err/history') {
        return Response.json({
          experimentId: 'exp-canary-err',
          owner: { workspaceId: 'ws-1' },
          deleted: false,
          items: []
        })
      }

      if (url.pathname === '/v1/workspaces/ws-1/experiments/exp-canary-err/advance' && method === 'POST') {
        return Response.json(
          {
            code: advanceErrorStatus === 403 ? 'forbidden' : 'experiment_conflict',
            message: advanceErrorStatus === 403 ? 'Admin permission required.' : 'Experiment revision conflict.'
          },
          { status: advanceErrorStatus }
        )
      }

      if (url.pathname === '/v1/workspaces/ws-1/runners/models') {
        return Response.json({ workspaceId: 'ws-1', harnesses: [] })
      }

      return Response.json({ items: [] })
    })

    const wrapper = await mountSuspended(ExperimentDetailPage, {
      route: '/loops/-/agents/experiments/exp-canary-err',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: makeRegistry() } }
    })

    mountedWrappers.push(wrapper)
    await settle()

    const advanceButton = () =>
      wrapper
        .get('header')
        .findAll('button')
        .find(button => button.text().trim() === 'Advance')

    await advanceButton()?.trigger('click')
    await settle()
    expect(wrapper.get('[role="alert"]').text()).toContain('Admin permission required.')

    advanceErrorStatus = 409
    await advanceButton()?.trigger('click')
    await settle()
    expect(wrapper.get('[role="alert"]').text()).toContain('Experiment revision conflict.')

    // Running canary with veto disables Advance with a clear title
    wrapper.unmount()
    useNuxtApp().vueApp.runWithContext(() => useQueryClient().clear())
    current = {
      ...current,
      status: 'running',
      veto: {
        signal: 'served',
        margin: 0.05,
        challenger: 'challenger',
        baseline: 'control',
        interval: { low: -0.2, high: -0.05 },
        nPairs: 12,
        errorRate: 0.05,
        stepIndex: 1,
        vetoedAt: '2026-12-22T14:30:00.000Z'
      }
    }

    const vetoedWrapper = await mountSuspended(ExperimentDetailPage, {
      route: '/loops/-/agents/experiments/exp-canary-err',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: makeRegistry() } }
    })

    mountedWrappers.push(vetoedWrapper)
    await settle()

    const vetoedAdvance = vetoedWrapper
      .get('header')
      .findAll('button')
      .find(button => button.text().trim() === 'Advance')

    expect(vetoedAdvance?.attributes('disabled')).toBeDefined()
    expect(vetoedAdvance?.attributes('title')).toContain('vetoed canary')
  })

  test('AC3: detail page shows a vetoed challenger with its guardrail, margin, interval, and timestamp', async () => {
    const veto = {
      signal: 'served',
      margin: 0.05,
      challenger: 'challenger',
      baseline: 'control',
      interval: { low: -0.2412, high: -0.0715 },
      nPairs: 19,
      errorRate: 0.05,
      stepIndex: 1,
      vetoedAt: '2026-12-22T14:30:00.000Z'
    }

    const vetoed: ExperimentShow = {
      ...makeExperiment({
        id: 'exp-canary-veto',
        name: 'Vetoed canary',
        design: 'canary',
        sample: undefined,
        measure: { signals: ['latency.ms'] },
        steps: [5, 25, 100],
        currentStepIndex: 1,
        guardrails: [{ signal: 'served', margin: 0.05 }],
        veto,
        status: 'stopped',
        revision: 3
      }),
      perInterval: 0.05
    }

    const history: ExperimentHistory = {
      experimentId: 'exp-canary-veto',
      owner: { workspaceId: 'ws-1' },
      deleted: false,
      items: [
        {
          id: 'rev-veto',
          experimentId: 'exp-canary-veto',
          owner: { workspaceId: 'ws-1' },
          revision: 3,
          action: 'vetoed',
          name: 'Vetoed canary',
          match: vetoed.match,
          arms: vetoed.arms,
          baseline: 'control',
          design: 'canary',
          steps: [5, 25, 100],
          currentStepIndex: 1,
          guardrails: [{ signal: 'served', margin: 0.05 }],
          veto,
          unit: 'step',
          measure: vetoed.measure,
          errorRate: 0.05,
          stop: 'auto',
          status: 'stopped',
          createdBy: 'system',
          createdAt: '2026-12-22T14:30:00.000Z'
        }
      ]
    }

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://api.test')

      if (url.pathname === '/v1/workspaces/ws-1/experiments/exp-canary-veto') {
        return Response.json(vetoed)
      }

      if (url.pathname === '/v1/workspaces/ws-1/experiments/exp-canary-veto/history') {
        return Response.json(history)
      }

      if (url.pathname === '/v1/workspaces/ws-1/runners/models') {
        return Response.json({ workspaceId: 'ws-1', harnesses: [] })
      }

      return Response.json({ items: [] })
    })

    const wrapper = await mountSuspended(ExperimentDetailPage, {
      route: '/loops/-/agents/experiments/exp-canary-veto',
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      global: { provide: { [registryKey as symbol]: makeRegistry() } }
    })

    mountedWrappers.push(wrapper)
    await settle()

    const vetoBanner = wrapper.get('[data-experiment-veto]')

    expect(vetoBanner.text()).toContain('served')
    expect(vetoBanner.text()).toContain('margin 0.05')
    expect(vetoBanner.text()).toContain('[-0.2412, -0.0715]')
    expect(vetoBanner.text()).toContain('challenger')
    expect(vetoBanner.text()).toContain('n=19')
    expect(vetoBanner.find('time').attributes('datetime')).toBe('2026-12-22T14:30:00.000Z')

    const revisionVeto = wrapper.get('[data-revision-veto]')

    expect(revisionVeto.text()).toContain('served')
    expect(revisionVeto.text()).toContain('[-0.2412, -0.0715]')
  })
})
