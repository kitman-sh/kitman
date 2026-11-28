import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as Result from 'effect/Result'
import { describe, expect, test } from 'vitest'
import {
  canSeeSavedView,
  presetQuery,
  SavedView,
  SavedViewId,
  TeamId,
  UserId,
  validateTaskQuery,
  type TaskQuery
} from './index'

const query = (conditions: readonly JsonValue[], match = 'all', rest: JsonObject = {}) =>
  JSON.stringify({
    filter: { match, conditions },
    grouping: 'state',
    ordering: 'manual',
    layout: 'list',
    includeTriage: false,
    ...rest
  })

const accepts = (condition: JsonValue) => Result.isSuccess(validateTaskQuery(query([condition])))

const rejects = (condition: JsonValue) => Result.isFailure(validateTaskQuery(query([condition])))

const fields: readonly (readonly [field: string, fits: JsonObject, misfits: readonly JsonValue[]])[] = [
  [
    'team',
    { field: 'team', op: 'in', value: ['team-1'] },
    [
      { field: 'team', op: 'in', value: [] },
      { field: 'team', op: 'any', value: ['team-1'] }
    ]
  ],
  [
    'state',
    { field: 'state', op: 'in', value: ['state-1'], negate: true },
    [{ field: 'state', op: 'in', value: 'state-1' }]
  ],
  [
    'stateCategory',
    { field: 'stateCategory', op: 'in', value: ['started', 'backlog'] },
    [{ field: 'stateCategory', op: 'in', value: ['doing'] }]
  ],
  [
    'assignee',
    { field: 'assignee', op: 'in', value: ['me', 'none', 'user-1'] },
    [
      { field: 'assignee', op: 'in', value: [7] },
      { field: 'assignee', op: 'contains', value: 'me' }
    ]
  ],
  [
    'creator',
    { field: 'creator', op: 'in', value: ['me', 'user-1'] },
    [{ field: 'creator', op: 'is', value: 'user-1' }]
  ],
  [
    'priority',
    { field: 'priority', op: 'in', value: ['urgent', 'none'] },
    [{ field: 'priority', op: 'in', value: ['huge'] }]
  ],
  [
    'labels',
    { field: 'labels', op: 'all', value: ['label-1', 'label-2'] },
    [
      { field: 'labels', op: 'in', value: ['label-1'] },
      { field: 'labels', op: 'none', value: [] }
    ]
  ],
  [
    'repository',
    { field: 'repository', op: 'in', value: ['none', 'repository-1'] },
    [{ field: 'repository', op: 'in' }]
  ],
  [
    'project',
    { field: 'project', op: 'in', value: ['project-1'] },
    [{ field: 'project', op: 'between', value: { from: '2026-01-01' } }]
  ],
  ['milestone', { field: 'milestone', op: 'in', value: ['none'] }, [{ field: 'milestone', op: 'in', value: [null] }]],
  [
    'parent',
    { field: 'parent', op: 'is', value: 'task-1' },
    [
      { field: 'parent', op: 'is' },
      { field: 'parent', op: 'in', value: ['task-1'] }
    ]
  ],
  [
    'type',
    { field: 'type', op: 'in', value: ['type-bug'] },
    [{ field: 'type', op: 'in', value: ['type-bug'], negate: 'yes' }]
  ],
  [
    'text',
    { field: 'text', op: 'contains', value: 'login' },
    [
      { field: 'text', op: 'contains', value: '' },
      { field: 'text', op: 'in', value: ['login'] }
    ]
  ],
  [
    'created',
    { field: 'created', op: 'between', value: { from: '2026-01-01T00:00:00.000Z', to: '2026-02-01T00:00:00.000Z' } },
    [
      { field: 'created', op: 'between', value: {} },
      { field: 'created', op: 'between', value: { from: 'last week' } },
      { field: 'created', op: 'between', value: { from: '2026-02-01T00:00:00.000Z', to: '2026-01-01T00:00:00.000Z' } }
    ]
  ],
  [
    'updated',
    { field: 'updated', op: 'between', value: { to: '2026-02-01T00:00:00.000Z' } },
    [{ field: 'updated', op: 'in', value: ['2026-02-01T00:00:00.000Z'] }]
  ],
  ['run', { field: 'run', op: 'is', value: 'needs_person' }, [{ field: 'run', op: 'is', value: 'running' }]]
]

