import type { RunShow } from '@kitman/core'
import { planReviewAnswer } from '@kitman/core/plan-review'
import { shownRunStatus } from '@kitman/core/run-status.test-support'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'
import { h } from 'vue'
import { CommonMainActionScope } from '#components'
import RunStepView from './RunStepView.vue'

const at = '2026-11-20T10:00:00.000Z'

const review = {
  revision: 2,
  comments: [{ id: 'c1', quote: 'Admins', body: 'Members too.', line: 3 }]
}

const shown: RunShow = {
  run: {
    id: 'run-1',
    workspaceId: 'ws-1',
    teamId: 'team-1',
    loopId: 'plan',
    resourceVersion: 1,
    status: 'running',
    trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: at, metadata: {} },
    state: { stepStates: [], resultMetadata: {} },
    startedAt: at,
    createdAt: at,
    updatedAt: at
  },
  header: { loopTitle: 'Plan', startedBy: { kind: 'person', name: 'Ada' } },
  display: { state: 'running', retried: false },
  projectedStatus: shownRunStatus(),
  graph: {
    columns: [
      [
        {
          id: 'question/review:2',
          name: 'review:2',
          kind: 'question',
          status: 'succeeded',
          startedAt: at,
          attempts: []
        }
      ]
    ],
    needs: []
  },
  steps: [],
  questions: [
    {
      id: 'question-1',
      workspaceId: 'ws-1',
      runId: 'run-1',
      stepKey: 'review:2',
      waitId: 'wait-1',
      prompt: 'Review the plan',
      freeText: true,
      acceptsDrafts: false,
      askerWriting: false,
      responderPolicy: { eligibleMemberIds: [], allowWorkspaceAdmins: true },
      status: 'answered',
      answer: { value: planReviewAnswer(review), answeredAt: at, idempotencyKey: 'answer-1' },
      heldTasks: [],
      heldCount: 0,
      createdAt: at,
      updatedAt: at
    }
  ],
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

afterEach(() => vi.unstubAllGlobals())

test('an answered plan review shows the changes it requested, not its raw answer', async () => {
  vi.stubGlobal('fetch', async () => Response.json(shown))

  const wrapper = await mountSuspended(RunStepView, {
    props: { runId: 'run-1', nodeId: 'question/review:2', now: new Date(at), retryable: false, pending: false }
  })

  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 50))
  await flushPromises()

  const banner = wrapper.get('.kitman-run-banner').text()

  expect(banner).toContain('Answered: Requested changes to revision 2: 1 comment')
  expect(banner).not.toContain('planReview')
})

test.each([
  ['the Run that proposes it', { runId: 'run-9' }, '/runs/run-9', 'another Run'],
  [
    'its open ChangeRequest',
    { runId: 'run-9', changeRequest: { id: 'cr-1', url: 'https://code.example/pull/1' } },
    'https://code.example/pull/1',
    'a ChangeRequest'
  ]
])('an answer that proposed a host for the repository links %s', async (_what, networkHostProposal, href, words) => {
  const [question] = shown.questions

  if (question === undefined) throw new Error('The Run has no Question')

  vi.stubGlobal('fetch', async () => Response.json({ ...shown, questions: [{ ...question, networkHostProposal }] }))

  const wrapper = await mountSuspended(RunStepView, {
    props: { runId: `run-${words}`, nodeId: 'question/review:2', now: new Date(at), retryable: false, pending: false }
  })

  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 50))
  await flushPromises()

  const link = wrapper.get('[data-network-host-proposal] a')

  expect(link.text()).toBe(words)
  expect(link.attributes('href')).toBe(href)
})

test('a Child Run’s Steps mark the one that ran on a fallback', async () => {
  const child = { runId: 'run-2', loopTitle: 'Build', display: { state: 'running' as const, retried: false } }

  const parent: RunShow = {
    ...shown,
    graph: {
      columns: [
        [{ id: 'call/build', name: 'build', kind: 'child', status: 'running', startedAt: at, attempts: [], child }]
      ],
      needs: []
    }
  }

  const step = (name: string) => ({
    id: `agent_work/${name}`,
    name,
    kind: 'agent' as const,
    status: 'succeeded' as const,
    startedAt: at,
    attempts: []
  })

  const below: RunShow = {
    ...shown,
    run: { ...shown.run, id: 'run-2' },
    graph: {
      columns: [
        [step('implement')],
        [
          {
            ...step('review'),
            fallback: {
              harness: 'claude',
              model: 'opus',
              firstChoice: { harness: 'pi', model: 'gpt-6.2-sol', reason: 'out_of_quota' }
            }
          }
        ]
      ],
      needs: []
    }
  }

  vi.stubGlobal('fetch', async (input: RequestInfo | URL) =>
    Response.json((input instanceof Request ? input.url : input.toString()).includes('run-2') ? below : parent)
  )

  const wrapper = await mountSuspended(RunStepView, {
    props: { runId: 'run-fallback', nodeId: 'call/build', now: new Date(at), retryable: false, pending: false }
  })

  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 50))
  await flushPromises()

  const words = 'Fallback: claude · opus. First choice pi · gpt-6.2-sol: out of quota'

  expect(wrapper.findAll('.kitman-step-child li').map(item => item.text().includes(words))).toEqual([false, true])
})

