import type { ChoiceExplainResponse, RunShow } from '@kitman/core'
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

const agentRun = (
  runId: string,
  attempts: readonly { readonly id: string; readonly attempt: number; readonly status: 'succeeded' | 'failed' }[] = [
    { id: 'attempt-1', attempt: 1, status: 'succeeded' }
  ]
): RunShow => ({
  ...shown,
  run: { ...shown.run, id: runId, status: 'completed' },
  display: { state: 'succeeded', retried: false },
  graph: {
    columns: [
      [
        {
          id: 'agent_work/review',
          name: 'review',
          kind: 'agent',
          status: 'succeeded',
          startedAt: at,
          endedAt: at,
          attempts: [...attempts]
        }
      ]
    ],
    needs: []
  }
})

const settle = async () => {
  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 50))
  await flushPromises()
}

const openWhyThisModel = async (wrapper: Awaited<ReturnType<typeof mountSuspended>>) => {
  const toggle = wrapper.get('[aria-controls="step-why-this-model"]')

  await toggle.trigger('click')
  await settle()
}

test('Why this model renders launched, candidates, and skipped sections with reported model, reason words, and until', async () => {
  const runId = 'run-why-recorded'

  const explainResponse: ChoiceExplainResponse = {
    attemptId: 'attempt-1',
    runId,
    stepKey: 'review',
    agentId: 'code-reviewer',
    record: null,
    reportedModel: 'claude-opus-5-5-20261201',
    explanation: {
      sections: [
        {
          kind: 'launched',
          title: 'Launched',
          items: [
            { label: 'claude · opus' },
            { label: 'Launched model id', detail: 'claude-opus-5-5' },
            { label: 'Reported model', detail: 'claude-opus-5-5-20261201' }
          ]
        },
        {
          kind: 'candidates',
          title: 'Candidates',
          items: [
            {
              label: '1. codex · gpt-6.3-astra · high effort',
              detail: 'Kit @kitman-sh/software-engineering, agent code-reviewer'
            },
            {
              label: '2. claude · opus',
              detail: 'Kit @kitman-sh/software-engineering, fallback #1 of agent reviewer'
            }
          ]
        },
        {
          kind: 'skipped',
          title: 'Skipped',
          items: [
            {
              label: 'codex · gpt-6.3-astra · high effort',
              detail: 'out of quota (until 2026-12-30T22:00:00.000Z)'
            }
          ]
        }
      ]
    }
  }

  const requestedUrls: string[] = []

  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input.toString(), 'http://kitman.test')

    requestedUrls.push(url.pathname)

    if (url.pathname === '/v1/choices/attempt-1/explain') return Response.json(explainResponse)

    return url.pathname.endsWith('/overview') ? Response.json(agentRun(runId)) : Response.json({ items: [], files: [] })
  })

  const wrapper = await mountSuspended(RunStepView, {
    props: { runId, nodeId: 'agent_work/review', now: new Date(at), retryable: false, pending: false }
  })

  await settle()
  // Lazy fetch: should not request choices.explain before the disclosure is opened.
  expect(requestedUrls).not.toContain('/v1/choices/attempt-1/explain')

  await openWhyThisModel(wrapper)
  expect(requestedUrls).toContain('/v1/choices/attempt-1/explain')

  const panel = wrapper.get('#step-why-this-model')
  const renderedSections = panel.findAll('[data-choice-section]')

  expect(renderedSections.map(section => section.attributes('data-choice-section'))).toEqual([
    'launched',
    'candidates',
    'skipped'
  ])
  expect(renderedSections.map(section => section.get('h4').text())).toEqual(['Launched', 'Candidates', 'Skipped'])
  expect(renderedSections[0]?.text()).toContain('claude-opus-5-5-20261201')
  expect(renderedSections[1]?.text()).toContain('Kit @kitman-sh/software-engineering, agent code-reviewer')
  expect(renderedSections[2]?.text()).toContain('out of quota')
  expect(renderedSections[2]?.text()).toContain('until 2026-12-30T22:00:00.000Z')
})

