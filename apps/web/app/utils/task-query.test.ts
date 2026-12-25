import { shownTaskStatus } from '@kitman/core/task-status.test-support'
import type { TeamTask, TeamTaskBoard } from '@kitman-sh/sdk/effect'
import { describe, expect, test } from 'vitest'
import { applyBoardMove, boardChange, moveToChange, withLaterCards } from './task-board'
import {
  chipsToFilter,
  emptyChip,
  filterFields,
  filterToChips,
  groupRows,
  presetQuery,
  queryParam,
  readQueryParam,
  savedViewPath,
  splitFilter,
  type FilterChip
} from './task-query'

const state = (id: string, category: TeamTask['state']['category'], position = 0) => ({
  id,
  name: id,
  category,
  position,
  color: '#000',
  agentPickup: false
})

const task = (id: string, overrides: Partial<TeamTask> = {}): TeamTask => ({
  id,
  key: `ENG-${id}`,
  workspaceId: 'ws-1',
  team: { id: 'team-1', key: 'ENG', name: 'Engineering' },
  number: 1,
  title: id,
  acceptanceCriteria: [],
  type: { id: 'type-feature', name: 'Feature', color: '#000' },
  state: state('todo', 'unstarted'),
  projectedStatus: shownTaskStatus(state('todo', 'unstarted')),
  priority: 'none',
  creator: { type: 'human', id: 'bob' },
  origin: { kind: 'manual' },
  labels: [],
  sortKey: '0000000001',
  createdAt: '2026-10-15T08:00:00.000Z',
  updatedAt: '2026-10-15T08:00:00.000Z',
  revision: 1,
  ...overrides
})

const chip = (field: FilterChip['field'], op: string, values: readonly string[], negate = false): FilterChip => ({
  field,
  op,
  values,
  negate
})

describe('Filter chips and the filter', () => {
  const chips: readonly FilterChip[] = [
    chip('team', 'in', ['team-1']),
    chip('state', 'in', ['todo', 'doing'], true),
    chip('stateCategory', 'in', ['started']),
    chip('assignee', 'in', ['me', 'none']),
    chip('creator', 'in', ['user-1']),
    chip('priority', 'in', ['urgent']),
    chip('labels', 'all', ['label-1', 'label-2']),
    chip('repository', 'in', ['none']),
    chip('project', 'in', ['project-1']),
    chip('milestone', 'in', ['milestone-1']),
    chip('parent', 'any', []),
    chip('parent', 'is', ['task-1'], true),
    chip('type', 'in', ['type-bug']),
    chip('text', 'contains', ['login']),
    chip('created', 'between', ['2026-01-01', '']),
    chip('updated', 'between', ['', '2026-02-01']),
    chip('run', 'is', ['needs_person']),
    chip('delivery', 'is', ['unreleased'], true)
  ]

  test('every field’s chip becomes its condition and back', () => {
    const filter = chipsToFilter('any', chips)

    expect(filter.match).toBe('any')
    expect(filter.conditions).toContainEqual({ field: 'state', op: 'in', value: ['todo', 'doing'], negate: true })
    expect(filter.conditions).toContainEqual({ field: 'parent', op: 'any' })
    expect(filter.conditions).toContainEqual({ field: 'text', op: 'contains', value: 'login' })
    expect(filter.conditions).toContainEqual({ field: 'created', op: 'between', value: { from: '2026-01-01' } })
    expect(filter.conditions).toContainEqual({ field: 'updated', op: 'between', value: { to: '2026-02-01' } })
    expect(filter.conditions).toContainEqual({ field: 'run', op: 'is', value: 'needs_person' })
    expect(filter.conditions).toContainEqual({ field: 'delivery', op: 'is', value: 'unreleased', negate: true })
    expect(filterToChips(filter)).toEqual({ match: 'any', chips })
  })

  test('a chip still being filled in is left out of the filter', () => {
    expect(
      chipsToFilter('all', [
        emptyChip('labels'),
        chip('text', 'contains', ['  ']),
        chip('created', 'between', ['', '']),
        chip('parent', 'is', [])
      ]).conditions
    ).toEqual([])
  })

  test('every field has a label and its operators, and a new chip starts on the first', () => {
    for (const [field, spec] of Object.entries(filterFields)) {
      expect(spec.label.length).toBeGreaterThan(0)
      // SAFETY: `filterFields` has every field as a key.
      expect(emptyChip(field as FilterChip['field'])).toEqual({
        field,
        op: spec.ops[0]?.value,
        values: [],
        negate: false
      })
    }
  })
})