test('a Child Plan Run lists each ticket in its wave with its state and its Steps, and counts them', async () => {
  const parent: RunShow = {
    ...shown,
    run: { ...shown.run, id: 'run-parent' },
    graph: {
      columns: [
        [
          {
            id: 'call/plan',
            name: 'plan',
            kind: 'child',
            status: 'needs_you',
            startedAt: at,
            attempts: [],
            child: { runId: 'run-child', loopTitle: 'Plan', display: { state: 'needs_you', retried: false } }
          }
        ]
      ],
      needs: []
    }
  }

  const child: RunShow = {
    ...shown,
    run: { ...shown.run, id: 'run-child', parentRunId: 'run-parent' },
    graph: {
      columns: [
        [
          {
            id: 'integration_branch/integrated[default]/head',
            name: 'integration_branch/integrated[default]/head',
            kind: 'activity',
            status: 'succeeded',
            startedAt: at,
            endedAt: at,
            attempts: []
          }
        ],
        [
          {
            id: 'ask/ticketBuilt[cli]/mergeTried/conflict',
            name: 'ticketBuilt[cli]/mergeTried/conflict',
            kind: 'question',
            status: 'needs_you',
            startedAt: at,
            attempts: []
          }
        ]
      ],
      needs: [],
      waves: [
        [
          {
            key: 'cli',
            title: 'Build cli',
            status: 'needs_you',
            startedAt: at,
            steps: ['ask/ticketBuilt[cli]/mergeTried/conflict']
          }
        ],
        [{ key: 'web', title: 'Build web', status: 'queued', steps: [] }]
      ]
    }
  }

  vi.stubGlobal('fetch', async (input: RequestInfo | URL) =>
    Response.json(
      new URL(input instanceof Request ? input.url : input).pathname.includes('/run-child/') ? child : parent
    )
  )

  const wrapper = await mountSuspended(RunStepView, {
    props: { runId: 'run-parent', nodeId: 'call/plan', now: new Date(at), retryable: false, pending: false }
  })

  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 50))
  await flushPromises()

  const steps = wrapper.get('#step-child')
  const waves = steps.findAll('ol[aria-label^="wave"]')

  expect(waves.map(wave => wave.attributes('aria-label'))).toEqual(['wave 1 of 2', 'wave 2 of 2'])
  expect(waves[0]?.text()).toContain('cli Build cli')
  expect(waves[0]?.text()).toContain('Needs you')
  expect(waves[0]?.text()).toContain('ticketBuilt[cli]/mergeTried/conflict')
  expect(waves[1]?.text()).toContain('web Build web')
  expect(steps.text()).toContain('integration_branch/integrated[default]/head')
  expect(wrapper.get('[aria-controls="step-child"]').text()).toBe('Its Steps2')
})

const failedStep: RunShow = {
  ...shown,
  run: { ...shown.run, id: 'run-failed', status: 'failed' },
  graph: {
    columns: [
      [{ id: 'question/approve', name: 'approve', kind: 'question', status: 'failed', startedAt: at, attempts: [] }]
    ],
    needs: []
  }
}

const stepRetry = async (taken?: boolean) => {
  vi.stubGlobal('fetch', async () => Response.json(failedStep))

  const step = () =>
    h(RunStepView, {
      runId: 'run-failed',
      nodeId: 'question/approve',
      now: new Date(at),
      retryable: true,
      pending: false
    })

  const wrapper = await mountSuspended(
    taken === undefined ? { render: step } : { render: () => h(CommonMainActionScope, { taken }, step) }
  )

  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 50))
  await flushPromises()

  const retry = wrapper.findAll('button').find(button => button.text() === 'Retry')

  if (retry === undefined) throw new Error('No Retry on the failed Step')

  return retry.classes()
}

