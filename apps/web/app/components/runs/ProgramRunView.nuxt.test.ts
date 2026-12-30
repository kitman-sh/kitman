import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { ReadQuestion, RunShow } from '@kitman/core'
import type * as RuntimeType from '@kitman/core/runtime-type'
import { shownRunStatus } from '@kitman/core/run-status.test-support'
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
  vi.useRealTimers()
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
  projectedStatus: shownRunStatus(),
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

const mountRun = async (overview: RuntimeType.JsonObject = runningRun, runId = 'run-1') => {
  const writes: string[] = []

  const fetchFake = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET')

    if (method !== 'GET') writes.push(`${method} ${url.pathname}`)

    const body: RuntimeType.JsonObject = url.pathname.endsWith('/overview')
      ? overview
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
    props: { runId },
    route: `/runs/${runId}`,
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

test('waits for a slow answer while it looks for the delivery of a steer', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })

  const steer = {
    id: 'steer-1',
    runId: 'run-steered',
    step: 'build',
    text: 'Keep it',
    delivery: 'queued',
    createdAt: at(3)
  }

  const { wrapper } = await mountRun(
    { ...runningRun, run: { ...runningRun.run, id: 'run-steered' }, steers: [steer] },
    'run-steered'
  )

  const looks: (AbortSignal | null | undefined)[] = []

  vi.stubGlobal('fetch', async (_: RequestInfo | URL, init?: RequestInit) => {
    looks.push(init?.signal)

    return new Promise<Response>(() => {})
  })

  await vi.advanceTimersByTimeAsync(15_000)
  expect(looks.map(signal => signal?.aborted)).toEqual([false])

  wrapper.unmount()
})

test("draws a Run's outline as a vertical list, the side a branch took apart from the other", async () => {
  const { wrapper } = await mountRun(
    {
      ...runningRun,
      run: { ...runningRun.run, id: 'run-outline' },
      graph: {
        columns: [],
        needs: [],
        outline: [
          { kind: 'step', label: 'agentWork review as reviewer', state: 'succeeded' },
          {
            kind: 'branch',
            label: 'branch',
            state: 'running',
            paths: [
              {
                label: 'review.blocking',
                taken: true,
                nodes: [{ kind: 'step', label: 'agentWork fix as implementer', state: 'running' }]
              },
              { label: 'else', taken: false, nodes: [{ kind: 'step', label: 'ask merge', state: 'not_taken' }] }
            ]
          },
          { kind: 'journaled', label: 'stray', state: 'succeeded', unlisted: true },
          { kind: 'step', label: 'verify checks', state: 'upcoming' }
        ]
      }
    },
    'run-outline'
  )

  const outline = wrapper.get('ol[aria-label="The Run’s outline"]')

  expect(outline.findAll('.kitman-run-outline-item').map(item => item.attributes('aria-label'))).toEqual([
    'agentWork review as reviewer, succeeded',
    'branch, running',
    'agentWork fix as implementer, running',
    'ask merge, not taken',
    'stray, not in the outline, succeeded',
    'verify checks, upcoming'
  ])
  expect(outline.findAll('.kitman-run-outline-path').map(path => [path.text().split('\n')[0], path.classes()])).toEqual(
    [
      [expect.stringContaining('review.blocking'), expect.arrayContaining(['kitman-run-outline-path-taken'])],
      [expect.stringContaining('else'), expect.arrayContaining(['kitman-run-outline-faint'])]
    ]
  )
  expect(wrapper.text()).not.toContain('Next Steps appear as the Loop reaches them')

  wrapper.unmount()
})

test('draws no path of `all` faint for being yet to start, as a branch side not taken is', async () => {
  const { wrapper } = await mountRun(
    {
      ...runningRun,
      run: { ...runningRun.run, id: 'run-all' },
      graph: {
        columns: [],
        needs: [],
        outline: [
          {
            kind: 'all',
            label: 'all',
            state: 'running',
            paths: [
              { label: 'lint', taken: true, nodes: [{ kind: 'step', label: 'verify lint', state: 'running' }] },
              { label: 'test', taken: false, nodes: [{ kind: 'step', label: 'verify test', state: 'upcoming' }] }
            ]
          }
        ]
      }
    },
    'run-all'
  )

  expect(wrapper.findAll('.kitman-run-outline-path.kitman-run-outline-faint')).toHaveLength(0)

  wrapper.unmount()
})