describe('Filter validation', () => {
  test.each(fields)(
    'a %s condition is taken when it fits, and refused when its operator or value does not',
    (_, fits, misfits) => {
      expect(accepts(fits)).toBe(true)
      expect(accepts({ ...fits, negate: true })).toBe(true)

      for (const misfit of misfits) expect(rejects(misfit)).toBe(true)
    }
  )

  test('the parent condition also asks whether there is a parent at all', () => {
    expect(accepts({ field: 'parent', op: 'any' })).toBe(true)
    expect(accepts({ field: 'parent', op: 'none' })).toBe(true)
  })

  test('the Labels condition matches any, all or none of them', () => {
    for (const op of ['any', 'all', 'none']) expect(accepts({ field: 'labels', op, value: ['label-1'] })).toBe(true)
  })

  test('an unknown field is refused, and the refusal says where', () => {
    const refused = validateTaskQuery(query([{ field: 'colour', op: 'in', value: ['red'] }]))

    expect(Result.isFailure(refused) && refused.failure._tag).toBe('InvalidTaskQuery')
    expect(Result.isFailure(refused) && refused.failure.message).toContain('conditions')
  })

  test('the filter is all or any, and grouping, ordering and layout are from their lists', () => {
    expect(Result.isSuccess(validateTaskQuery(query([], 'any')))).toBe(true)
    expect(Result.isFailure(validateTaskQuery(query([], 'some')))).toBe(true)

    for (const [key, value] of [
      ['grouping', 'colour'],
      ['ordering', 'random'],
      ['layout', 'table'],
      ['includeTriage', 'yes']
    ] as const)
      expect(Result.isFailure(validateTaskQuery(query([], 'all', { [key]: value })))).toBe(true)

    for (const grouping of ['none', 'state', 'type', 'assignee', 'priority', 'repository', 'project', 'milestone'])
      expect(Result.isSuccess(validateTaskQuery(query([], 'all', { grouping })))).toBe(true)

    expect(Result.isFailure(validateTaskQuery(query([], 'all', { grouping: 'initiative' })))).toBe(true)

    for (const ordering of ['manual', 'priority', 'created', 'updated', 'key'])
      expect(Result.isSuccess(validateTaskQuery(query([], 'all', { ordering })))).toBe(true)
  })
})

describe('The Team view tabs as preset queries', () => {
  test('Active, Backlog and All filter by state category, and leave Triage out', () => {
    const categoriesOf = (preset: TaskQuery) =>
      preset.filter.conditions.map(condition => ('value' in condition ? condition.value : undefined))

    expect(categoriesOf(presetQuery('active'))).toEqual([['unstarted', 'started']])
    expect(categoriesOf(presetQuery('backlog'))).toEqual([['backlog']])
    expect(presetQuery('all').filter.conditions).toEqual([])
    expect(presetQuery('all').includeTriage).toBe(false)
  })
})

describe('Who sees a Saved View', () => {
  const view = (scope: SavedView['scope']) =>
    new SavedView({
      id: SavedViewId.make('view-1'),
      workspaceId: 'ws-1',
      name: 'Mine',
      scope,
      query: presetQuery('active'),
      createdBy: UserId.make('ada'),
      createdAt: new Date('2026-10-15T00:00:00.000Z'),
      updatedAt: new Date('2026-10-15T00:00:00.000Z')
    })

  test('a personal view only its owner', () => {
    expect(canSeeSavedView(view({ kind: 'personal', userId: UserId.make('ada') }), UserId.make('ada'))).toBe(true)
    expect(canSeeSavedView(view({ kind: 'personal', userId: UserId.make('ada') }), UserId.make('bob'))).toBe(false)
  })

  test('a Team or Workspace view everyone', () => {
    expect(canSeeSavedView(view({ kind: 'team', teamId: TeamId.make('team-1') }), UserId.make('bob'))).toBe(true)
    expect(canSeeSavedView(view({ kind: 'workspace' }), UserId.make('bob'))).toBe(true)
  })
})
