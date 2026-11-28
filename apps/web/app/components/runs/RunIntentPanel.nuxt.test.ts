import type { RunIntent } from '@kitman/core'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import RunIntentPanel from './RunIntentPanel.vue'

const version = {
  version: 1,
  goal: 'Fix the retries',
  doneWhen: [],
  constraints: [
    {
      id: 'c1',
      text: 'Do not touch db/**',
      kind: 'rule' as const,
      severity: 'block' as const,
      source: 'launch' as const,
      rule: { kind: 'protected_paths' as const, globs: ['db/**'] }
    }
  ],
  corrections: true,
  removedConstraintIds: [],
  change: 'Seeded',
  author: { actorType: 'human', actorId: 'user-1' },
  createdAt: '2026-11-20T12:00:00.000Z'
}

// Each test reads its own Run, so none answers from another's cached query.
const mountPanel = async (runId: string) => {
  const posted: unknown[] = []

  vi.stubGlobal('fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'POST') posted.push(await new Response(init.body).json())

    return Response.json({ runId, current: version, versions: [version] } satisfies RunIntent)
  })

  const wrapper = await mountSuspended(RunIntentPanel, { props: { runId, amendable: true } })
  await flushPromises()

  return { wrapper, posted }
}

afterEach(() => vi.unstubAllGlobals())

describe('RunIntentPanel', () => {
  test('edits the goal in place as one amendment', async () => {
    const { wrapper, posted } = await mountPanel('run-goal')

    await wrapper.get('[aria-label="Edit the goal"]').trigger('click')
    const goal = wrapper.get('textarea')

    expect(goal.element instanceof HTMLTextAreaElement && goal.element.value).toBe('Fix the retries')
    await goal.setValue('Fix the retries with backoff')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(posted).toEqual([{ kind: 'set_goal', goal: 'Fix the retries with backoff' }])
    expect(wrapper.find('[aria-label="Edit the goal"]').exists()).toBe(true)
  })

  test('rewords a constraint in place, starting from the spelling that makes it', async () => {
    const { wrapper, posted } = await mountPanel('run-constraint')

    await wrapper.get('[aria-label="Edit c1"]').trigger('click')
    const reword = wrapper.get('[aria-label="Reword c1"]')

    expect(reword.element instanceof HTMLInputElement && reword.element.value).toBe('rule:protected_paths:db/**')
    await reword.setValue('rule:protected_paths:db/**,migrations/**')
    reword.element.closest('form')?.dispatchEvent(new Event('submit'))
    await flushPromises()

    expect(posted).toEqual([
      { kind: 'edit_constraint', id: 'c1', constraint: 'rule:protected_paths:db/**,migrations/**' }
    ])
  })
})

describe('RunIntentPanel markdown', () => {
  test('renders the goal as markdown instead of raw text', async () => {
    const goal = '## Fix the retries\n\nRetry **only** on `503`.\n\n- Back off\n- Give up after 3'

    vi.stubGlobal('fetch', async () =>
      Response.json({
        runId: 'run-markdown',
        current: { ...version, goal, constraints: [] },
        versions: [{ ...version, goal, constraints: [] }]
      } satisfies RunIntent)
    )

    const wrapper = await mountSuspended(RunIntentPanel, { props: { runId: 'run-markdown', amendable: false } })
    await flushPromises()

    expect(wrapper.text()).not.toContain('## ')
    expect(wrapper.text()).not.toContain('**')
    expect(wrapper.findAll('h1, h2, h3, h4, h5, h6').map(heading => heading.text())).toContain('Fix the retries')
    expect(wrapper.find('strong').text()).toBe('only')
    expect(wrapper.find('code').text()).toBe('503')
    expect(wrapper.findAll('li').map(item => item.text())).toEqual(
      expect.arrayContaining(['Back off', 'Give up after 3'])
    )
  })
})