test('an opened visit shows how it went, and two paths labelled alike are both drawn', async () => {
  const visit = (label: string, state: 'succeeded' | 'failed') => ({
    label,
    state,
    nodes: [{ kind: 'step', label: `ask ${label}`, state } as const]
  })

  const { wrapper } = await mountRun(
    {
      ...runningRun,
      run: { ...runningRun.run, id: 'run-visits' },
      graph: {
        columns: [],
        needs: [],
        outline: [
          {
            kind: 'repeat',
            label: 'repeat while (true)',
            state: 'succeeded',
            nodes: visit('Visit 2', 'succeeded').nodes,
            visits: [visit('Visit 1', 'failed'), visit('Visit 2', 'succeeded')]
          },
          {
            kind: 'first',
            label: 'first x',
            state: 'upcoming',
            paths: [
              { label: '...', taken: false, nodes: [{ kind: 'step', label: 'ask a', state: 'upcoming' }] },
              { label: '...', taken: false, nodes: [{ kind: 'step', label: 'ask b', state: 'upcoming' }] }
            ]
          }
        ]
      }
    },
    'run-visits'
  )

  const names = () => wrapper.findAll('.kitman-run-outline-item').map(item => item.attributes('aria-label'))
  const visits = wrapper.findAll('.kitman-run-outline-visits > button')

  expect(visits.map(button => button.attributes('aria-label'))).toEqual(['Visit 1, failed', 'Visit 2, succeeded'])
  expect(names()).toEqual([
    'repeat while (true), ran 2 times, succeeded',
    'ask Visit 2, succeeded',
    'first x, upcoming',
    'ask a, upcoming',
    'ask b, upcoming'
  ])

  await visits[0]?.trigger('click')

  expect(names().slice(0, 2)).toEqual(['repeat while (true), ran 2 times, failed', 'ask Visit 1, failed'])

  wrapper.unmount()
})

