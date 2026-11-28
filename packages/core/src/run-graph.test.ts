import { describe, expect, test } from 'vitest'
import type { RunGraph, RunGraphNode } from './loop'
import { runGraph, runMiniGraph, type RunGraphStep } from './run-graph'

const at = (minute: number) => new Date(Date.UTC(2026, 9, 9, 10, minute)).toISOString()

type Step<Kind extends RunGraphStep['kind']> = Extract<RunGraphStep, { kind: Kind }>

const ended = (from: number, to: number | undefined, ok = true) => ({
  startedAt: at(from),
  ...(to === undefined ? undefined : { resolved: { at: at(to), ok } })
})

const agent = (
  name: string,
  from: number,
  to?: number,
  statuses: readonly ('waiting' | 'completed' | 'failed')[] = [to === undefined ? 'waiting' : 'completed']
): Step<'agent'> => ({
  kind: 'agent',
  id: `agent_work/${name}`,
  name,
  ...ended(from, to),
  attempts: statuses.map((status, index) => ({
    id: `${name}-${index + 1}`,
    attempt: index + 1,
    status,
    leased: true,
    ...(status === 'failed' ? { failureSummary: 'crashed' } : undefined)
  }))
})

const check = (name: string, from: number, to: number): Step<'check'> => ({
  kind: 'check',
  id: `verify/${name}`,
  name,
  ...ended(from, to),
  passed: true,
  verification: { id: `verification-${name}`, attempt: 1, status: 'completed', leased: true }
})

const child = (name: string, from: number): RunGraphStep => ({
  kind: 'child',
  id: `call/${name}`,
  name,
  startedAt: at(from),
  child: { runId: `run-${name}`, loopTitle: 'Build', display: { state: 'running', retried: false } }
})

const activity = (name: string, minute: number): RunGraphStep => ({
  kind: 'activity',
  id: name,
  name,
  recordedAt: at(minute),
  ok: true
})

const running = { status: 'running' } as const

const names = (graph: RunGraph) => graph.columns.map(column => column.map(node => node.name))

describe('runGraph', () => {
  test('stacks parallel review seats in one column and reads rounds left to right', () => {
    const graph = runGraph({ status: 'completed' }, [
      agent('implement', 0, 10),
      check('verify:1', 11, 12),
      agent('review:correctness:1', 13, 20),
      agent('review:security:1', 13, 18),
      agent('fix:1', 21, 30),
      check('verify:2', 31, 32),
      agent('review:correctness:2', 33, 38),
      agent('review:security:2', 34, 40),
      activity('change_request/change-request', 41)
    ])

    expect(names(graph)).toEqual([
      ['implement'],
      ['verify:1'],
      ['review:correctness:1', 'review:security:1'],
      ['fix:1'],
      ['verify:2'],
      ['review:correctness:2', 'review:security:2'],
      ['change_request/change-request']
    ])
  })

  test('stacks a Plan Run’s Child Runs called at once in one column, each with its display state', () => {
    const graph = runGraph(running, [
      agent('plan', 0, 5),
      child('build:KIT-1', 6),
      child('build:KIT-2', 6),
      child('build:KIT-3', 7)
    ])

    expect(names(graph)).toEqual([['plan'], ['build:KIT-1', 'build:KIT-2', 'build:KIT-3']])
    expect(graph.columns[1]?.[0]).toMatchObject({
      kind: 'child',
      status: 'running',
      child: { runId: 'run-build:KIT-1', loopTitle: 'Build', display: { state: 'running' } }
    })
  })

  test('keeps a still-running Step’s column open, so a Step starting after it joins it', () => {
    const graph = runGraph(running, [
      agent('implement', 0, 10),
      agent('review:correctness:1', 11),
      agent('review:security:1', 11, 14),
      agent('notes', 15)
    ])

    expect(names(graph)).toEqual([['implement'], ['review:correctness:1', 'review:security:1', 'notes']])
    expect(graph.columns[1]?.[0]).not.toHaveProperty('endedAt')
    expect(graph.columns[1]?.[0]?.status).toBe('running')
  })

  test('puts an Activity recorded while an agent Step runs in that Step’s column', () => {
    const graph = runGraph(running, [
      agent('implement', 0, 10),
      activity('note/progress', 4),
      agent('fix:1', 11, 12),
      activity('started-at', 13)
    ])

    expect(names(graph)).toEqual([['implement', 'note/progress'], ['fix:1'], ['started-at']])
  })

  test('keeps a Step retried after a failure as one node with both attempts', () => {
    const graph = runGraph(running, [agent('implement', 0, 20, ['failed', 'completed']), check('verify:1', 21, 22)])

    expect(names(graph)).toEqual([['implement'], ['verify:1']])
    expect(graph.columns[0]?.[0]).toMatchObject({
      status: 'succeeded',
      startedAt: at(0),
      endedAt: at(20),
      attempts: [
        { id: 'implement-1', attempt: 1, status: 'failed', failureSummary: 'crashed' },
        { id: 'implement-2', attempt: 2, status: 'succeeded' }
      ]
    })
  })

  test('shows each node in the display vocabulary', () => {
    const graph = runGraph({ status: 'canceled' }, [
      { kind: 'question', id: 'ask/scope', name: 'scope', startedAt: at(0), question: 'open' },
      { ...agent('queued', 1), attempts: [{ id: 'q-1', attempt: 1, status: 'waiting', leased: false }] },
      { ...agent('broke', 2), resolved: { at: at(3), ok: false } },
      { kind: 'wait', id: 'DurableClock/nap', name: 'nap', startedAt: at(4) },
      { ...check('verify:1', 5, 6), passed: false }
    ])

    expect(graph.columns.flat().map(node => [node.name, node.status])).toEqual([
      ['scope', 'needs_you'],
      ['queued', 'queued'],
      ['broke', 'failed'],
      ['nap', 'stopped'],
      ['verify:1', 'failed']
    ])
  })
})

const node = (name: string, status: RunGraphNode['status']): RunGraphNode => ({
  id: name,
  name,
  kind: 'agent',
  status,
  startedAt: at(0),
  attempts: []
})

describe('runMiniGraph', () => {
  test('gives each column its worst node, so a failed seat beside a succeeded one shows failed', () => {
    const graph = runGraph({ status: 'failed' }, [
      agent('review:correctness', 0, 5),
      { ...agent('review:standards', 0), resolved: { at: at(6), ok: false } },
      check('verify:1', 7, 8)
    ])

    expect(runMiniGraph(graph)).toEqual(['failed', 'succeeded'])
  })

  test('shows a running column, then an open Question column as needs you', () => {
    expect(runMiniGraph({ columns: [[node('implement', 'running')], [node('scope', 'needs_you')]] })).toEqual([
      'running',
      'needs_you'
    ])
  })

  test('ranks failed, needs you, blocked, stopped, partial, running, queued, then succeeded', () => {
    const order = ['failed', 'needs_you', 'blocked', 'stopped', 'partial', 'running', 'queued', 'succeeded'] as const

    expect(
      order.map(
        (_state, index) =>
          runMiniGraph({
            columns: [
              order
                .slice(index)
                .reverse()
                .map(state => node(state, state))
            ]
          })[0]
      )
    ).toEqual(order)
  })
})
