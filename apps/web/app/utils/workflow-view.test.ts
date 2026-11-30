import type { TeamDetail } from '@kitman-sh/sdk/effect'
import { describe, expect, test } from 'vitest'
import { milestoneMoves, moved, placed, replacementChoices, withMilestone, workflowGroups } from './workflow-view'

const state = (id: string, category: TeamDetail['states'][number]['category'], position: number) => ({
  id,
  name: id,
  category,
  position,
  color: '#000000',
  agentPickup: false,
  taskCount: 0
})

const states: TeamDetail['states'] = [
  state('triage', 'triage', 0),
  state('backlog', 'backlog', 1),
  state('todo', 'unstarted', 2),
  state('doing', 'started', 3),
  state('review', 'started', 4),
  state('done', 'completed', 5),
  state('canceled', 'canceled', 6),
  state('duplicate', 'duplicate', 7)
]

describe('workflow groups', () => {
  test('groups states by category in workflow order, saying which categories take new states', () => {
    expect(
      workflowGroups(states).map(group => [group.category, group.states.map(entry => entry.id), group.canAdd])
    ).toEqual([
      ['triage', ['triage'], false],
      ['backlog', ['backlog'], true],
      ['unstarted', ['todo'], true],
      ['started', ['doing', 'review'], true],
      ['completed', ['done'], true],
      ['canceled', ['canceled'], true],
      ['duplicate', ['duplicate'], false]
    ])
  })

  test('keeps an empty category that takes new states, and drops the triage category when Triage is off', () => {
    const groups = workflowGroups(states.filter(entry => entry.id !== 'todo' && entry.id !== 'triage'))

    expect(groups.map(group => group.category)).toEqual([
      'backlog',
      'unstarted',
      'started',
      'completed',
      'canceled',
      'duplicate'
    ])
    expect(groups[1]?.states).toEqual([])
  })
})

describe('moving a state', () => {
  test('moves a state up or down within its category', () => {
    expect(moved(['a', 'b', 'c'], 'b', -1)).toEqual(['b', 'a', 'c'])
    expect(moved(['a', 'b', 'c'], 'b', 1)).toEqual(['a', 'c', 'b'])
  })

  test('moves nothing past either end', () => {
    expect(moved(['a', 'b'], 'a', -1)).toBeUndefined()
    expect(moved(['a', 'b'], 'b', 1)).toBeUndefined()
    expect(moved(['a', 'b'], 'x', 1)).toBeUndefined()
  })
})

test('drops a dragged state where the state it lands on is', () => {
  expect(placed(['a', 'b', 'c'], 'a', 'c')).toEqual(['b', 'c', 'a'])
  expect(placed(['a', 'b', 'c'], 'c', 'a')).toEqual(['c', 'a', 'b'])
  expect(placed(['a', 'b', 'c'], 'b', 'b')).toBeUndefined()
  expect(placed(['a', 'b', 'c'], 'x', 'b')).toBeUndefined()
})

test('a deleted state’s Tasks can move to any other state but triage', () => {
  expect(replacementChoices(states, 'review').map(entry => entry.id)).toEqual([
    'backlog',
    'todo',
    'doing',
    'done',
    'canceled',
    'duplicate'
  ])
})

describe('the milestone mapping', () => {
  test('names each milestone in plain words', () => {
    expect(milestoneMoves.map(entry => [entry.milestone, entry.label])).toEqual([
      ['started', 'A Run starts'],
      ['completed', 'A Run completes'],
      ['failed', 'A Run fails'],
      ['blocked', 'A Run is blocked'],
      ['change_request_opened', 'A ChangeRequest opens'],
      ['merged', 'A ChangeRequest merges'],
      ['released', 'A full Release contains its changes']
    ])
  })

  test('maps a milestone to a state, or to nothing', () => {
    expect(withMilestone({ started: 'doing', merged: 'done' }, 'failed', 'todo')).toEqual({
      started: 'doing',
      merged: 'done',
      failed: 'todo'
    })
    expect(withMilestone({ started: 'doing', merged: 'done' }, 'merged', undefined)).toEqual({ started: 'doing' })
  })
})