test("draws a Plan Run's Steps with their dependency lines when asked, though its Loop has an outline", async () => {
  const build = (key: string) => ({
    id: `call/build:${key}`,
    name: `build:${key}`,
    kind: 'child',
    status: 'running',
    startedAt: at(3),
    attempts: [],
    child: {
      runId: `run-${key}`,
      loopTitle: 'Build',
      display: { state: 'running', retried: false },
      task: { id: `task-${key}`, key, title: `Task ${key}` }
    }
  })

  const { wrapper } = await mountRun(
    {
      ...runningRun,
      run: { ...runningRun.run, id: 'run-plan' },
      graph: {
        columns: [[build('KIT-1')], [build('KIT-2')]],
        needs: [{ from: 'call/build:KIT-2', to: 'call/build:KIT-1' }],
        outline: [
          {
            kind: 'many',
            label: 'many tasks',
            state: 'running',
            nodes: [{ kind: 'call', label: 'call build:${task.key} Loop build', state: 'running' }]
          }
        ]
      }
    },
    'run-plan'
  )

  expect(wrapper.find('ol[aria-label="The Run’s outline"]').exists()).toBe(true)

  await buttonByText(wrapper, 'Dependencies')?.trigger('click')
  await settle()

  expect(wrapper.find('ol[aria-label="The Run’s outline"]').exists()).toBe(false)
  expect(wrapper.find('[data-step-node="call/build:KIT-2"]').exists()).toBe(true)
  expect(wrapper.text()).toContain('Needs KIT-1 Task KIT-1')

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
        : Response.json({ items: [], files: [] })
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

    for (const name of ['Review', 'Docs']) await wrapper.get(`[aria-label^="Show ${name}’s Steps, "]`).trigger('click')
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

  test('closes the open Step when another tab is chosen', async () => {
    const wrapper = await mountOverview('run-step-tabs', '?step=agent_work/implement')

    expect(wrapper.find('.kitman-step-view').exists()).toBe(true)

    const timelineTab = wrapper.findAll('[role="tab"]').find(tab => tab.text() === 'Timeline')

    await timelineTab?.trigger('mousedown', { button: 0 })
    await settle()

    expect(wrapper.find('[aria-labelledby="run-timeline-heading"]').exists()).toBe(true)
    expect(wrapper.find('.kitman-step-view').exists()).toBe(false)

    wrapper.unmount()
  })

  test('keeps the open Step when Steps is chosen, so a linked Step is seen in its graph', async () => {
    const wrapper = await mountOverview('run-step-to-steps', '?tab=evidence&step=agent_work/implement')

    const stepsTab = wrapper.findAll('[role="tab"]').find(tab => tab.text() === 'Steps')

    await stepsTab?.trigger('mousedown', { button: 0 })
    await settle()

    expect(wrapper.find('.kitman-step-view').exists()).toBe(true)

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
  projectedStatus: shownRunStatus('succeeded'),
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
  const childQuestion: ReadQuestion = {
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
    acceptsDrafts: false,
    askerWriting: false,
    responderPolicy: { eligibleMemberIds: ['user-1'], allowWorkspaceAdmins: true },
    status: 'open',
    heldTasks: [],
    heldCount: 0,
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

  test('says in the Timeline why an answer was not applied', async () => {
    const refused: RunShow = {
      ...shown,
      run: { ...shown.run, id: 'run-refused' },
      questions: [
        {
          ...childQuestion,
          runId: 'run-refused',
          status: 'answered',
          answer: { value: '8,000', answeredAt: timelineAt, idempotencyKey: 'key' },
          resolutionOutcome: 'Not applied: Bob leads the Mission now'
        }
      ]
    }

    const { wrapper } = await mountParent(refused, '/runs/run-refused?tab=timeline')
    const timeline = wrapper.get('[aria-labelledby="run-timeline-heading"]')

    expect(timeline.text()).toContain('Answered: 8,000')
    expect(timeline.get('[data-question-not-applied]').text()).toBe('Not applied: Bob leads the Mission now')
    expect(timeline.text()).not.toContain('Answer it above')

    wrapper.unmount()
  })

  test('offers no answer in the Timeline to a settled Question', async () => {
    const answer = { value: '8,000', answeredAt: timelineAt, idempotencyKey: 'key' }

    for (const settled of [
      { status: 'answered' as const, answer },
      { status: 'no_longer_needed' as const, closedBecause: 'run_ended' as const }
    ]) {
      const ended: RunShow = {
        ...shown,
        run: { ...shown.run, id: `run-${settled.status}` },
        questions: [{ ...childQuestion, runId: `run-${settled.status}`, ...settled }]
      }

      const { wrapper } = await mountParent(ended, `/runs/run-${settled.status}?tab=timeline`)
      const timeline = wrapper.get('[aria-labelledby="run-timeline-heading"]')

      expect(timeline.text()).toContain(settled.status === 'answered' ? 'Answered: 8,000' : 'Closed without an answer')
      expect(timeline.text()).not.toContain('Answer it above')

      wrapper.unmount()
    }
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

describe('ProgramRunView header for a finished Run', () => {
  test('counts its Steps without "so far" and shows no Live indicator', async () => {
    liveFake.ready = true

    const finished: RunShow = {
      ...shown,
      run: { ...shown.run, id: 'run-finished' },
      graph: {
        columns: ['implement', 'verify'].map(name => [
          {
            id: `agent_work/${name}`,
            name,
            kind: 'agent',
            status: 'succeeded',
            startedAt: timelineAt,
            endedAt: timelineAt,
            attempts: []
          }
        ]),
        needs: []
      },
      artifacts: []
    }

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) =>
      (input instanceof Request ? input.url : input.toString()).includes('/overview')
        ? Response.json(finished)
        : Response.json({ items: [], files: [] })
    )

    const wrapper = await mountSuspended(ProgramRunView, {
      props: { runId: 'run-finished' },
      route: '/runs/run-finished'
    })

    await settle()

    const steps = wrapper.get('[aria-label="Steps"]').text()

    expect(steps).toContain('2 Steps')
    expect(steps).not.toContain('so far')
    expect(wrapper.find('.kitman-run-live-dot').exists()).toBe(false)
    expect(wrapper.get('[aria-label="About this Run"]').text()).not.toContain('Live')

    wrapper.unmount()
  })
})

describe('ProgramRunView header for a Run another Run started', () => {
  test('links to the Run that started it', async () => {
    const started: RunShow = { ...shown, run: { ...shown.run, id: 'run-started', startedByRunId: 'run-pm' } }

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) =>
      (input instanceof Request ? input.url : input.toString()).includes('/overview')
        ? Response.json(started)
        : Response.json({ items: [], files: [] })
    )

    const wrapper = await mountSuspended(ProgramRunView, {
      props: { runId: 'run-started' },
      route: '/runs/run-started'
    })

    await settle()

    const facts = wrapper.get('[aria-label="About this Run"]')

    expect(facts.text()).toContain('Started by Run run-pm')
    expect(facts.get('a[href="/runs/run-pm"]').text()).toBe('Run run-pm')

    wrapper.unmount()
  })

  test('says which Run retried it, and why', async () => {
    const retried: RunShow = {
      ...shown,
      run: {
        ...shown.run,
        id: 'run-retried',
        attempt: 2,
        retriedBy: { runId: 'run-pm-mission', reason: 'Retried once after Unknown in implement' }
      }
    }

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) =>
      (input instanceof Request ? input.url : input.toString()).includes('/overview')
        ? Response.json(retried)
        : Response.json({ items: [], files: [] })
    )

    const wrapper = await mountSuspended(ProgramRunView, {
      props: { runId: 'run-retried' },
      route: '/runs/run-retried'
    })

    await settle()

    const facts = wrapper.get('[aria-label="About this Run"]')

    expect(facts.text()).toContain('Retried by Run run-pm-mission: Retried once after Unknown in implement')
    expect(facts.get('a[href="/runs/run-pm-mission"]').text()).toBe('Run run-pm-mission')

    wrapper.unmount()
  })
})

describe('ProgramRunView header for a Task’s Run', () => {
  test('links back to Runs and the Task, shortens the branch with a copy button, and marks a retried failure', async () => {
    const reached = {
      kind: 'agent' as const,
      startedAt: timelineAt,
      endedAt: timelineAt,
      attempts: []
    }

    const ofTask: RunShow = {
      ...shown,
      run: { ...shown.run, id: 'run-task', taskId: 'task-314' },
      header: { loopTitle: 'Build', branch: 'kitman/run-01a22812-aaa1-7290-9282-b86a9de3c487' },
      graph: {
        columns: [
          [{ ...reached, id: 'agent_work/verify:1', name: 'verify:1', status: 'failed' }],
          [{ ...reached, id: 'agent_work/verify:2', name: 'verify:2', status: 'succeeded' }]
        ],
        needs: []
      },
      artifacts: []
    }

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString()

      if (url.includes('/overview')) return Response.json(ofTask)

      if (url.includes('/v1/tasks/task-314'))
        return Response.json({ id: 'task-314', taskKey: 'KIT-314', title: 'Fix the header' })

      return Response.json({ items: [], files: [] })
    })

    const wrapper = await mountSuspended(ProgramRunView, {
      props: { runId: 'run-task' },
      route: '/runs/run-task'
    })

    await settle()

    const crumbs = wrapper.get('nav[aria-label="Breadcrumb"]')

    expect(crumbs.get('a[href="/runs"]').text()).toBe('Runs')
    expect(crumbs.get('a[href="/work/tasks/KIT-314"]').text()).toBe('KIT-314')

    const facts = wrapper.get('[aria-label="About this Run"]')

    expect(facts.text()).toContain('kitman/run-01a22812…')
    expect(facts.text()).not.toContain('b86a9de3c487')
    expect(facts.find('[aria-label="Copy the branch name"]').exists()).toBe(true)

    expect(wrapper.get('[data-step-node="agent_work/verify:1"]').attributes('aria-label')).toBe(
      'Verify, agent Step, failed, retried, agent_work/verify:1'
    )

    wrapper.unmount()
  })
})

