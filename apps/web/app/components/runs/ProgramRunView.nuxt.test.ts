import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { Question, RunShow } from '@kitman/core'
import type * as RuntimeType from '@kitman/core/runtime-type'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import ProgramRunView from './ProgramRunView.vue'

mockNuxtImport('useSelectedWorkspaceId', () => () => ref('ws-1'))

mockNuxtImport('useWorkspaceDirectoryQuery', () => () => ({ data: ref([{ id: 'ws-1', name: 'Acme' }]) }))

mockNuxtImport('useAuthSessionQuery', () => () => ({
  data: ref({ id: 'user-1', name: 'Ada', email: 'ada@example.test', workspaceRole: 'admin' }),
  isPending: ref(false),
  isError: ref(false)
}))

type LiveSink = {
  readonly deliver: (event: { readonly type: string; readonly data: RuntimeType.JsonObject }) => Promise<void>
}

const liveFake = vi.hoisted(() => ({
  ready: false,
  sinks: new Array<LiveSink>(),
  scopes: new Array<RuntimeType.JsonObject>()
}))

mockNuxtImport('useKitmanLive', original => () => ({
  ...original(),
  isTransportReady: computed(() => liveFake.ready),
  connect: async () => undefined,
  subscribe: async (input: { readonly scope: RuntimeType.JsonObject }, sink: LiveSink) => {
    liveFake.scopes.push(input.scope)
    liveFake.sinks.push(sink)

    return { close: async () => undefined }
  }
}))

afterEach(() => {
  vi.unstubAllGlobals()
  liveFake.ready = false
  liveFake.sinks = []
  liveFake.scopes = []
})

const at = (minute: number) => new Date(Date.UTC(2026, 10, 14, 14, minute)).toISOString()

const runningRun = {
  run: {
    id: 'run-1',
    workspaceId: 'ws-1',
    teamId: 'team-1',
    loopId: 'build',
    resourceVersion: 1,
    status: 'running',
    trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: at(2), metadata: {} },
    state: { stepStates: [], resultMetadata: {} },
    startedAt: at(2),
    createdAt: at(2),
    updatedAt: at(3)
  },
  header: { loopTitle: 'Build', startedBy: { kind: 'person', name: 'Ada' } },
  display: { state: 'running', retried: false },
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
  closures: []
}

const mountRun = async () => {
  const writes: string[] = []

  const fetchFake = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET')

    if (method !== 'GET') writes.push(`${method} ${url.pathname}`)

    const body: RuntimeType.JsonObject = url.pathname.endsWith('/overview')
      ? runningRun
      : url.pathname.endsWith('/run-1/actions')
        ? { items: [{ id: 'stop', title: 'Stop', kind: 'stop' }] }
        : { items: [], files: [] }

    return Promise.resolve(
      new Response(encodeJsonStringSync(method === 'GET' ? body : (runningRun.run satisfies RuntimeType.JsonObject)), {
        headers: { 'content-type': 'application/json' }
      })
    )
  }

  vi.stubGlobal('fetch', fetchFake)

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(ProgramRunView, {
    props: { runId: 'run-1' },
    route: '/runs/run-1',
    attachTo: document.body,
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await settle()

  return { wrapper, writes }
}

const settle = async () => {
  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 50))
  await flushPromises()
}

const buttonByText = (wrapper: VueWrapper, text: string) =>
  wrapper.findAll('button').find(button => button.text() === text)

test('Stop on a Run asks inline, names what it stops, and stops only once confirmed', async () => {
  const { wrapper, writes } = await mountRun()

  await wrapper.get('.kitman-run-primary').trigger('click')
  await flushPromises()

  expect(writes).toEqual([])
  expect(document.activeElement).toBe(buttonByText(wrapper, 'Keep')?.element)

  await buttonByText(wrapper, 'Keep')?.trigger('click')
  await flushPromises()

  expect(document.activeElement).toBe(wrapper.get('.kitman-run-primary').element)

  await wrapper.get('.kitman-run-primary').trigger('click')
  await buttonByText(wrapper, 'Stop the Run, its open Steps and its Child Runs')?.trigger('click')
  await settle()

  expect(writes).toEqual(['POST /v1/runs/run-1/stop'])

  wrapper.unmount()
})

