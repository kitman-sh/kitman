import type * as Schema from 'effect/Schema'
import { jsonSchema } from './schema'
import type { JsonValue } from './runtime-type'
import { describe, expect, test } from 'vitest'
import {
  DefaultMemoryListLimit,
  MaxMemoryContentLength,
  MaxMemoryListLimit,
  Memory,
  MemoryList,
  MemoryListQuery,
  MemoryPropose,
  MemoryTransitionResult
} from './memory'

type SchemaProperties = { readonly [field: string]: JsonValue }

function schemaProperties(schema: Schema.Top) {
  // SAFETY: these contracts are Structs, whose JSON Schema is an object schema.
  return (jsonSchema(schema).properties ?? {}) as SchemaProperties
}

function requiredFields(schema: Schema.Top) {
  // SAFETY: as above.
  return (jsonSchema(schema).required ?? []) as readonly string[]
}

describe('Memory core contracts', () => {
  test('exposes Memory response fields without titles, tags, or embeddings', () => {
    const properties = schemaProperties(Memory)

    expect(Object.keys(properties)).toEqual(
      expect.arrayContaining([
        'id',
        'workspaceId',
        'scopeType',
        'scopeId',
        'content',
        'status',
        'confidence',
        'sourceType',
        'sourceId',
        'createdByActorType',
        'createdByActorId',
        'approvedByUserId',
        'createdAt',
        'updatedAt'
      ])
    )
    expect(Object.keys(properties)).not.toEqual(expect.arrayContaining(['title', 'tags', 'embedding', 'dedupeHash']))
  })

  test('requires scoped markdown content when proposing Memory', () => {
    const properties = schemaProperties(MemoryPropose)
    // SAFETY: TypeBox string schemas carry these JSON Schema keywords.
    const content = properties.content as { minLength?: number; maxLength?: number }

    expect(requiredFields(MemoryPropose)).toEqual(expect.arrayContaining(['scopeType', 'scopeId', 'content']))
    expect(content.minLength).toBe(1)
    expect(content.maxLength).toBe(MaxMemoryContentLength)
    expect(Object.keys(properties)).toEqual(expect.arrayContaining(['confidence', 'sourceType', 'sourceId']))
    expect(Object.keys(properties)).not.toContain('status')
  })

  test('supports list filters and bounded pagination defaults', () => {
    const properties = schemaProperties(MemoryListQuery)
    // SAFETY: TypeBox number schemas carry these JSON Schema keywords.
    const limit = properties.limit as { minimum?: number; maximum?: number }

    expect(DefaultMemoryListLimit).toBe(50)
    expect(MaxMemoryListLimit).toBe(100)
    expect(Object.keys(properties)).toEqual(expect.arrayContaining(['status', 'scopeType', 'scopeId', 'limit']))
    expect(requiredFields(MemoryListQuery)).toEqual([])
    expect(limit.minimum).toBe(1)
    expect(limit.maximum).toBe(MaxMemoryListLimit)
  })

  test('exports list and transition response schemas', () => {
    expect(Object.keys(schemaProperties(MemoryList))).toEqual(['items'])
    expect(Object.keys(schemaProperties(MemoryTransitionResult))).toEqual(['memory'])
  })
})