describe('KIT-355 a finished Failed Run', () => {
  const failed: RunShow = {
    ...shown,
    run: { ...shown.run, id: 'run-failed', status: 'failed' },
    display: { state: 'failed', retried: false },
    steps: [
      {
        name: 'implement',
        status: 'completed',
        startedAt: '2026-11-20T12:00:00.000Z',
        completedAt: '2026-11-20T12:01:00.000Z',
        attempts: [{ id: 'attempt-implement', attempt: 1, status: 'completed' }]
      },
      {
        name: 'review',
        status: 'completed',
        startedAt: '2026-11-20T12:02:00.000Z',
        completedAt: '2026-11-20T12:03:00.000Z',
        attempts: [{ id: 'attempt-review', attempt: 1, status: 'completed' }]
      },
      {
        name: 'verify',
        status: 'failed',
        startedAt: '2026-11-20T12:04:00.000Z',
        completedAt: '2026-11-20T12:05:00.000Z',
        attempts: [{ id: 'attempt-verify', attempt: 1, status: 'failed', failureSummary: 'test failed' }]
      }
    ],
    artifacts: [],
    findings: []
  }

  const mountFailed = async (tab: string) => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) =>
      (input instanceof Request ? input.url : input.toString()).includes('/overview')
        ? Response.json(failed)
        : Response.json({ items: [], files: [] })
    )

    const wrapper = await mountSuspended(ProgramRunView, {
      props: { runId: 'run-failed' },
      route: `/runs/run-failed?tab=${tab}`,
      attachTo: document.body
    })

    await settle()

    return wrapper
  }

  test('ties each Run tab to its tabpanel with aria-controls', async () => {
    const wrapper = await mountFailed('findings')
    const tabs = wrapper.findAll('[role="tablist"][aria-label="Run"] [role="tab"]')

    expect(tabs.map(tab => tab.text())).toEqual(
      expect.arrayContaining(
        ['Evidence', 'Files', 'Findings', 'Intent', 'Timeline'].map(name => expect.stringContaining(name))
      )
    )

    expect(tabs.filter(tab => !tab.attributes('aria-controls')).map(tab => tab.text())).toEqual([])

    const selected = tabs.find(tab => tab.attributes('aria-selected') === 'true')
    const panel = document.getElementById(selected?.attributes('aria-controls') ?? '')

    expect(panel?.getAttribute('role')).toBe('tabpanel')
    expect(panel?.textContent).toContain('No findings')

    wrapper.unmount()
  })

  test('says "No findings" without "yet"', async () => {
    const wrapper = await mountFailed('findings')
    const findings = wrapper.get('[aria-label="Findings"]').text()

    expect(findings).toContain('No findings')
    expect(findings).not.toContain('yet')

    wrapper.unmount()
  })

  test('lets you jump to the failing Step in the Timeline', async () => {
    const wrapper = await mountFailed('timeline')
    const timeline = wrapper.get('[aria-labelledby="run-timeline-heading"]')

    const jump = timeline
      .findAll('a, button')
      .find(control => /failing step|failed step/i.test(`${control.text()} ${control.attributes('aria-label') ?? ''}`))

    expect(jump).toBeDefined()

    const href = jump?.attributes('href')

    if (href === undefined) await jump?.trigger('click')

    await flushPromises()

    const target = href === undefined ? document.activeElement : document.getElementById(href.split('#')[1] ?? '')

    expect(target?.textContent).toContain('verify')
    expect(target?.textContent).not.toContain('implement')

    wrapper.unmount()
  })
})