describe('ProgramRunView with a Step on a fallback', () => {
  const fallback = {
    harness: 'claude',
    model: 'opus',
    firstChoice: { harness: 'pi', model: 'gpt-6.2-sol', reason: 'out_of_quota' }
  }

  const words = 'Fallback: claude · opus. First choice pi · gpt-6.2-sol: out of quota'

  const steps = ['implement', 'review'].map((name, index) => ({
    name,
    status: 'completed',
    startedAt: at(index + 2),
    completedAt: at(index + 3),
    attempts: [{ id: `attempt-${name}`, attempt: 1, status: 'completed' }],
    ...(name === 'review' ? { fallback } : undefined)
  }))

  const overview = {
    ...runningRun,
    steps,
    graph: {
      columns: steps.map(({ completedAt, ...step }) => [
        {
          ...step,
          id: `agent_work/${step.name}`,
          kind: 'agent',
          status: 'succeeded',
          endedAt: completedAt,
          attempts: []
        }
      ]),
      needs: []
    },
    tokens: { input: 900, output: 100, cached: 0 },
    tokensWithChildRuns: { input: '1500', output: '300', cached: '2000' }
  }

  const mountOverview = async (runId: string, query = '') => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) =>
      (input instanceof Request ? input.url : input.toString()).includes('/overview')
        ? Response.json(overview)
        : Response.json({ items: [] })
    )

    const wrapper = await mountSuspended(ProgramRunView, {
      props: { runId },
      route: `/runs/${runId}${query}`,
      attachTo: document.body
    })

    await settle()

    return wrapper
  }

  test('marks it in the graph, not only on hover, and shows both token totals', async () => {
    const wrapper = await mountOverview('run-fallback')
    const marked = wrapper.findAll('.kitman-run-node').filter(node => node.text().includes('Fallback'))

    expect(marked.map(node => node.get('.kitman-run-node-fallback').text())).toEqual([words])

    const described = marked[0]?.get('.kitman-run-node-button').attributes('aria-describedby')

    expect(document.getElementById(described ?? '')?.textContent).toBe(words)

    const facts = wrapper.get('[aria-label="About this Run"]').text()

    expect(facts).toContain('Tokens with Child Runs: 1,500 input, 300 output, 2,000 cached')
    expect(facts).toContain('Tokens, the Run’s own: 900 input, 100 output, 0 cached')

    wrapper.unmount()
  })

  test('follows the Runs at any depth below it in any Team, and reads again only the branch that changed', async () => {
    liveFake.ready = true

    const calls = ['review', 'docs'].map(name => ({
      id: `call/${name}`,
      name,
      kind: 'child',
      status: 'running',
      attempts: [],
      child: { runId: `run-${name}`, loopTitle: name, display: { state: 'running', retried: false } }
    }))

    const live = {
      ...overview,
      graph: { columns: [calls], needs: [] },
      runsBelow: [
        { runId: 'run-review', parentRunId: 'run-live' },
        { runId: 'run-docs', parentRunId: 'run-live' },
        { runId: 'run-grandchild', parentRunId: 'run-review' }
      ]
    }

    const reads: string[] = []

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const runId = /\/runs\/([^/]+)\/overview/.exec(input instanceof Request ? input.url : input.toString())?.[1]

      if (runId === undefined) return Response.json({ items: [] })
      reads.push(runId)

      return Response.json(runId === 'run-live' ? live : runningRun)
    })

    const wrapper = await mountSuspended(ProgramRunView, { props: { runId: 'run-live' }, route: '/runs/run-live' })

    await settle()

    for (const name of ['review', 'docs']) await wrapper.get(`[aria-label="Show ${name}’s Steps"]`).trigger('click')
    await settle()

    const readAfterChangeIn = async (runId: string) => {
      reads.length = 0

      for (const sink of liveFake.sinks)
        await sink.deliver({ type: 'dev.kitman.run.step.changed.v1', data: { kind: 'run', runId } })
      await settle()

      return reads.toSorted()
    }

    expect(liveFake.scopes).toEqual([{ kind: 'workspace', workspaceId: 'ws-1' }])
    expect(await readAfterChangeIn('run-elsewhere')).toEqual([])
    expect(await readAfterChangeIn('run-grandchild')).toEqual(['run-live', 'run-review'])
    expect(await readAfterChangeIn('run-docs')).toEqual(['run-docs', 'run-live'])

    wrapper.unmount()
  })

  test('reads again when a read first names a Run below, whose changes it dropped while reading', async () => {
    liveFake.ready = true

    const total = (input: number) => ({ input: String(input), output: '0', cached: '0' })
    const child = { runId: 'run-review', parentRunId: 'run-late' }
    const grandchild = { runId: 'run-grandchild', parentRunId: 'run-review' }

    const overviews = [
      { ...overview, runsBelow: [child], tokensWithChildRuns: total(100) },
      { ...overview, runsBelow: [child, grandchild], tokensWithChildRuns: total(200) },
      { ...overview, runsBelow: [child, grandchild], tokensWithChildRuns: total(300) }
    ]

    let reads = 0
    let answerSecond = () => {}

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      if (!(input instanceof Request ? input.url : input.toString()).includes('/runs/run-late/overview'))
        return Response.json({ items: [] })

      const read = overviews[Math.min(reads, 2)]
      reads += 1

      if (reads === 2) await new Promise<void>(resolve => (answerSecond = resolve))

      return Response.json(read)
    })

    const wrapper = await mountSuspended(ProgramRunView, { props: { runId: 'run-late' }, route: '/runs/run-late' })

    await settle()

    const changeIn = async (runId: string) => {
      for (const sink of liveFake.sinks)
        await sink.deliver({ type: 'dev.kitman.run.step.changed.v1', data: { kind: 'run', runId } })
      await settle()
    }

    // The catch-up read once the subscription starts is the second.
    expect(reads).toBe(2)

    await changeIn('run-review')
    await changeIn('run-grandchild')
    answerSecond()
    await settle()

    expect(wrapper.get('[aria-label="About this Run"]').text()).toContain('Tokens with Child Runs: 300 input')
    const settled = reads

    await settle()
    expect(reads).toBe(settled)

    wrapper.unmount()
  })

  test('reads again once its live subscription starts, for what changed before it', async () => {
    liveFake.ready = true

    const total = (input: number) => ({ input: String(input), output: '0', cached: '0' })
    const overviews = [total(100), total(200)].map(tokensWithChildRuns => ({ ...overview, tokensWithChildRuns }))
    let reads = 0

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      if (!(input instanceof Request ? input.url : input.toString()).includes('/runs/run-caught-up/overview'))
        return Response.json({ items: [] })

      const read = overviews[Math.min(reads, 1)]
      reads += 1

      return Response.json(read)
    })

    const wrapper = await mountSuspended(ProgramRunView, {
      props: { runId: 'run-caught-up' },
      route: '/runs/run-caught-up'
    })

    await settle()

    expect(liveFake.sinks).toHaveLength(1)
    expect(reads).toBe(2)
    expect(wrapper.get('[aria-label="About this Run"]').text()).toContain('Tokens with Child Runs: 200 input')

    wrapper.unmount()
  })

  test('marks it in the Timeline', async () => {
    const wrapper = await mountOverview('run-fallback-timeline', '?tab=timeline')

    expect(wrapper.findAll('.kitman-resource-row').map(row => row.text().includes(words))).toEqual([false, true])

    wrapper.unmount()
  })
})

