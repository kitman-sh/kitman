import { describe, expect, it } from 'bun:test'
import type { RunShow } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { assumedModels, costLines } from './token-report-cost'
import { reportFlags } from './token-report-flags'
import {
  kitmanCharacters,
  kitmanShare,
  rankBy,
  reportLines,
  spentAttempts,
  type ShownSpend
} from './token-report-ranking'
import { dateRange, rootsIn, withChildRuns } from './token-report-runs'

const shown = (runId: string, steps: RunShow['steps'], agents: Record<string, string>): ShownSpend => ({
  run: { id: runId },
  graph: {
    columns: [
      Object.entries(agents).map(([attemptId, agent]) => ({
        attempts: [{ id: attemptId }],
        agent: { id: agent }
      }))
    ]
  },
  steps
})

const step = (name: string, attempts: RunShow['steps'][number]['attempts']) => ({
  name,
  status: 'completed' as const,
  startedAt: '2026-11-17T00:00:00.000Z',
  attempts
})

describe('the token report', () => {
  const build = shown(
    'run-1',
    [
      step('implement', [
        { id: 'a1', attempt: 1, status: 'failed', tokens: { input: 100, output: 50, cached: 850 } },
        { id: 'a2', attempt: 2, status: 'completed', tokens: { input: 200, output: 100, cached: 1_700 } }
      ]),
      step('review', [{ id: 'a3', attempt: 1, status: 'completed', tokens: 'none' }]),
      step('verify', [{ id: 'a4', attempt: 1, status: 'completed' }])
    ],
    { a1: 'implementer', a2: 'implementer', a3: 'reviewer' }
  )

  const tidy = shown(
    'run-2',
    [step('tidy', [{ id: 'b1', attempt: 1, status: 'completed', tokens: { input: 10, output: 10, cached: 480 } }])],
    {}
  )

  const attempts = [...spentAttempts('Build', build), ...spentAttempts('Tidy', tidy)]

  it('takes only the attempts that reported tokens, with their Loop, Step and Agent', () => {
    expect(attempts.map(({ runId, loop, step, agent }) => [runId, loop, step, agent])).toEqual([
      ['run-1', 'Build', 'implement', 'implementer'],
      ['run-1', 'Build', 'implement', 'implementer'],
      ['run-2', 'Tidy', 'tidy', 'unknown']
    ])
  })

  it('ranks by input, output and cached tokens together, most first', () => {
    expect(rankBy(attempts, attempt => attempt.loop)).toEqual([
      { key: 'Build', tokens: { input: 300, output: 150, cached: 2_550 }, attempts: 2 },
      { key: 'Tidy', tokens: { input: 10, output: 10, cached: 480 }, attempts: 1 }
    ])
  })

  it('counts Kitman MCP calls and their results among a Transcript’s characters', () => {
    expect(
      kitmanCharacters([
        { kind: 'message', role: 'assistant', text: '1234567890' },
        { kind: 'tool_call', callId: 'c1', name: 'mcp__kitman__ask', arguments: { a: 1 } },
        { kind: 'tool_result', callId: 'c1', output: '12345' },
        { kind: 'tool_call', callId: 'c2', name: 'Read', arguments: {} },
        { kind: 'tool_result', callId: 'c2', output: '1234567890' }
      ])
    ).toEqual({ kitman: 16 + 7 + 5, all: 10 + 23 + 5 + 6 + 10 })
  })

  it('weights each attempt’s Kitman share by its tokens', () => {
    expect(
      kitmanShare([
        { tokens: { input: 750, output: 0, cached: 0 }, kitman: 1, all: 10 },
        { tokens: { input: 250, output: 0, cached: 0 }, kitman: 5, all: 10 }
      ])
    ).toBeCloseTo(0.2)
  })

  it('sets the share against KIT-273’s 8%', () => {
    const lines = reportLines({
      range: { start: '2026-11-10', end: '2026-11-17' },
      cost: ['the cost section'],
      runs: 2,
      unreported: 2,
      attempts,
      kitmanShare: 0.05,
      limit: 10
    })

    expect(lines[0]).toBe('# Token use from 2026-11-10 to 2026-11-17')
    expect(lines).toContain('the cost section')
    expect(lines).toContain('| 1 | Build | 3,000 | 300 | 150 | 2,550 | 2 | 85.7% |')
    expect(lines.join('\n')).toContain(
      '5.0% of these tokens, estimated from Transcript characters, against 8.0% in KIT-273 (down 3.0 percentage points)'
    )
  })
})

const day = 24 * 60 * 60 * 1000

