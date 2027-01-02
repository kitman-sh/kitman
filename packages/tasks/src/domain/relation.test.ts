import * as Result from 'effect/Result'
import { describe, expect, test } from 'vitest'
import {
  parentRefusal,
  relate,
  RelateTasks,
  relationRefusal,
  Task,
  TaskId,
  TaskTypeId,
  TeamId,
  WorkflowStateId,
  TaskRelationId,
  unrelate,
  UnrelateTasks,
  type RelationEdge,
  type RelationKind
} from './index'

const aTask = (fields: { readonly id: string; readonly key: string; readonly teamId?: string }) =>
  new Task({
    id: TaskId.make(fields.id),
    workspaceId: 'ws-1',
    teamId: TeamId.make(fields.teamId ?? 'wc'),
    number: 1,
    key: fields.key,
    title: fields.key,
    acceptanceCriteria: [],
    outOfScope: [],
    plannedPaths: [],
    typeId: TaskTypeId.make('type-feature'),
    stateId: WorkflowStateId.make('todo'),
    stateCategory: 'unstarted',
    priority: 'none',
    creator: { type: 'human', id: 'ada' },
    origin: { kind: 'manual' },
    labelIds: [],
    sortKey: '0000000001',
    createdAt: new Date('2026-10-15T07:00:00Z'),
    updatedAt: new Date('2026-10-15T07:00:00Z'),
    revision: 1
  })

const id = (value: string) => TaskId.make(value)

const edge = (taskId: string, kind: RelationKind, relatedTaskId: string): RelationEdge => ({
  kind,
  taskId: id(taskId),
  relatedTaskId: id(relatedTaskId)
})

const tag = (refusal: { readonly _tag: string } | undefined) => refusal?._tag

describe('a new Task Relation', () => {
  test('is refused between a Task and itself, of every kind', () => {
    for (const kind of ['blocks', 'related', 'duplicate'] as const)
      expect(tag(relationRefusal(edge('a', kind, 'a'), []))).toBe('RelationToSelf')
  })

  test('is refused when the same edge exists', () => {
    expect(tag(relationRefusal(edge('a', 'blocks', 'b'), [edge('a', 'blocks', 'b')]))).toBe('RelationExists')
    expect(tag(relationRefusal(edge('a', 'duplicate', 'b'), [edge('a', 'duplicate', 'b')]))).toBe('RelationExists')
  })

  test('is refused when a related or duplicate edge joins the two Tasks the other way', () => {
    expect(tag(relationRefusal(edge('a', 'related', 'b'), [edge('b', 'related', 'a')]))).toBe('RelationExists')
    expect(tag(relationRefusal(edge('a', 'duplicate', 'b'), [edge('b', 'duplicate', 'a')]))).toBe('RelationExists')
  })

  test('is accepted beside an edge of another kind', () => {
    expect(relationRefusal(edge('a', 'related', 'b'), [edge('a', 'blocks', 'b')])).toBeUndefined()
    expect(relationRefusal(edge('a', 'blocks', 'b'), [edge('b', 'related', 'a')])).toBeUndefined()
  })

  test('is refused when blocks would close a cycle in the blocks graph', () => {
    const graph = [edge('a', 'blocks', 'b'), edge('b', 'blocks', 'c'), edge('c', 'blocks', 'd')]

    expect(tag(relationRefusal(edge('b', 'blocks', 'a'), graph))).toBe('BlockingCycle')
    expect(tag(relationRefusal(edge('d', 'blocks', 'a'), graph))).toBe('BlockingCycle')
  })

  test('is accepted when blocks leaves the graph acyclic, however the other kinds run', () => {
    const graph = [
      edge('a', 'blocks', 'b'),
      edge('a', 'blocks', 'c'),
      edge('b', 'blocks', 'd'),
      edge('d', 'related', 'a'),
      edge('d', 'duplicate', 'a')
    ]

    expect(relationRefusal(edge('c', 'blocks', 'd'), graph)).toBeUndefined()
    expect(relationRefusal(edge('d', 'blocks', 'e'), graph)).toBeUndefined()
    expect(relationRefusal(edge('d', 'related', 'c'), graph)).toBeUndefined()
  })
})

describe('a new parent', () => {
  const parents = new Map([
    [id('c'), id('b')],
    [id('b'), id('a')]
  ])

  test('is refused when it is the Task itself', () => {
    expect(tag(parentRefusal(id('a'), id('a'), new Map()))).toBe('ParentCycle')
  })

  test('is refused when the Task is among its ancestors', () => {
    expect(tag(parentRefusal(id('a'), id('c'), parents))).toBe('ParentCycle')
    expect(tag(parentRefusal(id('b'), id('c'), parents))).toBe('ParentCycle')
  })

  test('is accepted when the chain above it never reaches the Task', () => {
    expect(parentRefusal(id('d'), id('c'), parents)).toBeUndefined()
    expect(parentRefusal(id('c'), id('a'), parents)).toBeUndefined()
  })
})

describe('relating two Tasks', () => {
  const at = new Date('2026-10-15T08:00:00Z')
  const actor = { type: 'human', id: 'ada' } as const
  const task = aTask({ id: 'a', key: 'WC-1' })
  const other = aTask({ id: 'b', key: 'OPS-7', teamId: 'ops' })

  const command = (kind: RelationKind) =>
    new RelateTasks({
      relationId: TaskRelationId.make('relation-1'),
      workspaceId: task.workspaceId,
      kind,
      taskId: task.id,
      relatedTaskId: other.id,
      actor,
      at
    })

  test('records it on both Tasks, the related one seeing it the other way round', () => {
    const events = Result.getOrThrow(relate(task, other, command('blocks'), []))

    expect(events.map(event => [event._tag, event.task.id, event.kind, event.otherTask.key, event.inverse])).toEqual([
      ['TaskRelated', 'a', 'blocks', 'OPS-7', false],
      ['TaskRelated', 'b', 'blocks', 'WC-1', true]
    ])
  })

  test('refuses what relationRefusal refuses', () => {
    const refused = relate(task, other, command('blocks'), [edge('b', 'blocks', 'a')])

    expect(Result.isFailure(refused) && refused.failure._tag).toBe('BlockingCycle')
  })

  test('unrelating records the removal on both Tasks', () => {
    const events = unrelate(
      task,
      other,
      new UnrelateTasks({
        relationId: TaskRelationId.make('relation-1'),
        workspaceId: task.workspaceId,
        kind: 'duplicate',
        taskId: task.id,
        relatedTaskId: other.id,
        actor,
        at
      })
    )

    expect(events.map(event => [event._tag, event.task.id, event.otherTask.id, event.inverse])).toEqual([
      ['TaskUnrelated', 'a', 'b', false],
      ['TaskUnrelated', 'b', 'a', true]
    ])
  })
})
