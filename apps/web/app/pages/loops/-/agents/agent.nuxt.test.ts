import type { AgentReport, ProgramLoopList, ResolvedProgramAgent, SignalQueryResult } from '@kitman/core'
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

const serve = (
  agents: ResolvedProgramAgent[],
  loops: ProgramLoopList,
  report?: AgentReport,
  signals?: SignalQueryResult
) =>
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input), 'http://api.test')

    if (url.pathname.includes('/agents/report')) return Response.json(report ?? emptyReport)

    if (url.pathname.includes('/signals')) return Response.json(signals ?? emptySignals)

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

const emptySignals: SignalQueryResult = {
  since: '2026-12-01T00:00:00.000Z',
  signals: ['latency.ms'],
  by: ['model'],
  groups: []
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

      if (target.includes('/signals')) return Response.json(emptySignals)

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

      if (target.includes('/signals')) return Response.json(emptySignals)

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
        if (target.includes('/signals')) return Response.json(emptySignals)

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
        if (target.includes('/signals')) return Response.json(emptySignals)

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

  test('renders the report table figures alongside a signals.query chart with median, p90, and unknown counts', async () => {
    const signalCalls: URL[] = []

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
        }
      ]
    }

    const signalsFixture: SignalQueryResult = {
      since: '2026-12-01T00:00:00.000Z',
      until: '2026-12-07T00:00:00.000Z',
      agent: 'reviewer',
      teamId: 'team-1',
      signals: ['latency.ms'],
      by: ['model'],
      groups: [
        {
          key: { model: 'sonnet-4' },
          signal: 'latency.ms',
          count: 3,
          median: 850,
          p90: 2400,
          unknown: 2
        },
        {
          key: { model: 'unknown' },
          signal: 'latency.ms',
          count: 0,
          unknown: 1
        }
      ]
    }

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const target = input instanceof Request ? input.url : String(input)

      if (target.includes('/agents/report')) return Response.json(report)

      if (target.includes('/signals')) {
        signalCalls.push(new URL(target))

        return Response.json(signalsFixture)
      }

      if (target.includes('/agents/resolved')) return Response.json(reviewer)

      return Response.json(target.includes('/program-loops') ? { items: [] } : { items: [reviewer] })
    })

    const wrapper = await mountAgent('reviewer', 'team=KIT&tab=report')

    await wrapper.get('input[aria-label="Since"]').setValue('2026-12-01T00:00')
    await wrapper.get('input[aria-label="Until"]').setValue('2026-12-07T00:00')

    await vi.waitFor(async () => {
      await flushPromises()
      expect(wrapper.find('[data-signal-chart="latency.ms"]').exists()).toBe(true)
      expect(wrapper.find('[data-signal-chart="latency.ms"]').text()).toContain('p50 850ms')
    })

    const rowText = wrapper.get('tbody tr').text()

    expect(rowText).toContain('sonnet-4')
    expect(rowText).toContain('3 served · 1 failed')
    expect(rowText).toContain('33% (1/3)')
    expect(rowText).toContain('fixed: 2, rejected: 1')

    const call = signalCalls.at(-1)

    expect(call?.pathname).toBe('/v1/workspaces/ws-1/signals')
    expect(call?.searchParams.get('signal')).toBe('latency.ms')
    expect(call?.searchParams.get('agent')).toBe('reviewer')
    expect(call?.searchParams.get('teamId')).toBe('team-1')
    expect(call?.searchParams.get('by')).toBe('model')
    expect(call?.searchParams.get('since')).toBe(new Date('2026-12-01T00:00').toISOString())
    expect(call?.searchParams.get('until')).toBe(new Date('2026-12-07T00:00').toISOString())

    const chart = wrapper.get('[data-signal-chart="latency.ms"]')

    expect(chart.find('[role="region"]').attributes('aria-label')).toContain('median 850ms, p90 2.4s, 2 unknown')

    expect(chart.text()).toContain('3 reported')
    expect(chart.text()).toContain('3 unknown')
    expect(chart.text()).toContain('sonnet-4')
    expect(chart.text()).toContain('p50 850ms · p90 2.4s · 2 unknown')
    expect(chart.text()).toContain('no reported values · 1 unknown')
    expect(chart.find('svg[role="img"]').attributes('aria-label')).toContain('median 850ms, p90 2.4s, 2 unknown')
  })

  test('sends signals.query with the new by dimension when switching chart grouping', async () => {
    const signalCalls: URL[] = []

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const target = input instanceof Request ? input.url : String(input)

      if (target.includes('/agents/report')) return Response.json(emptyReport)

      if (target.includes('/signals')) {
        const url = new URL(target)
        signalCalls.push(url)
        const byParam = url.searchParams.get('by')

        const by = byParam === 'harness' || byParam === 'effort' || byParam === 'profile' ? byParam : 'model'

        return Response.json({
          since: '2026-12-01T00:00:00.000Z',
          signals: ['latency.ms'],
          by: [by],
          groups: [
            {
              key: { [by]: by === 'harness' ? 'codex' : by === 'effort' ? 'high' : 'opus-profile' },
              signal: 'latency.ms',
              count: 2,
              median: 500,
              p90: 1200,
              unknown: 0
            }
          ]
        } satisfies SignalQueryResult)
      }

      if (target.includes('/agents/resolved')) return Response.json(reviewer)

      return Response.json(target.includes('/program-loops') ? { items: [] } : { items: [reviewer] })
    })

    const wrapper = await mountAgent('reviewer', 'team=KIT&tab=report')

    await wrapper.get('input[aria-label="Since"]').setValue('2026-12-01T00:00')
    await vi.waitFor(async () => {
      await flushPromises()
      expect(signalCalls.at(-1)?.searchParams.get('by')).toBe('model')
    })

    const groupButtons = wrapper.get('[role="group"][aria-label="Group signal charts by"]').findAll('button')

    for (const [label, expectedBy, expectedValue] of [
      ['Harness', 'harness', 'codex'],
      ['Effort', 'effort', 'high'],
      ['Profile', 'profile', 'opus-profile']
    ] as const) {
      const button = groupButtons.find(candidate => candidate.text() === label)

      await button?.trigger('click')
      await vi.waitFor(async () => {
        await flushPromises()
        expect(signalCalls.at(-1)?.searchParams.get('by')).toBe(expectedBy)
        expect(wrapper.find('[data-signal-chart="latency.ms"]').text()).toContain(expectedValue)
      })
      expect(button?.attributes('aria-pressed')).toBe('true')
    }
  })

  test('toggles multiple signals, renders categorical breakdowns, and handles empty/error/retry states', async () => {
    const signalCalls: URL[] = []
    let failNext = true

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const target = input instanceof Request ? input.url : String(input)

      if (target.includes('/agents/report')) return Response.json(emptyReport)

      if (target.includes('/signals')) {
        const url = new URL(target)
        signalCalls.push(url)

        if (failNext) {
          failNext = false

          return Response.json({ error: { message: 'Signals down' } }, { status: 503 })
        }

        const requested = (url.searchParams.get('signal') ?? '').split(',').filter(Boolean)

        return Response.json({
          since: '2026-12-01T00:00:00.000Z',
          signals: requested,
          by: ['model'],
          groups: requested.includes('finding.fate')
            ? [
                {
                  key: { model: 'sonnet-4' },
                  signal: 'finding.fate',
                  count: 3,
                  unknown: 1,
                  counts: { fixed: 2, rejected: 1 }
                }
              ]
            : []
        })
      }

      if (target.includes('/agents/resolved')) return Response.json(reviewer)

      return Response.json(target.includes('/program-loops') ? { items: [] } : { items: [reviewer] })
    })

    const wrapper = await mountAgent('reviewer', 'team=KIT&tab=report')

    await wrapper.get('input[aria-label="Since"]').setValue('2026-12-01T00:00')
    await vi.waitFor(async () => {
      await flushPromises()
      expect(wrapper.text()).toContain('Signal charts are unavailable')
    })

    const retry = wrapper
      .get('section[aria-labelledby="agent-signals-heading"]')
      .findAll('button')
      .find(button => button.text().includes('Retry'))

    await retry?.trigger('click')
    await vi.waitFor(async () => {
      await flushPromises()
      expect(wrapper.find('[data-signal-chart="latency.ms"]').text()).toContain(
        'No latency samples matched reviewer in this period.'
      )
    })

    const signalButtons = wrapper.get('[role="group"][aria-label="Signals to chart"]').findAll('button')

    await signalButtons.find(button => button.text() === 'Finding fates')?.trigger('click')
    await vi.waitFor(async () => {
      await flushPromises()
      expect(signalCalls.at(-1)?.searchParams.get('signal')).toBe('latency.ms,finding.fate')
      expect(wrapper.find('[data-signal-chart="finding.fate"]').text()).toContain('fixed: 2 · rejected: 1')
    })
    expect(wrapper.find('[data-signal-chart="finding.fate"]').text()).toContain('1 unknown')
    expect(wrapper.find('[data-signal-chart="latency.ms"]').exists()).toBe(true)

    await signalButtons.find(button => button.text() === 'Latency')?.trigger('click')
    await signalButtons.find(button => button.text() === 'Finding fates')?.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Choose a Signal')
    expect(wrapper.text()).toContain('rounds.to_green')
  })

  test('renders the error and Retry alert when signals.query returns a malformed 200 payload', async () => {
    let malformed = true

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const target = input instanceof Request ? input.url : String(input)

      if (target.includes('/agents/report')) return Response.json(emptyReport)

      if (target.includes('/signals')) {
        if (malformed) {
          malformed = false

          return Response.json({ items: [] })
        }

        return Response.json({
          since: '2026-12-01T00:00:00.000Z',
          signals: ['latency.ms'],
          by: ['model'],
          groups: [{ key: { model: 'sonnet-4' }, signal: 'latency.ms', count: 1, median: 500, p90: 900, unknown: 0 }]
        } satisfies SignalQueryResult)
      }

      if (target.includes('/agents/resolved')) return Response.json(reviewer)

      return Response.json(target.includes('/program-loops') ? { items: [] } : { items: [reviewer] })
    })

    const wrapper = await mountAgent('reviewer', 'team=KIT&tab=report')

    await wrapper.get('input[aria-label="Since"]').setValue('2026-12-01T00:00')
    await vi.waitFor(async () => {
      await flushPromises()
      expect(wrapper.text()).toContain('Signal charts are unavailable')
      expect(wrapper.text()).toContain('Kitman sent an unexpected response. Try again.')
    })

    const retry = wrapper
      .get('section[aria-labelledby="agent-signals-heading"]')
      .findAll('button')
      .find(button => button.text().includes('Retry'))

    await retry?.trigger('click')
    await vi.waitFor(async () => {
      await flushPromises()
      expect(wrapper.find('[data-signal-chart="latency.ms"]').text()).toContain('p50 500ms')
    })
  })

  test('assigns consistent defined categorical colors by label across groups with matching swatch dots', async () => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const target = input instanceof Request ? input.url : String(input)

      if (target.includes('/agents/report')) return Response.json(emptyReport)

      if (target.includes('/signals')) {
        const requested = (new URL(target).searchParams.get('signal') ?? '').split(',').filter(Boolean)

        return Response.json({
          since: '2026-12-01T00:00:00.000Z',
          signals: requested,
          by: ['model'],
          groups: requested.includes('failed.reason')
            ? [
                {
                  key: { model: 'sonnet-4' },
                  signal: 'failed.reason',
                  count: 8,
                  unknown: 0,
                  counts: { a: 1, b: 1, c: 1, d: 1, e: 1, f: 1, g: 1, h: 1 }
                },
                {
                  key: { model: 'gpt-5' },
                  signal: 'failed.reason',
                  count: 2,
                  unknown: 0,
                  counts: { e: 2 }
                }
              ]
            : []
        })
      }

      if (target.includes('/agents/resolved')) return Response.json(reviewer)

      return Response.json(target.includes('/program-loops') ? { items: [] } : { items: [reviewer] })
    })

    const wrapper = await mountAgent('reviewer', 'team=KIT&tab=report')

    await wrapper.get('input[aria-label="Since"]').setValue('2026-12-01T00:00')
    await vi.waitFor(async () => {
      await flushPromises()
      expect(wrapper.find('[data-signal-chart="latency.ms"]').exists()).toBe(true)
    })

    const signalButtons = wrapper.get('[role="group"][aria-label="Signals to chart"]').findAll('button')

    await signalButtons.find(button => button.text() === 'Failed reason')?.trigger('click')
    await vi.waitFor(async () => {
      await flushPromises()
      expect(wrapper.find('[data-signal-chart="failed.reason"] [data-signal-group="gpt-5"]').exists()).toBe(true)
    })

    const chart = wrapper.get('[data-signal-chart="failed.reason"]')
    const sonnetGroup = chart.get('[data-signal-group="sonnet-4"]')
    const gptGroup = chart.get('[data-signal-group="gpt-5"]')

    const definedPalette = new Set([
      'bg-primary',
      'bg-secondary',
      'bg-info',
      'bg-success',
      'bg-warning',
      'bg-error',
      'bg-neutral-500'
    ])

    for (const segment of chart.findAll('[data-signal-segment]')) {
      const cls = segment.classes().find(name => definedPalette.has(name))

      expect(cls).toBeDefined()
      expect(segment.classes()).not.toContain('bg-neutral')
    }

    const sonnetEClass = sonnetGroup
      .get('[data-signal-segment="e"]')
      .classes()
      .find(name => definedPalette.has(name))

    const gptEClass = gptGroup
      .get('[data-signal-segment="e"]')
      .classes()
      .find(name => definedPalette.has(name))

    expect(sonnetEClass).toBe('bg-warning')
    expect(gptEClass).toBe(sonnetEClass)
    expect(gptGroup.get('[data-signal-category="e"] > span').classes()).toContain(sonnetEClass)
    expect(sonnetGroup.get('[data-signal-category="e"] > span').classes()).toContain(sonnetEClass)
  })
})
