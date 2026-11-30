import { describe, expect, it } from 'vitest'
import { callableLoopOf, loopEnds } from './callable-loop'
import type { LoopOutline } from './loop-outline'

const outline: LoopOutline = [
  { kind: 'step', step: 'agent', names: ['work'], agent: 'implementer', at: 'loop.ts:1' },
  {
    kind: 'branch',
    on: 'failure',
    nodes: [
      {
        kind: 'step',
        step: 'land',
        names: ['land'],
        defined: true,
        outline: [
          { kind: 'end', statuses: ['landed'], at: 'land.ts:3' },
          { kind: 'end', failure: 'Refused', at: 'land.ts:4' },
          { kind: 'end', failure: 'Conflict', at: 'land.ts:5' }
        ],
        at: 'loop.ts:2'
      }
    ],
    paths: [{ label: 'Refused', nodes: [{ kind: 'end', statuses: ['refused'], at: 'loop.ts:7' }] }],
    at: 'loop.ts:2'
  },
  {
    kind: 'repeat',
    label: 'for (;;)',
    nodes: [{ kind: 'end', failure: 'StepFailed', caught: true, at: 'loop.ts:9' }],
    at: 'loop.ts:8'
  },
  { kind: 'end', statuses: ['done', 'blocked'], at: 'loop.ts:10' },
  { kind: 'end', statuses: ['done', 'blocked'], at: 'loop.ts:11' },
  { kind: 'end', runtime: true, at: 'loop.ts:12' }
]

describe('loopEnds', () => {
  it("gives each way the Loop's run can end once, without a defined Step's return or a failure a handler catches", () => {
    expect(loopEnds(outline)).toEqual([
      { failure: 'Conflict' },
      { statuses: ['refused'] },
      { statuses: ['done', 'blocked'] },
      { runtime: true }
    ])
  })

  it('catches every failure of the tried nodes under a handler of any failure', () => {
    expect(
      loopEnds([
        {
          kind: 'branch',
          on: 'failure',
          nodes: [{ kind: 'end', failure: 'A | B', at: 'loop.ts:1' }],
          paths: [{ label: 'A', nodes: [] }],
          at: 'loop.ts:1'
        },
        {
          kind: 'branch',
          on: 'failure',
          nodes: [{ kind: 'end', fails: true, at: 'loop.ts:2' }],
          paths: [{ label: 'any failure', nodes: [] }],
          at: 'loop.ts:2'
        }
      ])
    ).toEqual([{ failure: 'B' }])
  })
})

describe('callableLoopOf', () => {
  it('reads what a Loop takes, gives, needs and how it ends from its manifest', () => {
    const input = {
      type: 'object',
      properties: { taskId: { type: 'string', description: 'The Task to build' } },
      required: ['taskId']
    }

    expect(
      callableLoopOf('build', {
        id: 'build',
        title: 'Build',
        version: '1.2.0',
        input,
        output: { type: 'object' },
        capabilities: ['agent_work', 'verify', 'not_a_capability'],
        outline: [{ kind: 'end', statuses: ['done'], at: 'build.ts:1' }]
      })
    ).toEqual({
      id: 'build',
      title: 'Build',
      version: '1.2.0',
      input: [{ name: 'taskId', description: 'The Task to build', type: 'string', required: true }],
      inputSchema: input,
      output: { type: 'object' },
      ends: [{ statuses: ['done'] }],
      capabilities: ['agent_work', 'verify']
    })
  })

  it('gives no ends for a manifest built before outlines', () => {
    expect(callableLoopOf('old', { title: 'Old', capabilities: [] })).toEqual({
      id: 'old',
      title: 'Old',
      input: [],
      inputSchema: {},
      output: {},
      capabilities: []
    })
  })
})