const november21 = Date.UTC(2026, 10, 21)

describe('the token report’s dates', () => {
  const now = Date.UTC(2026, 10, 25, 18)

  it('take both days whole', () => {
    expect(dateRange({ start: '2026-11-21', end: '2026-11-25', days: 7, now })).toEqual({
      start: '2026-11-21',
      end: '2026-11-25',
      from: november21,
      until: november21 + 5 * day
    })
  })

  it('are the last days up to today when none are given', () => {
    expect(dateRange({ days: 7, now })).toMatchObject({ start: '2026-11-19', end: '2026-11-25' })
    expect(dateRange({ end: '2026-11-02', days: 3, now })).toMatchObject({ start: '2026-10-31', end: '2026-11-02' })
  })

  it('are refused when they make no range', () => {
    for (const given of [
      { start: '2026-11-25', end: '2026-11-21', days: 7 },
      { start: '2026-02-30', end: '2026-11-21', days: 7 },
      { start: 'yesterday', days: 7 },
      { end: '', days: 7 },
      { days: 0 },
      { days: Number.NaN },
      { days: 1e9 }
    ])
      expect(dateRange({ ...given, now })).toBeUndefined()
  })

  it('keep the top-level Runs created within them, over every page', () => {
    const item = (id: string, createdAt: string) => ({ run: { id, createdAt } })

    const firstPage = {
      items: [item('after', '2026-11-26T00:00:00.000Z'), item('last', '2026-11-25T23:59:59.999Z')],
      next: 'second'
    }

    const secondPage = {
      items: [item('first', '2026-11-21T00:00:00.000Z'), item('before', '2026-11-20T23:59:59.999Z')]
    }

    const asked: string[] = []

    return Effect.runPromise(
      Effect.gen(function* () {
        const roots = yield* rootsIn(
          { start: '2026-11-21', end: '2026-11-25', from: november21, until: november21 + 5 * day },
          ({ createdAfter, cursor }) => {
            asked.push(createdAfter)

            return Effect.succeed(cursor === 'second' ? secondPage : firstPage)
          }
        )

        expect(roots.map(root => root.run.id)).toEqual(['last', 'first'])
        expect(asked).toEqual(['2026-11-20T23:59:59.999Z', '2026-11-20T23:59:59.999Z'])
      })
    )
  })
})

describe('the token report’s flags', () => {
  const now = Date.UTC(2026, 10, 25, 18)

  const flags = (line: string) => reportFlags(line.split(' '), now)

  it('give the range, the limit and the assumed models', () => {
    expect(
      flags('--workspace w1 --start 2026-11-21 --end 2026-11-25 --team t1 --limit 3 --assume-model claude=opus')
    ).toEqual({
      workspaceId: 'w1',
      teamId: 't1',
      range: { start: '2026-11-21', end: '2026-11-25', from: november21, until: november21 + 5 * day },
      limit: 3,
      assumed: new Map([['claude', 'opus']])
    })
    expect(flags('--workspace w1')).toMatchObject({
      range: { start: '2026-11-19', end: '2026-11-25' },
      limit: 15,
      assumed: new Map()
    })
  })

  it('are refused when the report cannot use one', () => {
    for (const line of [
      '--start 2026-11-21',
      '--workspace',
      '--workspace --start 2026-11-21',
      '--workspace w1 --start',
      '--workspace w1 --end',
      '--workspace w1 --start --end 2026-11-25',
      '--workspace w1 --days',
      '--workspace w1 --days 1e9',
      '--workspace w1 --team',
      '--workspace w1 --limit',
      '--workspace w1 --limit all',
      '--workspace w1 --limit 0',
      '--workspace w1 --limit -1',
      '--workspace w1 --limit 1.5',
      '--workspace w1 --assume-model',
      '--workspace w1 --assume-model claude'
    ])
      expect([line, flags(line)]).toEqual([line, undefined])
  })
})

