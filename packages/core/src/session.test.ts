import type * as Schema from 'effect/Schema'
import { jsonSchema } from './schema'
import type { JsonValue } from './runtime-type'
import { describe, expect, test } from 'vitest'
import { Session, SessionCreate, SessionEnd, SessionList, SessionUpdate, SessionUpdateCreate } from './session'

type SchemaProperties = { readonly [field: string]: JsonValue }

function schemaProperties(schema: Schema.Top) {
  // SAFETY: these contracts are Structs, whose JSON Schema is an object schema.
  return (jsonSchema(schema).properties ?? {}) as SchemaProperties
}

function requiredFields(schema: Schema.Top) {
  // SAFETY: as above.
  return (jsonSchema(schema).required ?? []) as readonly string[]
}

describe('Session core contracts', () => {
  test('represents actor attribution without auth table names', () => {
    const properties = schemaProperties(Session)

    expect(Object.keys(properties)).toEqual(
      expect.arrayContaining([
        'actorType',
        'actorId',
        'actorName',
        'delegatedByUserId',
        'agentName',
        'agentIdentityId',
        'runtimeMetadata',
        'modelMetadata'
      ])
    )
    expect(Object.keys(properties)).not.toEqual(
      expect.arrayContaining(['user', 'member', 'account', 'organization', 'teamMember'])
    )
  })

  test('exports Session create, list, and end schemas', () => {
    expect(Object.keys(schemaProperties(SessionCreate))).toEqual([
      'summary',
      'agentIdentityId',
      'runtimeMetadata',
      'modelMetadata'
    ])
    expect(Object.keys(schemaProperties(SessionEnd))).toEqual(['summary'])
    expect(Object.keys(schemaProperties(SessionList))).toEqual(['items'])
    expect(requiredFields(SessionCreate)).toEqual([])
    expect(requiredFields(SessionEnd)).toEqual([])
  })

  test('exports SessionUpdate create and response schemas', () => {
    const createProperties = schemaProperties(SessionUpdateCreate)
    const responseProperties = schemaProperties(SessionUpdate)
    // SAFETY: TypeBox string schemas carry the minLength keyword.
    const content = createProperties.content as { minLength?: number }

    expect(Object.keys(createProperties)).toEqual(['kind', 'content', 'metadata'])
    expect(requiredFields(SessionUpdateCreate)).toEqual(expect.arrayContaining(['kind', 'content']))
    expect(content.minLength).toBe(1)
    expect(Object.keys(responseProperties)).toEqual(
      expect.arrayContaining(['id', 'sessionId', 'taskId', 'kind', 'content', 'metadata', 'createdAt'])
    )
  })
})
