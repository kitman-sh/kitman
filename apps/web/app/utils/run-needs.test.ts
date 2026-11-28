import type { RunGraph, RunGraphNode } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { graphLines, needsEdges, needsText } from './run-needs'

const at = (minute: number) => new Date(Date.UTC(2026, 9, 9, 9, minute)).toISOString()

const step = (name: string, kind: RunGraphNode['kind'] = 'agent'): RunGraphNode => ({
  id: `${kind}/${name}`,
  name,
  kind,
  status: 'succeeded',
  startedAt: at(1),
  attempts: []
})

const build = (key: string, title: string): RunGraphNode => ({
  ...step(`build:${key}`, 'child'),
  id: `call/build:${key}`,
  child: {
    runId: `run-${key}`,
    loopTitle: 'Build',
    display: { state: 'succeeded', retried: false },
    task: { id: `task-${key}`, key, title }
  }
})

const plan: RunGraph = {
  columns: [
    [step('plan')],
    [build('KIT-201', 'Retry budget'), build('KIT-202', 'Give-up log')],
    [build('KIT-203', 'Show give-ups'), build('KIT-204', 'Alert on give-ups')]
  ],
  needs: [
    { from: 'call/build:KIT-203', to: 'call/build:KIT-201' },
    { from: 'call/build:KIT-203', to: 'call/build:KIT-202' },
    { from: 'call/build:KIT-204', to: 'call/build:KIT-202' }
  ]
}

describe('needsEdges', () => {
  test('places each edge between the column and row of the Child Run that needs and the one it needs', () => {
    expect(needsEdges(plan)).toEqual([
      { from: { id: 'call/build:KIT-203', column: 2, row: 0 }, to: { id: 'call/build:KIT-201', column: 1, row: 0 } },
      { from: { id: 'call/build:KIT-203', column: 2, row: 0 }, to: { id: 'call/build:KIT-202', column: 1, row: 1 } },
      { from: { id: 'call/build:KIT-204', column: 2, row: 1 }, to: { id: 'call/build:KIT-202', column: 1, row: 1 } }
    ])
  })
})

describe('needsText', () => {
  test('names the Tasks each Child Run needs, and nothing for a node that needs none', () => {
    const text = needsText(plan)

    expect(text.get('call/build:KIT-203')).toBe('Needs KIT-201 Retry budget, KIT-202 Give-up log')
    expect(text.get('call/build:KIT-204')).toBe('Needs KIT-202 Give-up log')
    expect(text.has('call/build:KIT-201')).toBe(false)
    expect(text.has('agent/plan')).toBe(false)
  })
})

describe('graphLines', () => {
  test('offers no toggle for a graph without needs edges, whatever the link asks for', () => {
    expect(graphLines({ ...plan, needs: [] }, 'dependencies')).toBeUndefined()
  })

  test('draws Dependencies only when the link asks for them, and Order otherwise', () => {
    expect(graphLines(plan, 'dependencies')).toBe('dependencies')
    expect(graphLines(plan, undefined)).toBe('order')
    expect(graphLines(plan, 'sideways')).toBe('order')
  })
})