describe('the token report’s cost', () => {
  const million = 1_000_000

  const spent = (
    step: string,
    tokens: { input?: number; output?: number; cached?: number },
    on: { harness?: string; model?: string; tasks?: string[]; loop?: string } = {}
  ) => ({
    runId: 'run-1',
    loop: on.loop ?? 'Build',
    step,
    agent: 'implementer',
    stepAttemptId: step,
    tokens: { input: 0, output: 0, cached: 0, ...tokens },
    ...(on.harness === undefined ? undefined : { harness: on.harness }),
    ...(on.model === undefined ? undefined : { model: on.model }),
    tasks: on.tasks ?? []
  })

  const opus = { harness: 'claude', model: 'claude-opus-5-5' }

  const sol = { harness: 'pi', model: 'openai-codex/gpt-6.2-sol' }

  const lines = (attempts: Parameters<typeof costLines>[0]['attempts'], assume: readonly string[] = []) =>
    costLines({ attempts, assumed: assumedModels(assume) ?? new Map() })

  it('weighs output and cache reads at their list price, and input from fresh to written to cache', () => {
    const report = lines([spent('implement', { input: million, output: million, cached: 10 * million }, opus)])

    // $4 or $8 of input, $20 of output and $2 of cache reads.
    expect(report).toContain('Total: $26.00–$30.00.')
  })

  it('splits by Harness and model, and by Step kind over every round', () => {
    const report = lines([
      spent('implement', { output: million }, opus),
      spent('fix:1', { output: million }, opus),
      spent('fix:2', { output: million }, sol),
      spent('review:security', { output: 2 * million }, { ...sol, loop: 'Review' })
    ])

    expect(report).toContain('| claude | claude-opus-5-5 | 0 | 2,000,000 | 0 | 2 | $40.00 |')
    expect(report).toContain('| pi | openai-codex/gpt-6.2-sol | 0 | 3,000,000 | 0 | 2 | $30.00 |')
    expect(report).toContain('| Step kind | claude | pi | Total |')
    expect(report).toContain('| Build / fix | $20.00 | $10.00 | $30.00 |')
    expect(report).toContain('| Build / implement | $20.00 | - | $20.00 |')
    expect(report).toContain('| Review / review | - | $20.00 | $20.00 |')
  })

  it('gives each Task its cost per Harness', () => {
    const report = lines([
      spent('implement', { output: million }, { ...opus, tasks: ['KIT-1 Login'] }),
      spent('review:code', { output: million }, { ...sol, tasks: ['KIT-1 Login'] }),
      spent('sweep', { output: million }, sol)
    ])

    expect(report).toContain('| KIT-1 Login | $20.00 | $10.00 | $30.00 |')
    expect(report).toContain('| No Task | - | $10.00 | $10.00 |')
  })

  it('lists a model with no price as unpriced, not as zero', () => {
    const report = lines([
      spent('implement', { output: 1_000 }, { harness: 'claude', model: 'claude-new-9', tasks: ['KIT-1 Login'] }),
      spent('implement', { output: million }, { ...opus, tasks: ['KIT-2 Logout'] }),
      spent('fix:1', { output: 500 }, { harness: 'claude', model: 'claude-new-9', tasks: ['KIT-2 Logout'] }),
      spent('plan', {}, { harness: 'codex', model: 'claude-new-9', tasks: ['KIT-3 Nothing'] })
    ])

    expect(report).toContain('| claude | claude-new-9 | 0 | 1,500 | 0 | 2 | unpriced (1,500 tokens) |')
    expect(report).toContain('| KIT-1 Login | unpriced (1,000 tokens) | - | unpriced (1,000 tokens) |')
    expect(report).toContain('| KIT-2 Logout | $20.00 + unpriced (500 tokens) | - | $20.00 + unpriced (500 tokens) |')
    expect(report).toContain('| KIT-3 Nothing | - | unpriced (0 tokens) | unpriced (0 tokens) |')
    expect(report).toContain('Total: $20.00 + unpriced (1,500 tokens).')
  })

  it('lists a launch that named no model as unpriced unless told what its Harness ran', () => {
    const attempts = [
      spent('implement', { output: million }, { harness: 'claude' }),
      spent('review', { output: million }, { harness: 'pi' }),
      spent('old', { output: million })
    ]

    expect(lines(attempts)).toContain('| claude | not recorded | 0 | 1,000,000 | 0 | 1 | unpriced (1,000,000 tokens) |')

    const assumed = lines(attempts, ['claude=claude-opus-5-5'])

    expect(assumed).toContain('| claude | claude-opus-5-5 (assumed) | 0 | 1,000,000 | 0 | 1 | $20.00 |')
    expect(assumed).toContain('| pi | not recorded | 0 | 1,000,000 | 0 | 1 | unpriced (1,000,000 tokens) |')
    expect(assumed).toContain('| not recorded | not recorded | 0 | 1,000,000 | 0 | 1 | unpriced (1,000,000 tokens) |')
    expect(assumedModels(['claude'])).toBeUndefined()
  })

  it('lists every Task, also an unpriced one below many priced ones', () => {
    const priced = Array.from({ length: 30 }, (_, index) =>
      spent('implement', { output: 1_000 }, { ...opus, tasks: [`KIT-${index} Small`] })
    )

    const report = lines([...priced, spent('implement', { output: 50 * million }, { tasks: ['KIT-99 Unpriced'] })])

    expect(report.filter(line => line.startsWith('| KIT-'))).toHaveLength(31)
    expect(report).toContain('| KIT-99 Unpriced | - | unpriced (50,000,000 tokens) | unpriced (50,000,000 tokens) |')
  })

  it('says what a retry may repeat of the last reported attempt before it, at the price it was counted at', () => {
    const tries = (...tokens: RunShow['steps'][number]['attempts'][number]['tokens'][]) =>
      tokens.map((spend, index) => ({
        id: `t${index + 1}`,
        attempt: index + 1,
        status: 'failed' as const,
        harness: 'claude',
        model: 'opus',
        ...(spend === undefined ? undefined : { tokens: spend })
      }))

    const report = lines(
      spentAttempts(
        'Build',
        shown(
          'run-1',
          [
            step(
              'copied',
              tries({ input: 0, output: million, cached: 0 }, { input: 1, output: 2 * million, cached: 0 })
            ),
            step('own', tries({ input: 0, output: million, cached: 5 }, { input: 0, output: 2 * million, cached: 0 })),
            step('first report', tries('none', { input: 0, output: million, cached: 0 })),
            step(
              'copied through a cleared retry',
              tries({ input: 0, output: million, cached: 0 }, undefined, { input: 7, output: million, cached: 0 })
            ),
            step(
              'held no copy',
              tries({ input: 0, output: million, cached: 0 }, 'none', { input: 0, output: million, cached: 0 })
            )
          ],
          {}
        )
      )
    )

    expect(report).toContain(
      'Attempts reporting at least what the last reported attempt before them did: 2. An attempt retried before KIT-522 was deployed left its tokens on its retry too, and a retry that reported its own still holds them, so up to $40.00 of these costs may be counted twice.'
    )
    expect(lines([spent('implement', { output: 1 }, opus)]).join('\n')).not.toContain('counted twice')
  })

  it('prices a model under its provider prefix, context variant or dated name', () => {
    const report = lines([
      spent('a', { output: million }, { harness: 'pi', model: 'anthropic/claude-opus-5-5' }),
      spent('b', { output: million }, { harness: 'claude', model: 'opus[1m]' }),
      spent('c', { output: million }, { harness: 'claude', model: 'claude-haiku-4-5-20251001' })
    ])

    expect(report).toContain('Total: $45.00.')
  })
})

