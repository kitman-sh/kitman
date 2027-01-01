import type { AgentReport, ProgramLoopList, ResolvedProgramAgent } from '@kitman/core'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import AgentPage from './[agentId].vue'

mockNuxtImport('useSelectedWorkspaceId', () => () => computed(() => 'ws-1'))

mockNuxtImport('useRouteTeam', () => () => ({ teamId: computed(() => 'team-1'), pending: computed(() => false) }))

afterEach(() => {
  vi.unstubAllGlobals()
  useNuxtApp().vueApp.runWithContext(() => useQueryClient().clear())
})

const loop = (id: string, title: string, agents: Record<string, string>): ProgramLoopList['items'][number] => ({
  id,
  title,
  layer: 'workspace',
  digest: `digest-${id}`,
  offers: [],
  schedules: [],
  publishedAt: '2026-11-01T00:00:00.000Z',
  kit: 'software',
  agents
})

const serve = (agents: ResolvedProgramAgent[], loops: ProgramLoopList, report?: AgentReport) =>
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input), 'http://api.test')

    if (url.pathname.includes('/agents/report')) return Response.json(report ?? emptyReport)

    if (url.pathname.includes('/agents/resolved')) {
      const requested = url.searchParams.get('agent')
      const found = agents.find(item => item.id === requested)

      return found ? Response.json(found) : Response.json({ error: { message: 'Not found' } }, { status: 404 })
    }

    if (url.pathname.includes('/classifiers')) return Response.json({ workspaceId: 'ws-1', items: [] })

    return Response.json(url.pathname.includes('/program-loops') ? loops : { items: agents })
  })

const emptyReport: AgentReport = {
  since: '2026-12-01T00:00:00.000Z',
  by: ['harness', 'model', 'effort'],
  groups: [],
  steps: []
}

const reviewer: ResolvedProgramAgent = { id: 'reviewer', layer: 'team', kit: 'software', sources: {} }

const mountAgent = async (agentId: string, query = 'team=KIT') => {
  const wrapper = await mountSuspended(AgentPage, { route: `/loops/-/agents/${agentId}${query ? `?${query}` : ''}` })
  await flushPromises()

  return wrapper
}