test('Why this model renders unseen section kinds generically with their title and items', async () => {
  const runId = 'run-why-unseen'

  const explainResponse: ChoiceExplainResponse = {
    attemptId: 'attempt-1',
    runId,
    stepKey: 'review',
    agentId: 'code-reviewer',
    record: null,
    explanation: {
      sections: [
        {
          kind: 'routing_rules_v99',
          title: 'Matched rules',
          items: [
            { label: 'Require strong reviewer for migrations', detail: 'Workspace rule #4' },
            { label: 'No effort downgrade' }
          ]
        },
        {
          kind: 'bandit_arm_v99',
          title: 'Arm selected',
          items: [{ label: 'Arm B (opus)', detail: 'Exploration probability 0.12' }]
        },
        {
          kind: 'empty_future_kind',
          title: 'Should be omitted',
          items: []
        }
      ]
    }
  }

  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input.toString(), 'http://kitman.test')

    if (url.pathname === '/v1/choices/attempt-1/explain') return Response.json(explainResponse)

    return url.pathname.endsWith('/overview') ? Response.json(agentRun(runId)) : Response.json({ items: [], files: [] })
  })

  const wrapper = await mountSuspended(RunStepView, {
    props: { runId, nodeId: 'agent_work/review', now: new Date(at), retryable: false, pending: false }
  })

  await settle()
  await openWhyThisModel(wrapper)

  const panel = wrapper.get('#step-why-this-model')
  const renderedSections = panel.findAll('[data-choice-section]')

  expect(renderedSections.map(section => section.attributes('data-choice-section'))).toEqual([
    'routing_rules_v99',
    'bandit_arm_v99'
  ])
  expect(renderedSections[0]?.get('h4').text()).toBe('Matched rules')
  expect(renderedSections[0]?.text()).toContain('Require strong reviewer for migrations')
  expect(renderedSections[0]?.text()).toContain('Workspace rule #4')
  expect(renderedSections[0]?.text()).toContain('No effort downgrade')
  expect(renderedSections[1]?.get('h4').text()).toBe('Arm selected')
  expect(renderedSections[1]?.text()).toContain('Arm B (opus)')
  expect(renderedSections[1]?.text()).toContain('Exploration probability 0.12')
  expect(panel.text()).not.toContain('Should be omitted')
})

test('Why this model renders Conditional rules, Classifiers, and Facts generically from choices.explain', async () => {
  const runId = 'run-why-rules-facts'

  const explainResponse: ChoiceExplainResponse = {
    attemptId: 'attempt-1',
    runId,
    stepKey: 'review',
    agentId: 'code-reviewer',
    record: null,
    explanation: {
      sections: [
        {
          kind: 'launched',
          title: 'Launched',
          items: [{ label: 'claude · opus' }]
        },
        {
          kind: 'conditional_rules',
          title: 'Conditional rules',
          items: [
            {
              label: 'Rule rule-fe (rev 3)',
              detail: 'Workspace · matched · when tag.area in frontend, design · read tag.area · set candidates'
            },
            {
              label: 'Rule rule-be (rev 2)',
              detail: 'Team team-1 · did not match · when tag.area in backend, systems · read tag.area'
            }
          ]
        },
        {
          kind: 'classifiers',
          title: 'Classifiers',
          items: [
            {
              label: 'area (clf-area, rev 4)',
              detail:
                'frontend via static (human conflicting labels: area:backend, area:frontend; static entry #1 matched from work.paths.planned)'
            },
            {
              label: 'risk (clf-risk, rev 1)',
              detail: 'unknown (human conflicting labels: risk:high, risk:low; static: no match)'
            }
          ]
        },
        {
          kind: 'facts',
          title: 'Facts',
          items: [
            { label: 'step.round', detail: 'unknown' },
            { label: 'tag.area', detail: 'frontend' },
            { label: 'work.paths.planned', detail: '1 (paths hidden)' }
          ]
        }
      ]
    }
  }

  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input.toString(), 'http://kitman.test')

    if (url.pathname === '/v1/choices/attempt-1/explain') return Response.json(explainResponse)

    return url.pathname.endsWith('/overview') ? Response.json(agentRun(runId)) : Response.json({ items: [], files: [] })
  })

  const wrapper = await mountSuspended(RunStepView, {
    props: { runId, nodeId: 'agent_work/review', now: new Date(at), retryable: false, pending: false }
  })

  await settle()
  await openWhyThisModel(wrapper)

  const panel = wrapper.get('#step-why-this-model')
  const renderedSections = panel.findAll('[data-choice-section]')

  expect(renderedSections.map(section => section.attributes('data-choice-section'))).toEqual([
    'launched',
    'conditional_rules',
    'classifiers',
    'facts'
  ])
  expect(renderedSections.map(section => section.get('h4').text())).toEqual([
    'Launched',
    'Conditional rules',
    'Classifiers',
    'Facts'
  ])

  const conditionalRules = renderedSections[1]?.text() ?? ''
  expect(conditionalRules).toContain('Rule rule-fe (rev 3)')
  expect(conditionalRules).toContain('when tag.area in frontend, design')
  expect(conditionalRules).toContain('read tag.area')
  expect(conditionalRules).toContain('did not match')

  const classifiers = renderedSections[2]?.text() ?? ''
  expect(classifiers).toContain('area (clf-area, rev 4)')
  expect(classifiers).toContain('frontend via static')
  expect(classifiers).toContain('human conflicting labels: area:backend, area:frontend')
  expect(classifiers).toContain('risk (clf-risk, rev 1)')
  expect(classifiers).toContain('unknown (human conflicting labels: risk:high, risk:low; static: no match)')

  const facts = renderedSections[3]?.text() ?? ''
  expect(facts).toContain('step.round')
  expect(facts).toContain('unknown')
  expect(facts).toContain('tag.area')
  expect(facts).toContain('frontend')
  expect(facts).toContain('work.paths.planned')
  expect(facts).toContain('1 (paths hidden)')
})