describe('Queries in the address bar', () => {
  test('a tab’s preset needs no parameter, and any other query is read back as written', () => {
    const preset = presetQuery('active')
    const changed = { ...preset, grouping: 'priority', layout: 'board' } as const

    expect(queryParam(preset, 'active')).toBeUndefined()
    expect(readQueryParam(queryParam(changed, 'active'))).toEqual(changed)
    expect(readQueryParam('{not json')).toBeUndefined()
    expect(readQueryParam(JSON.stringify({ grouping: 'state' }))).toBeUndefined()
  })

  test('the tabs filter by state category and leave Triage out', () => {
    expect(presetQuery('active').filter.conditions).toEqual([
      { field: 'stateCategory', op: 'in', value: ['unstarted', 'started'] }
    ])
    expect(presetQuery('backlog').filter.conditions).toEqual([{ field: 'stateCategory', op: 'in', value: ['backlog'] }])
    expect(presetQuery('all').filter.conditions).toEqual([])
  })
})

describe('Grouping rows', () => {
  test('keeps the server’s order within a group, groups in the order they first appear', () => {
    const rows = [
      task('a', { priority: 'high', assigneeId: 'bob' }),
      task('b', { priority: 'none' }),
      task('c', { priority: 'high', assigneeId: 'ada' })
    ]

    expect(groupRows(rows, 'priority').map(group => [group.key, group.tasks.map(row => row.id)])).toEqual([
      ['high', ['a', 'c']],
      ['none', ['b']]
    ])
    expect(groupRows(rows, 'assignee').map(group => group.key)).toEqual(['bob', 'none', 'ada'])
    expect(groupRows(rows, 'none').map(group => group.tasks.length)).toEqual([3])
  })

  test('groups by where the Task’s changes are, a Task with no merged change apart', () => {
    const rows = [
      task('a', { delivery: { status: 'unreleased', changeRequests: [] } }),
      task('b', { delivery: { status: 'released', changeRequests: [] } }),
      task('c')
    ]

    expect(groupRows(rows, 'delivery').map(group => [group.key, group.tasks.map(row => row.id)])).toEqual([
      ['unreleased', ['a']],
      ['released', ['b']],
      ['none', ['c']]
    ])
  })
})