describe('an Agent page', () => {
  test('renders the Instructions as markdown instead of raw text', async () => {
    const instructions = '## Review\n\nRead the **whole** diff with `git diff`.\n\n- Check the tests\n- Check the names'

    serve([{ ...reviewer, instructions }], { items: [] })

    const wrapper = await mountAgent('reviewer')

    expect(wrapper.text()).toContain('Instructions')
    expect(wrapper.text()).not.toContain('## ')
    expect(wrapper.text()).not.toContain('**')
    expect(wrapper.findAll('h1, h2, h3, h4, h5, h6').map(heading => heading.text())).toContain('Review')
    expect(wrapper.find('strong').text()).toBe('whole')
    expect(wrapper.findAll('section[aria-labelledby="agent-instructions"] li').map(item => item.text())).toEqual([
      'Check the tests',
      'Check the names'
    ])
  })

  test('leads back to Loops and Agents with a breadcrumb', async () => {
    serve([reviewer], { items: [] })

    const wrapper = await mountAgent('reviewer')

    const crumbs = wrapper.get('nav[aria-label="Breadcrumb"]')

    expect(crumbs.findAll('a').map(link => [link.text(), link.attributes('href')])).toEqual([
      ['Loops', '/loops?team=KIT'],
      ['Agents', '/loops/-/agents?team=KIT']
    ])
    expect(crumbs.get('[aria-current="page"]').text()).toBe('reviewer')
  })

  test('links Extends to the Agent it extends', async () => {
    serve([reviewer, { id: 'strict-reviewer', layer: 'team', kit: 'software', extends: 'reviewer', sources: {} }], {
      items: []
    })

    const wrapper = await mountAgent('strict-reviewer')

    const extended = wrapper.findAll('a').find(link => link.text() === 'reviewer')

    expect(extended?.attributes('href')).toBe('/loops/-/agents/reviewer?team=KIT')
  })

  test('lists the Loops whose roles use the Agent, linking each', async () => {
    serve([reviewer], {
      items: [
        loop('build', 'Build', { implementer: 'coder', reviewer: 'reviewer' }),
        loop('review', 'Review', { critic: 'reviewer' }),
        loop('tidy', 'Tidy', { tidier: 'coder' })
      ]
    })

    const wrapper = await mountAgent('reviewer')

    const used = wrapper.get('section[aria-labelledby="agent-loops"]')

    expect(used.findAll('a').map(link => [link.text(), link.attributes('href')])).toEqual([
      ['Build', '/loops/build?team=KIT'],
      ['Review', '/loops/review?team=KIT']
    ])
    expect(used.text()).toContain('as critic')
  })

  test('says when no Loop uses the Agent', async () => {
    serve([reviewer], { items: [loop('tidy', 'Tidy', { tidier: 'coder' })] })

    const wrapper = await mountAgent('reviewer')

    expect(wrapper.get('section[aria-labelledby="agent-loops"]').text()).toContain(
      'No Loop deployed here uses reviewer.'
    )
  })

  test('shows effort, fallbacks, and sources (layer, rule, profile) from agents.resolved on the overview tab', async () => {
    serve(
      [
        {
          ...reviewer,
          harness: 'claude',
          model: 'claude-opus-4-6',
          effort: 'high',
          fallbacks: [{ harness: 'codex', model: 'gpt-5', effort: 'medium' }, { harness: 'pi' }],
          skills: ['code-review'],
          rules: [
            { ruleId: 'rule-rev', revision: 2, owner: { workspaceId: 'ws-1' }, fields: ['candidates', 'skills'] }
          ],
          sources: {
            harness: {
              kind: 'profile',
              name: 'opus',
              profileId: 'prof-1',
              revision: 3,
              owner: { workspaceId: 'ws-1' },
              ruleId: 'rule-rev',
              ruleRevision: 2,
              ruleOwner: { workspaceId: 'ws-1' }
            },
            model: { kind: 'layer', layer: 'team' },
            effort: { kind: 'agent_rule', ruleId: 'rule-eff', revision: 1, owner: { workspaceId: 'ws-1' } },
            fallbacks: { kind: 'layer', layer: 'workspace' },
            skills: { kind: 'agent_rule', ruleId: 'rule-rev', revision: 2, owner: { workspaceId: 'ws-1' } }
          }
        }
      ],
      { items: [] }
    )

    const wrapper = await mountAgent('reviewer')
    const facts = wrapper.get('dl.kitman-loop-facts').text()

    expect(facts).toContain('Effort')
    expect(facts).toContain('high')
    expect(facts).toContain('Fallbacks')
    expect(facts).toContain('codex · gpt-5 · medium, pi')
    expect(facts).toContain('workspace')
    expect(facts).toContain('team')
    expect(facts).toContain('profile opus@r3 (rule rule-rev)')
    expect(facts).toContain('rule rule-eff@r1')
    expect(facts).toContain('code-review')
    expect(facts).toContain('Applied rules')
    expect(facts).toContain('rule-rev@r2')
  })

  test('shows network/sandbox/webSearch source badges and keeps Skills visible when a rule removes all skills', async () => {
    serve(
      [
        {
          ...reviewer,
          skills: [],
          network: 'open',
          sandbox: 'docker',
          webSearch: 'blocked',
          sources: {
            skills: { kind: 'agent_rule', ruleId: 'rule-strip', revision: 3, owner: { workspaceId: 'ws-1' } },
            network: { kind: 'layer', layer: 'team' },
            sandbox: { kind: 'layer', layer: 'workspace' },
            webSearch: { kind: 'layer', layer: 'team' }
          }
        }
      ],
      { items: [] }
    )

    const wrapper = await mountAgent('reviewer')
    const facts = wrapper.get('dl.kitman-loop-facts').text()

    expect(facts).toContain('Skills')
    expect(facts).toContain('None')
    expect(facts).toContain('rule rule-strip@r3')
    expect(facts).toContain('Network')
    expect(facts).toContain('Open')
    expect(facts).toContain('team')
    expect(facts).toContain('Sandbox')
    expect(facts).toContain('docker')
    expect(facts).toContain('workspace')
    expect(facts).toContain('Web search')
    expect(facts).toContain('Blocked')
    expect(
      wrapper
        .get('dl.kitman-loop-facts')
        .findAll('dt')
        .map(el => el.text())
    ).toContain('Web search')

    const webSearchDd = wrapper
      .get('dl.kitman-loop-facts')
      .findAll('dt')
      .find(el => el.text() === 'Web search')?.element.nextElementSibling?.textContent

    expect(webSearchDd).toContain('Blocked')
    expect(webSearchDd).toContain('team')
  })

  test('does not fetch the report while the period picker is empty, and rejects until < since', async () => {
    const requested: string[] = []

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const target = input instanceof Request ? input.url : String(input)
      requested.push(target)

      if (target.includes('/agents/report')) return Response.json(emptyReport)

      if (target.includes('/agents/resolved')) return Response.json(reviewer)

      return Response.json(target.includes('/program-loops') ? { items: [] } : { items: [reviewer] })
    })

    const wrapper = await mountAgent('reviewer', 'team=KIT&tab=report')

    const since = wrapper.get<HTMLInputElement>('input[aria-label="Since"]')
    const until = wrapper.get<HTMLInputElement>('input[aria-label="Until"]')

    expect(since.element.value).toBe('')
    expect(until.element.value).toBe('')
    expect(wrapper.text()).toContain('Choose a period')
    expect(requested.filter(url => url.includes('/agents/report'))).toEqual([])

    await since.setValue('2026-12-10T12:00')
    await until.setValue('2026-12-10T11:00')
    await flushPromises()

    expect(wrapper.text()).toContain('End time must be at or after start time.')
    expect(wrapper.find('table').exists()).toBe(false)
    expect(requested.filter(url => url.includes('/agents/report'))).toHaveLength(1)
  })

  test('sends agents.report with the picked period and renders model rows with unknown values and Step measures', async () => {
    const reportCalls: URL[] = []

    const report: AgentReport = {
      since: '2026-12-01T00:00:00.000Z',
      until: '2026-12-07T00:00:00.000Z',
      agent: 'reviewer',
      teamId: 'team-1',
      by: ['harness', 'model', 'effort'],
      groups: [
        {
          key: { harness: 'claude', model: 'sonnet-4', effort: 'high' },
          attempts: 4,
          served: 3,
          failed: 1,
          failedByReason: { rate_limited: 1 },
          tokens: { input: 1200, output: 300, cached: 400, reported: 3, unknown: 1 },
          latency: { medianMs: 850, p90Ms: 2400, reported: 3, unknown: 1 },
          reportedModels: ['claude-sonnet-4-20260101'],
          findingFates: { fixed: 2, rejected: 1 }
        },
        {
          key: { harness: 'unknown', model: 'unknown', effort: 'unknown' },
          attempts: 1,
          served: 1,
          failed: 0,
          failedByReason: {},
          tokens: { reported: 0, unknown: 1 },
          latency: { reported: 0, unknown: 1 },
          reportedModels: [],
          findingFates: {}
        }
      ],
      steps: [
        {
          key: { harness: 'claude', model: 'sonnet-4', effort: 'high' },
          steps: 3,
          servedSteps: 3,
          fallenBackSteps: 1,
          fallbackUnknownSteps: 0,
          fallbackRate: 1 / 3,
          attemptsToServe: { median: 1, p90: 2, mean: 4 / 3, reported: 3 },
          skipsByReason: { missing_harness: 1 }
        },
        {
          key: { harness: 'codex', model: 'gpt-5', effort: 'low' },
          steps: 2,
          servedSteps: 2,
          fallenBackSteps: 0,
          fallbackUnknownSteps: 0,
          fallbackRate: 0,
          attemptsToServe: { median: 1, p90: 1, mean: 1, reported: 2 },
          skipsByReason: {}
        }
      ]
    }

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const target = input instanceof Request ? input.url : String(input)

      if (target.includes('/agents/report')) {
        reportCalls.push(new URL(target))

        return Response.json(report)
      }

      if (target.includes('/agents/resolved')) return Response.json(reviewer)

      return Response.json(target.includes('/program-loops') ? { items: [] } : { items: [reviewer] })
    })

    const wrapper = await mountAgent('reviewer', 'team=KIT&tab=report')

    expect(reportCalls).toHaveLength(0)

    await wrapper.get('input[aria-label="Since"]').setValue('2026-12-01T00:00')
    await wrapper.get('input[aria-label="Until"]').setValue('2026-12-07T00:00')
    await flushPromises()

    await vi.waitFor(async () => {
      await flushPromises()
      expect(wrapper.findAll('tbody tr')).toHaveLength(3)
    })

    const lastCall = reportCalls.at(-1)

    expect(lastCall?.pathname).toBe('/v1/workspaces/ws-1/agents/report')
    expect(lastCall?.searchParams.get('agent')).toBe('reviewer')
    expect(lastCall?.searchParams.get('teamId')).toBe('team-1')
    expect(lastCall?.searchParams.get('by')).toBe('harness,model,effort')
    expect(lastCall?.searchParams.get('since')).toBeTruthy()
    expect(lastCall?.searchParams.get('until')).toBeTruthy()
    expect(lastCall?.searchParams.get('exact')).toBeNull()

    expect(wrapper.findAll('thead th').map(cell => cell.text())).toContain('Reported model diffs')

    const [claudeRow, stepOnlyRow, unknownRow] = wrapper.findAll('tbody tr')

    expect(claudeRow?.text()).toContain('claude')
    expect(claudeRow?.text()).toContain('sonnet-4')
    expect(claudeRow?.text()).toContain('high')
    expect(claudeRow?.text()).toContain('claude-sonnet-4-20260101')
    expect(claudeRow?.text()).toContain('3 served · 1 failed')
    expect(claudeRow?.text()).toContain('rate_limited: 1')
    expect(claudeRow?.text()).toContain('in 1,200 · out 300 · cached 400')
    expect(claudeRow?.text()).toContain('p50 850ms · p90 2.4s')
    expect(claudeRow?.text()).toContain('33% (1/3)')
    expect(claudeRow?.text()).toContain('p50 1 · p90 2')
    expect(claudeRow?.text()).toContain('missing_harness: 1')
    expect(claudeRow?.text()).toContain('fixed: 2, rejected: 1')

    expect(
      stepOnlyRow
        ?.findAll('td')
        .slice(0, 5)
        .map(cell => cell.text())
    ).toEqual(['codex', 'gpt-5', 'low', 'unknown', '0'])

    const unknownCells = unknownRow?.findAll('td').map(cell => cell.text())

    expect(unknownCells?.slice(0, 4)).toEqual(['unknown', 'unknown', 'unknown', '—'])
    expect(unknownCells?.[7]).toBe('0')
    expect(unknownRow?.text()).toContain('unknown')
  })

  test('preserves ?team= when switching between Overview and Report tabs', async () => {
    serve([reviewer], { items: [] })

    const wrapper = await mountAgent('reviewer', 'team=KIT')
    const router = useRouter()

    expect(router.currentRoute.value.query.team).toBe('KIT')
    expect(router.currentRoute.value.query.tab).toBeUndefined()

    const reportTab = wrapper.findAll('[role="tab"]').find(tab => tab.text() === 'Report')

    await reportTab?.trigger('mousedown', { button: 0 })
    await vi.waitFor(async () => {
      await flushPromises()
      expect(router.currentRoute.value.query.tab).toBe('report')
    })
    expect(router.currentRoute.value.query.team).toBe('KIT')
    expect(wrapper.text()).toContain('Choose a period')

    const overviewTab = wrapper.findAll('[role="tab"]').find(tab => tab.text() === 'Overview')

    await overviewTab?.trigger('mousedown', { button: 0 })
    await vi.waitFor(async () => {
      await flushPromises()
      expect(router.currentRoute.value.query.tab).toBeUndefined()
    })
    expect(router.currentRoute.value.query.team).toBe('KIT')
    expect(wrapper.find('dl.kitman-loop-facts').exists()).toBe(true)
  })

  test('does not leak stale report rows when switching periods rapidly', async () => {
    let resolveFirst: ((response: Response) => void) | undefined

    const secondReport: AgentReport = {
      since: '2026-12-05T00:00:00.000Z',
      by: ['harness', 'model', 'effort'],
      groups: [
        {
          key: { harness: 'codex', model: 'gpt-5', effort: 'medium' },
          attempts: 2,
          served: 2,
          failed: 0,
          failedByReason: {},
          tokens: { reported: 0, unknown: 2 },
          latency: { reported: 0, unknown: 2 },
          reportedModels: ['gpt-5'],
          findingFates: {}
        }
      ],
      steps: []
    }

    const firstReport: AgentReport = {
      since: '2026-12-01T00:00:00.000Z',
      by: ['harness', 'model', 'effort'],
      groups: [
        {
          key: { harness: 'claude', model: 'stale-model', effort: 'low' },
          attempts: 1,
          served: 1,
          failed: 0,
          failedByReason: {},
          tokens: { reported: 0, unknown: 1 },
          latency: { reported: 0, unknown: 1 },
          reportedModels: ['stale-model'],
          findingFates: {}
        }
      ],
      steps: []
    }

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const target = input instanceof Request ? input.url : String(input)

      if (!target.includes('/agents/report')) {
        if (target.includes('/agents/resolved')) return Response.json(reviewer)

        return Response.json(target.includes('/program-loops') ? { items: [] } : { items: [reviewer] })
      }

      const sinceParam = new URL(target).searchParams.get('since') ?? ''

      if (sinceParam.startsWith('2026-12-01'))
        return new Promise<Response>(resolve => {
          resolveFirst = resolve
        })

      return Response.json(secondReport)
    })

    const wrapper = await mountAgent('reviewer', 'team=KIT&tab=report')
    const since = wrapper.get('input[aria-label="Since"]')

    await since.setValue('2026-12-01T00:00')
    await flushPromises()
    await since.setValue('2026-12-05T00:00')
    await flushPromises()

    await vi.waitFor(async () => {
      await flushPromises()
      expect(wrapper.text()).toContain('gpt-5')
    })

    resolveFirst?.(Response.json(firstReport))
    await flushPromises()

    expect(wrapper.text()).toContain('gpt-5')
    expect(wrapper.text()).not.toContain('stale-model')
  })

  test('retries the report after a failed request', async () => {
    let reportAttempts = 0

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const target = input instanceof Request ? input.url : String(input)

      if (!target.includes('/agents/report')) {
        if (target.includes('/agents/resolved')) return Response.json(reviewer)

        return Response.json(target.includes('/program-loops') ? { items: [] } : { items: [reviewer] })
      }

      reportAttempts += 1

      if (reportAttempts === 1) return Response.json({ error: { message: 'Temporary failure' } }, { status: 503 })

      return Response.json(emptyReport)
    })

    const wrapper = await mountAgent('reviewer', 'team=KIT&tab=report')

    await wrapper.get('input[aria-label="Since"]').setValue('2026-12-01T00:00')
    await vi.waitFor(async () => {
      await flushPromises()
      expect(wrapper.text()).toContain('The report is unavailable')
    })

    const retry = wrapper.findAll('button').find(button => button.text().includes('Retry'))

    await retry?.trigger('click')
    await vi.waitFor(async () => {
      await flushPromises()
      expect(wrapper.text()).toContain('No matching attempts')
    })
  })
})
