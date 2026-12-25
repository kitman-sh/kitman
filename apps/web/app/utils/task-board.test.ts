import { shownTaskStatus } from '@kitman/core/task-status.test-support'
import type { TeamTask, TeamTaskBoard } from '@kitman-sh/sdk/effect'
import { describe, expect, it } from 'vitest'
import { applyBoardMove, boardChange, laneLabel, laneName, moveTargets, offBoardStates } from './task-board'

const state = (id: string, name: string, agentPickup = false): TeamTask['state'] => ({
  id,
  name,
  category: 'unstarted',
  position: 1,
  color: '#94a3b8',
  agentPickup
})

const todo = state('todo', 'Todo')

const ready = state('ready', 'Queued for bots', true)

const doing = state('doing', 'In Progress')

const card = (id: string, on: TeamTask['state']): TeamTask => ({
  id,
  key: `PLA-${id}`,
  workspaceId: 'ws-1',
  team: { id: 'team-1', key: 'PLA', name: 'Platform' },
  number: 1,
  title: id,
  acceptanceCriteria: [],
  state: on,
  projectedStatus: shownTaskStatus(on),
  priority: 'none',
  creator: { type: 'human', id: 'user-1' },
  origin: { kind: 'manual' },
  labels: [],
  type: { id: 'type-feature', name: 'Feature', color: '#5e6ad2', outcome: 'feature', defaultLoop: 'build' },
  sortKey: id,
  createdAt: '2026-10-13T00:00:00.000Z',
  updatedAt: '2026-10-13T00:00:00.000Z',
  revision: 1
})

const one = card('1', todo)

const two = card('2', todo)

const board: TeamTaskBoard = {
  columns: [
    { state: todo, items: [one, two] },
    { state: ready, items: [] },
    { state: doing, items: [] }
  ]
}

describe('the Board move model', () => {
  it('heads a pickup state\'s lane "Ready for agents", and any other lane with its state\'s name', () => {
    expect(laneLabel(ready)).toBe('Ready for agents')
    expect(laneLabel(todo)).toBe('Todo')
  })

  it('makes dropping a card in the pickup lane, and choosing that lane in Move to, one change to the pickup state', () => {
    for (const ordering of ['manual', 'priority'] as const) {
      expect(boardChange(board, ordering, { taskId: one.id, toStateId: ready.id, toIndex: 0 })).toEqual({
        task: one,
        state: ready
      })
      expect(boardChange(board, ordering, { taskId: one.id, toStateId: ready.id })).toEqual({ task: one, state: ready })
    }
  })

  it('changes nothing when a card is dropped back where it was in its own lane', () => {
    expect(boardChange(board, 'manual', { taskId: two.id, toStateId: todo.id, toIndex: 1 })).toBeUndefined()
    expect(boardChange(board, 'priority', { taskId: one.id, toStateId: todo.id, toIndex: 1 })).toBeUndefined()
    expect(boardChange(board, 'priority', { taskId: one.id, toStateId: todo.id })).toBeUndefined()
  })

  it("offers Move to every lane but the card's own, the pickup lane by its label", () => {
    expect(moveTargets(board, one.id)).toEqual([
      { stateId: ready.id, label: 'Ready for agents', pickup: true },
      { stateId: doing.id, label: 'In Progress', pickup: false }
    ])
  })
})

describe('the states a filtered board hides', () => {
  const done = { ...state('done', 'Done'), category: 'completed' } as const
  const triage = { ...state('triage', 'Triage'), category: 'triage' } as const

  it('are the Team states without a lane, Triage left out', () => {
    expect(offBoardStates(board, [triage, todo, ready, doing, done])).toEqual([done])
  })

  it('stay reachable from Move to, after the lanes on show', () => {
    expect(moveTargets(board, one.id, [done]).at(-1)).toEqual({
      stateId: done.id,
      label: 'Done',
      pickup: false,
      hidden: true
    })
  })

  it('take a card dropped on them, which then leaves the board', () => {
    const move = { taskId: one.id, toStateId: done.id, toIndex: 0 }

    expect(boardChange(board, 'manual', move, [done])).toEqual({ task: one, state: done })
    expect(boardChange(board, 'manual', move)).toBeUndefined()
    expect(applyBoardMove(board, move).columns.map(column => column.items.map(item => item.id))).toEqual([
      [two.id],
      [],
      []
    ])
  })
})

describe('a lane as a list', () => {
  it('is named by its heading and its count, as text', () => {
    expect(laneName({ state: todo, items: [one, two] })).toBe('Todo, 2 Tasks')
    expect(laneName({ state: ready, items: [one] })).toBe('Ready for agents, 1 Task')
    expect(laneName({ state: doing, items: [] })).toBe('In Progress, no Tasks')
  })

  it('says when more Tasks are still to load', () => {
    expect(laneName({ state: todo, items: [one, two], nextCursor: 'c' })).toBe('Todo, 2 Tasks shown of more')
  })
})
