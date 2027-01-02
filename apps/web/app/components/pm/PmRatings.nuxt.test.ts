import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { Question } from '@kitman/core'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import PmRatings from './PmRatings.vue'

const handedOn = {
  kind: 'mission_scope',
  recommendation: 'Narrow',
  reason: 'Two weeks saved.',
  handedOnByRunId: 'run-pm'
} as const

const question = (id: string, more: Partial<Question> = {}): Question => ({
  id,
  workspaceId: 'ws-1',
  runId: 'run-1',
  stepKey: 'scope',
  waitId: `wait-${id}`,
  prompt: `Narrow ${id}?`,
  options: ['Narrow', 'Keep'],
  responderPolicy: { eligibleMemberIds: ['lead'], allowWorkspaceAdmins: true },
  pm: handedOn,
  acceptsDrafts: false,
  askerWriting: false,
  status: 'answered',
  createdAt: '2026-12-10T10:00:00.000Z',
  updatedAt: '2026-12-10T10:00:00.000Z',
  ...more
})

const mountFor = async (userId: string, questions: readonly Question[]) => {
  const sent = new Array<{ readonly path: string; readonly body: string }>()

  const respond = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const body = await request.text()

    sent.push({ path: new URL(request.url).pathname, body })

    return Response.json(question('q-asked', { pm: { ...handedOn, mine: false } }))
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', respond))]]
  })

  const wrapper = await mountSuspended(PmRatings, {
    props: { userId, questions },
    global: { provide: { [registryKey]: registry } }
  })

  await flushPromises()

  return { wrapper, sent }
}

describe('PmRatings', () => {
  test('asks the addressee of an answered PM interruption whether it was theirs to decide, and stores their change', async () => {
    const { wrapper, sent } = await mountFor('lead', [
      question('q-asked', { pm: { ...handedOn, mine: true } }),
      question('q-open', { status: 'open' }),
      (({ pm: _pm, ...work }) => work)(question('q-work'))
    ])

    const group = wrapper.get('[role="group"]')

    expect(wrapper.text()).toContain('Was this yours to decide?')
    expect(wrapper.findAll('[role="group"]')).toHaveLength(1)
    expect(wrapper.text()).toContain('Narrow q-asked?')

    const [yes, no] = group.findAll('button')

    expect(yes?.attributes('aria-pressed')).toBe('true')
    expect(no?.attributes('aria-pressed')).toBe('false')

    await no?.trigger('click')
    await flushPromises()

    expect(sent).toEqual([{ path: '/v1/questions/q-asked/rating', body: JSON.stringify({ mine: false }) }])
    expect(no?.attributes('aria-pressed')).toBe('true')
    expect(yes?.attributes('aria-pressed')).toBe('false')
  })

  test("asks the person who answered a Question a PM's agent asked from its Step, not its addressee", async () => {
    const { pm: _pm, ...work } = question('q-step', {
      askedByPm: { runId: 'run-pm', mine: true },
      answer: {
        value: 'In my own words',
        answeredByUserId: 'owner',
        answeredAt: '2026-12-10T10:00:00.000Z',
        idempotencyKey: 'answer-1'
      }
    })

    const { wrapper } = await mountFor('owner', [work])

    expect(wrapper.findAll('[role="group"] button').map(button => button.attributes('aria-pressed'))).toEqual([
      'true',
      'false'
    ])
    expect((await mountFor('lead', [work])).wrapper.findAll('[role="group"]')).toHaveLength(0)
  })

  test('shows a rating changed elsewhere over the one given here', async () => {
    const { wrapper } = await mountFor('lead', [question('q-asked')])
    const pressed = () => wrapper.findAll('[role="group"] button').map(button => button.attributes('aria-pressed'))

    await wrapper.findAll('[role="group"] button')[0]?.trigger('click')
    await vi.waitFor(() => expect(pressed()).toEqual(['true', 'false']))

    await wrapper.setProps({ questions: [question('q-asked', { pm: { ...handedOn, mine: true } })] })
    expect(pressed()).toEqual(['true', 'false'])

    await wrapper.setProps({ questions: [question('q-asked', { pm: { ...handedOn, mine: false } })] })
    expect(pressed()).toEqual(['false', 'true'])
  })

  test("says why the PM could not carry the lead's answer out", async () => {
    const { wrapper } = await mountFor('lead', [
      question('q-refused', {
        resolutionOutcome: 'Not applied: the person this PM acts for no longer leads the Mission'
      }),
      question('q-applied', { resolutionOutcome: 'Applied: the target date is 2027-01-10' })
    ])

    expect(wrapper.findAll('[data-question-not-applied]').map(outcome => outcome.text())).toEqual([
      'Not applied: the person this PM acts for no longer leads the Mission'
    ])
  })

  test('shows nothing to anyone the interruption was not addressed to', async () => {
    const { wrapper } = await mountFor('someone-else', [question('q-asked')])

    expect(wrapper.text()).not.toContain('Was this yours to decide?')
  })
})
