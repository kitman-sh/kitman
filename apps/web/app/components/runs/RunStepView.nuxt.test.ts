import type { RunShow } from '@kitman/core'
import { planReviewAnswer } from '@kitman/core/plan-review'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, expect, test, vi } from 'vitest'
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
      responderPolicy: { eligibleMemberIds: [], allowWorkspaceAdmins: true },
      status: 'answered',
      answer: { value: planReviewAnswer(review), answeredAt: at, idempotencyKey: 'answer-1' },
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
    props: { runId: 'run-parent', nodeId: 'call/build', now: new Date(at), retryable: false, pending: false }
  })

  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 50))
  await flushPromises()

  const words = 'Fallback: claude · opus. First choice pi · gpt-6.2-sol: out of quota'

  expect(wrapper.findAll('.kitman-step-child li').map(item => item.text().includes(words))).toEqual([false, true])
})