test('a failed Step’s Retry is filled on its own', async () => {
  expect(await stepRetry()).toContain('bg-primary')
})

test('a failed Step’s Retry turns soft beside a Run or Inbox item that already shows a filled action', async () => {
  const classes = await stepRetry(true)

  expect(classes).toContain('bg-primary/10')
  expect(classes).not.toContain('bg-primary')
})

test('a Step’s Transcript opens at its beginning, with a control to jump to its end', async () => {
  const finished: RunShow = {
    ...shown,
    run: { ...shown.run, id: 'run-transcript', status: 'completed' },
    display: { state: 'succeeded', retried: false },
    graph: {
      columns: [
        [
          {
            id: 'agent_work/implement',
            name: 'implement',
            kind: 'agent',
            status: 'succeeded',
            startedAt: at,
            endedAt: at,
            attempts: [{ id: 'attempt-1', attempt: 1, status: 'succeeded' }]
          }
        ]
      ],
      needs: []
    }
  }

  const entries = Array.from({ length: 120 }, (_, index) => ({
    stepAttemptId: 'attempt-1',
    sequence: index + 1,
    event: { kind: 'message' as const, role: 'assistant' as const, text: `Entry ${index + 1}` },
    createdAt: at
  }))

  const transcriptPage = (query: URLSearchParams) => {
    const limit = Number(query.get('limit') ?? 50)
    const after = query.get('after')

    if (after !== null) {
      const items = entries.filter(entry => entry.sequence > Number(after)).slice(0, limit)
      const last = items.at(-1)?.sequence

      return { items, ...(last !== undefined && last < entries.length ? { next: last } : undefined) }
    }

    const items = entries.filter(entry => entry.sequence < Number(query.get('before'))).slice(-limit)
    const first = items[0]?.sequence

    return { items, ...(first !== undefined && first > 1 ? { previous: first } : undefined) }
  }

  const transcriptReads: string[] = []

  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input.toString(), 'http://kitman.test')

    if (url.pathname.endsWith('/transcript')) {
      transcriptReads.push(url.searchParams.toString())

      return Response.json(transcriptPage(url.searchParams))
    }

    return url.pathname.endsWith('/overview') ? Response.json(finished) : Response.json({ items: [], files: [] })
  })

  const scrollTops = new WeakMap<Element, number>()
  const isLog = (element: Element) => element.getAttribute('role') === 'log'

  const geometry = {
    scrollHeight: {
      configurable: true,
      get(this: Element) {
        return isLog(this) ? 6000 : 0
      }
    },
    clientHeight: {
      configurable: true,
      get(this: Element) {
        return isLog(this) ? 400 : 0
      }
    },
    scrollTop: {
      configurable: true,
      get(this: Element) {
        return scrollTops.get(this) ?? 0
      },
      set(this: Element, value: number) {
        scrollTops.set(this, value)
      }
    }
  } satisfies PropertyDescriptorMap

  const originals = Object.fromEntries(
    Object.keys(geometry).map(name => [name, Object.getOwnPropertyDescriptor(Element.prototype, name)])
  )

  Object.defineProperties(Element.prototype, geometry)
  onTestFinished(() => {
    for (const [name, original] of Object.entries(originals))
      if (original === undefined) Reflect.deleteProperty(Element.prototype, name)
      else Object.defineProperty(Element.prototype, name, original)
  })

  const wrapper = await mountSuspended(RunStepView, {
    props: {
      runId: 'run-transcript',
      nodeId: 'agent_work/implement',
      now: new Date(at),
      retryable: false,
      pending: false
    },
    attachTo: document.body
  })

  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 50))
  await flushPromises()

  const log = wrapper.get<HTMLElement>('[role="log"]')
  const firstEntry = log.find('.kitman-transcript-entry')

  expect(firstEntry.exists() && firstEntry.text()).toMatch(/Entry 1$/)
  expect(log.element.scrollTop).toBe(0)
  expect(transcriptReads.filter(read => read.includes('after='))).toEqual(['after=0&limit=50'])

  const jumpButton = wrapper.findAll('button').find(button => /jump to (the )?(end|latest)/i.test(button.text()))

  expect(jumpButton?.exists()).toBe(true)
  await jumpButton?.trigger('click')
  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 50))

  expect(log.findAll('.kitman-transcript-entry').at(-1)?.text()).toMatch(/Entry 120$/)
  expect(log.element.scrollTop).toBe(6000)

  wrapper.unmount()
})
