import type * as Schema from 'effect/Schema'
import { guard, jsonSchema } from './schema'
import type { JsonValue } from './runtime-type'
import { describe, expect, test } from 'vitest'
import {
  Task,
  TaskAsset,
  TaskAssetCompleteResponse,
  TaskAssetCreate,
  TaskAssetDeleteResponse,
  TaskAssetDownloadUrlResponse,
  TaskAssetList,
  TaskAssetStatuses,
  TaskAssetUploadResponse,
  TaskDependency,
  TaskDependencyList,
  TaskDependencyRedactedTask,
  TaskDependencyTaskSummary,
  TaskDependencyView,
  TaskLink,
  TaskLinkCreate,
  TaskLinkList
} from './task'
import { shownTaskStatus } from './task-status.test-support'

type SchemaProperties = { readonly [field: string]: JsonValue }

function schemaProperties(schema: Schema.Top) {
  // SAFETY: these contracts are Structs, whose JSON Schema is an object schema.
  return (jsonSchema(schema).properties ?? {}) as SchemaProperties
}

function requiredFields(schema: Schema.Top) {
  // SAFETY: as above.
  return (jsonSchema(schema).required ?? []) as readonly string[]
}

const task = {
  id: 'task-1',
  taskKey: 'ENG-142',
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  number: 142,
  title: 'Fix login',
  acceptanceCriteria: ['Users with SSO can log in'],
  state: { id: 'state-1', name: 'In Progress', category: 'started' },
  projectedStatus: shownTaskStatus({ name: 'In Progress', category: 'started' }),
  priority: 'high',
  creator: { type: 'human', id: 'user-1' },
  origin: { kind: 'launch', runId: 'run-1' },
  labels: ['bug'],
  revision: 1,
  createdAt: '2026-10-09T08:00:00.000Z',
  updatedAt: '2026-10-09T08:00:00.000Z'
}

describe('Task contract', () => {
  test('keeps a Task in its Team with a key, a state and an origin, outside any Team', () => {
    expect(guard(Task)(task)).toBe(true)
    expect(guard(Task)({ ...task, teamId: 'team-1' })).toBe(true)
  })

  test('refuses the retired Work Source and sync fields', () => {
    expect(guard(Task)({ ...task, workSource: { kind: 'words' } })).toBe(false)
    expect(guard(Task)({ ...task, syncState: 'synced' })).toBe(false)
    expect(guard(Task)({ ...task, status: 'In Progress' })).toBe(false)
  })

  test('defines private Task asset contracts without storage internals', () => {
    const assetProperties = schemaProperties(TaskAsset)
    const createProperties = schemaProperties(TaskAssetCreate)
    const uploadProperties = schemaProperties(TaskAssetUploadResponse)
    const downloadProperties = schemaProperties(TaskAssetDownloadUrlResponse)

    expect(TaskAssetStatuses).toEqual(['pending', 'available', 'deleted'])
    expect(requiredFields(TaskAssetCreate)).toEqual(['filename', 'contentType', 'byteSize', 'checksumSha256'])
    expect(createProperties.checksumSha256).toEqual(expect.objectContaining({ pattern: '^[a-fA-F0-9]{64}$' }))
    expect(Object.keys(assetProperties)).toEqual(
      expect.arrayContaining([
        'id',
        'workspaceId',
        'taskId',
        'filename',
        'contentType',
        'byteSize',
        'checksumSha256',
        'status',
        'createdByActorType',
        'createdByActorId',
        'createdAt',
        'updatedAt'
      ])
    )
    expect(Object.keys(assetProperties)).not.toEqual(expect.arrayContaining(['bucket', 'objectKey', 'endpoint', 'url']))
    expect(Object.keys(schemaProperties(TaskAssetList))).toEqual(['items', 'nextCursor'])
    expect(Object.keys(uploadProperties)).toEqual(['asset', 'upload'])
    expect(Object.keys(downloadProperties)).toEqual(['download'])
    expect(schemaProperties(TaskAssetCompleteResponse)).toEqual(expect.objectContaining({ asset: expect.any(Object) }))
    expect(requiredFields(TaskAssetDeleteResponse)).toEqual(['deleted'])
  })
})

describe('Task collaboration contracts', () => {
  test('defines generic delivery artifact links', () => {
    const properties = schemaProperties(TaskLink)

    expect(Object.keys(properties)).toEqual(
      expect.arrayContaining([
        'id',
        'workspaceId',
        'taskId',
        'kind',
        'url',
        'title',
        'provider',
        'externalId',
        'metadata',
        'createdByActorType',
        'createdByActorId',
        'createdAt'
      ])
    )
    expect(requiredFields(TaskLinkCreate)).toEqual(['kind', 'url'])
    expect(Object.keys(schemaProperties(TaskLinkList))).toEqual(['items'])
  })
})

describe('Task dependency contracts', () => {
  test('records build order only, with no state or waiver', () => {
    expect(Object.keys(schemaProperties(TaskDependency))).toEqual([
      'id',
      'workspaceId',
      'teamId',
      'taskId',
      'blockingTeamId',
      'blockingTaskId',
      'reason',
      'createdByActorType',
      'createdByActorId',
      'createdAt',
      'updatedAt'
    ])
  })

  test('defines redacted and visible TaskDependency response stubs', () => {
    expect(requiredFields(TaskDependencyTaskSummary)).toEqual(['redacted', 'taskId', 'taskKey', 'title', 'state'])
    expect(requiredFields(TaskDependencyRedactedTask)).toEqual(['redacted'])
    expect(Object.keys(schemaProperties(TaskDependencyView))).toEqual([
      'id',
      'workspaceId',
      'dependentTask',
      'blockingTask',
      'reason',
      'createdAt',
      'updatedAt'
    ])
    expect(Object.keys(schemaProperties(TaskDependencyList))).toEqual(['items'])
  })
})