const timelineAt = '2026-11-20T12:00:00.000Z'

const notes = '## Findings\n\nThe retry is **not** idempotent in `intake.ts`.\n\n- Add a key\n- Dedupe on it'

const shown: RunShow = {
  run: {
    id: 'run-timeline',
    workspaceId: 'ws-1',
    teamId: 'team-1',
    loopId: 'loop-1',
    resourceVersion: 1,
    status: 'completed',
    trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: timelineAt, metadata: {} },
    state: { stepStates: [], resultMetadata: {} },
    createdAt: timelineAt,
    updatedAt: timelineAt
  },
  display: { state: 'succeeded', retried: false },
  header: { loopTitle: 'Build' },
  graph: { columns: [], needs: [] },
  steps: [],
  questions: [],
  children: [],
  activities: [],
  artifacts: [
    {
      id: 'artifact-1',
      runId: 'run-timeline',
      teamId: 'team-1',
      step: 'notes',
      kind: 'notes',
      title: 'Notes',
      text: notes,
      createdAt: timelineAt
    }
  ],
  findings: [],
  events: [],
  evidence: [],
  steers: [],
  waiting: [],
  closures: []
}

describe('ProgramRunView with a Child Run’s open Question', () => {
  const childQuestion: Question = {
    id: 'question-child',
    workspaceId: 'ws-1',
    teamId: 'team-1',
    runId: 'run-child',
    stepKey: 'implement',
    waitId: 'wait-child',
    prompt: 'Which output limit?',
    options: ['4,000', '8,000'],
    optionDescriptions: { '8,000': 'Fits fewer Harnesses.' },
    recommended: '4,000',
    recommendationReason: 'No Output came near it.',
    responderPolicy: { eligibleMemberIds: ['user-1'], allowWorkspaceAdmins: true },
    status: 'open',
    createdAt: timelineAt,
    updatedAt: timelineAt
  }

  const parent: RunShow = {
    ...shown,
    run: { ...shown.run, id: 'run-parent', status: 'running' },
    display: {
      state: 'needs_you',
      retried: false,
      summary: 'rebuild:1 asks: Which output limit?',
      childQuestion: {
        runId: 'run-child',
        name: 'rebuild:1',
        questionId: 'question-child',
        prompt: 'Which output limit?'
      }
    },
    questionsBelow: [{ name: 'rebuild:1', question: childQuestion }],
    artifacts: []
  }

  const mountParent = async (asking: RunShow, route: string) => {
    const answers: { readonly path: string; readonly body: unknown }[] = []

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const path = new URL(request.url).pathname

      if (request.method === 'POST') {
        answers.push({ path, body: await request.json() })

        return Response.json({ ...childQuestion, status: 'answered' })
      }

      if (!path.endsWith('/overview')) return Response.json({ items: [], files: [] })

      return Response.json(answers.length === 0 ? asking : { ...shown, run: asking.run })
    })

    const wrapper = await mountSuspended(ProgramRunView, {
      props: { runId: asking.run.id },
      route,
      attachTo: document.body
    })

    await settle()

    return { wrapper, answers }
  }

  test('asks it with its options, descriptions and recommendation, links to the Child Run, and answers it there', async () => {
    const { wrapper, answers } = await mountParent(parent, '/runs/run-parent')

    const banner = wrapper.get('.kitman-run-banner')

    expect(banner.text()).toContain('rebuild:1 asks')
    expect(banner.text()).toContain('Which output limit?')
    expect(banner.get('[role="radio"][aria-checked="true"]').text()).toContain('4,000')
    expect(banner.text()).toContain('No Output came near it.')
    expect(banner.text()).toContain('Fits fewer Harnesses.')
    expect(banner.get('a[href="/runs/run-child"]').text()).toContain('rebuild:1')

    const eight = banner.findAll('[role="radio"]').find(option => option.text().includes('8,000'))
    await eight?.trigger('click')
    await settle()

    expect(answers).toEqual([
      {
        path: '/v1/runs/run-child/answer',
        body: { value: '8,000', question: 'question-child', idempotencyKey: expect.any(String) }
      }
    ])
    expect(wrapper.text()).not.toContain('Which output limit?')

    wrapper.unmount()
  })

  test('answers it from the Timeline while the Run is paused', async () => {
    const paused: RunShow = {
      ...parent,
      run: { ...parent.run, id: 'run-paused', pausedAt: timelineAt },
      display: { state: 'paused', retried: false, summary: 'Paused' }
    }

    const { wrapper, answers } = await mountParent(paused, '/runs/run-paused?tab=timeline')

    const timeline = wrapper.get('[aria-labelledby="run-timeline-heading"]')

    expect(timeline.text()).toContain('rebuild:1 › implement asks')

    await timeline.get('.kitman-question-submit button').trigger('click')
    await settle()

    expect(answers).toMatchObject([{ path: '/v1/runs/run-child/answer', body: { value: '4,000' } }])

    wrapper.unmount()
  })
})

describe('ProgramRunView Timeline markdown', () => {
  test('renders a Timeline entry as markdown instead of raw text', async () => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) =>
      (input instanceof Request ? input.url : input.toString()).includes('/overview')
        ? Response.json(shown)
        : Response.json({ items: [] })
    )

    const wrapper = await mountSuspended(ProgramRunView, {
      props: { runId: 'run-timeline' },
      route: '/runs/run-timeline?tab=timeline'
    })

    await flushPromises()

    const timeline = wrapper.get('[aria-labelledby="run-timeline-heading"]')

    expect(timeline.text()).toContain('Findings')
    expect(timeline.text()).not.toContain('## ')
    expect(timeline.text()).not.toContain('**')
    expect(timeline.findAll('h1, h2, h3, h4, h5, h6').map(heading => heading.text())).toContain('Findings')
    expect(timeline.find('strong').text()).toBe('not')
    expect(timeline.find('code').text()).toBe('intake.ts')
    expect(timeline.findAll('.kitman-resource-copy li').map(item => item.text())).toEqual(
      expect.arrayContaining(['Add a key', 'Dedupe on it'])
    )
  })
})