test('Why this model shows the older-attempt note and no empty sections when only no_record is returned', async () => {
  const runId = 'run-why-legacy'

  const explainResponse: ChoiceExplainResponse = {
    attemptId: 'attempt-1',
    runId,
    stepKey: 'review',
    agentId: 'implementer',
    record: null,
    reportedModel: 'claude-sonnet-5-5',
    explanation: {
      sections: [
        {
          kind: 'no_record',
          title: 'No Choice Record',
          items: [
            { label: 'This attempt ran before Choice Records were recorded.' },
            { label: 'Reported model', detail: 'claude-sonnet-5-5' }
          ]
        }
      ]
    }
  }

  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input.toString(), 'http://kitman.test')

    if (url.pathname === '/v1/choices/attempt-1/explain') return Response.json(explainResponse)

    return url.pathname.endsWith('/overview') ? Response.json(agentRun(runId)) : Response.json({ items: [], files: [] })
  })

  const wrapper = await mountSuspended(RunStepView, {
    props: { runId, nodeId: 'agent_work/review', now: new Date(at), retryable: false, pending: false }
  })

  await settle()
  await openWhyThisModel(wrapper)

  const panel = wrapper.get('#step-why-this-model')

  expect(panel.text()).toBe('Recorded before Kitman kept Choice Records')
  expect(panel.findAll('[data-choice-section]')).toEqual([])
  expect(panel.findAll('section')).toEqual([])
})

test('Why this model handles error retry and never leaks stale data across rapid attempt switches', async () => {
  const runId = 'run-why-switch'

  let attempt1Calls = 0
  let resolveAttempt2: ((response: Response) => void) | undefined

  const responseFor = (attemptId: string, label: string): ChoiceExplainResponse => ({
    attemptId,
    runId,
    stepKey: 'review',
    agentId: 'code-reviewer',
    record: null,
    explanation: {
      sections: [{ kind: 'launched', title: 'Launched', items: [{ label }] }]
    }
  })

  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input.toString(), 'http://kitman.test')

    if (url.pathname === '/v1/choices/attempt-1/explain') {
      attempt1Calls++

      if (attempt1Calls === 1) return Response.json({ message: 'Temporary failure' }, { status: 500 })

      return Response.json(responseFor('attempt-1', 'Attempt 1 model'))
    }

    if (url.pathname === '/v1/choices/attempt-2/explain')
      return await new Promise<Response>(resolve => {
        resolveAttempt2 = resolve
      })

    return url.pathname.endsWith('/overview')
      ? Response.json(
          agentRun(runId, [
            { id: 'attempt-1', attempt: 1, status: 'failed' },
            { id: 'attempt-2', attempt: 2, status: 'succeeded' }
          ])
        )
      : Response.json({ items: [], files: [] })
  })

  const wrapper = await mountSuspended(RunStepView, {
    props: { runId, nodeId: 'agent_work/review', now: new Date(at), retryable: false, pending: false }
  })

  await settle()

  // Switch to Attempt 1 first so we can verify error -> Retry -> success
  const attempt1Chip = wrapper.findAll('button').find(button => button.text().includes('Attempt 1'))

  if (attempt1Chip === undefined) throw new Error('Attempt 1 chip not found')
  await attempt1Chip.trigger('click')
  await openWhyThisModel(wrapper)

  const panel = wrapper.get('#step-why-this-model')

  expect(panel.text()).toContain('Could not load why this model was chosen')

  const retryButton = panel.findAll('button').find(button => button.text() === 'Retry')

  if (retryButton === undefined) throw new Error('Retry button not found')
  await retryButton.trigger('click')
  await settle()

  expect(panel.text()).toContain('Attempt 1 model')

  // Switch to Attempt 2 while its request stays pending: Attempt 1 content must NOT remain visible
  const attempt2Chip = wrapper.findAll('button').find(button => button.text().includes('Attempt 2'))

  if (attempt2Chip === undefined) throw new Error('Attempt 2 chip not found')
  await attempt2Chip.trigger('click')
  await settle()

  expect(panel.text()).not.toContain('Attempt 1 model')
  expect(panel.find('[aria-label="Loading why this model was chosen"]').exists()).toBe(true)

  // Resolving Attempt 2 populates Attempt 2's explanation
  resolveAttempt2?.(Response.json(responseFor('attempt-2', 'Attempt 2 model')))
  await settle()

  expect(panel.text()).toContain('Attempt 2 model')
  expect(panel.text()).not.toContain('Attempt 1 model')
})