describe('a Task’s cost', () => {
  const task = (number: number) => ({ id: `task-${number}`, key: `KIT-${number}`, title: 'A | B' })

  const run = (id: string, taskId: string | undefined, children: readonly (readonly [string, number?])[] = []) => ({
    run: { id, ...(taskId === undefined ? undefined : { taskId }) },
    graph: {
      columns: [
        children.map(([runId, childTask]) => ({
          attempts: [],
          child: { runId, ...(childTask === undefined ? undefined : { task: task(childTask) }) }
        }))
      ]
    },
    children: children.map(([runId]) => ({ runId })),
    steps: [
      step('work', [
        {
          id: `${id}-1`,
          attempt: 1,
          status: 'completed',
          harness: 'claude',
          model: 'claude-opus-5-5',
          tokens: { input: 0, output: 1_000_000, cached: 0 }
        }
      ])
    ]
  })

  it('includes its Runs’ Child Runs at any depth, with those on another Task', () => {
    const runs = new Map(
      [
        run('build', 'task-1', [['review']]),
        run('review', undefined, [['inspect']]),
        run('inspect', undefined, [['deep', 2]]),
        run('deep', 'task-2'),
        run('sweep', undefined)
      ].map(shown => [shown.run.id, shown])
    )

    return Effect.runPromise(
      Effect.gen(function* () {
        const reached = yield* withChildRuns(
          [{ run: { id: 'build' }, task: task(1) }, { run: { id: 'sweep' } }],
          id => {
            const shown = runs.get(id)

            return shown === undefined ? Effect.die(new Error(id)) : Effect.succeed(shown)
          }
        )

        const report = costLines({
          attempts: reached.flatMap(({ shown: each, tasks }) => spentAttempts('Build', each, tasks)),
          assumed: new Map()
        })

        expect(report).toContain('| KIT-1 A \\| B | $80.00 | $80.00 |')
        expect(report).toContain('| KIT-2 A \\| B | $20.00 | $20.00 |')
        expect(report).toContain('| No Task | $20.00 | $20.00 |')
        expect(report).toContain('Total: $100.00.')
      })
    )
  })
})