describe('Moving cards on the board', () => {
  const todo = state('todo', 'unstarted', 1)
  const doing = state('doing', 'started', 2)

  const board: TeamTaskBoard = {
    columns: [
      { state: todo, items: [task('a', { state: todo }), task('b', { state: todo })] },
      { state: doing, items: [task('c', { state: doing })] }
    ]
  }

  test('dragging a card to another column and "Move to" that column make the same state change', () => {
    const dragged = boardChange(board, 'priority', { taskId: 'a', toStateId: 'doing', toIndex: 1 })
    const moved = moveToChange(board, 'priority', 'a', 'doing')

    expect(dragged?.state).toEqual(doing)
    expect(moved).toEqual(dragged)
    expect(dragged?.reorder).toBeUndefined()
  })

  test('with manual order, a drop also places the card between its neighbours', () => {
    expect(boardChange(board, 'manual', { taskId: 'c', toStateId: 'todo', toIndex: 1 })).toEqual({
      task: board.columns[1]?.items[0],
      state: todo,
      reorder: { afterTaskId: 'a', beforeTaskId: 'b' }
    })
    expect(boardChange(board, 'manual', { taskId: 'b', toStateId: 'todo', toIndex: 0 })).toEqual({
      task: board.columns[0]?.items[1],
      reorder: { beforeTaskId: 'a' }
    })
  })

  test('a drop where the card already is changes nothing, and reordering needs manual order', () => {
    expect(boardChange(board, 'manual', { taskId: 'a', toStateId: 'todo', toIndex: 0 })).toBeUndefined()
    expect(boardChange(board, 'manual', { taskId: 'b', toStateId: 'todo', toIndex: 1 })).toBeUndefined()
    expect(boardChange(board, 'created', { taskId: 'b', toStateId: 'todo', toIndex: 0 })).toBeUndefined()
    expect(moveToChange(board, 'manual', 'c', 'doing')).toBeUndefined()
  })

  test('the board shows a move at once: the card in its new column and state', () => {
    const moved = applyBoardMove(board, { taskId: 'a', toStateId: 'doing', toIndex: 0 })

    expect(moved.columns.map(column => column.items.map(item => [item.id, item.state.id]))).toEqual([
      [['b', 'todo']],
      [
        ['a', 'doing'],
        ['c', 'doing']
      ]
    ])
    expect(applyBoardMove(board, { taskId: 'b', toStateId: 'doing' }).columns[1]?.items.map(item => item.id)).toEqual([
      'c',
      'b'
    ])
  })

  test("a column's later cards follow its first page, and its next cursor is the last page's", () => {
    const paged: TeamTaskBoard = {
      columns: board.columns.map(column => (column.state.id === 'todo' ? { ...column, nextCursor: 'b' } : column))
    }

    const later = new Map([['todo', { items: [task('d', { state: todo })] }]])

    expect(
      withLaterCards(paged, later).columns.map(column => [column.items.map(item => item.id), column.nextCursor])
    ).toEqual([
      [['a', 'b', 'd'], undefined],
      [['c'], undefined]
    ])
  })
})

describe('Opening a Saved View', () => {
  const teams = [
    { id: 'team-1', key: 'ENG' },
    { id: 'team-2', key: 'DES' }
  ]

  const query = presetQuery('all')

  const onTeams = (value: string[]) => ({
    ...query,
    filter: { match: 'all' as const, conditions: [{ field: 'team' as const, op: 'in' as const, value }] }
  })

  test('opens its Team, or the one Team its filter names, in the Team view', () => {
    expect(savedViewPath({ id: 'v1', scope: { kind: 'team', teamId: 'team-2' }, query }, teams)).toBe(
      '/work/teams/DES?view=v1'
    )
    expect(savedViewPath({ id: 'v2', scope: { kind: 'workspace' }, query: onTeams(['team-1']) }, teams)).toBe(
      '/work/teams/ENG?view=v2'
    )
  })

  test('opens across Teams when no single Team is named', () => {
    expect(savedViewPath({ id: 'v3', scope: { kind: 'personal', userId: 'u' }, query }, teams)).toBe('/work/views/v3')
    expect(savedViewPath({ id: 'v4', scope: { kind: 'workspace' }, query: onTeams(['team-1', 'team-2']) }, teams)).toBe(
      '/work/views/v4'
    )
  })
})

describe('splitFilter', () => {
  const tabConditions = presetQuery('active').filter.conditions

  const mine = { field: 'priority', op: 'in', value: ['high'] } as const

  test("keeps the tab's own conditions applied and shows only the rest", () => {
    expect(splitFilter({ match: 'all', conditions: [...tabConditions, mine] }, tabConditions)).toEqual({
      applied: tabConditions,
      shown: [mine]
    })
  })

  test("shows a chip the person added that equals the tab's own condition", () => {
    expect(splitFilter({ match: 'all', conditions: [...tabConditions, ...tabConditions] }, tabConditions)).toEqual({
      applied: tabConditions,
      shown: tabConditions
    })
  })

  test("shows the tab's conditions when they do not lead the filter", () => {
    expect(splitFilter({ match: 'all', conditions: [mine, ...tabConditions] }, tabConditions)).toEqual({
      applied: [],
      shown: [mine, ...tabConditions]
    })
  })

  test("shows the tab's conditions when any one of them would match", () => {
    expect(splitFilter({ match: 'any', conditions: [...tabConditions, mine] }, tabConditions)).toEqual({
      applied: [],
      shown: [...tabConditions, mine]
    })
  })
})
